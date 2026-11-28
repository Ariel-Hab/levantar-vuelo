defmodule LevantarVuelo.FlightMachineTest do
  # La máquina de estados sola, sin ra ni procesos: apply/3 es una función
  # pura, así que se prueba llamándola con un `meta` armado a mano.
  use ExUnit.Case, async: true

  alias LevantarVuelo.{Flight, FlightMachine, Notifier}

  defp flight(capacity \\ %{window: 1, aisle: 1, middle: 0}, offer_ends_at \\ ~U[2099-01-01 00:00:00Z]) do
    Flight.new(%{
      id: "fl_maquina",
      airline: "AR",
      origin: "EZE",
      destination: "MAD",
      departs_at: ~U[2026-12-20 22:00:00Z],
      offer_ends_at: offer_ends_at,
      capacity: capacity
    })
  end

  # meta: lo que ra le pasa a apply/3 con cada entrada del log
  defp meta(index, time \\ 1_000), do: %{index: index, term: 1, system_time: time}

  defp created(f \\ flight()) do
    {state, :ok, _effects} = FlightMachine.apply(meta(1), {:create, f}, FlightMachine.init(%{}))
    state
  end

  test "el primer comando crea el vuelo y programa el fin de la oferta" do
    {state, :ok, effects} = FlightMachine.apply(meta(1, 500), {:create, flight()}, FlightMachine.init(%{}))

    assert state.flight.id == "fl_maquina"
    assert state.version == 1
    # La hora que queda es la del líder que agregó el comando al log
    assert state.updated_at == 500
    assert [{:timer, :offer_end, ms}] = effects
    assert ms > 0
  end

  test "crear dos veces el mismo vuelo da :already_exists y no cambia nada" do
    state = created()
    assert {^state, {:error, :already_exists}} = FlightMachine.apply(meta(2), {:create, flight()}, state)
  end

  test "un comando antes del alta da :not_found" do
    empty = FlightMachine.init(%{})
    assert {^empty, {:error, :not_found}} = FlightMachine.apply(meta(1), {:reserve, "u1", "r1"}, empty)
  end

  test "cada cambio sube la versión y guarda la hora del líder" do
    {state, {:ok, "r1"}, []} = FlightMachine.apply(meta(2, 2_000), {:reserve, "u1", "r1"}, created())

    assert state.version == 2
    assert state.updated_at == 2_000
  end

  test "un pedido repetido no cuenta como cambio" do
    {state, {:ok, "r1"}, []} = FlightMachine.apply(meta(2, 2_000), {:reserve, "u1", "r1"}, created())
    {again, {:ok, "r1"}, []} = FlightMachine.apply(meta(3, 3_000), {:reserve, "u1", "r1"}, state)

    assert again == state
  end

  test "los errores de negocio no cambian el estado" do
    state = created()

    assert {^state, {:error, :reservation_not_found}} =
             FlightMachine.apply(meta(2), {:assign_seats, "r_no", [:window]}, state)
  end

  test "si la compra agota el vuelo, avisa a todos los que tenían reserva" do
    state = created(flight(%{window: 1, aisle: 0, middle: 0}))
    {state, _, []} = FlightMachine.apply(meta(2), {:reserve, "u1", "r1"}, state)
    {state, _, []} = FlightMachine.apply(meta(3), {:reserve, "u2", "r2"}, state)

    {state, {:ok, [:window]}, effects} = FlightMachine.apply(meta(4), {:assign_seats, "r1", [:window]}, state)

    assert state.flight.status == {:closed, :sold_out}
    # El aviso es un efecto: ra lo ejecuta solo en el líder
    assert [{:mod_call, Notifier, :notify, [users, {:flight_closed, "fl_maquina", :sold_out}]}] = effects
    assert Enum.sort(users) == ["u1", "u2"]
  end

  test "el timer del fin de la oferta cierra el vuelo y avisa a los pendientes" do
    {state, _, []} = FlightMachine.apply(meta(2), {:reserve, "u1", "r1"}, created())

    {state, :ok, effects} = FlightMachine.apply(meta(3), {:timeout, :offer_end}, state)

    assert state.flight.status == {:closed, :expired}
    assert state.flight.reservations["r1"].status == :cancelled
    assert [{:mod_call, Notifier, :notify, [["u1"], {:flight_closed, "fl_maquina", :expired}]}] = effects
  end

  test "si el timer vence con el vuelo ya cerrado, no hace nada" do
    {closed, :ok, _} = FlightMachine.apply(meta(2), {:timeout, :offer_end}, created())
    assert {^closed, :ok} = FlightMachine.apply(meta(3), {:timeout, :offer_end}, closed)
  end

  test "al ser elegido líder programa el fin de la oferta (si sigue abierto)" do
    assert [{:timer, :offer_end, _}] = FlightMachine.state_enter(:leader, created())
    assert FlightMachine.state_enter(:follower, created()) == []

    {closed, :ok, _} = FlightMachine.apply(meta(2), {:timeout, :offer_end}, created())
    assert FlightMachine.state_enter(:leader, closed) == []
  end

  test "cada 64 cambios le pide a ra que guarde una foto y borre el log viejo" do
    state = %{created() | version: 63}
    {_state, _, effects} = FlightMachine.apply(meta(100), {:reserve, "u1", "r1"}, state)

    assert [{:release_cursor, 100, %{version: 64}}] = effects
  end

  describe "query_sales/1 (para el laboratorio)" do
    test "sin vuelo, nil" do
      assert FlightMachine.query_sales(FlightMachine.init(%{})) == nil
    end

    test "vendidos = capacidad - disponibles, y el estado como texto" do
      state = created(flight(%{window: 2, aisle: 1, middle: 0}))
      {state, {:ok, "r1"}, _} = FlightMachine.apply(meta(2), {:reserve, "u1", "r1"}, state)
      {state, {:ok, [:window]}, _} = FlightMachine.apply(meta(3), {:assign_seats, "r1", [:window]}, state)

      assert FlightMachine.query_sales(state) == %{sold: 1, capacity: 3, status: "open"}
    end

    test "agotado y vencido" do
      state = created()
      assert %{status: "sold_out"} = FlightMachine.query_sales(put_in(state.flight.status, {:closed, :sold_out}))
      assert %{status: "expired"} = FlightMachine.query_sales(put_in(state.flight.status, {:closed, :expired}))
    end
  end
end

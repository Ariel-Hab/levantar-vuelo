defmodule LevantarVuelo.FlightsTest do
  # Los vuelos de punta a punta en un solo nodo: cada vuelo es un grupo Raft de
  # un miembro (factor 1 en test, ver config/config.exs). Lo que pasa con varios
  # nodos está en cluster_test.exs.
  use ExUnit.Case, async: false

  alias LevantarVuelo.{Flights, Lab, Notifier}

  defp vuelo_attrs(id, overrides \\ %{}) do
    Map.merge(
      %{
        id: id,
        airline: "Aerolineas Test",
        origin: "EZE",
        destination: "MAD",
        departs_at: ~U[2026-12-20 22:00:00Z],
        offer_ends_at: ~U[2099-01-01 00:00:00Z],
        capacity: %{window: 1, aisle: 1, middle: 0}
      },
      overrides
    )
  end

  # Un id único por test: los vuelos de un test no chocan con los de otro
  setup context do
    id = "fl_#{context.test |> to_string() |> :erlang.phash2()}"
    :ok = Flights.create(vuelo_attrs(id))
    {:ok, flight_id: id}
  end

  test "get devuelve el estado del vuelo", %{flight_id: id} do
    {:ok, flight} = Flights.get(id)
    assert flight.id == id
    assert flight.status == :open
    assert flight.available == %{window: 1, aisle: 1, middle: 0}
  end

  test "crear un vuelo que ya existe da :already_exists", %{flight_id: id} do
    assert Flights.create(vuelo_attrs(id)) == {:error, :already_exists}
  end

  test "las operaciones sobre un vuelo que no existe devuelven :not_found" do
    assert {:error, :not_found} = Flights.get("no-existe")
    assert {:error, :not_found} = Flights.reserve("no-existe", "u1", "r1")
    assert {:error, :not_found} = Flights.assign_seats("no-existe", "r1", [:window])
  end

  # El nombre de cada grupo Raft es un átomo, y Erlang no los borra nunca
  test "buscar un vuelo que no existe no crea un átomo" do
    Flights.get("vuelo_inventado_xyz")
    assert_raise ArgumentError, fn -> String.to_existing_atom("vuelo:vuelo_inventado_xyz") end
  end

  test "reserve agrega una reserva pendiente", %{flight_id: id} do
    {:ok, "r1"} = Flights.reserve(id, "usuario_1", "r1")
    {:ok, flight} = Flights.get(id)
    assert flight.reservations["r1"].status == :pending
  end

  test "assign_seats confirma la reserva y descuenta stock", %{flight_id: id} do
    Flights.reserve(id, "u1", "r1")
    {:ok, assigned} = Flights.assign_seats(id, "r1", [:window])

    assert :window in assigned

    {:ok, flight} = Flights.get(id)
    assert flight.reservations["r1"].status == :confirmed
    assert flight.available.window == 0
  end

  test "assign_seats devuelve error si no hay disponibilidad", %{flight_id: id} do
    Flights.reserve(id, "u1", "r1")
    Flights.reserve(id, "u2", "r2")

    Flights.assign_seats(id, "r1", [:window])

    assert {:error, :unavailable, disponibilidad} = Flights.assign_seats(id, "r2", [:window])
    assert disponibilidad.window == 0
  end

  test "escenario A/B/C completo", %{flight_id: id} do
    Notifier.subscribe("A")
    Flights.reserve(id, "A", "rA")
    Flights.reserve(id, "B", "rB")

    {:ok, _} = Flights.assign_seats(id, "rB", [:window])

    Flights.reserve(id, "C", "rC")

    assert {:error, :unavailable, _} = Flights.assign_seats(id, "rA", [:window])

    {:ok, assigned} = Flights.assign_seats(id, "rC", [:any])
    assert :aisle in assigned

    {:ok, flight} = Flights.get(id)
    assert {:closed, :sold_out} = flight.status
    assert flight.reservations["rA"].status == :cancelled

    # A tenía una reserva: se entera de que el vuelo se agotó
    assert_receive {:notification, {:flight_closed, ^id, :sold_out}}
  end

  test "el vuelo se cierra cuando vence el tiempo de oferta" do
    Notifier.subscribe("u1")
    ends = DateTime.add(DateTime.utc_now(), 300, :millisecond)
    :ok = Flights.create(vuelo_attrs("fl_expira", %{offer_ends_at: ends}))

    Flights.reserve("fl_expira", "u1", "r1")

    assert_receive {:notification, {:flight_closed, "fl_expira", :expired}}, 2_000
    {:ok, flight} = Flights.get("fl_expira")
    assert {:closed, :expired} = flight.status
    assert flight.reservations["r1"].status == :cancelled
  end

  test "si se cae el proceso del vuelo, se recupera de su log", %{flight_id: id} do
    {:ok, "r1"} = Flights.reserve(id, "u1", "r1")
    {:ok, _} = Flights.assign_seats(id, "r1", [:window])

    name = Flights.cluster_name(id)
    pid = Process.whereis(name)
    Process.exit(pid, :kill)

    # Lo reinicia el supervisor de ra y relee su log del disco
    wait_until(fn -> (new = Process.whereis(name)) && new != pid end)

    {:ok, flight} = eventually_get(id)
    assert flight.reservations["r1"].status == :confirmed
    assert flight.available.window == 0
  end

  test "location dice quién es el líder y cómo está cada miembro", %{flight_id: id} do
    {:ok, "r1"} = Flights.reserve(id, "u1", "r1")

    {:ok, info} = Flights.location(id)
    assert info.leader == node()
    assert [%{node: n, membership: :voter, site: :principal, match_index: mi}] = info.members
    assert n == node()
    assert mi == info.commit_index

    local = Flights.local_status(id)
    assert local.raft_state == :leader
    assert local.version == 2
    assert is_integer(local.age_ms)
  end

  test "borrar un vuelo saca su grupo Raft con sus datos, y se puede volver a crear", %{flight_id: id} do
    Lab.Events.subscribe()
    {:ok, "r1"} = Flights.reserve(id, "u1", "r1")
    name = Flights.cluster_name(id)
    {:ok, uid} = uid_of(name)
    data_dir = to_string(:ra_env.server_data_dir(Flights.system(), uid))
    assert File.dir?(data_dir)

    # Con líder (el único miembro): la baja ordenada, un comando del log
    assert Flights.delete(id) == {:ok, :orderly}
    assert_receive {:lab_event, %{type: :flight_deleted, data: %{flight: ^id, mode: :orderly}}}

    assert {:error, :not_found} = Flights.get(id)
    refute id in Flights.local_flight_ids()
    refute File.dir?(data_dir)
    assert Flights.delete(id) == {:error, :not_found}

    # El id queda libre: un vuelo nuevo empieza de cero
    :ok = Flights.create(vuelo_attrs(id))
    {:ok, flight} = Flights.get(id)
    assert flight.reservations == %{}
  end

  test "un vuelo que nunca existió no se borra ni crea un átomo" do
    assert Flights.delete("vuelo_borrado_inventado") == {:error, :not_found}
    assert_raise ArgumentError, fn -> String.to_existing_atom("vuelo:vuelo_borrado_inventado") end
  end

  defp uid_of(name) do
    case :ra_directory.uid_of(Flights.system(), name) do
      :undefined -> :error
      uid -> {:ok, uid}
    end
  end

  defp eventually_get(id, tries \\ 50) do
    case Flights.get(id) do
      {:ok, _} = ok -> ok
      _ when tries > 0 -> Process.sleep(50); eventually_get(id, tries - 1)
      other -> other
    end
  end

  defp wait_until(fun, tries \\ 100) do
    cond do
      fun.() -> :ok
      tries > 0 -> Process.sleep(20); wait_until(fun, tries - 1)
      true -> flunk("no se cumplió a tiempo")
    end
  end
end

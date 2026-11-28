defmodule LevantarVuelo.CapacidadTest do
  # La capacidad simulada de un nodo (ver Capacidad): primero las cuentas de la
  # cola, con tiempos inventados (en microsegundos); después, de punta a punta
  # en un nodo, con la capacidad prendida. async: false porque la capacidad es
  # una sola por nodo.
  use ExUnit.Case, async: false
  import Plug.Test

  alias LevantarVuelo.{Capacidad, Flights, Router}
  alias LevantarVuelo.Lab.Snapshot

  @ms 1_000
  @s 1_000_000

  describe "la cola" do
    test "con el nodo libre, el pedido no espera: solo su tiempo de servicio" do
      q = Capacidad.new(0)
      assert {{:ok, wait}, q} = Capacidad.admit(q, 0, 25 * @ms, 500 * @ms)
      assert wait == 25 * @ms
      assert q.free_at == 25 * @ms
    end

    test "uno que llega con el nodo ocupado espera su turno: lo que falta más su servicio" do
      q = Capacidad.new(0)
      {{:ok, _}, q} = Capacidad.admit(q, 0, 25 * @ms, 500 * @ms)
      {{:ok, _}, q} = Capacidad.admit(q, 0, 25 * @ms, 500 * @ms)

      # El tercero llega a los 10 ms: el nodo se libera a los 50 ms
      assert {{:ok, wait}, q} = Capacidad.admit(q, 10 * @ms, 25 * @ms, 500 * @ms)
      assert wait == 40 * @ms + 25 * @ms
      assert q.free_at == 75 * @ms
    end

    test "si tendría que esperar más que el máximo, se rechaza y no ocupa al nodo" do
      q = Capacidad.new(0)
      # Con 1 pedido/s, cada uno ocupa 1 s: el segundo tendría que esperar 1 s > 500 ms
      {{:ok, _}, q} = Capacidad.admit(q, 0, @s, 500 * @ms)
      assert {:saturated, q2} = Capacidad.admit(q, 0, @s, 500 * @ms)
      assert q2.free_at == q.free_at

      # Pasado el turno del primero, el nodo vuelve a estar libre
      assert {{:ok, wait}, _} = Capacidad.admit(q2, 2 * @s, @s, 500 * @ms)
      assert wait == @s
    end

    test "la utilización es la parte de la ventana que estuvo ocupado" do
      q = Capacidad.new(0)
      {{:ok, _}, q} = Capacidad.admit(q, 0, 25 * @ms, 500 * @ms)
      # 25 ms ocupado en una ventana de 100 ms
      assert Capacidad.utilization(q, 100 * @ms, 100 * @ms) == 25

      # Lo agendado para después de ahora todavía no cuenta: a los 10 ms lleva
      # 10 de 10 ms ocupado
      assert Capacidad.utilization(q, 10 * @ms, 100 * @ms) == 100
    end

    test "pedidos seguidos quedan en un solo rato ocupado, y lo viejo se olvida" do
      q =
        Enum.reduce(1..4, Capacidad.new(0), fn _, q ->
          {{:ok, _}, q} = Capacidad.admit(q, 0, 25 * @ms, 500 * @ms)
          q
        end)

      assert :queue.to_list(q.busy) == [{0, 100 * @ms}]
      assert Capacidad.utilization(q, 200 * @ms, 200 * @ms) == 50

      # 10 s después ya no queda nada en la ventana
      q = Capacidad.prune(q, 11 * @s, 10 * @s)
      assert :queue.is_empty(q.busy) and :queue.is_empty(q.log)
      assert Capacidad.utilization(q, 11 * @s, 10 * @s) == 0
    end

    test "cuenta los atendidos, los rechazados y la espera actual" do
      q = Capacidad.new(0)
      {{:ok, _}, q} = Capacidad.admit(q, 0, @s, 500 * @ms)
      {:saturated, q} = Capacidad.admit(q, 0, @s, 500 * @ms)
      {:saturated, q} = Capacidad.admit(q, 100 * @ms, @s, 500 * @ms)

      assert %{served: 1, rejected: 2, queue_ms: 800, utilization: 100} =
               Capacidad.stats(q, 200 * @ms, 10 * @s)
    end
  end

  describe "en un nodo" do
    defp vuelo(id) do
      %{
        id: id,
        airline: "AR",
        origin: "EZE",
        destination: "MAD",
        departs_at: ~U[2026-12-20 22:00:00Z],
        offer_ends_at: ~U[2099-01-01 00:00:00Z],
        capacity: %{window: 5, aisle: 5, middle: 0}
      }
    end

    setup do
      on_exit(fn -> Capacidad.set(0) end)
    end

    test "por defecto está apagada: no cobra nada" do
      Capacidad.set(0)
      assert Capacidad.per_s() == 0
      assert %{per_s: 0, utilization: nil} = Capacidad.status()
      assert %{capacity: %{per_s: 0}} = Snapshot.node_snapshot()
    end

    test "con 1 pedido/s, el segundo pedido simultáneo se rechaza con 503 saturated" do
      :ok = Flights.create(vuelo("fl_cap_1"))
      :ok = Capacidad.set(1)

      # El primero ocupa al nodo 1 s; el segundo tendría que esperar 1 s (más que 500 ms)
      first = Task.async(fn -> Flights.reserve("fl_cap_1", "u1", "r1") end)
      Process.sleep(100)
      conn = conn(:get, "/flights/fl_cap_1") |> Router.call(Router.init([]))

      assert conn.status == 503
      assert %{"reason" => "saturated"} = Jason.decode!(conn.resp_body)
      assert Plug.Conn.get_resp_header(conn, "retry-after") == ["1"]
      assert {:ok, "r1"} = Task.await(first)

      assert %{per_s: 1, served: 1, rejected: 1, utilization: u} = Capacidad.status()
      assert u > 0
    end

    test "el alta de un vuelo no se cobra" do
      :ok = Capacidad.set(1)
      assert :ok = Flights.create(vuelo("fl_cap_alta"))
      assert %{served: 0, rejected: 0} = Capacidad.status()
    end

    test "POST /debug/capacity la cambia en los nodos conectados; un valor inválido da 400" do
      conn = conn(:post, "/debug/capacity", %{per_s: 40}) |> Router.call(Router.init([]))
      assert conn.status == 200
      assert %{"per_s" => 40, "nodes" => [%{"ok" => true}]} = Jason.decode!(conn.resp_body)
      assert Capacidad.per_s() == 40

      for bad <- [-1, "mucho", 20_000] do
        conn = conn(:post, "/debug/capacity", %{per_s: bad}) |> Router.call(Router.init([]))
        assert conn.status == 400
      end
    end
  end
end

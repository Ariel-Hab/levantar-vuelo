defmodule LevantarVuelo.LabTest do
  # El laboratorio en un nodo: eventos, estado del nodo y endpoints /debug.
  # Lo que se ve desde varios nodos está en cluster_test.exs.
  use ExUnit.Case, async: false
  import Plug.Test

  alias LevantarVuelo.{Clock, Flights, Router}
  alias LevantarVuelo.Lab.{Events, SSE}

  @opts Router.init([])

  defp vuelo(id) do
    %{
      id: id,
      airline: "AR",
      origin: "EZE",
      destination: "MAD",
      departs_at: ~U[2026-12-20 22:00:00Z],
      offer_ends_at: ~U[2099-01-01 00:00:00Z],
      capacity: %{window: 1, aisle: 1, middle: 0}
    }
  end

  setup do
    on_exit(fn -> Clock.set_skew_ms(0) end)
  end

  describe "eventos" do
    test "un oyente recibe los eventos con nodo, hora del nodo y un contador" do
      Events.subscribe()
      Events.emit(:prueba, %{a: 1})

      assert_receive {:lab_event, %{type: :prueba, node: node, site: :principal, data: %{a: 1}} = e}
      assert node == node()
      assert is_integer(e.at) and is_integer(e.seq)
    end

    test "la hora del evento es la del reloj del nodo, con su desfase" do
      Events.subscribe()
      Clock.set_skew_ms(-300_000)
      Events.emit(:prueba)

      assert_receive {:lab_event, %{type: :prueba, at: at}}
      assert at < System.os_time(:millisecond) - 250_000
    end

    test "reservar emite un evento con el miembro que lo atendió y el líder" do
      :ok = Flights.create(vuelo("fl_lab_cmd"))
      Events.subscribe()

      {:ok, "r1"} = Flights.reserve("fl_lab_cmd", "u1", "r1")

      assert_receive {:lab_event, %{type: :command, data: data}}
      assert data.flight == "fl_lab_cmd"
      assert data.op == :reserve
      assert data.result == :ok
      assert data.member == node()
      assert data.leader == node()
    end

    test "un miembro que vuelve a ser líder lo cuenta" do
      :ok = Flights.create(vuelo("fl_lab_rol"))
      Events.subscribe()

      # Lo reinicia el supervisor de ra; al recuperar su log vuelve a ser líder
      Process.exit(Process.whereis(Flights.cluster_name("fl_lab_rol")), :kill)

      assert_receive {:lab_event, %{type: :raft_state, data: %{flight: "fl_lab_rol", state: :leader}}}, 5_000
    end

    test "cada pedido HTTP emite un evento con su ruta, código y duración" do
      Events.subscribe()
      conn(:get, "/flights/no-existe") |> Router.call(@opts)

      assert_receive {:lab_event, %{type: :http, data: data}}
      assert data.path == "/flights/no-existe"
      assert data.status == 404
      assert data.flight == "no-existe"
      assert is_integer(data.ms)
    end

    test "en el alta de un vuelo, el evento http lleva el id que vino en el body" do
      Events.subscribe()
      conn(:post, "/flights", %{vuelo("fl_lab_http") | departs_at: "2026-12-20T22:00:00Z", offer_ends_at: "2099-01-01T00:00:00Z"})
      |> Router.call(@opts)

      assert_receive {:lab_event, %{type: :http, data: %{path: "/flights", status: 201, flight: "fl_lab_http"}}}
    end

    test "SSE.encode arma un evento con id, tipo y el resto en JSON" do
      text = SSE.encode(%{type: :command, seq: 7, node: :n@h, site: :principal, at: 1, data: %{op: :reserve}})

      assert ["id: 7", "event: command", "data: " <> json] =
               text |> String.trim_trailing() |> String.split("\n")

      assert String.ends_with?(text, "\n\n")
      assert %{"node" => "n@h", "data" => %{"op" => "reserve"}} = Jason.decode!(json)
    end
  end

  describe "GET /debug/cluster" do
    test "muestra cada nodo con su reloj y sus miembros de grupos Raft" do
      :ok = Flights.create(vuelo("fl_lab_snap"))

      conn = conn(:get, "/debug/cluster") |> Router.call(@opts)
      assert conn.status == 200

      %{"observed_by" => observer, "nodes" => [this]} = Jason.decode!(conn.resp_body)
      assert observer == to_string(node())
      assert this["reachable"] == true
      assert this["site"] == "principal"
      assert %{"now_ms" => _, "skew_ms" => 0, "os_ms" => _} = this["clock"]

      flight = Enum.find(this["flights"], &(&1["id"] == "fl_lab_snap"))
      assert flight["raft_state"] == "leader"
      assert flight["leader"] == to_string(node())
      assert flight["membership"] == "voter"

      # Solo en el líder: asientos y la lista de miembros con su tipo
      assert %{"sold" => 0, "capacity" => capacity, "status" => "open"} = flight["sales"]
      assert capacity > 0
      assert [%{"node" => member, "membership" => "voter"}] = flight["members"]
      assert member == to_string(node())
    end
  end

  describe "POST /debug/clock" do
    test "desfasa el reloj del nodo" do
      conn = conn(:post, "/debug/clock", %{skew_ms: 120_000}) |> Router.call(@opts)

      assert conn.status == 200
      assert Clock.skew_ms() == 120_000
    end

    test "un nodo que no está conectado da 400 y no crea un átomo" do
      conn =
        conn(:post, "/debug/clock", %{skew_ms: 1, node: "nodo_inventado_xyz@h"})
        |> Router.call(@opts)

      assert conn.status == 400
      assert_raise ArgumentError, fn -> String.to_existing_atom("nodo_inventado_xyz@h") end
    end

    test "sin skew_ms entero da 400" do
      conn = conn(:post, "/debug/clock", %{skew_ms: "mucho"}) |> Router.call(@opts)
      assert conn.status == 400
    end
  end

  test "con el laboratorio apagado, /debug da 404" do
    Application.put_env(:levantar_vuelo, :lab_enabled, false)
    on_exit(fn -> Application.put_env(:levantar_vuelo, :lab_enabled, true) end)

    conn = conn(:get, "/debug/cluster") |> Router.call(@opts)
    assert conn.status == 404
  end
end

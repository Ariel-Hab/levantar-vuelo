defmodule LevantarVuelo.RouterTest do
  use ExUnit.Case, async: false
  import Plug.Test

  alias LevantarVuelo.Router

  @opts Router.init([])

  @vuelo %{
    id: "fl_router_post",
    airline: "Aerolineas Test",
    origin: "EZE",
    destination: "MAD",
    departs_at: "2026-12-20T22:00:00Z",
    offer_ends_at: "2099-01-01T00:00:00Z",
    capacity: %{window: 2, aisle: 2, middle: 1}
  }

  test "POST /flights crea el grupo Raft del vuelo y repetirlo da 409" do
    conn = conn(:post, "/flights", @vuelo) |> Router.call(@opts)
    assert conn.status == 201

    assert Process.whereis(:"vuelo:fl_router_post")

    conn = conn(:post, "/flights", @vuelo) |> Router.call(@opts)
    assert conn.status == 409
  end

  test "DELETE /flights/:id borra el vuelo; repetirlo da 404" do
    vuelo = %{@vuelo | id: "fl_router_delete"}
    assert (conn(:post, "/flights", vuelo) |> Router.call(@opts)).status == 201

    conn = conn(:delete, "/flights/fl_router_delete") |> Router.call(@opts)
    assert conn.status == 200
    assert Jason.decode!(conn.resp_body) == %{"flight_id" => "fl_router_delete", "mode" => "orderly"}

    assert (conn(:get, "/flights/fl_router_delete") |> Router.call(@opts)).status == 404
    assert (conn(:delete, "/flights/fl_router_delete") |> Router.call(@opts)).status == 404
  end

  # Antes un body incompleto rompía un pattern match y la respuesta era 500
  describe "chequeos para Kubernetes" do
    setup do
      previous = Application.get_env(:levantar_vuelo, :cluster_topologies)
      :persistent_term.erase({LevantarVuelo.Health, :joined})
      :persistent_term.erase({LevantarVuelo.Health, :gate})

      on_exit(fn ->
        Application.put_env(:levantar_vuelo, :cluster_topologies, previous)
        :persistent_term.erase({LevantarVuelo.Health, :gate})
      end)
    end

    test "GET /health contesta 200" do
      conn = conn(:get, "/health") |> Router.call(@opts)
      assert conn.status == 200
    end

    test "GET /ready sin cluster configurado contesta 200" do
      conn = conn(:get, "/ready") |> Router.call(@opts)
      assert conn.status == 200
    end

    # Los tests corren en un solo nodo: nunca ve a otro
    test "GET /ready con cluster configurado contesta 503 hasta que se une" do
      Application.put_env(:levantar_vuelo, :cluster_topologies, dns: [])

      conn = conn(:get, "/ready") |> Router.call(@opts)
      assert conn.status == 503
      assert Jason.decode!(conn.resp_body)["reason"] =~ "no se unió"
    end

    # El pestillo (Health.decide/3): lo que contestaron los nodos y cuánto esperó
    test "el pestillo se abre cuando no quedan reparaciones, o al llegar al tope" do
      alias LevantarVuelo.Health

      assert Health.decide({:ok, []}, 0) == {:open, :repaired}
      assert Health.decide({:ok, ["v1", "v2"]}, 10_000) == {:waiting, {:repairs, 2}}
      # Si un nodo no contesta, no se sabe: espera, aunque los demás no tengan nada
      assert Health.decide({:no_answer, [:otro@host], []}, 10_000) == {:waiting, {:no_answer, [:otro@host], 0}}
      # Pasado el tope se abre igual (lo deja en el log y avisa al lab)
      assert Health.decide({:ok, ["v1"]}, 180_000) == {:open, :timeout}
      assert Health.decide({:ok, ["v1"]}, 5_000, 5_000) == {:open, :timeout}

      assert Health.reason_text({:repairs, 7}) == "espera que se reparen 7 vuelos (les falta una copia)"
    end

    test "un solo nodo sin cluster: nadie espera, y el pestillo no figura en el estado del lab" do
      assert LevantarVuelo.Health.check() == :ok
      assert LevantarVuelo.Health.gate() == nil
    end
  end

  test "un body inválido devuelve 400 con un mensaje" do
    conn = conn(:post, "/flights", Map.delete(@vuelo, :airline)) |> Router.call(@opts)
    assert conn.status == 400
    assert Jason.decode!(conn.resp_body)["error"] =~ "airline"

    conn = conn(:post, "/alerts", %{id: "a1"}) |> Router.call(@opts)
    assert conn.status == 400

    conn = conn(:post, "/flights/fl_x/reservations", %{user_id: "u1"}) |> Router.call(@opts)
    assert conn.status == 400
  end

  # Antes se hacía String.to_atom con lo que mandara el cliente
  test "un asiento desconocido devuelve 400 y no crea un átomo" do
    conn =
      conn(:post, "/flights/fl_x/reservations/r1/seats", %{seats: ["asiento_inventado_xyz"]})
      |> Router.call(@opts)

    assert conn.status == 400
    assert_raise ArgumentError, fn -> String.to_existing_atom("asiento_inventado_xyz") end
  end

  test "POST /flights avisa a los usuarios con una alerta que coincide (F3)" do
    LevantarVuelo.AlertIndex.add(
      LevantarVuelo.Alert.new(%{id: "a_router", user_id: "u_router", origin: "EZE",
                                destination: "MAD", date: nil, month: nil})
    )

    LevantarVuelo.Notifier.subscribe("u_router")
    conn = conn(:post, "/flights", %{@vuelo | id: "fl_router_alerta"}) |> Router.call(@opts)

    assert Jason.decode!(conn.resp_body)["notified_users"] >= 1
    assert_receive {:notification, {:flight_published, "fl_router_alerta"}}
  end

  test "GET /flights/:id/location dice quién es el líder y cómo están los miembros" do
    conn(:post, "/flights", %{@vuelo | id: "fl_router_location"}) |> Router.call(@opts)

    conn = conn(:get, "/flights/fl_router_location/location") |> Router.call(@opts)
    assert conn.status == 200

    body = Jason.decode!(conn.resp_body)
    assert body["leader"] == to_string(node())
    # Fuera de Docker el nombre del nodo no tiene IP: no hay contenedor
    assert body["leader_container"] == nil
    assert [%{"membership" => "voter", "site" => "principal"}] = body["members"]
    assert body["this_node"]["raft_state"] == "leader"
  end

  test "GET /flights/:id/location de un vuelo que no existe devuelve 404" do
    conn = conn(:get, "/flights/no-existe/location") |> Router.call(@opts)
    assert conn.status == 404
  end

  # Antes de usar el wrapper estos pedidos daban 500: el exit de
  # GenServer.call tiraba abajo al proceso de la request.
  test "GET de un vuelo que no existe devuelve 404" do
    conn = conn(:get, "/flights/no-existe") |> Router.call(@opts)
    assert conn.status == 404
  end

  test "reservar en un vuelo que no existe devuelve 404" do
    conn =
      conn(:post, "/flights/no-existe/reservations", %{reservation_id: "r1", user_id: "u1"})
      |> Router.call(@opts)

    assert conn.status == 404
  end

  test "elegir asientos en un vuelo que no existe devuelve 404 (no 422)" do
    conn =
      conn(:post, "/flights/no-existe/reservations/r1/seats", %{seats: ["window"]})
      |> Router.call(@opts)

    assert conn.status == 404
  end
end

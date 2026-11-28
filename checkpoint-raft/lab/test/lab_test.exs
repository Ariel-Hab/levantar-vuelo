defmodule Lab.LabTest do
  use ExUnit.Case, async: false
  import Plug.Test

  alias Lab.{Chaos, EventHub, Load, SSEParser, Upstream}

  describe "SSEParser" do
    test "arma los eventos completos y deja el resto para el próximo pedazo" do
      {events, rest} = SSEParser.parse(": conectado a n@h\n\nid: 1\nevent: command\ndata: {\"a\":1}\n\nid: 2\nevent: ht")

      assert [%{event: "command", data: ~s({"a":1}), id: "1"}] = events
      assert rest == "id: 2\nevent: ht"

      {events, ""} = SSEParser.parse(rest <> "tp\ndata: {}\n\n")
      assert [%{event: "http", data: "{}"}] = events
    end

    test "los comentarios (ping) no son eventos" do
      assert {[], ""} = SSEParser.parse(": ping\n\n")
    end

    test "un evento del cluster queda marcado con su origen y tipo" do
      event = Upstream.to_event(%{event: "raft_state", data: ~s({"node":"n@h","data":{"state":"leader"}})})
      assert %{"source" => "cluster", "type" => "raft_state", "node" => "n@h"} = event
    end
  end

  describe "EventHub" do
    test "un dashboard que se conecta recibe los eventos recientes y después los nuevos" do
      EventHub.emit(:prueba_hub, %{n: 1})
      recent = EventHub.subscribe()
      # Los del cluster tienen claves de texto: &1[:type], no &1.type
      assert Enum.any?(recent, &(&1[:type] == :prueba_hub))

      EventHub.emit(:prueba_hub, %{n: 2})
      assert_receive {:hub_event, %{type: :prueba_hub, data: %{n: 2}, source: "lab"}}

      EventHub.broadcast_state(%{x: 1})
      assert_receive {:hub_state, %{x: 1}}
    end

    test "cada evento y cada estado llevan la hora y el orden del lab" do
      EventHub.subscribe()
      EventHub.emit(:prueba_seq, %{})
      EventHub.publish(%{"source" => "cluster", "type" => "x"})
      EventHub.broadcast_state(%{y: 1})

      assert_receive {:hub_event, %{type: :prueba_seq, lab_at: t1, lab_seq: s1}}
      assert_receive {:hub_event, %{"type" => "x", lab_at: t2, lab_seq: s2}}
      assert_receive {:hub_state, %{y: 1, lab_at: _, lab_seq: s3}}
      assert s1 < s2 and s2 < s3
      assert t1 <= t2
    end
  end

  describe "generador de carga" do
    test "elige la operación según los porcentajes" do
      mix = %{"reserve" => 50, "assign" => 30, "get" => 20}
      # En orden alfabético: assign [0, 30), get [30, 50), reserve [50, 100)
      assert Load.pick_op(mix, 0.0) == "assign"
      assert Load.pick_op(mix, 0.29) == "assign"
      assert Load.pick_op(mix, 0.30) == "get"
      assert Load.pick_op(mix, 0.99) == "reserve"
      assert Load.pick_op(%{"get" => 100, "reserve" => 0}, 0.5) == "get"
    end

    test "con hot, esa proporción de pedidos va al primer vuelo" do
      assert Load.pick_flight(["A", "B", "C"], 0.8, 0.79) == "A"
      assert Load.pick_flight(["A"], 0.0, 0.5) == "A"
    end

    test "clasifica cada respuesta para las estadísticas" do
      assert %{category: "ok"} = Load.categorize({:ok, %Req.Response{status: 201, body: %{}}})
      assert %{category: "503:timeout"} = Load.categorize({:ok, %Req.Response{status: 503, body: %{"reason" => "timeout"}}})
      assert %{category: "negocio:409"} = Load.categorize({:ok, %Req.Response{status: 409, body: %{}}})
      assert %{category: "error:econnrefused"} = Load.categorize({:error, %Req.TransportError{reason: :econnrefused}})
    end

    test "las estadísticas de cada segundo separan por vuelo" do
      r = fn flight, category, ms -> %{op: "reserve", flight: flight, category: category, ms: ms} end

      state = %{
        run: "LAB-1",
        started_at: System.os_time(:millisecond),
        config: %{"rate" => 10},
        inflight: %{},
        window: %{
          skipped: 0,
          results: [
            r.("A", "ok", 10),
            r.("A", "negocio:409", 12),
            r.("A", "503:sin_quorum", 5),
            # Rechazado por la capacidad simulada: cuenta como no disponible, y aparte
            r.("A", "503:saturated", 7),
            r.("A", "error:timeout", 5_000),
            r.("B", "ok", 20),
            r.("B", "http:500", 30),
            # Una tarea que se cayó no sabe de qué vuelo era
            %{op: "?", category: "crash", ms: nil}
          ]
        }
      }

      %{by_flight: by} = Load.stats(state)
      assert by["A"] == %{rps: 5, ok: 1, rejected: 1, unavailable: 2, saturated: 1, no_answer: 1, error: 0, p99_ms: 5_000}
      assert by["B"] == %{rps: 2, ok: 1, rejected: 0, unavailable: 0, saturated: 0, no_answer: 0, error: 1, p99_ms: 30}
      assert map_size(by) == 2
    end

    test "percentiles sobre latencias ordenadas" do
      sorted = Enum.to_list(1..100)
      assert Load.percentile(sorted, 0.5) == 51
      assert Load.percentile(sorted, 0.99) == 100
      assert Load.percentile([], 0.5) == nil
    end

    test "uno de cada 50 pedidos cierra su conexión, para que los pods nuevos también reciban" do
      client = Req.new(base_url: "http://principal.test")
      closing = for n <- 0..99, Req.Request.get_header(Load.rotate(client, n), "connection") == ["close"], do: n
      assert closing == [49, 99]
    end

    test "valida la configuración" do
      assert {:ok, _} = Load.validate(Load.defaults())
      assert {:error, msg} = Load.validate(%{Load.defaults() | "rate" => 0})
      assert msg =~ "rate"
      assert {:error, _} = Load.validate(%{Load.defaults() | "mix" => %{"comprar_todo" => 100}})
      assert {:error, _} = Load.validate(%{Load.defaults() | "target" => "marte"})
      # Por defecto borra los vuelos de cargas anteriores; se puede pedir que los deje
      assert Load.defaults()["delete_old"] == true
      assert {:ok, _} = Load.validate(%{Load.defaults() | "delete_old" => false})
      assert {:error, msg} = Load.validate(%{Load.defaults() | "delete_old" => "sí"})
      assert msg =~ "delete_old"
    end

    test "los vuelos de cargas anteriores: los LAB- que no son de la corrida actual, sin repetir" do
      snapshot = %{"nodes" => [
        %{"node" => "levantar@a", "flights" => [%{"id" => "LAB-78045-2"}, %{"id" => "LAB-91000-1"}, %{"id" => "fl_a_mano"}]},
        %{"node" => "levantar@b", "flights" => [%{"id" => "LAB-78045-2"}, %{"id" => "LAB-91000-10"}]},
        # Un nodo que no contestó no trae vuelos
        %{"node" => "levantar@c", "reachable" => false}
      ]}

      assert Enum.sort(Load.old_flights(snapshot, "LAB-91000")) == ["LAB-78045-2"]
      # LAB-9100 no es prefijo de LAB-91000-1: se compara con el guion
      assert Enum.sort(Load.old_flights(snapshot, "LAB-9100")) == ["LAB-78045-2", "LAB-91000-1", "LAB-91000-10"]
      # Sin corrida (el lab recién arrancado), todos los del lab; nunca los que no son LAB-
      assert Enum.sort(Load.old_flights(snapshot, nil)) == ["LAB-78045-2", "LAB-91000-1", "LAB-91000-10"]
    end
  end

  describe "fallas" do
    setup do
      Lab.FakeShell.start()
      on_exit(fn -> Application.delete_env(:lab, :infra) end)
    end

    test "en compose no se ofrecen las fallas de máquinas" do
      Application.put_env(:lab, :infra, "compose")
      ids = Enum.map(Chaos.catalog(), & &1.id)

      assert "kill_leader" in ids and "disaster" in ids
      # Borrar los vuelos viejos anda en los dos entornos (es un pedido a la app)
      assert "delete_old_flights" in ids
      refute "stop_machine" in ids
      refute "drain_machine" in ids or "uncordon_machine" in ids
      refute "autoscale_on" in ids or "autoscale_off" in ids

      # Pedirla igual da un error que dice por qué
      assert {:error, msg} = Chaos.run("autoscale_on", %{})
      assert msg =~ "solo se puede en kind"
    end

    # El desastre no: apaga el autoescalado él solo (ver Lab.Chaos)
    test "con el autoescalado prendido, scale y failback fallan sin tocar el Deployment" do
      Application.put_env(:lab, :infra, "kind")
      Lab.FakeShell.respond(fn
        "kubectl", [_, _, "get", "hpa" | _] -> {:ok, Jason.encode!(%{"spec" => %{"minReplicas" => 3, "maxReplicas" => 6}, "status" => %{}})}
        _, _ -> nil
      end)

      ids = Enum.map(Chaos.catalog(), & &1.id)
      assert "autoscale_on" in ids and "autoscale_off" in ids

      for {id, params} <- [{"scale", %{"replicas" => 5}}, {"failback", %{}}] do
        assert {:error, msg} = Chaos.run(id, params)
        assert msg =~ "apagá el autoescalado"
      end

      refute Enum.any?(Lab.FakeShell.calls(), &match?({"kubectl", [_, _, "scale" | _]}, &1))

      # Apagado (sin HPA), escalar anda
      Lab.FakeShell.start()
      assert {:ok, _} = Chaos.run("scale", %{"replicas" => 4})
      assert {"kubectl", [_, _, "scale", "deployment/levantar-vuelo", "--replicas=4"]} = List.last(Lab.FakeShell.calls())
    end

    test "en kind se puede vaciar una máquina, pero solo una que existe" do
      Application.put_env(:lab, :infra, "kind")
      Lab.FakeShell.respond(fn
        "kubectl", [_, _, "get", "nodes", "-o", "json"] ->
          {:ok, Jason.encode!(%{"items" => [%{"metadata" => %{"name" => "w1", "labels" => %{"sitio" => "principal"}}}]})}
        "kubectl", [_, _, "get", "pods", "-o", "json"] -> {:ok, ~s({"items": []})}
        _, _ -> nil
      end)

      ids = Enum.map(Chaos.catalog(), & &1.id)
      assert "drain_machine" in ids and "uncordon_machine" in ids

      assert {:error, msg} = Chaos.run("drain_machine", %{"machine" => "w9; rm -rf /"})
      assert msg =~ "no hay una máquina"
      refute Enum.any?(Lab.FakeShell.calls(), &match?({"kubectl", [_, _, "drain" | _]}, &1))

      assert {:ok, _} = Chaos.run("drain_machine", %{"machine" => "w1"})
      assert Enum.any?(Lab.FakeShell.calls(), &match?({"kubectl", [_, _, "drain", "w1" | _]}, &1))
    end

    test "una acción que no existe da error" do
      assert {:error, msg} = Chaos.run("borrar_todo", %{})
      assert msg =~ "no existe"
    end

    test "no se puede matar un pod que no está en la topología" do
      Application.put_env(:lab, :infra, "compose")
      Lab.FakeShell.respond(fn
        "docker", ["ps" | _] -> {:ok, ""}
        _, _ -> nil
      end)

      assert {:error, msg} = Chaos.run("kill_pod", %{"pod" => "cualquiera; rm -rf /"})
      assert msg =~ "no hay un pod"
      # Ningún docker kill
      refute Enum.any?(Lab.FakeShell.calls(), &match?({"docker", ["kill" | _]}, &1))
    end

    test "scale valida la cantidad" do
      assert {:error, msg} = Chaos.run("scale", %{"replicas" => 50})
      assert msg =~ "entre 0 y 6"
    end

    test "por HTTP: el catálogo, y un pedido inválido da 400" do
      opts = Lab.Web.Router.init([])

      conn = conn(:get, "/api/chaos") |> Lab.Web.Router.call(opts)
      assert conn.status == 200
      assert is_list(Jason.decode!(conn.resp_body))

      conn = conn(:post, "/api/chaos/scale?wait=true", %{"replicas" => -1}) |> Lab.Web.Router.call(opts)
      assert conn.status == 400
    end
  end

  describe "estado de las dos regiones" do
    test "contingencia se ve como ella misma se reporta, aunque la principal no la alcance" do
      main = %{"observed_by" => "levantar@a", "nodes" => [
        %{"node" => "levantar@a", "site" => "principal", "reachable" => true, "flights" => [%{"id" => "F", "raft_state" => "leader", "term" => 1}]},
        %{"node" => "contingencia@d", "site" => "contingencia", "reachable" => false}
      ]}
      dr = %{"observed_by" => "contingencia@d", "nodes" => [
        %{"node" => "contingencia@d", "site" => "contingencia", "reachable" => true, "flights" => [%{"id" => "F", "raft_state" => "leader", "term" => 2}]},
        %{"node" => "levantar@a", "site" => "principal", "reachable" => false}
      ]}

      merged = Lab.Cluster.merge_sites(main, dr)
      assert merged["observed_by"] == "levantar@a"
      assert [%{"node" => "levantar@a", "reachable" => true}, %{"node" => "contingencia@d", "reachable" => true, "flights" => [%{"term" => 2}]}] = merged["nodes"]
    end

    test "si contingencia no está en el snapshot de la principal, se agrega; si no contestó, queda lo de la principal" do
      main = %{"nodes" => [%{"node" => "levantar@a", "site" => "principal", "reachable" => true}]}
      dr = %{"nodes" => [%{"node" => "contingencia@d", "site" => "contingencia", "reachable" => true}]}
      assert length(Lab.Cluster.merge_sites(main, dr)["nodes"]) == 2
      assert Lab.Cluster.merge_sites(main, %{"error" => "x"}) == main
    end

    test "con un nodo aislado: se usa la vista que más nodos alcanza, y el aislado cuenta lo suyo" do
      good = %{"observed_by" => "levantar@a", "nodes" => [
        %{"node" => "levantar@a", "reachable" => true, "flights" => [%{"id" => "F", "raft_state" => "follower", "term" => 2}]},
        %{"node" => "levantar@b", "reachable" => true, "flights" => [%{"id" => "F", "raft_state" => "leader", "term" => 2}]},
        %{"node" => "levantar@c", "reachable" => false}
      ]}
      isolated = %{"observed_by" => "levantar@c", "nodes" => [
        %{"node" => "levantar@c", "reachable" => true, "flights" => [%{"id" => "F", "raft_state" => "leader", "term" => 1}]}
      ]}

      {:ok, "principal", merged} = Lab.Cluster.pick_best([{:ok, "principal", isolated}, {:ok, "principal", good}])
      assert merged["observed_by"] == "levantar@a"
      assert [%{"node" => "levantar@a"}, %{"node" => "levantar@b"},
              %{"node" => "levantar@c", "reachable" => true, "flights" => [%{"raft_state" => "leader", "term" => 1}]}] = merged["nodes"]
    end
  end

  describe "intervalo de consulta" do
    setup do
      on_exit(fn -> Lab.Poll.set(1_000) end)
    end

    test "acepta de 250 a 2000 ms y vuelve sola a 1000 a los 10 minutos" do
      assert {:ok, %{ms: 500, until: 600_000}} = Lab.Poll.set(500, 0)
      assert Lab.Poll.current(599_999) == 500
      assert Lab.Poll.current(600_000) == 1_000

      assert {:error, _} = Lab.Poll.set(100)
      assert {:error, _} = Lab.Poll.set(2_001)
      assert {:error, _} = Lab.Poll.set("500")
    end

    test "por HTTP" do
      opts = Lab.Web.Router.init([])

      conn = conn(:post, "/api/poll", %{"ms" => 500}) |> Lab.Web.Router.call(opts)
      assert conn.status == 200
      assert %{"ms" => 500, "until" => _} = Jason.decode!(conn.resp_body)
      assert Lab.Poll.current() == 500

      conn = conn(:post, "/api/poll", %{"ms" => 5}) |> Lab.Web.Router.call(opts)
      assert conn.status == 400
    end
  end

  describe "documentos" do
    setup do
      dir = Path.join(System.tmp_dir!(), "lab-docs-#{System.unique_integer([:positive])}")
      File.mkdir_p!(dir)

      on_exit(fn ->
        File.rm_rf!(dir)
        Application.delete_env(:lab, :resumen)
        Application.delete_env(:lab, :docs_dir)
      end)

      %{dir: dir, opts: Lab.Web.Router.init([])}
    end

    test "el resumen sale con anclas r1, r2… en cada h2, en orden" do
      html = ~s(<h1>x</h1><h2 class="page">Uno</h2><p>..</p><h2>Dos</h2>)

      assert Lab.Docs.add_anchors(html) ==
               ~s(<h1>x</h1><h2 id="r1" class="page">Uno</h2><p>..</p><h2 id="r2">Dos</h2>)
    end

    test "GET /resumen y GET /docs/:name, solo los permitidos", %{dir: dir, opts: opts} do
      File.write!(Path.join(dir, "resumen.html"), "<h2>A</h2>")
      File.write!(Path.join(dir, "tradeoffs.md"), "## 1. Algo")
      File.write!(Path.join(dir, "secreto.md"), "no")
      Application.put_env(:lab, :resumen, Path.join(dir, "resumen.html"))
      Application.put_env(:lab, :docs_dir, dir)

      conn = conn(:get, "/resumen") |> Lab.Web.Router.call(opts)
      assert conn.status == 200
      assert conn.resp_body =~ ~s(<h2 id="r1">)

      conn = conn(:get, "/docs/tradeoffs.md") |> Lab.Web.Router.call(opts)
      assert conn.status == 200
      assert conn.resp_body =~ "## 1. Algo"
      assert ["text/markdown" <> _] = Plug.Conn.get_resp_header(conn, "content-type")

      for name <- ["secreto.md", "..%2Fmix.exs", "..%2F..%2Fmix.exs"] do
        conn = conn(:get, "/docs/" <> name) |> Lab.Web.Router.call(opts)
        assert conn.status == 404
      end
    end

    test "sin el resumen, un 404 que explica LAB_RESUMEN", %{dir: dir, opts: opts} do
      Application.put_env(:lab, :resumen, Path.join(dir, "no-existe.html"))
      conn = conn(:get, "/resumen") |> Lab.Web.Router.call(opts)
      assert conn.status == 404
      assert conn.resp_body =~ "LAB_RESUMEN"
    end
  end

  describe "sesiones grabadas" do
    test "un evento del stream del lab se vuelve un frame" do
      state = %{event: "state", data: ~s({"lab_at":10,"lab_seq":3,"cluster":null})}
      assert %{kind: "state", lab_at: 10, lab_seq: 3, data: %{"cluster" => nil}} = Lab.Recording.frame(state)

      event = %{event: "chaos", data: ~s({"lab_at":11,"lab_seq":4,"type":"chaos","data":{}})}
      assert %{kind: "event", lab_at: 11, lab_seq: 4, data: %{"type" => "chaos"}} = Lab.Recording.frame(event)

      # Lo que no es JSON (no debería pasar) se descarta
      assert Lab.Recording.frame(%{event: "x", data: "{roto"}) == nil
    end

    test "solo nombres simples" do
      assert Lab.Recording.valid_name?("muere-el-lider.json")
      refute Lab.Recording.valid_name?("../x.json")
      refute Lab.Recording.valid_name?("X.json")
      refute Lab.Recording.valid_name?("a.json/../b.json")
    end

    test "se escribe y se sirve por /fixtures/:name" do
      name = "prueba-#{System.unique_integer([:positive])}.json"
      path = Lab.Recording.write!(name, [%{kind: "state", lab_at: 1, lab_seq: 1, data: %{}}], %{infra: "kind"})
      on_exit(fn -> File.rm(path) end)

      opts = Lab.Web.Router.init([])
      conn = conn(:get, "/fixtures/" <> name) |> Lab.Web.Router.call(opts)
      assert conn.status == 200
      assert %{"infra" => "kind", "recorded_at" => _, "frames" => [%{"kind" => "state"}]} = Jason.decode!(conn.resp_body)

      conn = conn(:get, "/fixtures/..%2Fmix.exs") |> Lab.Web.Router.call(opts)
      assert conn.status == 404
    end
  end

  describe "páginas" do
    test "el dashboard en /, la consola en /consola y los archivos estáticos" do
      opts = Lab.Web.Router.init([])

      conn = conn(:get, "/") |> Lab.Web.Router.call(opts)
      assert conn.status == 200
      assert conn.resp_body =~ ~s(<div id="app">)

      conn = conn(:get, "/consola") |> Lab.Web.Router.call(opts)
      assert conn.status == 200
      assert conn.resp_body =~ ~s(href="/glosario")

      for path <- ["/js/main.js", "/app.css", "/doc.html", "/vendor/preact-htm.js"] do
        conn = conn(:get, path) |> Lab.Web.Router.call(opts)
        assert conn.status == 200, "no se sirve #{path}"
      end

      # Solo lo de la lista: nada de otras carpetas
      conn = conn(:get, "/glosario.html") |> Lab.Web.Router.call(opts)
      assert conn.status == 404
    end

    test "el glosario se sirve" do
      opts = Lab.Web.Router.init([])

      conn = conn(:get, "/glosario") |> Lab.Web.Router.call(opts)
      assert conn.status == 200
      assert ["text/html" <> _] = Plug.Conn.get_resp_header(conn, "content-type")
      assert conn.resp_body =~ "Glosario visual del laboratorio"
    end
  end
end

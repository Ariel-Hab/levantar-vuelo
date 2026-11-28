defmodule Lab.Web.Router do
  @moduledoc """
  La API del laboratorio, en `http://localhost:4280` (solo localhost).

    * `GET    /api/state`          estado del cluster, topología y carga
    * `GET    /api/events`         eventos del cluster y del laboratorio, en vivo (SSE)
    * `GET    /api/load`           estado del generador de carga, con la serie por segundo
    * `POST   /api/load`           arranca una corrida (ver `Lab.Load` para los parámetros)
    * `PATCH  /api/load`           cambia el ritmo de la corrida en marcha (`{"rate": 100}`)
    * `DELETE /api/load`           la para
    * `GET    /api/history`        compras confirmadas e inciertas por vuelo
    * `GET    /api/chaos`          las fallas que se pueden inyectar en este entorno
    * `POST   /api/chaos/:action`  inyecta una (`?wait=true` espera el resultado)
    * `POST   /api/poll`           cada cuánto se lee el estado (`{"ms": 500}`, vuelve a 1 s a los 10 min)
    * `GET    /`                   el dashboard (fase 3); `/?replay=<sesión>` reproduce una grabada
    * `GET    /consola`            los datos de la API sin dibujar
    * `GET    /glosario`           qué significa cada símbolo del dashboard
    * `GET    /resumen`            el resumen de estudio, con anclas `#rN` (ver `Lab.Docs`)
    * `GET    /docs/:name`         un doc del TP (Markdown), de una lista permitida
    * `GET    /fixtures/:name`     una sesión grabada con `mix lab.record` (para `/?replay=`)
  """
  use Plug.Router

  alias Lab.{Chaos, Cluster, History, Load}

  # El dashboard no tiene paso de compilación: se sirven los módulos tal cual.
  # `only` mira el primer tramo de la ruta (un archivo o una carpeta)
  # no-cache: el navegador pregunta siempre (con ETag, y le contestan 304 si no
  # cambió). Sin esto reusa módulos viejos después de editar el dashboard.
  # Los archivos se leen de static_dir/0 (ver abajo)
  plug Plug.Static,
    at: "/",
    from: {__MODULE__, :static_dir, []},
    only: ~w(app.css doc.html js vendor),
    cache_control_for_etags: "no-cache"
  plug :match
  plug Plug.Parsers, parsers: [:json], json_decoder: Jason, pass: ["*/*"]
  plug :dispatch

  get "/" do
    conn
    |> put_resp_content_type("text/html")
    |> send_file(200, Path.join(static_dir(), "index.html"))
  end

  # Los datos crudos de la API, sin dibujar (la primera versión del lab)
  get "/consola" do
    conn
    |> put_resp_content_type("text/html")
    |> send_file(200, Path.join(static_dir(), "consola.html"))
  end

  # El glosario visual: qué significa cada símbolo del dashboard y cómo se profundiza.
  get "/glosario" do
    conn
    |> put_resp_content_type("text/html")
    |> send_file(200, Path.join(static_dir(), "glosario.html"))
  end

  get "/resumen" do
    case Lab.Docs.resumen() do
      {:ok, html} ->
        conn |> put_resp_content_type("text/html") |> send_resp(200, html)

      {:error, :not_found} ->
        conn
        |> put_resp_content_type("text/html")
        |> send_resp(404, """
        <p>No encontré el resumen de estudio en <code>#{Plug.HTML.html_escape(to_string(Application.get_env(:lab, :resumen)))}</code>.</p>
        <p>Indicá dónde está con la variable <code>LAB_RESUMEN</code> al arrancar el lab.</p>
        """)
    end
  end

  get "/docs/:name" do
    case Lab.Docs.doc(name) do
      {:ok, text} -> conn |> put_resp_content_type("text/markdown") |> send_resp(200, text)
      {:error, :not_found} -> json(conn, 404, %{error: "no existe"})
    end
  end

  get "/fixtures/:name" do
    path = Path.join(Lab.Recording.dir(), name)

    if Lab.Recording.valid_name?(name) and File.regular?(path) do
      conn |> put_resp_content_type("application/json") |> send_file(200, path)
    else
      json(conn, 404, %{error: "no existe"})
    end
  end

  get "/api/state" do
    json(conn, 200, Map.put(Cluster.state(), :load, Load.summary()))
  end

  get "/api/events" do
    Lab.Web.SSE.stream(conn)
  end

  get "/api/load" do
    json(conn, 200, Load.status())
  end

  post "/api/load" do
    case Load.start(conn.body_params) do
      {:ok, run} -> json(conn, 202, %{run: run, status: "preparando"})
      {:error, message} -> json(conn, 400, %{error: message})
    end
  end

  patch "/api/load" do
    case Load.set_rate(conn.body_params["rate"]) do
      {:ok, rate} -> json(conn, 200, %{rate: rate})
      {:error, message} -> json(conn, 400, %{error: message})
    end
  end

  delete "/api/load" do
    :ok = Load.stop()
    json(conn, 200, %{status: "detenida"})
  end

  get "/api/history" do
    json(conn, 200, History.summary())
  end

  get "/api/chaos" do
    json(conn, 200, Chaos.catalog())
  end

  post "/api/chaos/:action" do
    wait = conn.query_params["wait"] == "true"

    case Chaos.run(action, conn.body_params, async: not wait) do
      {:ok, :started} -> json(conn, 202, %{action: action, status: "empezó"})
      {:ok, message} -> json(conn, 200, %{action: action, status: "ok", message: message})
      {:error, message} -> json(conn, 400, %{action: action, status: "error", message: message})
    end
  end

  post "/api/poll" do
    case Lab.Poll.set(conn.body_params["ms"]) do
      {:ok, body} -> json(conn, 200, body)
      {:error, message} -> json(conn, 400, %{error: message})
    end
  end

  match _ do
    json(conn, 404, %{error: "no existe"})
  end

  @doc """
  De dónde se sirven las páginas. Corriendo desde `lab/` (siempre, en la
  práctica), de `priv/static` del código: así un cambio en el dashboard se ve
  al recargar. En Windows Mix copia `priv` a `_build` en lugar de enlazarlo, y
  la copia solo se actualiza al compilar. Si no, la copia de la aplicación.
  """
  def static_dir do
    source = Path.expand("priv/static")
    if File.dir?(source), do: source, else: Application.app_dir(:lab, "priv/static")
  end

  defp json(conn, status, body) do
    conn
    |> put_resp_content_type("application/json")
    |> send_resp(status, Jason.encode!(body))
  end
end

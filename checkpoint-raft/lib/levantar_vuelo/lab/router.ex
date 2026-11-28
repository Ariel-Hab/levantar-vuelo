defmodule LevantarVuelo.Lab.Router do
  @moduledoc """
  Endpoints del laboratorio, bajo `/debug` (los monta `LevantarVuelo.Router`):

    * `GET  /debug/cluster`: el estado de cada nodo (`Lab.Snapshot`)
    * `GET  /debug/events`:  los eventos de todo el cluster, en vivo (SSE)
    * `POST /debug/clock`:   desfasa el reloj de un nodo.
      Body: `{"skew_ms": 300000, "node": "contingencia@10.244.4.2"}`
      (sin `node`, el nodo que recibe el pedido)
    * `POST /debug/capacity`: fija la capacidad simulada (pedidos/s) de todos
      los nodos conectados. Body: `{"per_s": 40}`; 0 la apaga (ver `Capacidad`)

  Solo andan si el laboratorio está prendido (`LAB_ENABLED=true`, ver
  config/runtime.exs); si no, dan 404. Son para un cluster de prueba: no piden
  autenticación, y desfasar relojes cambia cuándo cierran las ofertas.
  """
  use Plug.Router

  alias LevantarVuelo.{Capacidad, Clock}
  alias LevantarVuelo.Lab.{SSE, Snapshot}

  # El body JSON ya lo leyó LevantarVuelo.Router (Plug.Parsers) antes de pasar acá
  plug :only_if_enabled
  plug :match
  plug :dispatch

  get "/cluster" do
    json(conn, 200, Snapshot.cluster())
  end

  get "/events" do
    SSE.stream(conn)
  end

  post "/clock" do
    with {:ok, skew} <- skew_param(conn.body_params),
         {:ok, target} <- node_param(conn.body_params) do
      :ok = :erpc.call(target, Clock, :set_skew_ms, [skew], 2_000)
      json(conn, 200, %{node: target, skew_ms: skew})
    else
      {:error, message} -> json(conn, 400, %{error: message})
    end
  end

  # La cambia en todos los nodos que ve este. Un nodo que no la recibe (porque
  # todavía arranca) la copia de un vecino al terminar de arrancar
  post "/capacity" do
    case conn.body_params do
      %{"per_s" => per_s} when is_integer(per_s) and per_s in 0..10_000 ->
        nodes = for {n, result} <- Capacidad.set_all(per_s), do: %{node: n, ok: result == :ok}
        json(conn, 200, %{per_s: per_s, nodes: nodes})

      _ ->
        json(conn, 400, %{error: "per_s: pedidos por segundo de cada nodo, entre 0 (sin límite) y 10000"})
    end
  end

  match _ do
    send_resp(conn, 404, "not found")
  end

  def enabled?, do: Application.get_env(:levantar_vuelo, :lab_enabled, false)

  defp only_if_enabled(conn, _opts) do
    if enabled?(), do: conn, else: conn |> send_resp(404, "not found") |> halt()
  end

  defp skew_param(%{"skew_ms" => ms}) when is_integer(ms), do: {:ok, ms}
  defp skew_param(_), do: {:error, "skew_ms tiene que ser un entero (milisegundos)"}

  # El nodo se busca entre los conectados: no se crea un átomo con lo que
  # mande el cliente
  defp node_param(%{"node" => name}) when is_binary(name) do
    case Enum.find([node() | Node.list()], &(Atom.to_string(&1) == name)) do
      nil -> {:error, "no hay un nodo conectado que se llame #{name}"}
      n -> {:ok, n}
    end
  end

  defp node_param(_), do: {:ok, node()}

  defp json(conn, status, body) do
    conn
    |> put_resp_content_type("application/json")
    |> put_resp_header("access-control-allow-origin", "*")
    |> send_resp(status, Jason.encode!(body))
  end
end

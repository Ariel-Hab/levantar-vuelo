defmodule Lab.Web.SSE do
  @moduledoc """
  `GET /api/events`: el stream que lee el dashboard. Primero manda los eventos
  recientes (para no arrancar en blanco) y después, en vivo:

    * los eventos del cluster y del laboratorio (`event: <tipo>`), y
    * cada segundo, el estado completo (`event: state`).

  Junta los eventos que estén esperando y los manda en un solo chunk.
  """
  import Plug.Conn

  alias Lab.EventHub

  @keepalive_ms 15_000
  @max_batch 500

  def stream(conn) do
    recent = EventHub.subscribe()

    conn =
      conn
      |> put_resp_content_type("text/event-stream")
      |> put_resp_header("cache-control", "no-cache")
      |> send_chunked(200)

    write(conn, [": laboratorio\n\n" | Enum.map(recent, &encode/1)])
  end

  @doc false
  def encode({:state, state}), do: ["event: state\ndata: ", Jason.encode!(state), "\n\n"]
  def encode(event), do: ["event: ", to_string(event[:type] || event["type"]), "\ndata: ", Jason.encode!(event), "\n\n"]

  defp write(conn, data) do
    case chunk(conn, data) do
      {:ok, conn} -> write(conn, next())
      {:error, _closed} -> conn
    end
  end

  defp next do
    receive do
      {:hub_event, event} -> [encode(event) | drain(@max_batch)]
      {:hub_state, state} -> [encode({:state, state}) | drain(@max_batch)]
    after
      @keepalive_ms -> ": ping\n\n"
    end
  end

  defp drain(0), do: []

  defp drain(left) do
    receive do
      {:hub_event, event} -> [encode(event) | drain(left - 1)]
      {:hub_state, state} -> [encode({:state, state}) | drain(left - 1)]
    after
      0 -> []
    end
  end
end

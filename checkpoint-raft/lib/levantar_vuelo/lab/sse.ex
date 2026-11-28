defmodule LevantarVuelo.Lab.SSE do
  @moduledoc """
  `GET /debug/events`: los eventos de todo el cluster (`Lab.Events`) como
  Server-Sent Events, igual que `GET /users/:id/events` pero para el
  laboratorio. Cada evento es:

      id: <seq>
      event: <type>
      data: {"node": ..., "site": ..., "at": ..., "seq": ..., "data": {...}}

  Bajo carga pueden llegar cientos de eventos por segundo. Para no escribir de
  a uno, se juntan los que estén esperando y se mandan en un solo chunk. Si el
  cliente no da abasto y la cola de este proceso pasa de `@max_queue`, se
  descartan y se manda un evento `dropped` con cuántos se perdieron: mejor
  perder eventos que llenar la memoria del nodo.
  """
  import Plug.Conn

  alias LevantarVuelo.Lab.Events

  @keepalive_ms 15_000
  @max_batch 500
  @max_queue 10_000

  def stream(conn) do
    Events.subscribe()

    conn =
      conn
      |> put_resp_content_type("text/event-stream")
      |> put_resp_header("cache-control", "no-cache")
      # El dashboard puede estar servido desde otro origen (el laboratorio)
      |> put_resp_header("access-control-allow-origin", "*")
      |> send_chunked(200)

    write(conn, ": conectado a #{node()}\n\n")
  end

  @doc "Arma el texto SSE de un evento."
  def encode(%{type: type, seq: seq} = event) do
    "id: #{seq}\nevent: #{type}\ndata: #{Jason.encode!(Map.delete(event, :type))}\n\n"
  end

  defp write(conn, data) do
    case chunk(conn, data) do
      {:ok, conn} -> write(conn, next())
      {:error, _closed} -> conn
    end
  end

  defp next do
    receive do
      {:lab_event, event} ->
        case Process.info(self(), :message_queue_len) do
          {:message_queue_len, n} when n > @max_queue -> drop_all(1)
          _ -> [encode(event) | drain(@max_batch - 1)] |> IO.iodata_to_binary()
        end
    after
      @keepalive_ms -> ": ping\n\n"
    end
  end

  # Los eventos que ya están esperando, sin bloquear
  defp drain(0), do: []

  defp drain(left) do
    receive do
      {:lab_event, event} -> [encode(event) | drain(left - 1)]
    after
      0 -> []
    end
  end

  defp drop_all(count) do
    receive do
      {:lab_event, _} -> drop_all(count + 1)
    after
      0 -> "event: dropped\ndata: #{Jason.encode!(%{node: node(), count: count})}\n\n"
    end
  end
end

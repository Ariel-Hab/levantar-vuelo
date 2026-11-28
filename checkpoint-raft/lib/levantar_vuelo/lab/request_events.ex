defmodule LevantarVuelo.Lab.RequestEvents do
  @moduledoc """
  Plug que emite un evento `http` por cada pedido a la API, cuando se manda la
  respuesta: método, ruta, código, cuánto tardó y en qué nodo entró. Así el
  dashboard ve por dónde entra cada pedido (el Service de Kubernetes los
  reparte entre los pods) y cuánto tarda.

  No emite los de `/debug` (los del propio laboratorio), los chequeos de
  Kubernetes ni las conexiones SSE de los usuarios, que quedan abiertas.
  """
  @behaviour Plug

  import Plug.Conn

  alias LevantarVuelo.Lab.Events

  @skip ["debug", "health", "ready"]

  @impl true
  def init(opts), do: opts

  @impl true
  def call(%Plug.Conn{path_info: [first | _]} = conn, _opts) when first in @skip, do: conn
  def call(%Plug.Conn{path_info: ["users", _, "events"]} = conn, _opts), do: conn

  def call(conn, _opts) do
    start = System.monotonic_time()

    register_before_send(conn, fn conn ->
      ms = System.convert_time_unit(System.monotonic_time() - start, :native, :millisecond)

      Events.emit(:http, %{
        method: conn.method,
        path: conn.request_path,
        status: conn.status,
        ms: ms,
        flight: flight_id(conn)
      })

      conn
    end)
  end

  # En POST /flights el id viene en el body; en el resto, en la ruta
  defp flight_id(%Plug.Conn{path_info: ["flights", id | _]}), do: id
  defp flight_id(%Plug.Conn{path_info: ["flights"], body_params: %{"id" => id}}) when is_binary(id), do: id
  defp flight_id(_conn), do: nil
end

defmodule Lab.Upstream do
  @moduledoc """
  Se conecta al stream de eventos del cluster (`GET /debug/events`) y le pasa
  cada evento al `EventHub`.

  La conexión cae cada vez que se cae el pod que la atendía (en Kubernetes, el
  Service la había mandado a uno cualquiera). Se reconecta al segundo: primero
  a la región principal y, si no contesta, a contingencia, que sigue viva en un
  desastre. Mientras está desconectado, los eventos de ese rato se pierden; el
  estado real sigue llegando por `Lab.Cluster`.
  """
  use GenServer

  alias Lab.{EventHub, SSEParser}

  @retry_ms 1_000

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @impl true
  def init(nil) do
    send(self(), :connect)
    {:ok, %{task: nil, target: :principal, connected_to: nil}}
  end

  @impl true
  def handle_info(:connect, state) do
    url = url(state.target)
    parent = self()

    task =
      Task.Supervisor.async_nolink(Lab.TaskSup, fn ->
        Process.put(:sse_buffer, "")

        Req.get(url,
          finch: [name: Lab.Finch],
          retry: false,
          decode_body: false,
          # El servidor manda un ping cada 15 s: si no llega nada en 30, se cayó
          receive_timeout: 30_000,
          into: fn {:data, chunk}, acc ->
            if Process.get(:sse_buffer) == "" and not Process.get(:connected, false) do
              Process.put(:connected, true)
              send(parent, {:connected, url})
            end

            {events, rest} = SSEParser.parse(Process.get(:sse_buffer) <> chunk)
            Process.put(:sse_buffer, rest)
            Enum.each(events, &EventHub.publish(to_event(&1)))
            {:cont, acc}
          end
        )
      end)

    {:noreply, %{state | task: task}}
  end

  def handle_info({:connected, url}, state) do
    EventHub.emit(:upstream, %{status: "conectado", url: url})
    {:noreply, %{state | connected_to: url}}
  end

  # La conexión terminó (el servidor la cerró, o error)
  def handle_info({ref, result}, %{task: %Task{ref: ref}} = state) do
    Process.demonitor(ref, [:flush])
    disconnected(state, result)
  end

  def handle_info({:DOWN, ref, :process, _, reason}, %{task: %Task{ref: ref}} = state) do
    disconnected(state, {:exit, reason})
  end

  def handle_info(_other, state), do: {:noreply, state}

  defp disconnected(state, result) do
    if state.connected_to do
      EventHub.emit(:upstream, %{status: "desconectado", url: state.connected_to, reason: describe(result)})
    end

    Process.send_after(self(), :connect, @retry_ms)
    # Si nunca llegó a conectarse, probar con el otro sitio
    next = if state.connected_to, do: :principal, else: other(state.target)
    {:noreply, %{state | task: nil, connected_to: nil, target: next}}
  end

  @doc false
  def to_event(%{event: type, data: data}) do
    case Jason.decode(data) do
      {:ok, map} when is_map(map) -> Map.merge(map, %{"source" => "cluster", "type" => type})
      _ -> %{"source" => "cluster", "type" => type, "raw" => data}
    end
  end

  defp describe({:ok, %Req.Response{status: status}}), do: "el servidor cerró la conexión (#{status})"
  defp describe({:error, exception}) when is_exception(exception), do: Exception.message(exception)
  defp describe(other), do: inspect(other)

  defp other(:principal), do: :contingencia
  defp other(:contingencia), do: :principal

  defp url(:principal), do: Application.get_env(:lab, :target) <> "/debug/events"
  defp url(:contingencia), do: Application.get_env(:lab, :dr_target) <> "/debug/events"
end

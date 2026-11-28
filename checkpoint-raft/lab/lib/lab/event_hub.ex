defmodule Lab.EventHub do
  @moduledoc """
  Reparte eventos a los dashboards conectados (`GET /api/events`). Hay dos
  orígenes:

    * `source: "cluster"`: lo que pasa adentro del sistema, leído del stream
      `/debug/events` de la app (ver `Lab.Upstream`).
    * `source: "lab"`: lo que hace el laboratorio: fallas inyectadas, sus
      resultados, estadísticas de carga, conexión con el cluster.

  Guarda los últimos `@recent` eventos: un dashboard que se conecta (o que
  recarga la página) los recibe primero, así no arranca en blanco.

  Además, cada segundo `Lab.Cluster` le pasa el estado completo, que se manda
  como evento `state` pero no se guarda (es grande y siempre hay uno más nuevo).

  A todo lo que reparte (eventos y estados) le agrega dos campos:

    * `lab_at`: la hora **del lab** al recibirlo. Es el reloj con el que el
      dashboard ordena su grabación: la hora de cada nodo (`at`) puede estar
      desfasada a propósito.
    * `lab_seq`: un contador que solo crece. Ordena dos cosas con el mismo
      `lab_at`, y le permite al dashboard descartar lo repetido al reconectarse
      (los eventos recientes se reenvían).
  """
  use GenServer

  @recent 300

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "Anota al proceso que llama. Devuelve los eventos recientes."
  def subscribe, do: GenServer.call(__MODULE__, {:subscribe, self()})

  @doc "Publica un evento ya armado (del cluster)."
  def publish(event), do: GenServer.cast(__MODULE__, {:publish, event})

  @doc "Publica un evento del laboratorio."
  def emit(type, data \\ %{}) do
    publish(%{source: "lab", type: type, at: System.os_time(:millisecond), data: data})
  end

  @doc "Manda el estado completo a los dashboards, sin guardarlo."
  def broadcast_state(state), do: GenServer.cast(__MODULE__, {:state, state})

  @impl true
  def init(nil), do: {:ok, %{subs: %{}, recent: :queue.new(), count: 0}}

  @impl true
  def handle_call({:subscribe, pid}, _from, state) do
    ref = Process.monitor(pid)
    {:reply, :queue.to_list(state.recent), %{state | subs: Map.put(state.subs, pid, ref)}}
  end

  @impl true
  def handle_cast({:publish, event}, state) do
    event = stamp(event)
    Enum.each(Map.keys(state.subs), &send(&1, {:hub_event, event}))
    {:noreply, remember(state, event)}
  end

  def handle_cast({:state, snapshot}, state) do
    snapshot = stamp(snapshot)
    Enum.each(Map.keys(state.subs), &send(&1, {:hub_state, snapshot}))
    {:noreply, state}
  end

  # Se pone acá, en el único proceso que reparte: el orden de lab_seq es el
  # orden en que les llega a los dashboards
  defp stamp(map),
    do: Map.merge(map, %{lab_at: System.os_time(:millisecond), lab_seq: System.unique_integer([:monotonic, :positive])})

  @impl true
  def handle_info({:DOWN, _ref, :process, pid, _}, state) do
    {:noreply, %{state | subs: Map.delete(state.subs, pid)}}
  end

  defp remember(%{recent: q, count: n} = state, event) when n >= @recent do
    {_, q} = :queue.out(q)
    %{state | recent: :queue.in(event, q)}
  end

  defp remember(%{recent: q, count: n} = state, event),
    do: %{state | recent: :queue.in(event, q), count: n + 1}
end

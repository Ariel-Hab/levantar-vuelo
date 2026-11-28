defmodule LevantarVuelo.Lab.NodeWatcher do
  @moduledoc """
  Emite un evento cada vez que este nodo ve conectarse o caerse a otro
  (`node_up` / `node_down`). Cada nodo emite los suyos: en una partición, el
  dashboard ve quién dejó de ver a quién, que no siempre es simétrico en el
  mismo instante.
  """
  use GenServer

  alias LevantarVuelo.Lab.Events

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @impl true
  def init(nil) do
    :net_kernel.monitor_nodes(true)
    {:ok, nil}
  end

  @impl true
  def handle_info({:nodeup, peer}, state) do
    Events.emit(:node_up, %{peer: peer})
    {:noreply, state}
  end

  def handle_info({:nodedown, peer}, state) do
    Events.emit(:node_down, %{peer: peer})
    {:noreply, state}
  end
end

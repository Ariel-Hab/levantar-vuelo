defmodule LevantarVuelo.Application do
  # See https://hexdocs.pm/elixir/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application

  @impl true
  def start(_type, _args) do
    # El "sistema" de ra: el log compartido en disco (WAL) y los supervisores
    # de los grupos Raft de este nodo. La aplicación :ra ya arrancó (es una
    # dependencia); el sistema hay que arrancarlo aparte. El directorio sale de
    # la config de :ra (config/runtime.exs).
    start_ra_system()

    children =
      cluster_children() ++
        [
          # Alertas replicadas en todos los nodos con un CRDT (AP): cada nodo tiene
          # su copia y se sincronizan solas. Ver AlertIndex.
          LevantarVuelo.AlertIndex,
          # Agenda de oyentes para los avisos (ver Notifier): un proceso de :pg
          # (viene con Erlang) que se sincroniza con los de los otros nodos.
          %{id: :pg, start: {:pg, :start_link, [:avisos]}},
          # Lo mismo para los eventos del laboratorio (ver Lab.Events), y el
          # proceso que avisa cuando entra o se cae un nodo
          %{id: :pg_lab, start: {:pg, :start_link, [LevantarVuelo.Lab.Events.scope()]}},
          LevantarVuelo.Lab.NodeWatcher,
          # Capacidad simulada de este nodo (apagada por defecto): cuántos
          # pedidos por segundo atiende. La usa el autoescalador del lab
          # en lugar de la CPU, que todos los pods comparten (ver Capacidad).
          LevantarVuelo.Capacidad,
          # Mantiene los miembros de los grupos Raft de los vuelos cuando entran
          # o se caen nodos, y al arrancar relevanta los que había en disco.
          LevantarVuelo.Membership,
          {Bandit, plug: LevantarVuelo.Router, port: System.get_env("PORT", "4000")}
        ]

    # See https://hexdocs.pm/elixir/Supervisor.html
    # for other strategies and supported options
    opts = [strategy: :one_for_one, name: LevantarVuelo.Supervisor]
    Supervisor.start_link(children, opts)
  end

  # Kubernetes apaga un pod con SIGTERM, y Erlang lo toma como un apagado
  # ordenado (init:stop): para las aplicaciones de a una. Antes de bajar los
  # procesos, este nodo le pasa sus liderazgos a otro votante. Así sus vuelos
  # no se quedan sin líder hasta la elección (ver Membership.hand_off/0).
  @impl true
  def prep_stop(state) do
    LevantarVuelo.Membership.hand_off()
    state
  end

  defp start_ra_system do
    case :ra_system.start_default() do
      {:ok, _pid} -> :ok
      {:error, {:already_started, _pid}} -> :ok
    end
  end

  # libcluster conecta los nodos entre sí. No reemplaza a ningún otro supervisor:
  # es un hijo más. Va primero para que el cluster se forme mientras arrancan los demás.
  # Sin topologías configuradas (tests, desarrollo local) no se agrega nada.
  defp cluster_children do
    case Application.get_env(:levantar_vuelo, :cluster_topologies, []) do
      [] -> []
      topologies -> [{Cluster.Supervisor, [topologies, [name: LevantarVuelo.ClusterSupervisor]]}]
    end
  end
end

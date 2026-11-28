defmodule Lab.Application do
  @moduledoc false
  use Application

  @impl true
  def start(_type, _args) do
    workers =
      if Application.get_env(:lab, :start_workers, true) do
        [
          # Lee el estado del cluster y la topología cada segundo
          Lab.Cluster,
          # Se conecta al stream de eventos del cluster y lo reenvía al EventHub
          Lab.Upstream,
          # Generador de carga
          Lab.Load,
          # El autoescalador del lab
          Lab.Autoscaler,
          # Lo prende apenas hay estado del cluster (arranca siempre prendido)
          {Task, &Lab.Autoscaler.turn_on_at_start/0}
        ]
      else
        []
      end

    children =
      [
        # Las tareas sueltas: cada pedido del generador de carga, cada falla
        {Task.Supervisor, name: Lab.TaskSup},
        # Conexiones HTTP al cluster. El pool por defecto de Req es chico para
        # cientos de pedidos en vuelo: con cola, la latencia medida sería la
        # de esperar una conexión, no la del cluster.
        {Finch, name: Lab.Finch, pools: %{default: [size: 400, count: 1]}},
        # Reparte los eventos (del cluster y del laboratorio) a los dashboards
        Lab.EventHub,
        Lab.History
      ] ++
        workers ++
        [
          # Solo en localhost: este proceso ejecuta kubectl y docker en tu máquina
          {Bandit, plug: Lab.Web.Router, ip: {127, 0, 0, 1}, port: Application.get_env(:lab, :port, 4280)}
        ]

    Supervisor.start_link(children, strategy: :one_for_one, name: Lab.Supervisor)
  end
end

defmodule LevantarVuelo.Lab.Snapshot do
  @moduledoc """
  El estado de todo el cluster en un momento, para el laboratorio
  (`GET /debug/cluster`).

  El nodo que recibe el pedido le pregunta a cada nodo conectado (incluido él
  mismo) por su estado, con `:erpc.multicall`. Un nodo que no contesta a tiempo
  aparece con `reachable: false`.

  Casi todo lo que se lee de cada nodo es local y barato: los contadores de `ra`
  (`ra:key_metrics`) y su tabla de líderes (`ra_leaderboard`), sin llamar a los
  procesos de los grupos. Por eso se puede pedir cada segundo.

  La excepción son los vuelos que este nodo lidera: a cada uno se le agregan
  los asientos vendidos (`sales`, con `ra:local_query`) y la lista de miembros
  con su tipo (`members`, con `ra:members_info`). Son dos llamadas al proceso
  del líder, que está en este mismo nodo. Las de todo el nodo comparten un
  presupuesto de 500 ms: pasado ese tiempo, a los vuelos que faltan no se les
  agregan, para no pasarse del tiempo de espera de `cluster/0`.

  Ojo: cada nodo cuenta lo que **él** ve. En una partición, dos nodos pueden
  decir que el líder de un vuelo es otro: comparar sus respuestas es parte del
  experimento.
  """

  alias LevantarVuelo.{AlertIndex, Capacidad, Clock, Flights, Health, Membership, Site}

  @timeout_ms 1_500
  @leader_extras_budget_ms 500
  @leader_call_ms 100

  @doc "El estado de cada nodo conectado, visto desde este."
  def cluster do
    nodes = Enum.sort([node() | Node.list()])
    results = :erpc.multicall(nodes, __MODULE__, :node_snapshot, [], @timeout_ms)

    %{
      observed_by: node(),
      at: Clock.now_ms(),
      nodes:
        for {n, result} <- Enum.zip(nodes, results) do
          case result do
            {:ok, snapshot} -> snapshot
            _error -> %{node: n, site: Site.of(n), reachable: false}
          end
        end
    }
  end

  @doc "El estado de este nodo. Lo llama `cluster/0` en cada nodo."
  def node_snapshot do
    {uptime_ms, _} = :erlang.statistics(:wall_clock)

    %{
      node: node(),
      site: Site.local(),
      reachable: true,
      ready: Membership.ready?(),
      # El pestillo de /ready (ver Health): un pod que arranca no se declara
      # listo mientras haya vuelos esperando una reparación. Lo último que vio
      # el chequeo de Kubernetes, sin volver a preguntar; nil si nadie lo llamó.
      readiness: Health.gate(),
      uptime_ms: uptime_ms,
      clock: %{
        now_ms: Clock.now_ms(),
        skew_ms: Clock.skew_ms(),
        # Sin desfase: el reloj de la máquina. Sirve para ver el desfase simulado.
        os_ms: System.os_time(:millisecond)
      },
      connected: Enum.sort(Node.list()),
      memory_mb: div(:erlang.memory(:total), 1024 * 1024),
      processes: :erlang.system_info(:process_count),
      run_queue: :erlang.statistics(:total_run_queue_lengths),
      alerts: alerts_count(),
      # La capacidad simulada y su utilización (ver Capacidad): la "CPU" que
      # mira el autoescalador del lab
      capacity: capacity(),
      flights: local_flights()
    }
  end

  # Un elemento por cada miembro de un grupo Raft que vive en este nodo
  defp local_flights do
    deadline = System.monotonic_time(:millisecond) + @leader_extras_budget_ms

    for {name, _uid} <- Flights.local_servers() do
      metrics = :ra.key_metrics({name, node()})

      base = %{
        id: Flights.flight_id(name),
        raft_state: metrics[:state],
        membership: metrics[:membership],
        term: metrics[:term],
        commit_index: metrics[:commit_index],
        last_applied: metrics[:last_applied],
        last_index: metrics[:last_index],
        leader: leader_node(name)
      }

      if metrics[:state] == :leader and System.monotonic_time(:millisecond) < deadline,
        do: Map.merge(base, leader_extras(name)),
        else: base
    end
  end

  # Solo el líder conoce la lista completa de miembros (cada nodo reporta solo
  # su copia), y su máquina de estados está al día con lo confirmado
  defp leader_extras(name) do
    server = {name, node()}

    sales =
      case :ra.local_query(server, {LevantarVuelo.FlightMachine, :query_sales, []}, @leader_call_ms) do
        {:ok, {_index_term, %{} = sales}, _leader} -> %{sales: sales}
        _ -> %{}
      end

    members =
      case :ra.members_info(server, @leader_call_ms) do
        {:ok, info, _leader} ->
          %{members: for({{_name, n}, peer} <- info, do: %{node: n, membership: membership(peer)})}

        _ ->
          %{}
      end

    Map.merge(sales, members)
  catch
    _kind, _reason -> %{}
  end

  # Igual que en Membership: sin voter_status, ra lo trata como votante
  defp membership(peer), do: get_in(peer, [:voter_status, :membership]) || :voter

  # El líder según la tabla local de ra (lo anota cada miembro al enterarse)
  defp leader_node(name) do
    case :ra_leaderboard.lookup_leader(name) do
      {_name, n} -> n
      _ -> nil
    end
  end

  defp capacity do
    Capacidad.status()
  catch
    :exit, _ -> nil
  end

  defp alerts_count do
    case AlertIndex.count() do
      {:ok, count} -> count
      _ -> nil
    end
  end
end

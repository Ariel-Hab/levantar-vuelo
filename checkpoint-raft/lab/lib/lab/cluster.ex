defmodule Lab.Cluster do
  @moduledoc """
  El estado del cluster visto desde afuera. Cada segundo (o lo que diga
  `Lab.Poll`: un experimento lo baja a medio segundo):

    * pide `GET /debug/cluster` a la región principal (o a contingencia, si la
      principal no contesta): los nodos de Erlang y sus grupos Raft;
    * cada 3 segundos, sin importar el intervalo, la topología del entorno (`Lab.Infra`): máquinas, pods y
      si el enlace con contingencia está cortado.

  Las dos cosas corren en tareas aparte, para que una lenta no frene a la otra.
  Con cada novedad le pasa el estado completo al `EventHub`, que se lo manda a
  los dashboards.
  """
  use GenServer

  alias Lab.{EventHub, Infra}

  @topology_every_ms 3_000

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "El último estado conocido."
  def state, do: GenServer.call(__MODULE__, :state)

  @doc "Pide la topología ya (después de inyectar una falla)."
  def refresh do
    if pid = Process.whereis(__MODULE__), do: send(pid, :topology)
    :ok
  end

  @impl true
  def init(nil) do
    send(self(), :tick)
    send(self(), :topology)

    {:ok,
     %{
       infra: Infra.impl().name(),
       target: Application.get_env(:lab, :target),
       dr_target: Application.get_env(:lab, :dr_target),
       cluster: nil,
       cluster_from: nil,
       cluster_error: nil,
       cluster_at: nil,
       topology: nil,
       topology_error: nil,
       dr_link: nil,
       network: %{},
       # init ya pidió la topología (ver arriba); monotonic_time puede ser negativo
       topology_at: System.monotonic_time(:millisecond),
       fetching: nil,
       mapping: nil
     }}
  end

  @impl true
  def handle_call(:state, _from, state), do: {:reply, public(state), state}

  @impl true
  def handle_info(:tick, state) do
    Process.send_after(self(), :tick, Lab.Poll.current())
    now = System.monotonic_time(:millisecond)

    state =
      if now - state.topology_at >= @topology_every_ms do
        send(self(), :topology)
        %{state | topology_at: now}
      else
        state
      end

    if state.fetching do
      {:noreply, state}
    else
      task = Task.Supervisor.async_nolink(Lab.TaskSup, fn -> {:cluster, fetch_cluster(state)} end)
      {:noreply, %{state | fetching: task.ref}}
    end
  end

  def handle_info(:topology, %{mapping: nil} = state) do
    task =
      Task.Supervisor.async_nolink(Lab.TaskSup, fn ->
        infra = Infra.impl()
        topology = infra.topology()
        # Las fallas de red de cada nodo, leídas de sus máquinas
        net = with {:ok, %{machines: m}} <- topology, do: infra.net_faults(m), else: (_ -> %{})
        {:topology, topology, infra.dr_cut?(), net}
      end)

    {:noreply, %{state | mapping: task.ref}}
  end

  def handle_info(:topology, state), do: {:noreply, state}

  def handle_info({ref, {:cluster, result}}, %{fetching: ref} = state) do
    Process.demonitor(ref, [:flush])

    state =
      case result do
        {:ok, from, snapshot} ->
          %{state | cluster: snapshot, cluster_from: from, cluster_error: nil, cluster_at: System.os_time(:millisecond)}

        {:error, reason} ->
          %{state | cluster_error: reason}
      end

    broadcast(%{state | fetching: nil})
  end

  def handle_info({ref, {:topology, topology, dr_cut, net}}, %{mapping: ref} = state) do
    Process.demonitor(ref, [:flush])

    state =
      case topology do
        {:ok, t} -> %{state | topology: t, topology_error: nil, network: net, dr_link: if(dr_cut, do: "cortado", else: "conectado")}
        {:error, reason} -> %{state | topology_error: reason}
      end

    broadcast(%{state | mapping: nil})
  end

  def handle_info({:DOWN, ref, :process, _, reason}, state) do
    cond do
      ref == state.fetching -> {:noreply, %{state | fetching: nil, cluster_error: inspect(reason)}}
      ref == state.mapping -> {:noreply, %{state | mapping: nil, topology_error: inspect(reason)}}
      true -> {:noreply, state}
    end
  end

  def handle_info(_other, state), do: {:noreply, state}

  defp broadcast(state) do
    EventHub.broadcast_state(Map.put(public(state), :load, load_status()))
    {:noreply, state}
  end

  defp public(state) do
    state
    |> Map.take([:infra, :target, :dr_target, :cluster, :cluster_from, :cluster_error, :cluster_at,
                 :topology, :topology_error, :dr_link, :network])
    |> Map.put(:poll_ms, Lab.Poll.current())
    # El autoescalador del lab: prendido o no y su última cuenta (sin llamarlo)
    |> Map.put(:autoscaler, Lab.Autoscaler.status())
  end

  defp load_status do
    Lab.Load.summary()
  catch
    :exit, _ -> nil
  end

  # Primero la región principal; si no contesta (desastre, o todos caídos),
  # contingencia
  # Le pregunta a las dos regiones a la vez. La principal ve el cluster entero,
  # salvo cuando el enlace está cortado: ahí contingencia le aparece como "no
  # contesta", aunque sigue andando (y, si se la promovió, vendiendo sola).
  # Por eso lo que contingencia dice de sí misma reemplaza lo que la principal
  # cree de ella. Si la principal no contesta (desastre), queda contingencia.
  defp fetch_cluster(state) do
    main = Task.async(fn -> best_snapshot(state.target, "principal", expected_nodes(state.topology)) end)
    dr = Task.async(fn -> get_snapshot(state.dr_target, "contingencia") end)

    case {Task.await(main, 7_000), Task.await(dr, 7_000)} do
      {{:ok, from, snapshot}, {:ok, _, dr_snapshot}} -> {:ok, from, merge_sites(snapshot, dr_snapshot)}
      {{:ok, _, _} = ok, _} -> ok
      {_, {:ok, _, _} = ok} -> ok
      {{:error, main_error}, {:error, dr_error}} -> {:error, "principal: #{main_error}; contingencia: #{dr_error}"}
    end
  end

  @doc """
  Junta los snapshots de las dos regiones: los nodos de contingencia, como
  ellos mismos se ven (si contestaron); el resto, como los ve la principal.
  """
  def merge_sites(%{"nodes" => main_nodes} = main, %{"nodes" => dr_nodes}) do
    own = for %{"site" => "contingencia", "reachable" => true} = n <- dr_nodes, into: %{}, do: {n["node"], n}
    replaced = Enum.map(main_nodes, &Map.get(own, &1["node"], &1))
    known = MapSet.new(main_nodes, & &1["node"])
    added = for {name, n} <- own, not MapSet.member?(known, name), do: n
    Map.put(main, "nodes", replaced ++ added)
  end

  def merge_sites(main, _dr), do: main

  # Los pods listos según Kubernetes: cuántos nodos debería ver el que contesta
  defp expected_nodes(%{pods: pods}), do: Enum.count(pods, & &1.ready)
  defp expected_nodes(_), do: 0

  @doc """
  El estado lo cuenta el pod que contesta (el Service elige uno). Si ese pod
  está aislado (falla isolate_node), solo se ve a sí mismo: la vista saltaría
  según a quién le tocó. Si ve menos nodos de los que Kubernetes da por
  listos, se pregunta otra vez con conexiones nuevas (van a otros pods) y se
  usa la vista que más nodos alcanza. Lo que el aislado dice de sí mismo
  (se cree líder) se suma, como hace merge_sites con contingencia.
  """
  def best_snapshot(base, from, expected) do
    first = get_snapshot(base, from)

    if match?({:ok, _, _}, first) and reachable(first) >= expected do
      first
    else
      retries =
        1..3
        |> Enum.map(fn _ -> Task.async(fn -> get_snapshot(base, from, [{"connection", "close"}], 2_000) end) end)
        |> Enum.map(&Task.await(&1, 3_000))

      case for({:ok, _, _} = ok <- [first | retries], do: ok) do
        [] -> first
        oks -> pick_best(oks)
      end
    end
  end

  @doc false
  def pick_best(oks) do
    {:ok, from, best} = Enum.max_by(oks, &reachable/1)
    # Cada uno contesta por sí mismo (observed_by): si la mejor vista no lo
    # alcanza, vale lo que él dice de sí
    own =
      for {:ok, _, %{"observed_by" => me, "nodes" => nodes}} <- oks,
          %{"node" => ^me, "reachable" => true} = n <- nodes,
          into: %{},
          do: {me, n}

    nodes = best["nodes"] || []
    reached = for %{"reachable" => true, "node" => name} <- nodes, into: MapSet.new(), do: name
    replaced = Enum.map(nodes, fn n -> if MapSet.member?(reached, n["node"]), do: n, else: Map.get(own, n["node"], n) end)
    known = MapSet.new(nodes, & &1["node"])
    added = for {name, n} <- own, not MapSet.member?(known, name), do: n
    {:ok, from, Map.put(best, "nodes", replaced ++ added)}
  end

  defp reachable({:ok, _, %{"nodes" => nodes}}), do: Enum.count(nodes, &(&1["reachable"] == true))
  defp reachable(_), do: 0

  defp get_snapshot(base, from, headers \\ [], timeout \\ 3_000) do
    case Req.get(base <> "/debug/cluster", finch: [name: Lab.Finch], retry: false, receive_timeout: timeout, headers: headers) do
      {:ok, %Req.Response{status: 200, body: body}} -> {:ok, from, body}
      {:ok, %Req.Response{status: status}} -> {:error, "HTTP #{status}"}
      {:error, exception} -> {:error, Exception.message(exception)}
    end
  end
end

defmodule LevantarVuelo.Capacidad do
  @moduledoc """
  Capacidad **simulada** de este nodo: cuántos pedidos por segundo puede
  atender. Por defecto está apagada (0 = sin límite). Hay un proceso por nodo.

  ## Por qué simularla

  En el laboratorio todos los pods corren en la misma máquina (la notebook) y
  comparten su CPU. Un autoescalador que mira la CPU de cada pod (el HPA de
  Kubernetes) termina midiendo la notebook, no al pod, y para que escale habría
  que saturar la máquina entera. Acá cada nodo tiene una capacidad que fijamos
  nosotros y que no gasta CPU de verdad. Su utilización es la "CPU simulada"
  que mira el autoescalador del laboratorio (`lab/lib/lab/autoscaler.ex`).

  ## Cómo se simula: un servidor con una cola

  Con capacidad N pedidos/s, cada pedido ocupa al nodo 1/N segundos (con 40/s,
  25 ms). Si llega mientras el nodo está ocupado, espera su turno. La cola es
  "virtual": no hay una lista de pedidos esperando, solo la hora en que el nodo
  se libera (`free_at`). Al llegar, el pedido calcula cuándo le toca, corre
  `free_at` un tiempo de servicio más adelante y duerme (`Process.sleep`, que no
  gasta CPU) lo que le toca en la cola más su servicio. Recién después pasa a
  Raft.

  Si para empezar tendría que esperar más de `max_wait_ms`, se rechaza: el
  pedido contesta 503 con `reason: "saturated"`. Es lo que hace un servidor con
  una cola acotada: mejor decir que no enseguida que hacer esperar hasta el
  timeout. `max_wait_ms` (500) es bastante menor que `Replicas.timeout/0` (2 s):
  la espera, el servicio y Raft tienen que entrar en el tiempo del erpc con que
  `Flights` le pasa el pedido a otro nodo.

  ## Qué se cobra y dónde

  Solo los pedidos de los usuarios (reservar, comprar asientos y consultar el
  vuelo), una vez, en el nodo que los atiende: el primero del hash que tiene un
  miembro del vuelo (`Flights.local/2`). Casi siempre es el líder, porque
  `Membership` mueve los líderes adonde dice el hash. Lo interno (el estado
  para el lab, `location`, los cambios de miembros) no se cobra.

  La consecuencia es lo que queremos estudiar: la carga de un vuelo cae entera
  en el nodo de su líder. Un pod nuevo suma capacidad recién cuando el
  rebalanceo le pasa vuelos, y un vuelo muy pedido satura su nodo aunque haya
  más pods (docs/tradeoffs.md, sección 18).

  ## Utilización

  La fracción del tiempo que el nodo estuvo ocupado en los últimos `window_ms`
  (10 s), de 0 a 100 %. La publica `Lab.Snapshot` en `capacity`, junto con los
  pedidos atendidos y rechazados en esa ventana.

  ## Cambiarla en caliente

  `set_all/1` la cambia en todos los nodos conectados (`POST /debug/capacity`,
  ver `Lab.Router`). Un nodo que arranca la copia del vecino que lleva más
  tiempo prendido (ver `handle_info/2`): así los pods que suma el autoescalador
  nacen con la misma capacidad que los demás, sin que nadie se la tenga que
  fijar. El valor inicial sale de `CAPACITY_PER_S` (config/runtime.exs).
  """
  use GenServer

  alias LevantarVuelo.Lab.Events

  # Se lee en cada pedido: con la capacidad apagada (0), cobrar no llama a nadie
  @per_s_key {__MODULE__, :per_s}

  # Durante cuánto tiempo después de arrancar copia la capacidad de un vecino.
  # Pasado ese rato, la cambia solo set/1.
  @inherit_for_ms 60_000

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  # ---------------------------------------------------------------------------
  # API
  # ---------------------------------------------------------------------------

  @doc "Pedidos por segundo que atiende este nodo (0: sin límite)."
  def per_s, do: :persistent_term.get(@per_s_key, 0)

  @doc """
  Cobra un pedido: espera su turno y su tiempo de servicio y devuelve `:ok`, o
  `{:error, :saturated}` si la cola está llena. Sin capacidad (0) no hace nada.
  Lo llama `Flights.local/2`, en el proceso del pedido: es ese proceso el que
  duerme, no este.
  """
  def charge do
    if per_s() == 0 do
      :ok
    else
      case GenServer.call(__MODULE__, :admit, 1_000) do
        {:ok, wait_us} ->
          Process.sleep(div(wait_us + 999, 1_000))
          :ok

        :off ->
          :ok

        :saturated ->
          {:error, :saturated}
      end
    end
  catch
    # El proceso no está (el nodo arranca o se apaga) o no contestó: no se
    # cobra. Es una simulación para medir, no una protección.
    :exit, _ -> :ok
  end

  @doc "Fija la capacidad de este nodo, en pedidos por segundo (0: sin límite)."
  def set(per_s) when is_integer(per_s) and per_s >= 0, do: GenServer.call(__MODULE__, {:set, per_s})

  @doc """
  Fija la capacidad en todos los nodos conectados. Devuelve `[{nodo, :ok}]`, o
  `{nodo, {:error, motivo}}` para los que no se pudo (por ejemplo, uno que
  todavía arranca: ese la copia de un vecino).
  """
  def set_all(per_s) do
    nodes = [node() | Node.list()]

    results =
      for r <- :erpc.multicall(nodes, __MODULE__, :set, [per_s], 2_000) do
        case r do
          {:ok, :ok} -> :ok
          other -> {:error, inspect(other)}
        end
      end

    Enum.zip(nodes, results)
  end

  @doc """
  Cómo está este nodo: `per_s`, `utilization` (% de la ventana ocupado; nil si
  la capacidad está apagada), `served` y `rejected` (pedidos en la ventana),
  `queue_ms` (cuánto esperaría un pedido que llega ahora) y `window_s`.
  """
  def status, do: GenServer.call(__MODULE__, :status, 1_000)

  @doc false
  # Lo pide por erpc un nodo que arranca, para copiar la capacidad (ver inherit/1)
  def settings do
    {uptime_ms, _} = :erlang.statistics(:wall_clock)
    %{per_s: per_s(), uptime_ms: uptime_ms}
  end

  # ---------------------------------------------------------------------------
  # GenServer
  # ---------------------------------------------------------------------------

  @impl true
  def init(nil) do
    cfg = Application.get_env(:levantar_vuelo, :capacity, [])
    per_s = Keyword.get(cfg, :per_s, 0)
    :persistent_term.put(@per_s_key, per_s)
    :net_kernel.monitor_nodes(true)
    # Cuando arranca este proceso, libcluster ya suele haber conectado a los
    # demás: no va a llegar un nodeup de ellos
    Process.send_after(self(), :inherit, 1_000)

    {:ok,
     %{
       per_s: per_s,
       # true después de un set/1: desde ahí no copia más a los vecinos
       explicit: false,
       started_ms: System.monotonic_time(:millisecond),
       queue: new(now_us()),
       max_wait: Keyword.get(cfg, :max_wait_ms, 500) * 1_000,
       window: Keyword.get(cfg, :window_ms, 10_000) * 1_000
     }}
  end

  @impl true
  def handle_call(:admit, _from, %{per_s: 0} = state), do: {:reply, :off, state}

  def handle_call(:admit, _from, state) do
    now = now_us()
    queue = prune(state.queue, now, state.window)
    {reply, queue} = admit(queue, now, service_us(state.per_s), state.max_wait)
    {:reply, reply, %{state | queue: queue}}
  end

  def handle_call(:status, _from, state) do
    now = now_us()
    queue = prune(state.queue, now, state.window)
    stats = stats(queue, now, state.window)
    base = %{per_s: state.per_s, window_s: div(state.window, 1_000_000)}

    reply =
      if state.per_s == 0,
        do: Map.merge(base, %{utilization: nil, served: 0, rejected: 0, queue_ms: 0}),
        else: Map.merge(base, stats)

    {:reply, reply, %{state | queue: queue}}
  end

  def handle_call({:set, per_s}, _from, state) do
    {:reply, :ok, change(%{state | explicit: true}, per_s, %{source: :set})}
  end

  @impl true
  def handle_info(:inherit, state), do: {:noreply, inherit(state)}
  def handle_info({:nodeup, _peer}, state), do: {:noreply, inherit(state)}

  # La respuesta de inherit/1. Si mientras tanto alguien la fijó a mano, gana eso
  def handle_info({:inherited, per_s, from}, %{explicit: false} = state) when per_s != state.per_s do
    {:noreply, change(state, per_s, %{source: :inherited, from: from})}
  end

  def handle_info(_other, state), do: {:noreply, state}

  # Un nodo que arranca copia la capacidad del vecino que lleva más tiempo
  # prendido: si se la cambiaron, se la cambiaron a todos los que estaban
  # (set_all/1), y los más viejos seguro la tienen. No copia de uno más nuevo
  # que él: dos pods que arrancan juntos tendrían el valor por defecto.
  #
  # Se pregunta en otra tarea para no frenar los pedidos mientras tanto, y solo
  # durante el primer minuto: después, la capacidad cambia solo con set/1.
  defp inherit(%{explicit: true} = state), do: state

  defp inherit(state) do
    if System.monotonic_time(:millisecond) - state.started_ms < @inherit_for_ms do
      parent = self()

      Task.start(fn ->
        if found = oldest_peer(), do: send(parent, {:inherited, elem(found, 1), elem(found, 0)})
      end)
    end

    state
  end

  defp oldest_peer do
    peers = Node.list()
    %{uptime_ms: mine} = settings()

    peers
    |> Enum.zip(:erpc.multicall(peers, __MODULE__, :settings, [], 1_000))
    # Un nodo con una versión vieja de la app no tiene settings/0: no cuenta
    |> Enum.flat_map(fn
      {n, {:ok, %{per_s: per_s, uptime_ms: up}}} when up > mine -> [{n, per_s, up}]
      _ -> []
    end)
    |> Enum.max_by(&elem(&1, 2), fn -> nil end)
    |> case do
      nil -> nil
      {n, per_s, _up} -> {n, per_s}
    end
  end

  defp change(%{per_s: per_s} = state, per_s, info) do
    Events.emit(:capacity, Map.put(info, :per_s, per_s))
    state
  end

  defp change(state, per_s, info) do
    :persistent_term.put(@per_s_key, per_s)
    Events.emit(:capacity, Map.put(info, :per_s, per_s))
    # La utilización se mide de cero: la de antes era con otra capacidad
    %{state | per_s: per_s, queue: new(now_us())}
  end

  defp service_us(per_s), do: div(1_000_000, per_s)
  defp now_us, do: System.monotonic_time(:microsecond)

  # ---------------------------------------------------------------------------
  # La cola. Funciones puras, con los tiempos en microsegundos (se prueban en
  # test/levantar_vuelo/capacidad_test.exs)
  # ---------------------------------------------------------------------------

  @doc """
  Una cola vacía, desde `now`:

    * `free_at`: cuándo se libera el nodo (nil: está libre);
    * `busy`: los ratos en que el nodo está ocupado, `{desde, hasta}`. Dos
      pedidos seguidos quedan en un solo rato;
    * `log`: cada pedido, `{cuándo llegó, :served | :rejected}`;
    * `since`: desde cuándo se mide (al principio la ventana es más corta).
  """
  def new(now), do: %{free_at: nil, busy: :queue.new(), log: :queue.new(), since: now}

  @doc """
  Llega un pedido en `now`. Le toca empezar cuando se libera el nodo, o ya si
  está libre. Si para eso tendría que esperar más de `max_wait`, se rechaza y
  la cola no cambia. Si no, ocupa al nodo `service` desde que empieza.

  Devuelve `{{:ok, espera + servicio}, cola}` o `{:saturated, cola}`.
  """
  def admit(queue, now, service, max_wait) do
    start = max(now, queue.free_at || now)

    if start - now > max_wait do
      {:saturated, log(queue, now, :rejected)}
    else
      finish = start + service
      queue = %{queue | free_at: finish, busy: add_busy(queue.busy, start, finish)}
      {{:ok, finish - now}, log(queue, now, :served)}
    end
  end

  @doc "Olvida lo que terminó antes de la ventana `[now - window, now]`."
  def prune(queue, now, window) do
    from = now - window

    %{queue | busy: drop_while(queue.busy, fn {_start, finish} -> finish < from end),
              log: drop_while(queue.log, fn {at, _} -> at < from end)}
  end

  @doc """
  La utilización: qué parte de la ventana `[now - window, now]` estuvo ocupado
  el nodo, en % (de 0 a 100). Lo que ya está agendado para después de `now`
  todavía no cuenta. Si se empezó a medir hace menos que la ventana, la ventana
  es ese rato.
  """
  def utilization(queue, now, window) do
    from = max(now - window, queue.since)
    span = now - from

    if span <= 0 do
      0
    else
      busy =
        queue.busy
        |> :queue.to_list()
        |> Enum.map(fn {start, finish} -> max(0, min(finish, now) - max(start, from)) end)
        |> Enum.sum()

      min(100, round(100 * busy / span))
    end
  end

  @doc "Utilización, pedidos atendidos y rechazados en la ventana, y la espera actual (ms)."
  def stats(queue, now, window) do
    counts = queue.log |> :queue.to_list() |> Enum.frequencies_by(&elem(&1, 1))

    %{
      utilization: utilization(queue, now, window),
      served: Map.get(counts, :served, 0),
      rejected: Map.get(counts, :rejected, 0),
      queue_ms: div(max((queue.free_at || now) - now, 0), 1_000)
    }
  end

  # Un pedido que empieza justo cuando termina el anterior (estaba en la cola)
  # alarga el rato ocupado en vez de agregar otro: con el nodo saturado, la
  # lista no crece
  defp add_busy(busy, start, finish) do
    case :queue.peek_r(busy) do
      {:value, {from, to}} when start <= to -> :queue.in({from, max(to, finish)}, :queue.drop_r(busy))
      _ -> :queue.in({start, finish}, busy)
    end
  end

  defp log(queue, now, what), do: %{queue | log: :queue.in({now, what}, queue.log)}

  defp drop_while(q, fun) do
    case :queue.peek(q) do
      {:value, x} -> if fun.(x), do: drop_while(:queue.drop(q), fun), else: q
      :empty -> q
    end
  end
end

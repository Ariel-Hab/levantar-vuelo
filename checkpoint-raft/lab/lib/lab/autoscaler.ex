defmodule Lab.Autoscaler do
  @moduledoc """
  El autoescalador del laboratorio. Hace la misma cuenta que el HPA de
  Kubernetes (`k8s/extras/hpa.yaml`), pero con la **utilización de la
  capacidad simulada** de cada nodo (`LevantarVuelo.Capacidad`) en lugar de la
  CPU. Está apagado por defecto: se prende con la falla `autoscaler_on` y
  necesita una capacidad (falla `capacity`).

  ## Por qué no el HPA

  Todos los pods corren en la misma máquina y comparten su CPU: el HPA mide la
  notebook, no a cada pod, y para verlo escalar habría que saturarla entera.
  Con la capacidad simulada cada nodo tiene su propio "100 %", fijado por
  nosotros, y la carga del lab lo alcanza sin gastar CPU. El HPA de verdad
  sigue estando (fallas `autoscale_on`/`autoscale_off`), como opción aparte:
  los dos no pueden estar prendidos a la vez, porque se pelearían por la
  cantidad de pods.

  ## Qué hace cada 15 s (como el HPA)

    1. **Mide:** la utilización de los nodos principales listos (la de los
       últimos 10 s, la calcula cada nodo).
    2. **Cuenta:** `pods = ⌈pods actuales × utilización promedio / objetivo⌉`.
       Si la razón utilización / objetivo está entre 0,9 y 1,1, no cambia
       (tolerancia del 10 %): no vale la pena mover pods por tan poco. Los pods
       que todavía no midieron (arrancando) cuentan como 0 % si quiere subir y
       como 100 % si quiere bajar, igual que en el HPA: así un pod que recién
       arranca no hace subir dos veces por el mismo pico. El resultado queda
       entre 3 y `max` (5 por defecto: más pods no entran en la memoria de la
       máquina; como mucho 6).
    3. **Frena** (el `behavior` de hpa.yaml): sube de a 1 pod cada 30 s; baja
       de a 1 por minuto y solo si en los últimos 2 minutos no quiso más pods
       (ventana de estabilización: usa el máximo que quiso en ese rato).
    4. **Escala** con `Lab.Infra.scale_main/1`, lo mismo que la falla `scale`.

  Cada cuenta es un evento `autoscaler` (con la decisión y, si no cambia, por
  qué), y cada cambio un `autoscaler_scale`. El estado (prendido, objetivo,
  tope y la última cuenta) va en el estado del lab (`autoscaler`).

  ## Límites

  Es un proceso del lab: si se reinicia el lab, vuelve apagado. No mira la
  latencia ni los rechazos, solo la utilización promedio: un nodo saturado por
  un vuelo caliente puede quedar al 100 % con el promedio debajo del objetivo
  (ver el experimento "Vuelo caliente").
  """
  use GenServer

  alias Lab.{Cluster, EventHub, Infra}

  @every_ms 15_000
  @first_ms 1_000
  @up_every_ms 30_000
  @down_every_ms 60_000
  @window_ms 120_000
  @min 3

  # Lo leen las fallas y Lab.Cluster sin llamar a este proceso, que puede
  # estar ocupado escalando (kubectl tarda)
  @status_key {__MODULE__, :status}

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc """
  El estado para el dashboard: `%{on: false}` o `%{on: true, target, min, max,
  every_s, last}`, con `last` la última cuenta (los datos del evento
  `autoscaler` más `at`).
  """
  def status, do: :persistent_term.get(@status_key, %{on: false})

  def on?, do: status().on == true

  @doc "Prende el autoescalador con `options/1` ya validadas."
  def turn_on(opts), do: GenServer.call(__MODULE__, {:on, opts}, 10_000)

  @doc "Lo apaga. Los pods que haya quedan."
  def turn_off, do: GenServer.call(__MODULE__, :off, 10_000)

  @doc """
  El laboratorio arranca con el autoescalador prendido: espera a tener el
  estado del cluster (hasta 2 min) y corre la falla autoscaler_on, que fija la
  capacidad simulada si está en 0. Con el HPA prendido, o en un desastre (sin
  pods principales), no lo prende: escalar a mano es parte de la vuelta.
  """
  def turn_on_at_start(tries \\ 60) do
    st = Lab.Cluster.state()

    cond do
      tries == 0 ->
        :ok

      not match?(%{cluster: %{"nodes" => [_ | _]}, topology: %{main: %{ready: n}}} when n > 0, st) ->
        Process.sleep(2_000)
        turn_on_at_start(tries - 1)

      true ->
        Lab.Chaos.run("autoscaler_on", %{})
    end
  end

  @doc "Los parámetros de `autoscaler_on`: objetivo (%) y tope de pods."
  def options(params) do
    target = Map.get(params, "target") || 60
    max = Map.get(params, "max") || 5

    cond do
      not (is_integer(target) and target in 10..95) ->
        {:error, "target: utilización objetivo en %, entre 10 y 95"}

      not (is_integer(max) and max in @min..6) ->
        {:error, "max: tope de pods principales, entre 3 y 6 (más no entran en la memoria de la máquina)"}

      true ->
        {:ok, %{target: target, min: @min, max: max}}
    end
  end

  # ---------------------------------------------------------------------------
  # GenServer
  # ---------------------------------------------------------------------------

  @impl true
  def init(nil) do
    # Para pasar por terminate/2 cuando lo para su supervisor: el estado
    # publicado tiene que volver a "apagado"
    Process.flag(:trap_exit, true)
    publish(%{on: false})
    {:ok, off_state()}
  end

  @impl true
  def terminate(_reason, _state), do: publish(%{on: false})

  defp off_state, do: %{on: false, opts: nil, recs: [], last_up: nil, last_down: nil, last: nil, timer: nil}

  @impl true
  def handle_call({:on, opts}, _from, state) do
    if state.timer, do: Process.cancel_timer(state.timer)
    # Empieza de cero: sin recomendaciones viejas ni freno de antes
    state = %{off_state() | on: true, opts: opts, timer: Process.send_after(self(), :tick, @first_ms)}
    publish_state(state)
    {:reply, {:ok, "autoescalador prendido: cada 15 s, objetivo #{opts.target} % de la capacidad simulada, de #{opts.min} a #{opts.max} pods"}, state}
  end

  def handle_call(:off, _from, state) do
    if state.timer, do: Process.cancel_timer(state.timer)
    publish(%{on: false})
    {:reply, {:ok, "autoescalador apagado: los pods que hay quedan y nadie los cambia solo"}, off_state()}
  end

  @impl true
  def handle_info(:tick, %{on: true} = state) do
    state = evaluate(state, System.os_time(:millisecond))
    publish_state(state)
    {:noreply, %{state | timer: Process.send_after(self(), :tick, @every_ms)}}
  end

  def handle_info(_other, state), do: {:noreply, state}

  defp publish_state(state) do
    publish(%{on: true, target: state.opts.target, min: state.opts.min, max: state.opts.max,
              every_s: div(@every_ms, 1_000), last: state.last})
  end

  defp publish(status), do: :persistent_term.put(@status_key, status)

  # Una vuelta: medir, contar, frenar y escalar
  defp evaluate(state, now) do
    case measure(cluster_state()) do
      {:ok, utils, current} ->
        rec = recommend(Map.values(utils), current, state.opts)
        recs = Enum.filter([{now, rec.desired} | state.recs], fn {at, _} -> now - at <= @window_ms end)
        decision = decide(rec, current, now, recs, state.last_up, state.last_down, state.opts)
        base = Map.merge(rec, %{current: current, target: state.opts.target, utils: utils})
        apply_decision(%{state | recs: recs}, decision, base, now)

      {:error, why} ->
        data = %{decision: "sin-datos", why: why, target: state.opts.target}
        EventHub.emit(:autoscaler, data)
        %{state | last: Map.put(data, :at, now)}
    end
  end

  defp apply_decision(state, {:stay, why}, base, now) do
    data = Map.merge(base, %{decision: "queda", why: why})
    EventHub.emit(:autoscaler, data)
    %{state | last: Map.put(data, :at, now)}
  end

  defp apply_decision(state, {dir, to, why}, base, now) do
    data = Map.merge(base, %{decision: if(dir == :up, do: "sube", else: "baja"), to: to, why: why})
    EventHub.emit(:autoscaler, data)

    case Infra.impl().scale_main(to) do
      {:ok, _} ->
        EventHub.emit(:autoscaler_scale, %{from: base.current, to: to, avg: base.avg, desired: base.desired, target: base.target})
        Cluster.refresh()
        state = if dir == :up, do: %{state | last_up: now}, else: %{state | last_down: now}
        %{state | last: Map.put(data, :at, now)}

      {:error, message} ->
        data = %{data | decision: "error", why: "no pudo escalar: #{message}"}
        EventHub.emit(:autoscaler, data)
        %{state | last: Map.put(data, :at, now)}
    end
  end

  defp cluster_state do
    Cluster.state()
  catch
    :exit, _ -> nil
  end

  # ---------------------------------------------------------------------------
  # Funciones puras (se prueban en test/lab_test.exs)
  # ---------------------------------------------------------------------------

  @doc """
  Lo que se mide del estado del lab (`Lab.Cluster.state/0`): la utilización
  de cada nodo principal listo, `%{nodo => %}`, y cuántos pods principales hay
  (los que pide el Deployment; en compose, los contenedores que no se están
  borrando). `{:error, por qué}` si no hay nada que medir.
  """
  def measure(%{cluster: %{"nodes" => nodes}} = st) do
    main = for %{"site" => "principal", "reachable" => true} = n <- nodes, do: n
    current = current_pods(st[:topology], main)

    utils =
      for %{"ready" => true, "capacity" => %{"utilization" => u}} = n <- main, is_integer(u), into: %{},
        do: {n["node"], u}

    cond do
      current == 0 -> {:error, "no hay pods principales"}
      map_size(utils) > 0 -> {:ok, utils, current}
      Enum.any?(main, &match?(%{"capacity" => %{"per_s" => 0}}, &1)) -> {:error, "la capacidad simulada está apagada (0): fijala con la falla capacity"}
      true -> {:error, "ningún nodo principal listo midió su utilización"}
    end
  end

  def measure(_), do: {:error, "el lab todavía no leyó el estado del cluster"}

  defp current_pods(%{main: %{desired: desired}}, _main), do: desired
  defp current_pods(%{pods: pods}, _main), do: Enum.count(pods, &(&1.site == :principal and not &1.terminating))
  defp current_pods(_topology, main), do: length(main)

  @doc """
  La cuenta del HPA, con números enteros para que el redondeo no sorprenda.
  `utils`: la utilización (%) de cada pod que midió; `current`: los pods que hay.

  Devuelve `%{avg, pods, missing, raw, desired, tolerance}`: el promedio que
  usó (con los que no midieron), sobre cuántos pods, cuántos no midieron, los
  pods que salen de la cuenta, los mismos recortados entre `min` y `max`, y si
  quedó dentro de la tolerancia.
  """
  def recommend(utils, current, %{target: target, min: min, max: max}) do
    n = length(utils)
    sum = Enum.sum(utils)
    missing = max(current - n, 0)
    pods = n + missing
    # ¿Quiere subir o bajar, según los que midieron?
    up? = sum > n * target
    # Los que no midieron: 0 % si quiere subir, 100 % si quiere bajar
    total = sum + if(up?, do: 0, else: 100 * missing)
    ideal = pods * target
    # |total / ideal - 1| <= 0,1
    tolerance = abs(total - ideal) * 10 <= ideal

    raw =
      cond do
        tolerance -> current
        # Contar a los que no midieron dio vuelta la decisión: no se mueve
        (total > ideal) != up? -> current
        # ⌈pods × promedio / objetivo⌉ = ⌈total / objetivo⌉
        true -> div(total + target - 1, target)
      end

    %{avg: round(total / pods), pods: pods, missing: missing, raw: raw, desired: raw |> max(min) |> min(max), tolerance: tolerance}
  end

  @doc """
  El freno, como el `behavior` de hpa.yaml. `recs`: las recomendaciones
  (`{hora, pods}`) de los últimos 2 minutos, con la de ahora; `last_up` y
  `last_down`: cuándo subió y bajó por última vez (ms, o nil).

  Devuelve `{:up, pods, por qué}`, `{:down, pods, por qué}` o `{:stay, por qué}`.
  """
  def decide(%{desired: desired} = rec, current, now, recs, last_up, last_down, %{min: min, max: max}) do
    stable = recs |> Enum.map(&elem(&1, 1)) |> Enum.max(fn -> desired end)

    cond do
      desired > current and wait(last_up, @up_every_ms, now) > 0 ->
        {:stay, "sube de a 1 pod cada 30 s: faltan #{wait(last_up, @up_every_ms, now)} s"}

      desired > current ->
        {:up, current + 1, "sube de a 1 pod cada 30 s"}

      desired < current and stable >= current ->
        {:stay, "ventana de 2 min: hace poco quería #{stable}; baja cuando lleve 2 min queriendo menos"}

      desired < current and wait(last_down, @down_every_ms, now) > 0 ->
        {:stay, "baja de a 1 pod por minuto: faltan #{wait(last_down, @down_every_ms, now)} s"}

      desired < current ->
        {:down, current - 1, "baja de a 1 pod por minuto"}

      rec.raw > max ->
        {:stay, "ya está en el tope (#{max} pods)"}

      rec.raw < min ->
        {:stay, "ya está en el mínimo (#{min} pods)"}

      rec.tolerance ->
        {:stay, "dentro de la tolerancia (±10 % del objetivo)"}

      true ->
        {:stay, "ya tiene los pods que quiere"}
    end
  end

  # Segundos que faltan para poder volver a moverse (0: ya puede)
  defp wait(nil, _every, _now), do: 0
  defp wait(last, every, now), do: max(0, div(every - (now - last) + 999, 1_000))
end

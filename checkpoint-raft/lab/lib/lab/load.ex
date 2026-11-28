defmodule Lab.Load do
  @moduledoc """
  Generador de carga contra la API de vuelos.

  Al arrancar crea sus propios vuelos (`LAB-<corrida>-<n>`) y después, cada
  100 ms, lanza la cantidad de pedidos que corresponde a la tasa pedida. Cada
  pedido es una tarea aparte: así un pedido lento no frena a los demás, igual
  que usuarios reales. Si hay demasiados en vuelo (`@max_inflight`), los nuevos
  no se lanzan y se cuentan como `skipped`: el cliente no da abasto.

  Operaciones (la mezcla se configura en porcentajes):

    * `reserve`: reserva un lugar con un id nuevo.
    * `assign`: compra un asiento (`any`) para una reserva pendiente. Si no hay
      ninguna pendiente, reserva en su lugar.
    * `get`: consulta el vuelo.

  Con `hot` (0 a 1) una parte de los pedidos va siempre al primer vuelo: un
  vuelo muy demandado, todos compitiendo por el mismo líder.

  El ritmo (`rate`) se puede cambiar con la carga corriendo (`set_rate/1`,
  `PATCH /api/load`): sigue con los mismos vuelos. Sirve para ver reaccionar
  al autoescalador sin empezar de cero.

  Cada segundo calcula las estadísticas de ese segundo (pedidos por segundo,
  latencia p50/p95/p99, resultados por tipo), las guarda (últimos 120 s) y las
  publica como evento `load_stats`. Las compras confirmadas o inciertas van a
  `Lab.History`.

  Las conexiones se renuevan solas (ver `rotate/2`): así los pods nuevos
  también reciben pedidos.

  Antes de crear sus vuelos, por defecto (`delete_old: true`) borra los de
  cargas anteriores (`delete_old_flights/1`): cada vuelo es un grupo Raft que
  gasta CPU aunque nadie le pida (latidos del líder, la revisión de
  Membership cada 2 s), y en una notebook se nota. `delete_old: false` los deja.
  """
  use GenServer

  alias Lab.{EventHub, History}

  @tick_ms 100
  @max_inflight 400
  @series 120
  @pending :lab_pending
  # Uno de cada tantos pedidos cierra su conexión (ver rotate/2)
  @rotate_every 50

  @defaults %{
    "rate" => 20,
    "flights" => 3,
    "capacity" => 100,
    "hot" => 0.0,
    "mix" => %{"reserve" => 45, "assign" => 35, "get" => 20},
    "duration_s" => nil,
    "target" => "principal",
    # Borrar los vuelos de cargas anteriores antes de crear los nuevos
    "delete_old" => true
  }

  # Los vuelos que crea el lab: LAB-<corrida>-<n>. Solo esos se borran.
  @prefix "LAB-"
  # Cuántos vuelos se borran a la vez (cada uno es un pedido HTTP a la app)
  @delete_concurrency 4

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "Arranca una corrida. `params` pisa los valores por defecto (`@defaults`)."
  def start(params), do: GenServer.call(__MODULE__, {:start, auto_target(params)})

  # Con la región principal sin ningún pod listo (después de un desastre) la
  # carga va a contingencia, y no crea vuelos: un vuelo nace con sus 3
  # votantes en la principal, y sin ella no hay mayoría para arrancarlo
  # (no_quorum). Sigue con los vuelos que contingencia ya lidera. Se mira acá,
  # fuera del GenServer, porque Lab.Cluster le pide el resumen a este proceso.
  defp auto_target(params) do
    st = if Process.whereis(Lab.Cluster), do: Lab.Cluster.state(), else: %{}

    if match?(%{topology: %{main: %{ready: 0}}}, st) do
      led =
        for %{"site" => "contingencia", "reachable" => true, "flights" => fl} <- get_in(st, [:cluster, "nodes"]) || [],
            %{"id" => @prefix <> _ = id, "raft_state" => "leader"} <- fl,
            uniq: true,
            do: id

      params |> Map.put("target", "contingencia") |> Map.put("reuse", Enum.sort(led))
    else
      params
    end
  end

  def stop, do: GenServer.call(__MODULE__, :stop)

  @doc "Cambia los pedidos por segundo de la corrida en marcha."
  def set_rate(rate), do: GenServer.call(__MODULE__, {:rate, rate})

  @doc "Estado completo, con la serie de estadísticas."
  def status, do: GenServer.call(__MODULE__, :status)

  @doc "Estado sin la serie (para el estado que se manda cada segundo)."
  def summary, do: GenServer.call(__MODULE__, :summary, 500)

  def defaults, do: @defaults

  @doc """
  Borra los vuelos del lab que no son de la corrida `keep_run` (por defecto,
  la última que arrancó): los que el dashboard muestra en gris. Pide
  `DELETE /flights/:id` a la app por cada uno (ver `LevantarVuelo.Flights.delete/1`).
  No toca vuelos que no empiecen con `LAB-`.

  Devuelve `{:ok, %{deleted: n, forced: n, failed: [{id, motivo}]}}` o
  `{:error, mensaje}` si todavía no hay estado del cluster.
  """
  def delete_old_flights(keep_run \\ :current) do
    keep_run = if keep_run == :current, do: current_run(), else: keep_run

    case Lab.Cluster.state() do
      %{cluster: %{"nodes" => _} = snapshot} ->
        ids = old_flights(snapshot, keep_run)
        if ids != [], do: EventHub.emit(:load, %{status: "borrando", run: keep_run, flights: length(ids)})

        results =
          Task.async_stream(ids, &{&1, delete_flight(&1)}, max_concurrency: @delete_concurrency, timeout: 30_000, on_timeout: :kill_task)
          |> Enum.map(fn
            {:ok, result} -> result
            {:exit, reason} -> {"?", {:error, inspect(reason)}}
          end)

        {:ok,
         %{
           deleted: Enum.count(results, &match?({_, {:ok, _}}, &1)),
           forced: Enum.count(results, &match?({_, {:ok, "forced"}}, &1)),
           failed: for({id, {:error, why}} <- results, do: {id, why})
         }}

      _ ->
        {:error, "todavía no hay estado del cluster: probá en unos segundos"}
    end
  end

  @doc false
  # Los ids de los vuelos del lab (LAB-...) que no son de la corrida `run`,
  # según un snapshot del cluster (/debug/cluster, ver Lab.Cluster). Pura.
  def old_flights(%{"nodes" => nodes}, run) do
    keep = run && run <> "-"

    for node <- nodes,
        %{"id" => id} <- node["flights"] || [],
        String.starts_with?(id, @prefix),
        is_nil(keep) or not String.starts_with?(id, keep),
        uniq: true,
        do: id
  end

  # La corrida de la carga en marcha, o de la última (nil si nunca arrancó una)
  defp current_run do
    summary()[:run]
  catch
    :exit, _ -> nil
  end

  # DELETE /flights/:id a la región principal; si no contesta (después de un
  # desastre), a contingencia. {:ok, modo} o {:error, motivo}
  defp delete_flight(id) do
    targets = [Application.get_env(:lab, :target), Application.get_env(:lab, :dr_target)] |> Enum.reject(&is_nil/1)

    Enum.reduce_while(targets, {:error, "ningún sitio contestó"}, fn base, acc ->
      case Req.delete(base <> "/flights/" <> URI.encode(id, &URI.char_unreserved?/1),
             finch: [name: Lab.Finch], retry: false, receive_timeout: 20_000) do
        {:ok, %Req.Response{status: 200, body: %{"mode" => mode}}} -> {:halt, {:ok, mode}}
        # Ya no estaba (otro lo borró, o se borró entre la lectura del estado y el pedido)
        {:ok, %Req.Response{status: 404}} -> {:halt, {:ok, "ya no estaba"}}
        {:ok, %Req.Response{status: s, body: b}} -> {:halt, {:error, "HTTP #{s} #{inspect(b)}"}}
        {:error, e} -> {:cont, if(acc == {:error, "ningún sitio contestó"}, do: {:error, Exception.message(e)}, else: acc)}
      end
    end)
  end

  # --- GenServer ---------------------------------------------------------------

  @impl true
  def init(nil) do
    :ets.new(@pending, [:duplicate_bag, :public, :named_table, write_concurrency: true])
    {:ok, idle()}
  end

  defp idle do
    %{status: :idle, config: nil, run: nil, flights: [], started_at: nil, acc: 0.0,
      inflight: %{}, window: new_window(), last: nil, series: [], totals: new_totals(),
      client: nil, error: nil, sent: 0}
  end

  @impl true
  def handle_call({:start, _params}, _from, %{status: status} = state) when status != :idle,
    do: {:reply, {:error, "ya hay una corrida en marcha: pará la actual primero"}, state}

  def handle_call({:start, params}, _from, state) do
    case validate(Map.merge(@defaults, params)) do
      {:ok, config} ->
        # Si sigue con vuelos que ya existen (ver auto_target/1) y son de una
        # misma corrida, la carga se llama como esa corrida: se ven como #1, #2…
        run = reused_run(config["reuse"]) || "LAB-#{System.os_time(:second) |> rem(100_000)}"
        client = client(config["target"])
        :ets.delete_all_objects(@pending)
        History.clear()
        parent = self()

        # Crear los vuelos tarda (cada uno arranca su grupo Raft): en otra tarea
        Task.Supervisor.start_child(Lab.TaskSup, fn -> send(parent, {:prepared, prepare(client, run, config)}) end)
        EventHub.emit(:load, %{status: "preparando", run: run, config: config})

        {:reply, {:ok, run},
         %{idle() | status: :preparing, config: config, run: run, client: client, started_at: System.os_time(:millisecond)}}

      {:error, message} ->
        {:reply, {:error, message}, state}
    end
  end

  def handle_call(:stop, _from, state) do
    if state.status != :idle, do: EventHub.emit(:load, %{status: "detenida", run: state.run, totals: state.totals})
    {:reply, :ok, %{state | status: :idle}}
  end

  def handle_call({:rate, _rate}, _from, %{status: :idle} = state),
    do: {:reply, {:error, "no hay una carga corriendo: arrancá una"}, state}

  def handle_call({:rate, rate}, _from, state) do
    case validate(%{state.config | "rate" => rate}) do
      {:ok, config} ->
        EventHub.emit(:load, %{status: "ritmo", run: state.run, rate: rate, before: state.config["rate"]})
        {:reply, {:ok, rate}, %{state | config: config}}

      {:error, message} ->
        {:reply, {:error, message}, state}
    end
  end

  def handle_call(:status, _from, state), do: {:reply, public(state, true), state}
  def handle_call(:summary, _from, state), do: {:reply, public(state, false), state}

  @impl true
  def handle_info({:prepared, {:ok, flights}}, %{status: :preparing} = state) do
    EventHub.emit(:load, %{status: "corriendo", run: state.run, flights: flights})
    Process.send_after(self(), :tick, @tick_ms)
    Process.send_after(self(), :second, 1_000)
    {:noreply, %{state | status: :running, flights: flights, started_at: System.os_time(:millisecond)}}
  end

  def handle_info({:prepared, {:error, message}}, %{status: :preparing} = state) do
    EventHub.emit(:load, %{status: "error", run: state.run, error: message})
    {:noreply, %{idle() | error: message}}
  end

  def handle_info(:tick, %{status: :running} = state) do
    Process.send_after(self(), :tick, @tick_ms)
    acc = state.acc + state.config["rate"] * @tick_ms / 1_000
    n = trunc(acc)
    {:noreply, launch(%{state | acc: acc - n}, n)}
  end

  def handle_info(:second, %{status: :running} = state) do
    Process.send_after(self(), :second, 1_000)
    stats = stats(state)
    EventHub.emit(:load_stats, stats)
    state = %{state | last: stats, series: Enum.take([stats | state.series], @series), window: new_window()}

    if (d = state.config["duration_s"]) && stats.elapsed_s >= d do
      EventHub.emit(:load, %{status: "terminada", run: state.run, totals: state.totals})
      {:noreply, %{state | status: :idle}}
    else
      {:noreply, state}
    end
  end

  # Terminó un pedido
  def handle_info({ref, result}, state) when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    {:noreply, record(%{state | inflight: Map.delete(state.inflight, ref)}, result)}
  end

  def handle_info({:DOWN, ref, :process, _, reason}, state) do
    result = %{op: "?", category: "crash", ms: nil, reason: inspect(reason)}
    {:noreply, record(%{state | inflight: Map.delete(state.inflight, ref)}, result)}
  end

  def handle_info(_msg, state), do: {:noreply, state}

  # --- Pedidos -----------------------------------------------------------------

  defp launch(state, 0), do: state

  defp launch(state, n) do
    Enum.reduce(1..n, state, fn _, st ->
      if map_size(st.inflight) >= @max_inflight do
        %{st | window: Map.update!(st.window, :skipped, &(&1 + 1))}
      else
        op = pick_op(st.config["mix"], :rand.uniform())
        flight = pick_flight(st.flights, st.config["hot"], :rand.uniform())
        ctx = %{client: rotate(st.client, st.sent), run: st.run, flight: flight}
        task = Task.Supervisor.async_nolink(Lab.TaskSup, fn -> run_op(op, ctx) end)
        %{st | inflight: Map.put(st.inflight, task.ref, true), sent: st.sent + 1}
      end
    end)
  end

  @doc false
  # El pool de Finch reusa sus conexiones (keep-alive) mientras sigan abiertas.
  # En kind, cada conexión nueva pasa por el NodePort y kube-proxy le elige un
  # pod al azar, pero una conexión abierta queda con su pod: después de escalar,
  # los pods nuevos no recibían pedidos (experimento 8). Por eso el pedido
  # número n con n + 1 múltiplo de @rotate_every pide "Connection: close": el
  # servidor contesta y cierra, y el pool abre otra cuando la necesita.
  #
  # Es por cantidad, no por tiempo: a más carga, más conexiones abiertas y más
  # rotación. No es una conexión por pedido: a 2000 pedidos/s son 40 nuevas
  # por segundo.
  def rotate(client, n) do
    if rem(n + 1, @rotate_every) == 0, do: Req.Request.put_header(client, "connection", "close"), else: client
  end

  @doc false
  # Elige la operación según la mezcla (porcentajes) y un número al azar en [0, 1)
  def pick_op(mix, r) do
    total = Enum.sum(Map.values(mix))
    target = r * total

    mix
    |> Enum.sort()
    |> Enum.reduce_while(0, fn {op, weight}, acc ->
      if target < acc + weight, do: {:halt, op}, else: {:cont, acc + weight}
    end)
    |> case do
      op when is_binary(op) -> op
      _ -> mix |> Enum.max_by(&elem(&1, 1)) |> elem(0)
    end
  end

  @doc false
  def pick_flight([hot | _] = flights, hot_ratio, r) do
    if r < hot_ratio, do: hot, else: Enum.random(flights)
  end

  @doc false
  def run_op("reserve", ctx) do
    rid = "#{ctx.run}-r#{System.unique_integer([:positive])}"
    user = "lab-u#{:rand.uniform(1_000)}"

    timed("reserve", ctx.flight, fn ->
      Req.post(ctx.client, url: "/flights/#{ctx.flight}/reservations", json: %{reservation_id: rid, user_id: user})
    end)
    |> tap(fn result -> if result.category == "ok", do: :ets.insert(@pending, {ctx.flight, rid}) end)
    |> Map.delete(:body)
  end

  def run_op("assign", ctx) do
    case pop_pending(ctx.flight) do
      nil ->
        run_op("reserve", ctx)

      rid ->
        result =
          timed("assign", ctx.flight, fn ->
            Req.post(ctx.client, url: "/flights/#{ctx.flight}/reservations/#{rid}/seats", json: %{seats: ["any"]})
          end)

        case result do
          %{category: "ok", body: %{"assigned" => seats}} -> History.confirmed(ctx.flight, rid, seats)
          # El nodo del vuelo la rechazó por su capacidad simulada antes de
          # pasarla a Raft: seguro que no se aplicó (no es incierta)
          %{category: "503:saturated"} -> :ok
          # No sabemos si se aplicó: Raft pudo confirmarla igual
          %{category: "503:" <> _} -> History.uncertain(ctx.flight, rid)
          %{category: "error:" <> _} -> History.uncertain(ctx.flight, rid)
          _ -> :ok
        end

        Map.delete(result, :body)
    end
  end

  def run_op("get", ctx) do
    timed("get", ctx.flight, fn -> Req.get(ctx.client, url: "/flights/#{ctx.flight}") end) |> Map.delete(:body)
  end

  defp timed(op, flight, fun) do
    start = System.monotonic_time()
    response = fun.()
    ms = System.convert_time_unit(System.monotonic_time() - start, :native, :millisecond)
    Map.merge(%{op: op, flight: flight, ms: ms}, categorize(response))
  end

  @doc false
  # Qué pasó con un pedido, en una categoría para las estadísticas
  def categorize({:ok, %Req.Response{status: status, body: body}}) when status in 200..299,
    do: %{category: "ok", status: status, body: body}

  def categorize({:ok, %Req.Response{status: 503, body: body}}),
    do: %{category: "503:#{reason(body)}", status: 503}

  def categorize({:ok, %Req.Response{status: status}}) when status in [409, 410, 422],
    do: %{category: "negocio:#{status}", status: status}

  def categorize({:ok, %Req.Response{status: status}}), do: %{category: "http:#{status}", status: status}

  def categorize({:error, exception}) when is_exception(exception),
    do: %{category: "error:#{error_kind(exception)}", status: nil}

  defp reason(%{"reason" => reason}), do: reason
  defp reason(_), do: "?"

  defp error_kind(%{reason: reason}) when is_atom(reason), do: reason
  defp error_kind(exception), do: exception.__struct__ |> Module.split() |> List.last()

  defp pop_pending(flight) do
    case :ets.match_object(@pending, {flight, :_}, 1) do
      {[{^flight, rid} = row], _} ->
        :ets.delete_object(@pending, row)
        rid

      _ ->
        nil
    end
  end

  # --- Estadísticas ------------------------------------------------------------

  defp new_window, do: %{results: [], skipped: 0}
  defp new_totals, do: %{requests: 0, by_category: %{}}

  defp record(state, result) do
    totals = %{
      requests: state.totals.requests + 1,
      by_category: Map.update(state.totals.by_category, result.category, 1, &(&1 + 1))
    }

    %{state | window: %{state.window | results: [result | state.window.results]}, totals: totals}
  end

  @doc false
  def stats(state) do
    results = state.window.results
    latencies = results |> Enum.map(& &1.ms) |> Enum.reject(&is_nil/1) |> Enum.sort()

    %{
      run: state.run,
      elapsed_s: div(System.os_time(:millisecond) - state.started_at, 1_000),
      rate_target: state.config["rate"],
      completed: length(results),
      skipped: state.window.skipped,
      inflight: map_size(state.inflight),
      by_category: Enum.frequencies_by(results, & &1.category),
      by_op: Enum.frequencies_by(results, & &1.op),
      by_flight: by_flight(results),
      latency_ms: %{
        p50: percentile(latencies, 0.50),
        p95: percentile(latencies, 0.95),
        p99: percentile(latencies, 0.99),
        max: List.last(latencies)
      }
    }
  end

  # Lo mismo, por vuelo: lo dibuja el dashboard en la línea de cada vuelo.
  # "Sin respuesta" (timeout, conexión) solo lo sabe el cliente: el cluster
  # nunca se entera de un pedido que no contestó
  defp by_flight(results) do
    results
    |> Enum.filter(&is_binary(Map.get(&1, :flight)))
    |> Enum.group_by(& &1.flight)
    |> Map.new(fn {flight, rs} ->
      counts = Enum.frequencies_by(rs, &kind_of(&1.category))
      latencies = rs |> Enum.map(& &1.ms) |> Enum.reject(&is_nil/1) |> Enum.sort()

      {flight,
       %{
         rps: length(rs),
         ok: Map.get(counts, :ok, 0),
         rejected: Map.get(counts, :rejected, 0),
         unavailable: Map.get(counts, :unavailable, 0),
         no_answer: Map.get(counts, :no_answer, 0),
         error: Map.get(counts, :error, 0),
         # Parte de `unavailable`: rechazados por la capacidad simulada del nodo
         saturated: Enum.count(rs, &(&1.category == "503:saturated")),
         p99_ms: percentile(latencies, 0.99)
       }}
    end)
  end

  defp kind_of("ok"), do: :ok
  defp kind_of("negocio:" <> _), do: :rejected
  defp kind_of("503:" <> _), do: :unavailable
  defp kind_of("error:" <> _), do: :no_answer
  defp kind_of(_other), do: :error

  @doc false
  def percentile([], _p), do: nil
  def percentile(sorted, p), do: Enum.at(sorted, min(length(sorted) - 1, trunc(p * length(sorted))))

  defp public(state, with_series) do
    base =
      Map.take(state, [:status, :config, :run, :flights, :started_at, :last, :totals, :error])
      |> Map.put(:inflight, map_size(state.inflight))

    if with_series, do: Map.put(base, :series, Enum.reverse(state.series)), else: base
  end

  # --- Preparación -------------------------------------------------------------

  defp reused_run([first | _] = ids) do
    case Regex.run(~r/^(LAB-\d+)-\d+$/, first) do
      [_, run] -> if Enum.all?(ids, &String.starts_with?(&1, run <> "-")), do: run
      _ -> nil
    end
  end

  defp reused_run(_), do: nil

  # Después de un desastre: los vuelos que ya lidera contingencia, sin crear ni borrar
  defp prepare(_client, _run, %{"reuse" => [_ | _] = flights}), do: {:ok, flights}

  defp prepare(_client, _run, %{"reuse" => []}),
    do: {:error, "la región principal no tiene pods y contingencia no lidera ningún vuelo: sin la principal no se pueden crear vuelos (no hay mayoría de votantes). Volvé a la región principal"}

  defp prepare(client, run, config) do
    flights = for i <- 1..config["flights"], do: "#{run}-#{i}"
    capacity = config["capacity"]

    results =
      for id <- flights do
        Req.post(client,
          url: "/flights",
          receive_timeout: 15_000,
          json: %{
            id: id, airline: "Laboratorio", origin: "EZE", destination: "MAD",
            departs_at: "2099-01-20T22:00:00Z", offer_ends_at: "2099-01-10T18:00:00Z",
            capacity: %{window: capacity, aisle: capacity, middle: capacity}
          }
        )
      end

    case Enum.find(results, &(not match?({:ok, %Req.Response{status: 201}}, &1))) do
      # Recién con los vuelos nuevos creados se borran los de cargas anteriores
      # (si no se pidió dejarlos): si la carga no puede arrancar, no se pierde
      # nada. Pasó después de un desastre: borraba los vuelos que atendía
      # contingencia y después no podía crear los nuevos en la principal caída.
      # Un vuelo que no se pudo borrar no frena la carga: queda en gris
      nil ->
        if config["delete_old"], do: delete_old_flights(run)
        {:ok, flights}
      {:ok, %Req.Response{status: s, body: b}} -> {:error, "no se pudo crear un vuelo: HTTP #{s} #{inspect(b)}"}
      {:error, e} -> {:error, "no se pudo crear un vuelo: #{Exception.message(e)}"}
    end
  end

  defp client(target) do
    base = if target == "contingencia", do: Application.get_env(:lab, :dr_target), else: Application.get_env(:lab, :target)
    Req.new(base_url: base, finch: [name: Lab.Finch], retry: false, receive_timeout: 5_000)
  end

  @doc false
  def validate(config) do
    cond do
      not (is_number(config["rate"]) and config["rate"] > 0 and config["rate"] <= 2_000) ->
        {:error, "rate: pedidos por segundo, entre 1 y 2000"}

      not (is_integer(config["flights"]) and config["flights"] in 1..50) ->
        {:error, "flights: entre 1 y 50 vuelos"}

      not (is_integer(config["capacity"]) and config["capacity"] in 1..10_000) ->
        {:error, "capacity: asientos de cada tipo, entre 1 y 10000"}

      not (is_number(config["hot"]) and config["hot"] >= 0 and config["hot"] <= 1) ->
        {:error, "hot: proporción de pedidos al primer vuelo, entre 0 y 1"}

      not valid_mix?(config["mix"]) ->
        {:error, "mix: porcentajes para reserve, assign y get (al menos uno mayor a 0)"}

      not (is_nil(config["duration_s"]) or (is_integer(config["duration_s"]) and config["duration_s"] > 0)) ->
        {:error, "duration_s: segundos (o null para que siga hasta pararla)"}

      config["target"] not in ["principal", "contingencia"] ->
        {:error, "target: principal o contingencia"}

      not (is_nil(config["reuse"]) or (is_list(config["reuse"]) and Enum.all?(config["reuse"], &is_binary/1))) ->
        {:error, "reuse: lista de vuelos que ya existen (la arma el lab después de un desastre)"}

      not is_boolean(config["delete_old"]) ->
        {:error, "delete_old: true para borrar antes los vuelos de cargas anteriores, false para dejarlos"}

      true ->
        {:ok, config}
    end
  end

  defp valid_mix?(mix) when is_map(mix) do
    Enum.all?(mix, fn {k, v} -> k in ["reserve", "assign", "get"] and is_number(v) and v >= 0 end) and
      Enum.sum(Map.values(mix)) > 0
  end

  defp valid_mix?(_), do: false
end

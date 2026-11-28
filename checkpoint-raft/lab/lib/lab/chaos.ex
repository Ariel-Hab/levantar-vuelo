defmodule Lab.Chaos do

  @moduledoc """
  Las fallas que el laboratorio sabe inyectar. Cada una tiene un id, sus
  parámetros, una descripción (la muestra el dashboard) y la hipótesis que
  pone a prueba, en el espíritu de chaos engineering.

  Los parámetros se validan contra la topología actual: solo se puede matar un
  pod que existe o apagar una máquina que existe. Nunca se pasa texto del
  pedido a una shell (ver `Lab.Shell`).

  Cada acción emite un evento `chaos` al empezar y otro al terminar, con el
  resultado y cuánto tardó.
  """

  alias Lab.{Autoscaler, Cluster, EventHub, Infra}


  # La capacidad que fija autoscaler_on si estaba apagada (pedidos/s por nodo)
  @default_capacity 40

  @actions [
    %{id: "reset", params: %{},
      title: "Reiniciar el sistema (dejarlo como al principio)",
      description: "Para la carga, apaga el HPA, cura la red y el enlace con contingencia, pone los relojes en hora, prende y reabre las máquinas, " <>
                     "vuelve a 3 pods principales (si hubo un desastre, es la vuelta) y deja el autoescalador del lab prendido con #{@default_capacity} pedidos/s por nodo, como arranca el lab. No borra vuelos.",
      hypothesis: "En un par de minutos queda todo como al arrancar: 3 nodos principales y contingencia de respaldo."},
    %{id: "kill_pod", params: %{"pod" => "string", "force" => "boolean"},
      title: "Matar un pod",
      description: "Borra el pod (en compose, mata el contenedor). force: de golpe, sin apagado ordenado.",
      hypothesis: "Si era líder de algún vuelo, los otros miembros eligen otro en segundos y no se pierde ninguna venta confirmada."},
    %{id: "kill_leader", params: %{"flight" => "string"},
      title: "Matar al líder de un vuelo",
      description: "Busca qué nodo es líder del vuelo y mata su pod de golpe.",
      hypothesis: "Hay un líder nuevo en un término mayor y el vuelo sigue vendiendo con 2 de 3."},
    %{id: "restart_pod", params: %{"pod" => "string"},
      title: "Reiniciar el contenedor",
      description: "Mismo pod, misma IP: vuelve con su log de Raft del disco.",
      hypothesis: "El miembro vuelve con lo que había votado y confirmado, y se pone al día como seguidor."},
    %{id: "scale", params: %{"replicas" => "integer"},
      title: "Cambiar la cantidad de pods principales",
      description: "Con 1 solo no hay mayoría. Al subir, el rebalanceo les mueve copias y algunos liderazgos a los pods nuevos; " <>
                     "al bajar, conviene de a uno: dos de golpe pueden llevarse 2 de las 3 copias de un vuelo. No anda con el autoescalado prendido.",
      hypothesis: "Con menos de 2 pods principales no se confirma ni se lee nada (CP). Con más de 3, los nuevos reciben copias y lideran ~1/N de los vuelos."},
    %{id: "capacity", params: %{"per_s" => "integer"},
      title: "Fijar la capacidad simulada de cada nodo",
      description: "Pedidos por segundo que atiende cada nodo; 0 = sin límite (como viene). Cada pedido ocupa al nodo de su vuelo 1/N s sin gastar CPU, " <>
                     "y si la cola pasa de 0,5 s de espera se rechaza con 503 \"saturated\". Es la \"CPU\" que mira el autoescalador del lab. Los pods nuevos la copian de sus vecinos.",
      hypothesis: "La utilización de cada nodo sigue a los vuelos que lidera, no a los pedidos que entran por él: un vuelo muy pedido satura al nodo de su líder."},
    %{id: "autoscaler_on", params: %{"target" => "integer", "max" => "integer", "per_s" => "integer"},
      title: "Prender el autoescalador del lab",
      description: "La cuenta del HPA con la utilización simulada, cada 15 s: pods = ⌈pods × utilización / objetivo⌉ (sin cambios dentro del ±10 %), " <>
                     "entre 3 y max (5 por defecto, hasta 6). Sube de a un pod cada 30 s y baja de a uno por minuto, con 2 min de ventana. " <>
                     "Mide la capacidad simulada: si está en 0 (sin límite), primero la fija en per_s (#{@default_capacity} por defecto). Mientras esté prendido, escalar a mano, el desastre y la vuelta quedan bloqueados; no se prende con el HPA prendido.",
      hypothesis: "Con la utilización arriba del objetivo suma pods de a uno. Un pod nuevo suma capacidad recién cuando el rebalanceo le pasa vuelos: ahí baja la utilización."},
    %{id: "autoscaler_off", params: %{},
      title: "Apagar el autoescalador del lab",
      description: "Deja de hacer la cuenta. Los pods que haya quedan (bajar varios de golpe podría dejar vuelos sin mayoría).",
      hypothesis: nil},
    %{id: "autoscale_on", params: %{}, only: "kind",
      title: "Prender el autoescalado (HPA)",
      description: "Instala metrics-server si falta y aplica k8s/extras/hpa.yaml: de 3 a 6 pods según la CPU (objetivo 60 %). " <>
                     "Sube de a un pod cada 30 s y baja de a uno por minuto. Mientras esté prendido, escalar a mano, el desastre y la vuelta quedan bloqueados. " <>
                     "Ojo: todos los pods comparten la CPU de la máquina; para estudiar el autoescalado conviene el autoescalador del lab.",
      hypothesis: "Con carga sostenida la CPU pasa el 60 % y el HPA suma pods de a uno. Al parar la carga, saca uno por minuto " <>
                    "y ningún vuelo queda sin mayoría: Membership repone cada copia antes de la baja siguiente."},
    %{id: "autoscale_off", params: %{}, only: "kind",
      title: "Apagar el autoescalado",
      description: "Borra el HPA. Los pods que haya quedan (bajar varios de golpe podría dejar vuelos sin mayoría); metrics-server sigue instalado.",
      hypothesis: nil},
    %{id: "stop_machine", params: %{"machine" => "string"}, only: "kind",
      title: "Apagar una máquina",
      description: "docker stop del contenedor de kind que hace de máquina.",
      hypothesis: "Los vuelos eligen líder en segundos; Kubernetes tarda más de un minuto en reemplazar el pod."},
    %{id: "start_machine", params: %{"machine" => "string"}, only: "kind",
      title: "Prender una máquina", description: "docker start de la máquina.", hypothesis: nil},
    %{id: "drain_machine", params: %{"machine" => "string"}, only: "kind",
      title: "Vaciar una máquina (drain)",
      description: "Saca sus pods respetando el PDB y la cierra a pods nuevos, como en un mantenimiento.",
      hypothesis: "El PDB deja sacar un pod por vez: si vaciás otra máquina enseguida, espera a que el reemplazo esté listo. " <>
                    "Y un pod que arranca recién se declara listo cuando ningún vuelo espera una reparación: ningún vuelo debería quedar sin mayoría (medilo)."},
    %{id: "uncordon_machine", params: %{"machine" => "string"}, only: "kind",
      title: "Reabrir una máquina", description: "kubectl uncordon: vuelve a recibir pods nuevos.", hypothesis: nil},
    %{id: "cut_dr", params: %{},
      title: "Cortar el enlace con contingencia",
      description: "iptables: contingencia deja de ver a la región principal (los clientes siguen llegando a las dos).",
      hypothesis: "La región principal sigue vendiendo; contingencia queda atrás (lo que se perdería en un desastre)."},
    %{id: "heal_dr", params: %{},
      title: "Reconectar contingencia", description: "Borra las reglas del corte.",
      hypothesis: "Contingencia se pone al día sola."},
    %{id: "isolate_node", params: %{"pod" => "string"}, only: "kind",
      title: "Aislar un nodo (vivo, sin red con los demás)",
      description: "iptables en su máquina: se descarta todo lo que va y viene entre ese pod y los otros pods. El proceso sigue andando y el lab le sigue llegando.",
      hypothesis: "Los vuelos que tienen mayoría del otro lado eligen otro líder en segundos. Si el aislado era líder, puede seguir creyéndolo, pero no confirma nada: no hay dos ventas del mismo asiento."},
    %{id: "net_loss", params: %{"pod" => "string", "loss_pct" => "integer"}, only: "kind",
      title: "Hacer que un nodo pierda paquetes",
      description: "iptables descarta al azar ese porcentaje de lo que va y viene entre el pod y los otros pods (no hay latencia de verdad: el kernel de Docker Desktop no trae netem). TCP reenvía lo perdido, así que se ve como demoras y cortes.",
      hypothesis: "Con poca pérdida, sus vuelos andan más lentos. Con mucha (70 % o más), dejan de escucharlo: si lideraba, se elige otro líder, y puede ir y volver."},
    %{id: "heal_node", params: %{"pod" => "string"}, only: "kind",
      title: "Curar la red de un nodo",
      description: "Borra las reglas de aislamiento o de pérdida de ese pod.",
      hypothesis: "Vuelve como seguidor, se pone al día, y el rebalanceo le puede devolver liderazgos."},
    %{id: "heal_network", params: %{}, only: "kind",
      title: "Curar la red de todos los nodos",
      description: "Borra las reglas de aislamiento y de pérdida de todos los pods.",
      hypothesis: "Todos vuelven a verse; los que estaban aislados se ponen al día como seguidores."},
    %{id: "clock", params: %{"node" => "string", "skew_ms" => "integer"},
      title: "Desfasar el reloj de un nodo",
      description: "Solo para el código que lee la hora (fin de la oferta, edad de la copia).",
      hypothesis: "Las ventas no cambian: Raft no usa el reloj para decidir. Cambian el fin de la oferta y las horas de los eventos."},
    %{id: "delete_old_flights", params: %{},
      title: "Borrar los vuelos de cargas anteriores",
      description: "Borra los vuelos LAB-<corrida>-<n> que no son de la carga actual (los grises): su grupo Raft en todos los nodos, con sus datos. " <>
                     "Con líder, con un comando de Raft que cada miembro aplica y se borra; sin mayoría, a la fuerza en cada nodo. No toca vuelos que no empiecen con LAB-. " <>
                     "Arrancar una carga ya lo hace, salvo que pidas dejarlos.",
      hypothesis: "Cada vuelo es un grupo Raft que gasta CPU aunque nadie le pida (latidos del líder, la revisión de Membership): con menos vuelos, los pods en reposo gastan menos."},
    %{id: "promote", params: %{},
      title: "Promover contingencia (sin apagar la principal)",
      description: "Contingencia queda como única votante de cada vuelo. Si la principal está viva: cerebro partido.",
      hypothesis: "Con el enlace cortado, quedan dos líderes vendiendo el mismo vuelo."},
    %{id: "disaster", params: %{},
      title: "Declarar el desastre",
      description: "Apaga y borra la región principal (con sus logs) y después promueve contingencia. Si había un autoescalado prendido, lo apaga antes (la vuelta lo prende).",
      hypothesis: "Contingencia sigue vendiendo con lo que tenía; lo que no le había llegado se pierde (RPO)."},
    %{id: "failback", params: %{},
      title: "Volver a la región principal",
      description: "Levanta 3 pods principales nuevos y vuelve a prender el autoescalador del lab.",
      hypothesis: "Membership les copia los vuelos, el liderazgo vuelve a la región principal y contingencia vuelve a no votar."}
  ]

  @doc "Las acciones disponibles en el entorno actual."
  def catalog do
    infra = Infra.impl().name()
    for a <- @actions, a[:only] in [nil, infra], do: Map.delete(a, :only)
  end

  @doc """
  Corre una acción. Devuelve `{:ok, mensaje}` o `{:error, mensaje}`. Si
  `async: true`, la corre en otra tarea y devuelve enseguida `{:ok, :started}`.
  """
  def run(id, params, opts \\ []) do
    case Enum.find(catalog(), &(&1.id == id)) do
      nil ->
        case Enum.find(@actions, &(&1.id == id)) do
          %{only: only} -> {:error, "#{id} solo se puede en #{only}; el lab está corriendo contra #{Infra.impl().name()}"}
          _ -> {:error, "no existe la acción #{id}"}
        end

      _action ->
        if opts[:async] do
          Task.Supervisor.start_child(Lab.TaskSup, fn -> execute(id, params) end)
          {:ok, :started}
        else
          execute(id, params)
        end
    end
  end

  defp execute(id, params) do
    EventHub.emit(:chaos, %{action: id, params: params, status: "empezó"})
    start = System.monotonic_time()

    result =
      try do
        do_run(id, params)
      rescue
        e -> {:error, Exception.message(e)}
      end

    ms = System.convert_time_unit(System.monotonic_time() - start, :native, :millisecond)
    {status, message} = result
    EventHub.emit(:chaos, %{action: id, params: params, status: Atom.to_string(status), message: message, ms: ms})
    Cluster.refresh()
    result
  end

  # --- Acciones ----------------------------------------------------------------

  defp do_run("kill_pod", %{"pod" => name} = params) do
    with {:ok, _pod} <- find_pod(name), do: infra().kill_pod(name, Map.get(params, "force", true) != false)
  end

  defp do_run("kill_leader", %{"flight" => flight}) do
    with {:ok, leader} <- leader_of(flight),
         {:ok, pod} <- pod_of_node(leader) do
      with {:ok, out} <- infra().kill_pod(pod.name, true), do: {:ok, "líder #{leader} (#{pod.name}): #{out}"}
    end
  end

  defp do_run("restart_pod", %{"pod" => name}) do
    with {:ok, _pod} <- find_pod(name), do: infra().restart_pod(name)
  end

  defp do_run("scale", %{"replicas" => n}) when is_integer(n) and n in 0..6 do
    with :ok <- no_autoscale(), do: infra().scale_main(n)
  end

  defp do_run("scale", _), do: {:error, "replicas: entre 0 y 6"}

  defp do_run("autoscale_on", _) do
    if Autoscaler.on?(),
      do: {:error, "apagá el autoescalador del lab primero (autoscaler_off): los dos a la vez se pelearían por la cantidad de pods"},
      else: infra().set_autoscale(true)
  end

  defp do_run("autoscale_off", _), do: infra().set_autoscale(false)

  defp do_run("capacity", %{"per_s" => n}) when is_integer(n) and n in 0..10_000 do
    # A las dos regiones: con el enlace cortado, la principal no llega a
    # contingencia (y en un desastre solo queda contingencia)
    nodes =
      [Application.get_env(:lab, :target), Application.get_env(:lab, :dr_target)]
      |> Enum.reject(&is_nil/1)
      |> Enum.flat_map(fn base ->
        case Req.post(base <> "/debug/capacity", json: %{per_s: n}, finch: [name: Lab.Finch], retry: false, receive_timeout: 5_000) do
          {:ok, %Req.Response{status: 200, body: %{"nodes" => nodes}}} -> for %{"ok" => true, "node" => node} <- nodes, do: node
          _ -> []
        end
      end)
      |> Enum.uniq()

    cond do
      nodes == [] -> {:error, "ningún sitio contestó (¿la app es de antes de la capacidad simulada?)"}
      n == 0 -> {:ok, "capacidad simulada apagada (sin límite) en #{length(nodes)} nodos"}
      true -> {:ok, "capacidad simulada: #{n} pedidos/s por nodo, en #{length(nodes)} nodos"}
    end
  end

  defp do_run("capacity", _), do: {:error, "per_s: pedidos por segundo de cada nodo, entre 0 (sin límite) y 10000"}

  # infra().autoscale() es el HPA: nil en compose, donde no hay
  defp do_run("autoscaler_on", params) do
    if match?(%{on: true}, infra().autoscale()) do
      {:error, "apagá el HPA primero (autoscale_off): los dos a la vez se pelearían por la cantidad de pods"}
    else
      with {:ok, opts} <- Autoscaler.options(params),
           {:ok, cap} <- ensure_capacity(params),
           {:ok, msg} <- Autoscaler.turn_on(opts) do
        {:ok, Enum.join(Enum.reject([msg, cap], &is_nil/1), "; ")}
      end
    end
  end

  defp do_run("autoscaler_off", _), do: Autoscaler.turn_off()

  defp do_run("stop_machine", %{"machine" => name}) do
    with {:ok, _} <- find_machine(name), do: infra().stop_machine(name)
  end

  defp do_run("start_machine", %{"machine" => name}) do
    with {:ok, _} <- find_machine(name), do: infra().start_machine(name)
  end

  defp do_run("drain_machine", %{"machine" => name}) do
    with {:ok, _} <- find_machine(name), do: infra().drain_machine(name)
  end

  defp do_run("uncordon_machine", %{"machine" => name}) do
    with {:ok, _} <- find_machine(name), do: infra().uncordon_machine(name)
  end

  # Las fallas de red toman un pod o un vuelo ("flight": el pod de su líder,
  # como kill_leader; lo usan los experimentos)
  defp do_run("isolate_node", params) do
    with {:ok, pod} <- target_pod(params) do
      with {:ok, out} <- infra().net_fault(pod, :isolate), do: {:ok, "#{pod.name}: #{out}"}
    end
  end

  defp do_run("net_loss", %{"loss_pct" => pct} = params) when is_integer(pct) and pct in 1..100 do
    with {:ok, pod} <- target_pod(params) do
      with {:ok, out} <- infra().net_fault(pod, {:loss, pct}), do: {:ok, "#{pod.name}: #{out}"}
    end
  end

  defp do_run("net_loss", _), do: {:error, "loss_pct: porcentaje de paquetes que se pierden, entre 1 y 100"}

  defp do_run("heal_node", params) do
    with {:ok, pod} <- target_pod(params), do: infra().net_heal(pod)
  end

  # Todos los pods: lo que haya quedado puesto (también de pods que ya no están)
  defp do_run("heal_network", _) do
    with {:ok, %{pods: pods}} <- infra().topology() do
      results = for %{ip: ip, machine: m} = pod <- pods, is_binary(ip) and is_binary(m), do: infra().net_heal(pod)
      case Enum.find(results, &match?({:error, _}, &1)) do
        nil -> {:ok, "red normal en #{length(results)} pods"}
        error -> error
      end
    end
  end

  defp do_run("cut_dr", _), do: infra().cut_dr()
  defp do_run("heal_dr", _), do: infra().heal_dr()

  defp do_run("clock", %{"node" => node, "skew_ms" => skew}) when is_binary(node) and is_integer(skew) do
    body = %{node: node, skew_ms: skew}

    Enum.find_value([Application.get_env(:lab, :target), Application.get_env(:lab, :dr_target)], fn base ->
      case Req.post(base <> "/debug/clock", json: body, finch: [name: Lab.Finch], retry: false, receive_timeout: 5_000) do
        {:ok, %Req.Response{status: 200}} -> {:ok, "#{node}: reloj desfasado #{skew} ms"}
        {:ok, %Req.Response{status: 400, body: %{"error" => e}}} -> {:error, e}
        _ -> nil
      end
    end) || {:error, "ningún sitio contestó"}
  end

  defp do_run("clock", _), do: {:error, "node (nombre del nodo) y skew_ms (entero) son obligatorios"}

  defp do_run("promote", _), do: promote()

  defp do_run("delete_old_flights", _) do
    case Lab.Load.delete_old_flights() do
      {:ok, %{deleted: 0, failed: []}} ->
        {:ok, "no había vuelos de cargas anteriores"}

      {:ok, %{deleted: n, forced: forced, failed: []}} ->
        {:ok, "se #{if n == 1, do: "borró 1 vuelo", else: "borraron #{n} vuelos"} de cargas anteriores#{forced_text(forced)}"}

      {:ok, %{deleted: n, forced: forced, failed: failed}} ->
        names = failed |> Enum.take(3) |> Enum.map_join("; ", fn {id, why} -> "#{id}: #{why}" end)
        {:error, "se borraron #{n}#{forced_text(forced)}, pero #{length(failed)} no: #{names}"}

      {:error, _} = error ->
        error
    end
  end

  # Un desastre no espera a que alguien apague el autoescalado: si estaba
  # prendido, lo apaga (si no, volvería a levantar la principal). La vuelta
  # (failback) lo vuelve a prender.
  defp do_run("disaster", _) do
    stopped = stop_autoscaling()

    with {:ok, out} <- infra().destroy_main(),
         {:ok, promoted} <- promote() do
      {:ok, Enum.join(Enum.reject([stopped, out, promoted], &is_nil/1), "; ")}
    end
  end

  # Cada paso se intenta aunque falle otro: el resumen dice qué se hizo
  defp do_run("reset", _) do
    st = if Process.whereis(Cluster), do: Cluster.state(), else: %{}
    main = get_in(st, [:topology, :main]) || %{}
    load_on = Process.whereis(Lab.Load) != nil and match?(%{status: s} when s in [:running, :preparing], safe(&Lab.Load.summary/0))
    caps = for %{"site" => "principal", "capacity" => %{"per_s" => n}} <- get_in(st, [:cluster, "nodes"]) || [], do: n

    # Cada paso dice qué cambió; :nada si ya estaba como al principio
    steps =
      [
        {"se paró la carga", fn -> if load_on, do: Lab.Load.stop(), else: :nada end},
        {"se apagó el HPA", fn -> if match?(%{on: true}, infra().autoscale()), do: infra().set_autoscale(false), else: :nada end},
        {"se curó la red", fn -> if (st[:network] || %{}) != %{}, do: do_run("heal_network", %{}), else: :nada end},
        {"se reconectó contingencia", fn -> if infra().dr_cut?(), do: infra().heal_dr(), else: :nada end},
        {"relojes en hora", fn -> reset_clocks() end},
        {"máquinas prendidas y abiertas", fn -> reset_machines() end},
        {"vuelve a 3 pods principales", fn -> if main[:desired] != 3, do: infra().scale_main(3), else: :nada end},
        # Como arranca el lab: el autoescalador prendido, con la capacidad de por defecto
        {"autoescalador prendido con #{@default_capacity}/s por nodo",
         fn -> if Autoscaler.on?() and caps != [] and Enum.all?(caps, &(&1 == @default_capacity)), do: :nada,
                 else: do_run("autoscaler_on", %{"per_s" => @default_capacity}) end}
      ]

    results =
      for {name, step} <- steps do
        case safe(step) do
          :nada -> nil
          {:error, msg} -> "#{name}: falló (#{msg})"
          _ -> name
        end
      end

    case Enum.reject(results, &is_nil/1) do
      [] -> {:ok, "no había nada que cambiar: ya estaba como al principio (3 pods, sin carga, sin fallas, autoescalador prendido)"}
      done -> {:ok, Enum.join(done, ", ")}
    end
  end

  defp do_run("failback", _) do
    with :ok <- no_autoscale(),
         {:ok, out} <- infra().scale_main(3) do
      # Como arranca el lab: con el autoescalador prendido
      case do_run("autoscaler_on", %{}) do
        {:ok, _} -> {:ok, "#{out}; autoescalador prendido"}
        {:error, why} -> {:ok, "#{out}; no se pudo prender el autoescalador (#{why})"}
      end
    end
  end

  defp do_run(id, _params), do: {:error, "parámetros inválidos para #{id}"}

  # El autoescalador mide la utilización de la capacidad simulada: con la
  # capacidad en 0 (sin límite) no hay nada que medir y nunca escalaría. Si se
  # pasa per_s, se fija esa; si no, y está en 0, la de por defecto. Una que ya
  # estaba fijada se respeta.
  defp ensure_capacity(params) do
    case Map.get(params, "per_s") do
      n when is_integer(n) and n in 1..10_000 -> do_run("capacity", %{"per_s" => n})
      nil -> if capacity_off?(), do: do_run("capacity", %{"per_s" => @default_capacity}), else: {:ok, nil}
      _ -> {:error, "per_s: pedidos por segundo de cada nodo, entre 1 y 10000"}
    end
  end

  # Ningún nodo principal tiene capacidad fijada. Sin Lab.Cluster (en los
  # tests) o sin nodos leídos, no se sabe: se deja como está
  defp capacity_off? do
    nodes = if Process.whereis(Lab.Cluster), do: get_in(Lab.Cluster.state(), [:cluster, "nodes"]) || [], else: []
    nodes != [] and not Enum.any?(nodes, &match?(%{"site" => "principal", "capacity" => %{"per_s" => n}} when n > 0, &1))
  end

  # Con un autoescalado prendido (el HPA o el del lab), él es el dueño de la
  # cantidad de pods principales: deshace un scale en ~15 s y se pelearía con
  # el desastre (que necesita 0 pods y que nadie los vuelva a crear) y con la
  # vuelta. Esas acciones fallan con un mensaje claro en vez de apagarlo sin
  # avisar: así se ve el conflicto y el que decide apagarlo es el usuario.
  defp stop_autoscaling do
    lab = if Autoscaler.on?(), do: Autoscaler.turn_off() && "apagué el autoescalador del lab"
    hpa = if match?(%{on: true}, infra().autoscale()), do: infra().set_autoscale(false) && "apagué el HPA"

    case Enum.reject([lab, hpa], &(&1 in [nil, false])) do
      [] -> nil
      done -> Enum.join(done, " y ")
    end
  end

  defp safe(fun) do
    fun.()
  rescue
    e -> {:error, Exception.message(e)}
  catch
    :exit, reason -> {:error, inspect(reason)}
  end

  defp reset_clocks do
    nodes = get_in(Cluster.state(), [:cluster, "nodes"]) || []

    case for(%{"node" => n, "reachable" => true, "clock" => %{"skew_ms" => s}} <- nodes, s != 0, do: do_run("clock", %{"node" => n, "skew_ms" => 0})) do
      [] -> :nada
      results -> Enum.find(results, {:ok, "relojes"}, &match?({:error, _}, &1))
    end
  end

  # Prende las máquinas apagadas y reabre las vaciadas (solo kind)
  defp reset_machines do
    with {:ok, %{machines: machines}} <- infra().topology() do
      results =
        for(%{running: false, name: n} <- machines, do: infra().start_machine(n)) ++
          for(%{schedulable: false, name: n} <- machines, do: infra().uncordon_machine(n))

      if results == [], do: :nada, else: Enum.find(results, {:ok, "máquinas"}, &match?({:error, _}, &1))
    end
  end

  defp no_autoscale do
    cond do
      Autoscaler.on?() ->
        {:error, "apagá el autoescalador del lab primero (autoscaler_off): mientras está prendido, él decide cuántos pods principales hay y desharía esto"}

      match?(%{on: true}, infra().autoscale()) ->
        {:error, "apagá el autoescalado primero (autoscale_off): con el HPA prendido, él decide cuántos pods principales hay y desharía esto"}

      true ->
        :ok
    end
  end

  defp promote do
    with {:ok, %{pods: pods}} <- infra().topology(),
         %{} = dr <- Enum.find(pods, &(&1.site == :contingencia and &1.ready)) || {:error, "no hay pod de contingencia listo"} do
      infra().rpc(dr, "LevantarVuelo.Contingencia.promote()")
    end
  end

  # --- Validación contra la topología -----------------------------------------

  defp find_pod(name) do
    with {:ok, %{pods: pods}} <- infra().topology() do
      case Enum.find(pods, &(&1.name == name)) do
        nil -> {:error, "no hay un pod que se llame #{name}"}
        pod -> {:ok, pod}
      end
    end
  end

  defp find_machine(name) do
    with {:ok, %{machines: machines}} <- infra().topology() do
      case Enum.find(machines, &(&1.name == name and not Map.get(&1, :control_plane, false))) do
        nil -> {:error, "no hay una máquina (worker) que se llame #{name}"}
        machine -> {:ok, machine}
      end
    end
  end

  defp target_pod(%{"pod" => name}) when is_binary(name) and name != "", do: find_pod(name)

  defp target_pod(%{"flight" => flight}) when is_binary(flight) do
    with {:ok, leader} <- leader_of(flight), do: pod_of_node(leader)
  end

  defp target_pod(_), do: {:error, "falta pod (o flight, para el pod de su líder)"}

  defp pod_of_node(erlang_node) do
    with {:ok, %{pods: pods}} <- infra().topology() do
      case Enum.find(pods, &(&1.erlang_node == erlang_node)) do
        nil -> {:error, "no encontré el pod del nodo #{erlang_node}"}
        pod -> {:ok, pod}
      end
    end
  end

  # El líder según los nodos que reportan el vuelo en el último estado
  defp leader_of(flight) do
    case Cluster.state() do
      %{cluster: %{"nodes" => nodes}} ->
        leader =
          Enum.find_value(nodes, fn node ->
            Enum.find_value(node["flights"] || [], fn
              %{"id" => ^flight, "raft_state" => "leader"} -> node["node"]
              _ -> nil
            end)
          end)

        if leader, do: {:ok, leader}, else: {:error, "no se conoce el líder de #{flight}"}

      _ ->
        {:error, "todavía no hay estado del cluster"}
    end
  end

  defp forced_text(0), do: ""
  defp forced_text(1), do: " (1 sin mayoría: a la fuerza)"
  defp forced_text(n), do: " (#{n} sin mayoría: a la fuerza)"

  defp infra, do: Infra.impl()
end

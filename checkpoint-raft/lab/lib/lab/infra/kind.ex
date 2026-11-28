defmodule Lab.Infra.Kind do
  @moduledoc """
  El cluster de Kubernetes de `k8s/up.sh` (kind). Usa `kubectl` contra el
  contexto `kind-levantar-vuelo-raft`, y `docker` para las máquinas, que en kind
  son contenedores.

  Hace lo mismo que `k8s/contingencia.sh` y `k8s/autoscale.sh`; los comandos
  son los mismos, así que se pueden repetir a mano.
  """
  @behaviour Lab.Infra

  alias Lab.{Infra, Shell}

  @main_app "levantar-vuelo"
  @dr_app "levantar-vuelo-contingencia"
  @tag "levantar-vuelo-corte"
  # Las fallas de red de un nodo (net_fault/2) y el rango de IPs de los pods
  @net_tag "levantar-vuelo-red"
  @pods_cidr "10.244.0.0/16"

  # El mismo release fijo de metrics-server que k8s/autoscale.sh
  @metrics_server "https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.7.2/components.yaml"
  # En kind los kubelets usan certificados autofirmados: metrics-server tiene
  # que saltear la verificación para pedirles las mediciones
  @insecure_tls ~s([{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}])

  @impl true
  def name, do: "kind"

  # --- Topología ---------------------------------------------------------------

  @impl true
  def topology do
    with {:ok, nodes} <- kubectl_json(["get", "nodes"]),
         {:ok, pods} <- kubectl_json(["get", "pods"]) do
      running = machine_containers()

      {:ok,
       %{
         machines: Enum.map(nodes["items"], &machine(&1, running)),
         pods: pods["items"] |> Enum.map(&pod/1) |> Enum.reject(&is_nil/1),
         main: deployment_status(),
         autoscale: autoscale()
       }}
    end
  end

  # Pods principales deseados contra listos. Si no se puede leer, nil: la
  # topología sale igual
  defp deployment_status do
    case kubectl_json(["get", "deployment", @main_app]) do
      {:ok, %{"spec" => spec} = d} -> %{desired: spec["replicas"] || 0, ready: get_in(d, ["status", "readyReplicas"]) || 0}
      _ -> nil
    end
  end

  @doc false
  def machine(item, running) do
    name = item["metadata"]["name"]
    labels = item["metadata"]["labels"] || %{}
    conditions = get_in(item, ["status", "conditions"]) || []

    %{
      name: name,
      site: labels["sitio"],
      control_plane: Map.has_key?(labels, "node-role.kubernetes.io/control-plane"),
      ready: Enum.any?(conditions, &(&1["type"] == "Ready" and &1["status"] == "True")),
      # Kubernetes tarda ~1 min en marcar NotReady una máquina apagada; docker lo sabe enseguida
      running: Map.get(running, name, true),
      # false después de kubectl drain (cordon): no recibe pods nuevos
      schedulable: get_in(item, ["spec", "unschedulable"]) != true,
      pod_cidr: get_in(item, ["spec", "podCIDR"])
    }
  end

  @doc false
  def pod(item) do
    app = get_in(item, ["metadata", "labels", "app"])

    if app in [@main_app, @dr_app] do
      ip = get_in(item, ["status", "podIP"])
      status = List.first(get_in(item, ["status", "containerStatuses"]) || []) || %{}
      base = if app == @dr_app, do: "contingencia", else: "levantar"

      %{
        name: item["metadata"]["name"],
        machine: get_in(item, ["spec", "nodeName"]),
        ip: ip,
        erlang_node: ip && "#{base}@#{ip}",
        site: if(app == @dr_app, do: :contingencia, else: :principal),
        phase: get_in(item, ["status", "phase"]),
        ready: status["ready"] == true,
        restarts: status["restartCount"] || 0,
        terminating: get_in(item, ["metadata", "deletionTimestamp"]) != nil,
        # Por qué todavía no corre: ContainerCreating, CrashLoopBackOff… (o nil)
        waiting: get_in(status, ["state", "waiting", "reason"])
      }
    end
  end

  # Estado de los contenedores de kind que hacen de máquinas: %{nombre => corriendo?}
  defp machine_containers do
    case Shell.run("docker", ["ps", "-a", "--filter", "label=io.x-k8s.kind.cluster=#{cluster()}",
                              "--format", "{{.Names}} {{.State}}"]) do
      {:ok, out} ->
        for line <- String.split(out, "\n", trim: true), into: %{} do
          [name, state] = String.split(line, " ", parts: 2)
          {name, String.trim(state) == "running"}
        end

      _ ->
        %{}
    end
  end

  # --- Fallas ------------------------------------------------------------------

  @impl true
  def kill_pod(name, true), do: kubectl(["delete", "pod", name, "--grace-period=0", "--force", "--wait=false"])
  def kill_pod(name, false), do: kubectl(["delete", "pod", name, "--wait=false"])

  # Mata el proceso principal del contenedor: Kubernetes reinicia el contenedor
  # (mismo pod, misma IP, mismo volumen con el log de Raft)
  @impl true
  # La imagen es "slim" y no trae el programa kill: se usa el de la shell
  def restart_pod(name), do: kubectl(["exec", name, "--", "sh", "-c", "kill 1"])

  @impl true
  def scale_main(n), do: kubectl(["scale", "deployment/#{@main_app}", "--replicas=#{n}"])

  @impl true
  def stop_machine(name), do: Shell.run("docker", ["stop", name]) |> Infra.shell_result()

  @impl true
  def start_machine(name), do: Shell.run("docker", ["start", name]) |> Infra.shell_result()

  # Desaloja los pods de a uno, como en un mantenimiento: cada desalojo pasa
  # por el PDB (maxUnavailable 1). Puede esperar a que un reemplazo esté listo
  @impl true
  def drain_machine(name) do
    kubectl(["drain", name, "--ignore-daemonsets", "--delete-emptydir-data", "--timeout=150s"], timeout: 170_000)
  end

  @impl true
  def uncordon_machine(name), do: kubectl(["uncordon", name])

  # En kind, un pod le habla a otro de otra máquina con su propia IP. Todo lo
  # que entra y sale del pod de contingencia pasa por la cadena FORWARD de su
  # máquina: ahí se descarta lo que viene de, o va a, los pods principales.
  @impl true
  def cut_dr do
    with {:ok, %{machines: machines}} <- topology(),
         %{name: dr_machine} <- Enum.find(machines, &(&1.site == "contingencia")) || {:error, "no hay máquina de contingencia"} do
      cidrs = for %{site: "principal", pod_cidr: cidr} when is_binary(cidr) <- machines, do: cidr

      results =
        for cidr <- cidrs, dir <- ["-s", "-d"] do
          Shell.run("docker", ["exec", dr_machine, "iptables", "-I", "FORWARD", dir, cidr,
                               "-m", "comment", "--comment", @tag, "-j", "DROP"])
        end

      summarize(results, "cortado: #{length(cidrs)} rangos de pods principales")
    end
  end

  @impl true
  def heal_dr do
    with {:ok, machine} <- dr_machine(),
         {:ok, rules} <- Shell.run("docker", ["exec", machine, "iptables", "-S", "FORWARD"]) do
      results = for args <- Infra.delete_rules(rules, @tag), do: Shell.run("docker", ["exec", machine, "iptables" | args])
      summarize(results, "reconectado: #{length(results)} reglas borradas")
    else
      {:error, _} = error -> error |> normalize()
    end
  end

  @impl true
  def dr_cut? do
    with {:ok, machine} <- dr_machine(),
         {:ok, rules} <- Shell.run("docker", ["exec", machine, "iptables", "-S", "FORWARD"]) do
      String.contains?(rules, @tag)
    else
      _ -> false
    end
  end

  # Fallas de red de un nodo. El kernel de Docker Desktop (WSL2) no trae netem,
  # así que no hay latencia de verdad (tc netem): lo que hay es iptables, que
  # descarta paquetes. Las reglas van en la cadena FORWARD de la máquina del pod
  # y solo tocan el tráfico con los otros pods (@pods_cidr): el laboratorio le
  # sigue llegando por el NodePort, y se ve qué cree el nodo aislado.
  @impl true
  def net_fault(%{machine: machine, ip: ip} = pod, fault) when is_binary(machine) and is_binary(ip) do
    _ = net_heal(pod)

    {match, comment, text} =
      case fault do
        :isolate ->
          {[], "#{@net_tag}:#{ip}:aislado", "aislado de los otros pods"}

        {:loss, pct} ->
          prob = :erlang.float_to_binary(pct / 100, decimals: 2)
          {["-m", "statistic", "--mode", "random", "--probability", prob],
           "#{@net_tag}:#{ip}:perdida:#{pct}", "pierde el #{pct} % de los paquetes con los otros pods"}
      end

    results =
      for {this, other} <- [{"-s", "-d"}, {"-d", "-s"}] do
        Shell.run("docker", ["exec", machine, "iptables", "-I", "FORWARD", this, ip, other, @pods_cidr] ++
                              match ++ ["-m", "comment", "--comment", comment, "-j", "DROP"])
      end

    summarize(results, "#{ip}: #{text}")
  end

  def net_fault(_pod, _fault), do: {:error, "el pod todavía no tiene IP o máquina"}

  @impl true
  def net_heal(%{machine: machine, ip: ip}) when is_binary(machine) and is_binary(ip) do
    case Shell.run("docker", ["exec", machine, "iptables", "-S", "FORWARD"]) do
      {:ok, rules} ->
        results = for args <- Infra.delete_rules(rules, "#{@net_tag}:#{ip}:"), do: Shell.run("docker", ["exec", machine, "iptables" | args])
        summarize(results, "#{ip}: red normal (#{rules_text(length(results))})")

      error ->
        Infra.shell_result(error)
    end
  end

  def net_heal(_pod), do: {:error, "el pod todavía no tiene IP o máquina"}

  defp rules_text(1), do: "1 regla borrada"
  defp rules_text(n), do: "#{n} reglas borradas"

  # Se leen de las máquinas (no se guardan en el lab): si el lab se reinicia,
  # o el pod se reemplaza, lo que se ve es lo que de verdad está puesto
  @impl true
  def net_faults(machines) do
    machines
    |> Enum.filter(&(&1.running and not Map.get(&1, :control_plane, false)))
    |> Task.async_stream(fn m -> Shell.run("docker", ["exec", m.name, "iptables", "-S", "FORWARD"]) end, timeout: 10_000, on_timeout: :kill_task)
    |> Enum.flat_map(fn
      {:ok, {:ok, rules}} -> Infra.parse_net_faults(rules, @net_tag)
      _ -> []
    end)
    |> Map.new()
  end

  # Apaga la región principal: los pods se borran, y con ellos sus logs (emptyDir)
  @impl true
  def destroy_main do
    with {:ok, _} <- scale_main(0) do
      wait_main_gone(60)
    end
  end

  defp wait_main_gone(0), do: {:error, "los pods principales no terminaron de borrarse en 2 minutos"}

  defp wait_main_gone(tries) do
    case topology() do
      {:ok, %{pods: pods}} ->
        if Enum.any?(pods, &(&1.site == :principal)) do
          Process.sleep(2_000)
          wait_main_gone(tries - 1)
        else
          {:ok, "región principal apagada"}
        end

      error ->
        error
    end
  end

  @impl true
  def rpc(pod, code) do
    with {:ok, cookie} <- cookie() do
      kubectl(["exec", pod.name, "--" | Infra.rpc_args(pod, cookie, code)], timeout: 90_000)
    end
  end

  # --- Autoescalado (HPA) -------------------------------------------------------

  # El HPA de la región principal. --ignore-not-found: sin HPA, sale vacío
  # (apagado) en vez de dar error. Si no se puede leer, nil
  @impl true
  def autoscale do
    case kubectl(["get", "hpa", @main_app, "--ignore-not-found", "-o", "json"]) do
      {:ok, ""} ->
        %{on: false}

      {:ok, out} ->
        case Jason.decode(out) do
          {:ok, %{"items" => []}} -> %{on: false}
          {:ok, %{"spec" => _} = item} -> hpa(item)
          _ -> nil
        end

      _ ->
        nil
    end
  end

  @doc false
  # Lo que el dashboard muestra del HPA: réplicas actuales y deseadas, y la CPU
  # medida contra el objetivo (las dos en % de la CPU que pide cada pod)
  def hpa(item) do
    spec = item["spec"] || %{}
    status = item["status"] || %{}

    %{
      on: true,
      min: spec["minReplicas"] || 1,
      max: spec["maxReplicas"],
      current: status["currentReplicas"],
      desired: status["desiredReplicas"],
      target: cpu_metric(spec["metrics"], "target"),
      # nil hasta que metrics-server mida (~1 min después de prenderlo)
      cpu: cpu_metric(status["currentMetrics"], "current")
    }
  end

  defp cpu_metric(metrics, key) do
    Enum.find_value(metrics || [], fn
      %{"type" => "Resource", "resource" => %{"name" => "cpu"} = r} -> get_in(r, [key, "averageUtilization"])
      _ -> nil
    end)
  end

  # Prender: metrics-server (si falta) y el HPA de k8s/extras/hpa.yaml, igual
  # que `sh k8s/autoscale.sh on`. Apagar: borra el HPA y deja los pods que haya;
  # bajar varios de golpe podría dejar vuelos sin mayoría
  @impl true
  def set_autoscale(true) do
    with {:ok, note} <- ensure_metrics_server(),
         {:ok, _} <- kubectl(["apply", "-f", hpa_file()]) do
      {:ok, "autoescalado prendido: de 3 a 6 pods según la CPU (objetivo 60 %)#{note}"}
    end
  end

  def set_autoscale(false) do
    with {:ok, _} <- kubectl(["delete", "hpa", @main_app, "--ignore-not-found"]) do
      pods =
        case deployment_status() do
          %{desired: n} -> "quedan #{n} pods principales"
          nil -> "quedan los pods que había"
        end

      {:ok, "autoescalado apagado: #{pods} y nadie los cambia solo"}
    end
  end

  # metrics-server mide la CPU de cada pod; kind no lo trae. Se instala una
  # sola vez y queda (kubectl top también lo usa)
  defp ensure_metrics_server do
    case kubectl(["get", "deployment", "metrics-server", "-n", "kube-system", "--ignore-not-found", "-o", "name"]) do
      {:ok, ""} ->
        with {:ok, _} <- kubectl(["apply", "-f", @metrics_server], timeout: 60_000),
             {:ok, _} <- kubectl(["patch", "deployment", "metrics-server", "-n", "kube-system",
                                  "--type=json", "-p", @insecure_tls]) do
          {:ok, "; instalé metrics-server: la primera medición tarda ~1 min"}
        end

      {:ok, _} ->
        {:ok, ""}

      error ->
        error
    end
  end

  # El lab corre desde lab/: el manifiesto está en ../k8s
  defp hpa_file, do: Application.get_env(:lab, :hpa_file, Path.expand("../k8s/extras/hpa.yaml"))

  # --- Helpers -----------------------------------------------------------------

  defp dr_machine do
    case kubectl_json(["get", "nodes", "-l", "sitio=contingencia"]) do
      {:ok, %{"items" => [item | _]}} -> {:ok, item["metadata"]["name"]}
      {:ok, _} -> {:error, "no hay máquina de contingencia"}
      error -> error
    end
  end

  defp cookie do
    with {:ok, encoded} <- kubectl(["get", "secret", "levantar-vuelo-cookie", "-o", "jsonpath={.data.cookie}"]) do
      case Base.decode64(encoded) do
        {:ok, cookie} -> {:ok, cookie}
        :error -> {:error, "no se pudo leer la cookie del Secret"}
      end
    end
  end

  defp kubectl(args, opts \\ []) do
    Shell.run("kubectl", ["--context", context() | args], opts) |> Infra.shell_result()
  end

  defp kubectl_json(args) do
    with {:ok, out} <- kubectl(args ++ ["-o", "json"]) do
      Jason.decode(out) |> normalize()
    end
  end

  defp summarize(results, ok_message) do
    case Enum.find(results, &match?({:error, _}, &1)) do
      nil -> {:ok, ok_message}
      error -> Infra.shell_result(error)
    end
  end

  defp normalize({:ok, _} = ok), do: ok
  defp normalize({:error, %Jason.DecodeError{} = e}), do: {:error, Exception.message(e)}
  defp normalize({:error, message}) when is_binary(message), do: {:error, message}
  defp normalize({:error, other}), do: {:error, inspect(other)}

  defp context, do: Application.get_env(:lab, :kube_context, "kind-levantar-vuelo-raft")
  defp cluster, do: String.replace_prefix(context(), "kind-", "")
end

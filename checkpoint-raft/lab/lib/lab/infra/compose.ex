defmodule Lab.Infra.Compose do
  @moduledoc """
  El cluster de `docker compose up` en checkpoint-raft: 3 contenedores `app`
  (región principal) y uno `contingencia`. Todo con el comando `docker`.

  Es más liviano que kind (no hay Kubernetes ni máquinas) y alcanza para todos
  los experimentos menos los de máquinas.

  Diferencias con kind:

    * **Cortar el enlace:** se hace con iptables dentro del contenedor de
      contingencia, que tiene permiso para tocar su red (`cap_add: NET_ADMIN`
      en docker-compose.yml).
    * **Desastre:** los contenedores principales se **borran**
      (`docker compose rm`), no solo se apagan. Si se apagaran, al volver
      arrancarían con su log viejo y su configuración vieja del grupo, y
      elegirían un líder por su cuenta: dos líderes para el mismo vuelo. En
      Kubernetes pasa lo mismo que acá: los pods se borran con sus volúmenes.
  """
  @behaviour Lab.Infra

  alias Lab.{Infra, Shell}

  @tag "levantar-vuelo-corte"

  @impl true
  def name, do: "compose"

  # --- Topología ---------------------------------------------------------------

  @impl true
  def topology do
    with {:ok, out} <- docker(["ps", "-a", "--filter", "label=com.docker.compose.project=#{project()}",
                               "--format", "{{json .}}"]) do
      containers =
        for line <- String.split(out, "\n", trim: true),
            c <- [Jason.decode!(line)],
            service <- [service(c["Labels"])],
            service in ["app", "contingencia"],
            do: {c, service}

      ips = ips(Enum.map(containers, fn {c, _} -> c["Names"] end))
      # En compose no hay máquinas, ni Deployment, ni autoescalado
      {:ok, %{machines: [], pods: Enum.map(containers, fn {c, s} -> pod(c, s, ips) end), main: nil, autoscale: nil}}
    end
  end

  @doc false
  def pod(c, service, ips) do
    name = c["Names"]
    ip = Map.get(ips, name)
    base = if service == "contingencia", do: "contingencia", else: "levantar"
    running = c["State"] == "running"

    %{
      name: name,
      machine: nil,
      ip: ip,
      erlang_node: ip && "#{base}@#{ip}",
      site: if(service == "contingencia", do: :contingencia, else: :principal),
      phase: c["State"],
      ready: running,
      restarts: 0,
      terminating: false,
      waiting: nil
    }
  end

  @doc false
  def service(labels) when is_binary(labels) do
    labels
    |> String.split(",")
    |> Enum.find_value(fn
      "com.docker.compose.service=" <> service -> service
      _ -> nil
    end)
  end

  def service(_), do: nil

  # IP de cada contenedor (solo los que corren tienen)
  defp ips([]), do: %{}

  defp ips(names) do
    case Shell.run("docker", ["inspect", "-f", "{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}" | names]) do
      {:ok, out} ->
        for line <- String.split(out, "\n", trim: true), into: %{} do
          ["/" <> name | ips] = String.split(line)
          # Un contenedor parado no tiene IP. Docker 29 la muestra como "invalid IP"
          {name, Enum.find(ips, &valid_ip?/1)}
        end

      _ ->
        %{}
    end
  end

  defp valid_ip?(text), do: match?({:ok, _}, :inet.parse_address(String.to_charlist(text)))

  # --- Fallas ------------------------------------------------------------------

  @impl true
  def kill_pod(name, true), do: docker(["kill", name])
  def kill_pod(name, false), do: docker(["stop", name])

  @impl true
  def restart_pod(name), do: docker(["restart", name])

  # --no-recreate: no toca los que ya corren. Los que faltan se crean nuevos.
  @impl true
  def scale_main(n) do
    Shell.run("docker", ["compose", "-p", project(), "up", "-d", "--no-build", "--no-recreate",
                         "--scale", "app=#{n}", "app"], cd: compose_dir(), timeout: 120_000)
    |> Infra.shell_result()
  end

  @impl true
  def stop_machine(_name), do: {:error, "en docker compose no hay máquinas: usá kill_pod"}

  @impl true
  def start_machine(_name), do: {:error, "en docker compose no hay máquinas"}

  @impl true
  def drain_machine(_name), do: {:error, "no disponible en compose"}

  @impl true
  def uncordon_machine(_name), do: {:error, "no disponible en compose"}

  @impl true
  def cut_dr do
    with {:ok, dr, main_ips} <- dr_and_main_ips() do
      results =
        for ip <- main_ips,
            rule <- [["INPUT", "-s", ip], ["OUTPUT", "-d", ip]] do
          [chain | match] = rule
          docker(["exec", dr.name, "iptables", "-I", chain | match] ++ ["-m", "comment", "--comment", @tag, "-j", "DROP"])
        end

      case Enum.find(results, &match?({:error, _}, &1)) do
        nil ->
          {:ok, "cortado: contingencia no ve a #{length(main_ips)} nodos principales"}

        error ->
          # Nada de cortes a medias: se deshace lo que se alcanzó a poner
          heal_dr()
          error
      end
    end
  end

  @impl true
  def heal_dr do
    with {:ok, dr} <- dr_pod(),
         {:ok, rules} <- docker(["exec", dr.name, "iptables", "-S"]) do
      results = for args <- Infra.delete_rules(rules, @tag), do: docker(["exec", dr.name, "iptables" | args])

      case Enum.find(results, &match?({:error, _}, &1)) do
        nil -> {:ok, "reconectado: #{length(results)} reglas borradas"}
        error -> error
      end
    end
  end

  # Las fallas de red de un nodo usan la red de kind (la cadena FORWARD de cada
  # máquina); en compose no están
  @impl true
  def net_fault(_pod, _fault), do: {:error, "las fallas de red de un nodo andan solo en kind"}

  @impl true
  def net_heal(_pod), do: {:error, "las fallas de red de un nodo andan solo en kind"}

  @impl true
  def net_faults(_machines), do: %{}

  @impl true
  def dr_cut? do
    with {:ok, dr} <- dr_pod(),
         {:ok, rules} <- docker(["exec", dr.name, "iptables", "-S"]) do
      String.contains?(rules, @tag)
    else
      _ -> false
    end
  end

  @impl true
  def destroy_main do
    Shell.run("docker", ["compose", "-p", project(), "rm", "-s", "-f", "app"], cd: compose_dir(), timeout: 120_000)
    |> Infra.shell_result()
  end

  @impl true
  def rpc(pod, code) do
    docker(["exec", pod.name | Infra.rpc_args(pod, cookie(), code)], timeout: 90_000)
  end

  @impl true
  def autoscale, do: nil

  @impl true
  def set_autoscale(_on),
    do: {:error, "en docker compose no hay autoescalado: es un HPA de Kubernetes, solo en kind (k8s/autoscale.sh)"}

  # --- Helpers -----------------------------------------------------------------

  defp dr_and_main_ips do
    with {:ok, %{pods: pods}} <- topology(),
         {:ok, dr} <- find_dr(pods) do
      {:ok, dr, for(%{site: :principal, ready: true, ip: ip} when is_binary(ip) <- pods, do: ip)}
    end
  end

  defp dr_pod do
    with {:ok, %{pods: pods}} <- topology(), do: find_dr(pods)
  end

  defp find_dr(pods) do
    case Enum.find(pods, &(&1.site == :contingencia and &1.ready)) do
      nil -> {:error, "no hay un contenedor de contingencia corriendo"}
      dr -> {:ok, dr}
    end
  end

  defp docker(args, opts \\ []), do: Shell.run("docker", args, opts) |> Infra.shell_result()

  defp project, do: Application.get_env(:lab, :compose_project, "checkpoint-raft")
  defp compose_dir, do: Application.get_env(:lab, :compose_dir, "..")
  defp cookie, do: Application.get_env(:lab, :compose_cookie, "levantar_vuelo_dev")
end

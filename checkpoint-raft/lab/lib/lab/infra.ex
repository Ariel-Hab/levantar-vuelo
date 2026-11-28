defmodule Lab.Infra do
  @moduledoc """
  Lo que el laboratorio necesita del entorno donde corre el cluster, sin
  depender de cuál es: Kubernetes con kind (`Lab.Infra.Kind`) o docker compose
  (`Lab.Infra.Compose`). Se elige con `LAB_INFRA` (config/runtime.exs).

  Un "pod" es un nodo de Erlang: en kind es un pod de Kubernetes, en compose
  un contenedor. Una "máquina" es un nodo de Kubernetes (un contenedor de kind);
  en compose no hay.
  """

  @type result :: {:ok, String.t()} | {:error, String.t()}

  @type pod :: %{
          name: String.t(),
          machine: String.t() | nil,
          ip: String.t() | nil,
          erlang_node: String.t() | nil,
          site: :principal | :contingencia,
          phase: String.t(),
          ready: boolean(),
          restarts: non_neg_integer(),
          terminating: boolean(),
          waiting: String.t() | nil
        }

  @type machine :: %{
          name: String.t(),
          site: String.t() | nil,
          ready: boolean(),
          running: boolean(),
          schedulable: boolean()
        }

  @typedoc "Pods principales deseados contra listos (nil donde no hay Deployment)"
  @type main :: %{desired: non_neg_integer(), ready: non_neg_integer()} | nil

  @typedoc """
  El autoescalado de la región principal (el HPA de `k8s/extras/hpa.yaml`).
  `%{on: false}` si no hay HPA; nil donde no existe (compose) o no se pudo
  leer. `cpu` y `target` son % de la CPU pedida; `cpu` es nil hasta la primera
  medición de metrics-server.
  """
  @type autoscale ::
          %{on: false}
          | %{on: true, min: pos_integer(), max: pos_integer(), current: non_neg_integer() | nil,
               desired: non_neg_integer() | nil, cpu: non_neg_integer() | nil, target: non_neg_integer() | nil}
          | nil

  @callback name() :: String.t()
  @callback topology() ::
              {:ok, %{machines: [machine()], pods: [pod()], main: main(), autoscale: autoscale()}} | {:error, String.t()}
  @callback kill_pod(name :: String.t(), force :: boolean()) :: result()
  @callback restart_pod(name :: String.t()) :: result()
  @callback scale_main(replicas :: non_neg_integer()) :: result()
  @callback stop_machine(name :: String.t()) :: result()
  @callback start_machine(name :: String.t()) :: result()
  @doc "Saca los pods de la máquina respetando el PDB y la cierra a pods nuevos (kubectl drain)."
  @callback drain_machine(name :: String.t()) :: result()
  @doc "La vuelve a abrir a pods nuevos (kubectl uncordon)."
  @callback uncordon_machine(name :: String.t()) :: result()
  @callback cut_dr() :: result()
  @callback heal_dr() :: result()
  @callback dr_cut?() :: boolean()
  @doc """
  Falla de red de un pod con los otros pods: aislado (no pasa nada) o con
  pérdida de paquetes (`{:loss, porcentaje}`). Reemplaza la que tuviera.
  """
  @callback net_fault(pod :: pod(), fault :: :isolate | {:loss, 1..100}) :: result()
  @doc "Saca la falla de red de un pod."
  @callback net_heal(pod :: pod()) :: result()
  @doc "Las fallas de red puestas, leídas de las máquinas: %{ip => %{isolated: true} | %{loss_pct: n}}."
  @callback net_faults(machines :: [machine()]) :: %{String.t() => map()}
  @callback destroy_main() :: result()
  @callback rpc(pod :: pod(), code :: String.t()) :: result()
  @doc "El HPA de la región principal, como en `t:autoscale/0`."
  @callback autoscale() :: autoscale()
  @doc "Prende (instala metrics-server si falta y aplica el HPA) o apaga (borra el HPA) el autoescalado."
  @callback set_autoscale(on :: boolean()) :: result()

  @doc "La implementación configurada."
  def impl do
    Application.get_env(:lab, :infra_module) ||
      case Application.get_env(:lab, :infra, "kind") do
        "compose" -> Lab.Infra.Compose
        _ -> Lab.Infra.Kind
      end
  end

  @doc "Pasa el error de `Lab.Shell` a un texto para mostrar."
  def shell_result({:ok, out}), do: {:ok, String.trim(out)}
  def shell_result({:error, {code, out}}), do: {:error, "#{inspect(code)}: #{String.trim(out)}"}

  @doc """
  El código que corre `rpc/2` en el nodo de Erlang de un pod. Arranca otro nodo
  dentro del pod (`--hidden`: no se suma al cluster), se conecta con la cookie y
  le pide al nodo de la app que evalúe `code`. `code` lo arma el laboratorio
  (ver `Lab.Chaos`), nunca viene de un pedido HTTP.
  """
  def rpc_args(%{ip: ip, erlang_node: target}, cookie, code) do
    probe = "sonda#{System.unique_integer([:positive])}@#{ip}"

    ["elixir", "--hidden", "--name", probe, "--cookie", cookie, "-e",
     "IO.inspect(:erpc.call(:\"#{target}\", fn -> #{code} end, 60_000))"]
  end

  @doc "Las fallas de red de `iptables -S`: [{ip, %{isolated: true} | %{loss_pct: n}}]."
  def parse_net_faults(iptables_s_output, tag) do
    ~r/#{tag}:([0-9.]+):(aislado|perdida:(\d+))/
    |> Regex.scan(iptables_s_output)
    |> Enum.map(fn
      [_, ip, "aislado" | _] -> {ip, %{isolated: true}}
      [_, ip, _, pct] -> {ip, %{loss_pct: String.to_integer(pct)}}
    end)
    |> Enum.uniq()
  end

  @doc "Las reglas de iptables que agregó el laboratorio, convertidas en comandos para borrarlas."
  def delete_rules(iptables_s_output, tag) do
    iptables_s_output
    |> String.split("\n", trim: true)
    |> Enum.filter(&String.contains?(&1, tag))
    # iptables -S pone entre comillas los comentarios con ":" (los de las
    # fallas de red): como argumento van sin comillas
    |> Enum.map(fn "-A " <> rest -> ["-D" | Enum.map(String.split(rest), &String.trim(&1, "\""))] end)
  end
end

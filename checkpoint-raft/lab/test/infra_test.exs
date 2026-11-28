defmodule Lab.InfraTest do
  # Los comandos que arma cada entorno, sin ejecutarlos (Lab.FakeShell)
  use ExUnit.Case, async: false

  alias Lab.{FakeShell, Infra}
  alias Lab.Infra.{Compose, Kind}

  setup do
    FakeShell.start()
    :ok
  end

  describe "kind" do
    @nodes %{
      "items" => [
        %{"metadata" => %{"name" => "levantar-vuelo-raft-control-plane",
                          "labels" => %{"node-role.kubernetes.io/control-plane" => ""}},
          "status" => %{"conditions" => [%{"type" => "Ready", "status" => "True"}]}},
        %{"metadata" => %{"name" => "levantar-vuelo-raft-worker", "labels" => %{"sitio" => "principal"}},
          "spec" => %{"podCIDR" => "10.244.1.0/24"},
          "status" => %{"conditions" => [%{"type" => "Ready", "status" => "True"}]}},
        # Vaciada con kubectl drain: no recibe pods nuevos
        %{"metadata" => %{"name" => "levantar-vuelo-raft-worker2", "labels" => %{"sitio" => "principal"}},
          "spec" => %{"podCIDR" => "10.244.2.0/24", "unschedulable" => true},
          "status" => %{"conditions" => [%{"type" => "Ready", "status" => "False"}]}},
        %{"metadata" => %{"name" => "levantar-vuelo-raft-worker4", "labels" => %{"sitio" => "contingencia"}},
          "spec" => %{"podCIDR" => "10.244.4.0/24"},
          "status" => %{"conditions" => [%{"type" => "Ready", "status" => "True"}]}}
      ]
    }

    @pods %{
      "items" => [
        %{"metadata" => %{"name" => "levantar-vuelo-abc", "labels" => %{"app" => "levantar-vuelo"}},
          "spec" => %{"nodeName" => "levantar-vuelo-raft-worker"},
          "status" => %{"phase" => "Running", "podIP" => "10.244.1.5",
                        "containerStatuses" => [%{"ready" => true, "restartCount" => 2}]}},
        %{"metadata" => %{"name" => "levantar-vuelo-contingencia-xyz", "labels" => %{"app" => "levantar-vuelo-contingencia"},
                          "deletionTimestamp" => "2026-11-16T00:00:00Z"},
          "spec" => %{"nodeName" => "levantar-vuelo-raft-worker4"},
          "status" => %{"phase" => "Running", "podIP" => "10.244.4.2",
                        "containerStatuses" => [%{"ready" => false, "restartCount" => 0}]}},
        # Recién creado: todavía sin IP, esperando el contenedor
        %{"metadata" => %{"name" => "levantar-vuelo-new", "labels" => %{"app" => "levantar-vuelo"}},
          "spec" => %{"nodeName" => "levantar-vuelo-raft-worker"},
          "status" => %{"phase" => "Pending",
                        "containerStatuses" => [%{"ready" => false, "restartCount" => 0,
                                                  "state" => %{"waiting" => %{"reason" => "ContainerCreating"}}}]}},
        %{"metadata" => %{"name" => "coredns-1", "labels" => %{"k8s-app" => "kube-dns"}}, "status" => %{}}
      ]
    }

    defp kubectl_responses do
      FakeShell.respond(fn
        "kubectl", [_, _, "get", "nodes", "-l", "sitio=contingencia", "-o", "json"] ->
          {:ok, Jason.encode!(%{"items" => [Enum.at(@nodes["items"], 3)]})}

        "kubectl", [_, _, "get", "nodes", "-o", "json"] -> {:ok, Jason.encode!(@nodes)}
        "kubectl", [_, _, "get", "pods", "-o", "json"] -> {:ok, Jason.encode!(@pods)}
        "kubectl", [_, _, "get", "deployment", "levantar-vuelo", "-o", "json"] ->
          {:ok, Jason.encode!(%{"spec" => %{"replicas" => 3}, "status" => %{"readyReplicas" => 2}})}
        "docker", ["ps" | _] -> {:ok, "levantar-vuelo-raft-worker running\nlevantar-vuelo-raft-worker2 exited\n"}
        _, _ -> nil
      end)
    end

    test "la topología: máquinas con su sitio y pods con su nodo de Erlang" do
      kubectl_responses()
      {:ok, %{machines: machines, pods: pods, main: main_deployment}} = Kind.topology()

      assert [cp, w1, w2, w4] = machines
      assert cp.control_plane and cp.site == nil
      assert %{site: "principal", ready: true, running: true, pod_cidr: "10.244.1.0/24", schedulable: true} = w1
      # Kubernetes todavía no se dio cuenta, pero docker sí: la máquina está apagada
      assert %{ready: false, running: false, schedulable: false} = w2
      assert w4.site == "contingencia"

      # coredns no es nuestro: no aparece
      assert [main, dr, new] = pods
      assert %{erlang_node: "levantar@10.244.1.5", site: :principal, ready: true, restarts: 2, waiting: nil} = main
      assert %{erlang_node: "contingencia@10.244.4.2", site: :contingencia, terminating: true} = dr
      assert %{ip: nil, erlang_node: nil, waiting: "ContainerCreating", machine: "levantar-vuelo-raft-worker"} = new

      # Pods deseados contra listos, del Deployment
      assert main_deployment == %{desired: 3, ready: 2}
    end

    @hpa %{
      "spec" => %{"minReplicas" => 3, "maxReplicas" => 6,
                  "metrics" => [%{"type" => "Resource",
                                  "resource" => %{"name" => "cpu", "target" => %{"type" => "Utilization", "averageUtilization" => 60}}}]},
      "status" => %{"currentReplicas" => 3, "desiredReplicas" => 5,
                    "currentMetrics" => [%{"type" => "Resource",
                                           "resource" => %{"name" => "cpu", "current" => %{"averageUtilization" => 72, "averageValue" => "72m"}}}]}
    }

    test "el autoescalado en la topología: apagado sin HPA; prendido, con la CPU contra el objetivo" do
      kubectl_responses()
      # Sin HPA, kubectl get --ignore-not-found no escribe nada
      assert {:ok, %{autoscale: %{on: false}}} = Kind.topology()

      FakeShell.start()
      FakeShell.respond(fn
        "kubectl", [_, _, "get", "hpa", "levantar-vuelo", "--ignore-not-found", "-o", "json"] -> {:ok, Jason.encode!(@hpa)}
        _, _ -> nil
      end)

      assert Kind.autoscale() == %{on: true, min: 3, max: 6, current: 3, desired: 5, cpu: 72, target: 60}

      # Recién prendido: metrics-server todavía no midió
      assert %{on: true, cpu: nil, target: 60, desired: nil} = Kind.hpa(Map.put(@hpa, "status", %{}))
    end

    test "si no se puede leer el HPA, no se sabe (nil)" do
      FakeShell.respond(fn "kubectl", [_, _, "get", "hpa" | _] -> {:error, {1, "Forbidden"}}; _, _ -> nil end)
      assert Kind.autoscale() == nil
    end

    test "prender el autoescalado instala metrics-server si falta y aplica el HPA del repo" do
      {:ok, message} = Kind.set_autoscale(true)
      assert message =~ "metrics-server"

      assert [["get", "deployment", "metrics-server", "-n", "kube-system", "--ignore-not-found", "-o", "name"],
              ["apply", "-f", "https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.7.2/components.yaml"],
              ["patch", "deployment", "metrics-server", "-n", "kube-system", "--type=json", "-p", patch],
              ["apply", "-f", hpa_file]] = for({"kubectl", [_, _ | args]} <- FakeShell.calls(), do: args)

      assert Jason.decode!(patch) ==
               [%{"op" => "add", "path" => "/spec/template/spec/containers/0/args/-", "value" => "--kubelet-insecure-tls"}]
      # El mismo manifiesto que k8s/autoscale.sh, que el lab encuentra corriendo desde lab/
      assert String.ends_with?(hpa_file, "k8s/extras/hpa.yaml") and File.exists?(hpa_file)

      # Con metrics-server instalado, solo el HPA
      FakeShell.start()
      FakeShell.respond(fn "kubectl", [_, _, "get", "deployment", "metrics-server" | _] -> {:ok, "deployment.apps/metrics-server"}; _, _ -> nil end)
      {:ok, _} = Kind.set_autoscale(true)
      assert [["get" | _], ["apply", "-f", ^hpa_file]] = for({"kubectl", [_, _ | args]} <- FakeShell.calls(), do: args)
    end

    test "apagar el autoescalado borra el HPA y deja los pods que haya" do
      FakeShell.respond(fn
        "kubectl", [_, _, "get", "deployment", "levantar-vuelo", "-o", "json"] ->
          {:ok, Jason.encode!(%{"spec" => %{"replicas" => 5}, "status" => %{"readyReplicas" => 5}})}

        _, _ -> nil
      end)

      {:ok, message} = Kind.set_autoscale(false)
      assert message =~ "quedan 5 pods"

      calls = for {"kubectl", [_, _ | args]} <- FakeShell.calls(), do: args
      assert ["delete", "hpa", "levantar-vuelo", "--ignore-not-found"] in calls
      # Bajar varios pods de golpe podría dejar vuelos sin mayoría: no escala
      refute Enum.any?(calls, &match?(["scale" | _], &1))
    end

    test "si no se puede leer el Deployment, la topología sale igual, sin deseados" do
      FakeShell.respond(fn
        "kubectl", [_, _, "get", "deployment" | _] -> {:error, {1, "NotFound"}}
        "kubectl", [_, _, "get", "nodes", "-o", "json"] -> {:ok, Jason.encode!(@nodes)}
        "kubectl", [_, _, "get", "pods", "-o", "json"] -> {:ok, Jason.encode!(@pods)}
        _, _ -> nil
      end)

      assert {:ok, %{main: nil, pods: [_, _, _]}} = Kind.topology()
    end

    test "sin pods listos, el Deployment no trae readyReplicas: cuenta 0" do
      FakeShell.respond(fn
        "kubectl", [_, _, "get", "deployment" | _] -> {:ok, Jason.encode!(%{"spec" => %{"replicas" => 1}, "status" => %{}})}
        "kubectl", [_, _, "get", "nodes", "-o", "json"] -> {:ok, Jason.encode!(@nodes)}
        "kubectl", [_, _, "get", "pods", "-o", "json"] -> {:ok, Jason.encode!(@pods)}
        _, _ -> nil
      end)

      assert {:ok, %{main: %{desired: 1, ready: 0}}} = Kind.topology()
    end

    test "cortar el enlace descarta en la máquina de contingencia lo que va y viene de los pods principales" do
      kubectl_responses()
      {:ok, _} = Kind.cut_dr()

      rules = for {"docker", ["exec", "levantar-vuelo-raft-worker4", "iptables", "-I", "FORWARD" | rule]} <- FakeShell.calls(), do: rule

      assert ["-s", "10.244.1.0/24" | _] = Enum.at(rules, 0)
      assert ["-d", "10.244.1.0/24" | _] = Enum.at(rules, 1)
      assert length(rules) == 4
      assert Enum.all?(rules, &(Enum.take(&1, -6) == ["-m", "comment", "--comment", "levantar-vuelo-corte", "-j", "DROP"]))
    end

    test "reconectar borra solo las reglas del corte" do
      kubectl_responses()

      FakeShell.respond(fn
        "docker", [_, _, "iptables", "-S", "FORWARD"] ->
          {:ok, """
          -P FORWARD ACCEPT
          -A FORWARD -d 10.244.1.0/24 -m comment --comment levantar-vuelo-corte -j DROP
          -A FORWARD -s 10.244.1.0/24 -m comment --comment levantar-vuelo-corte -j DROP
          -A FORWARD -m comment --comment "kube-proxy" -j KUBE-FORWARD
          """}

        _, _ -> nil
      end)

      {:ok, message} = Kind.heal_dr()
      assert message =~ "2 reglas"

      deletes = for {"docker", ["exec", _, "iptables", "-D" | rule]} <- FakeShell.calls(), do: rule
      assert deletes == [
               ["FORWARD", "-d", "10.244.1.0/24", "-m", "comment", "--comment", "levantar-vuelo-corte", "-j", "DROP"],
               ["FORWARD", "-s", "10.244.1.0/24", "-m", "comment", "--comment", "levantar-vuelo-corte", "-j", "DROP"]
             ]
    end

    test "vaciar una máquina respeta el PDB (drain) y reabrirla la vuelve a usar" do
      {:ok, _} = Kind.drain_machine("levantar-vuelo-raft-worker")
      {:ok, _} = Kind.uncordon_machine("levantar-vuelo-raft-worker")

      assert [{"kubectl", ["--context", _, "drain", "levantar-vuelo-raft-worker", "--ignore-daemonsets",
                           "--delete-emptydir-data", "--timeout=150s"]},
              {"kubectl", ["--context", _, "uncordon", "levantar-vuelo-raft-worker"]}] = FakeShell.calls()
    end

    test "aislar un nodo y hacerle perder paquetes: reglas solo con los otros pods, en su máquina" do
      pod = %{machine: "levantar-vuelo-raft-worker", ip: "10.244.1.9"}
      {:ok, _} = Kind.net_fault(pod, :isolate)
      {:ok, _} = Kind.net_fault(pod, {:loss, 30})

      inserts = for {"docker", ["exec", "levantar-vuelo-raft-worker", "iptables", "-I", "FORWARD" | rule]} <- FakeShell.calls(), do: rule
      assert [
               ["-s", "10.244.1.9", "-d", "10.244.0.0/16", "-m", "comment", "--comment", "levantar-vuelo-red:10.244.1.9:aislado", "-j", "DROP"],
               ["-d", "10.244.1.9", "-s", "10.244.0.0/16", "-m", "comment", "--comment", "levantar-vuelo-red:10.244.1.9:aislado", "-j", "DROP"],
               ["-s", "10.244.1.9", "-d", "10.244.0.0/16", "-m", "statistic", "--mode", "random", "--probability", "0.30" | _],
               ["-d", "10.244.1.9", "-s", "10.244.0.0/16" | _]
             ] = inserts
    end

    test "curar un nodo borra solo sus reglas, y las fallas se leen de iptables" do
      rules = """
      -P FORWARD ACCEPT
      -A FORWARD -s 10.244.1.9/32 -d 10.244.0.0/16 -m comment --comment "levantar-vuelo-red:10.244.1.9:aislado" -j DROP
      -A FORWARD -s 10.244.1.10/32 -d 10.244.0.0/16 -m statistic --mode random --probability 0.50000000000 -m comment --comment levantar-vuelo-red:10.244.1.10:perdida:50 -j DROP
      -A FORWARD -d 10.244.1.0/24 -m comment --comment levantar-vuelo-corte -j DROP
      """

      FakeShell.respond(fn
        "docker", [_, _, "iptables", "-S", "FORWARD"] -> {:ok, rules}
        _, _ -> nil
      end)

      {:ok, message} = Kind.net_heal(%{machine: "levantar-vuelo-raft-worker", ip: "10.244.1.9"})
      assert message =~ "1 regla borrada"
      assert [["FORWARD", "-s", "10.244.1.9/32", "-d", "10.244.0.0/16", "-m", "comment", "--comment", "levantar-vuelo-red:10.244.1.9:aislado", "-j", "DROP"]] = for {"docker", ["exec", _, "iptables", "-D" | rule]} <- FakeShell.calls(), do: rule

      assert Map.new(Infra.parse_net_faults(rules, "levantar-vuelo-red")) ==
               %{"10.244.1.9" => %{isolated: true}, "10.244.1.10" => %{loss_pct: 50}}
    end

    test "matar un pod de golpe y reiniciar su contenedor" do
      {:ok, _} = Kind.kill_pod("levantar-vuelo-abc", true)
      {:ok, _} = Kind.restart_pod("levantar-vuelo-abc")

      assert [{"kubectl", ["--context", "kind-levantar-vuelo-raft", "delete", "pod", "levantar-vuelo-abc", "--grace-period=0", "--force", "--wait=false"]},
              {"kubectl", ["--context", _, "exec", "levantar-vuelo-abc", "--", "sh", "-c", "kill 1"]}] = FakeShell.calls()
    end

    test "rpc usa la cookie del Secret y le pide al nodo de la app que evalúe" do
      FakeShell.respond(fn
        "kubectl", [_, _, "get", "secret" | _] -> {:ok, Base.encode64("galletita")}
        _, _ -> nil
      end)

      pod = %{name: "levantar-vuelo-contingencia-xyz", ip: "10.244.4.2", erlang_node: "contingencia@10.244.4.2"}
      {:ok, _} = Kind.rpc(pod, "LevantarVuelo.Contingencia.promote()")

      {"kubectl", args} = List.last(FakeShell.calls())
      assert ["--context", _, "exec", "levantar-vuelo-contingencia-xyz", "--", "elixir", "--hidden", "--name", probe,
              "--cookie", "galletita", "-e", code] = args
      assert probe =~ ~r/^sonda\d+@10\.244\.4\.2$/
      assert code =~ ~s|:erpc.call(:"contingencia@10.244.4.2", fn -> LevantarVuelo.Contingencia.promote() end|
    end
  end

  describe "compose" do
    defp compose_responses do
      FakeShell.respond(fn
        "docker", ["ps" | _] ->
          {:ok,
           Enum.map_join(
             [
               %{"Names" => "checkpoint-raft-app-1", "State" => "running", "Labels" => "com.docker.compose.project=checkpoint-raft,com.docker.compose.service=app"},
               %{"Names" => "checkpoint-raft-app-2", "State" => "exited", "Labels" => "com.docker.compose.service=app,x=y"},
               %{"Names" => "checkpoint-raft-contingencia-1", "State" => "running", "Labels" => "com.docker.compose.service=contingencia"},
               %{"Names" => "checkpoint-raft-nginx-1", "State" => "running", "Labels" => "com.docker.compose.service=nginx"}
             ],
             "\n",
             &Jason.encode!/1
           )}

        "docker", ["inspect" | _] ->
          # Docker 29 muestra la IP de un contenedor parado como "invalid IP"
          {:ok, "/checkpoint-raft-app-1 172.20.0.2 \n/checkpoint-raft-app-2 invalid IP \n/checkpoint-raft-contingencia-1 172.20.0.5 \n"}

        _, _ -> nil
      end)
    end

    test "la topología: los contenedores de app y contingencia, sin máquinas" do
      compose_responses()
      {:ok, %{machines: [], pods: pods, main: nil, autoscale: nil}} = Compose.topology()

      assert [app1, app2, dr] = pods
      assert %{erlang_node: "levantar@172.20.0.2", site: :principal, ready: true, waiting: nil} = app1
      assert %{erlang_node: nil, ready: false} = app2
      assert %{erlang_node: "contingencia@172.20.0.5", site: :contingencia} = dr
    end

    test "cortar el enlace descarta, adentro de contingencia, lo que va y viene de cada nodo principal" do
      compose_responses()
      {:ok, _} = Compose.cut_dr()

      rules = for {"docker", ["exec", "checkpoint-raft-contingencia-1", "iptables", "-I" | rule]} <- FakeShell.calls(), do: rule
      assert [["INPUT", "-s", "172.20.0.2" | _], ["OUTPUT", "-d", "172.20.0.2" | _]] = rules
    end

    test "en compose no hay máquinas para vaciar" do
      assert {:error, "no disponible en compose"} = Compose.drain_machine("x")
      assert {:error, "no disponible en compose"} = Compose.uncordon_machine("x")
      assert FakeShell.calls() == []
    end

    test "en compose no hay autoescalado" do
      assert {:error, message} = Compose.set_autoscale(true)
      assert message =~ "solo en kind"
      assert Compose.autoscale() == nil
      assert FakeShell.calls() == []
    end

    test "el desastre borra los contenedores principales (no solo los apaga)" do
      {:ok, _} = Compose.destroy_main()
      assert [{"docker", ["compose", "-p", "checkpoint-raft", "rm", "-s", "-f", "app"]}] = FakeShell.calls()
    end
  end

  test "un error de la shell se muestra con el código y la salida" do
    assert Infra.shell_result({:error, {1, "Error from server (NotFound)\n"}}) ==
             {:error, "1: Error from server (NotFound)"}
  end
end

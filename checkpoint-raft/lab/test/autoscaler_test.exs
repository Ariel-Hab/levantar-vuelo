defmodule Lab.AutoscalerTest do
  # El autoescalador del lab (ver Lab.Autoscaler): la cuenta del HPA, el
  # freno, qué mide del estado, y cómo convive con las otras fallas.
  use ExUnit.Case, async: false

  alias Lab.{Autoscaler, Chaos, Load}

  @opts %{target: 60, min: 3, max: 5}

  describe "la cuenta" do
    test "3 pods al 83 % con objetivo 60 %: quiere ⌈3 × 83 / 60⌉ = 5" do
      assert %{avg: 83, pods: 3, raw: 5, desired: 5, tolerance: false} = Autoscaler.recommend([83, 83, 84], 3, @opts)
    end

    test "dentro del 10 % del objetivo no cambia" do
      assert %{raw: 3, tolerance: true} = Autoscaler.recommend([62, 63, 64], 3, @opts)
      # 4 pods al 62,5 %: la cuenta daría 5, pero está a menos del 10 %
      assert %{raw: 4, tolerance: true} = Autoscaler.recommend([62, 63, 62, 63], 4, @opts)
    end

    test "queda entre el mínimo (3) y el tope" do
      assert %{raw: 2, desired: 3} = Autoscaler.recommend([40, 40, 40], 3, @opts)
      assert %{raw: 9, desired: 5} = Autoscaler.recommend([100, 100, 100, 100, 100], 5, @opts)
    end

    test "un pod que todavía no midió cuenta 0 % si quiere subir: no sube dos veces por el mismo pico" do
      # Ya pidió el cuarto pod, que todavía arranca: 250 / 4 = 62 %, dentro de la tolerancia
      assert %{pods: 4, missing: 1, avg: 63, raw: 4} = Autoscaler.recommend([83, 83, 84], 4, @opts)
    end

    test "y 100 % si quiere bajar: no baja por un pod que recién arranca" do
      # (20 + 20 + 20 + 100) / 4 = 40 %: quiere 3, no 1
      assert %{pods: 4, missing: 1, avg: 40, raw: 3} = Autoscaler.recommend([20, 20, 20], 4, @opts)
    end
  end

  describe "el freno" do
    @now 1_000_000

    test "sube de a 1 pod cada 30 s" do
      rec = Autoscaler.recommend([83, 83, 84], 3, @opts)
      assert {:up, 4, _} = Autoscaler.decide(rec, 3, @now, [{@now, 5}], nil, nil, @opts)

      rec = Autoscaler.recommend([90, 90, 90, 90], 4, @opts)
      assert {:stay, why} = Autoscaler.decide(rec, 4, @now, [{@now, 5}], @now - 10_000, nil, @opts)
      assert why =~ "faltan 20 s"
      assert {:up, 5, _} = Autoscaler.decide(rec, 4, @now, [{@now, 5}], @now - 30_000, nil, @opts)
    end

    test "baja recién cuando lleva 2 min queriendo menos, y de a 1 por minuto" do
      rec = Autoscaler.recommend([20, 20, 20, 20, 20], 5, @opts)
      assert rec.desired == 3

      # Hace un minuto quería 5: espera
      assert {:stay, why} = Autoscaler.decide(rec, 5, @now, [{@now, 3}, {@now - 60_000, 5}], nil, nil, @opts)
      assert why =~ "ventana de 2 min"

      # Los últimos 2 min quiso 3: baja uno
      assert {:down, 4, _} = Autoscaler.decide(rec, 5, @now, [{@now, 3}, {@now - 60_000, 3}], nil, nil, @opts)
      assert {:stay, why} = Autoscaler.decide(rec, 5, @now, [{@now, 3}], nil, @now - 20_000, @opts)
      assert why =~ "faltan 40 s"
    end

    test "si no cambia, dice por qué" do
      decide = fn utils, current ->
        rec = Autoscaler.recommend(utils, current, @opts)
        Autoscaler.decide(rec, current, @now, [{@now, rec.desired}], nil, nil, @opts)
      end

      assert {:stay, "dentro de la tolerancia" <> _} = decide.([62, 63, 64], 3)
      assert {:stay, "ya está en el tope (5 pods)"} = decide.([100, 100, 100, 100, 100], 5)
      assert {:stay, "ya está en el mínimo (3 pods)"} = decide.([10, 10, 10], 3)
    end
  end

  describe "qué mide" do
    defp snap_node(name, site, opts) do
      Map.merge(%{"node" => name, "site" => site, "reachable" => true, "ready" => true,
                  "capacity" => %{"per_s" => 40, "utilization" => opts[:u]}}, Map.new(opts[:extra] || []))
    end

    test "la utilización de los nodos principales listos, y los pods que pide el Deployment" do
      st = %{
        cluster: %{"nodes" => [
          snap_node("levantar@a", "principal", u: 80),
          snap_node("levantar@b", "principal", u: 60),
          # Todavía arranca: no cuenta en el promedio (pero sí en los pods)
          snap_node("levantar@c", "principal", u: 0, extra: [{"ready", false}]),
          snap_node("contingencia@d", "contingencia", u: 0)
        ]},
        topology: %{main: %{desired: 4, ready: 3}, pods: []}
      }

      assert {:ok, %{"levantar@a" => 80, "levantar@b" => 60}, 4} = Autoscaler.measure(st)
    end

    test "en compose, sin Deployment, cuenta los contenedores principales que no se están borrando" do
      pods = [%{site: :principal, terminating: false}, %{site: :principal, terminating: true}, %{site: :contingencia, terminating: false}]
      st = %{cluster: %{"nodes" => [snap_node("levantar@a", "principal", u: 50)]}, topology: %{main: nil, pods: pods}}
      assert {:ok, _, 1} = Autoscaler.measure(st)
    end

    test "sin capacidad, o sin estado, no hay nada que medir" do
      off = %{"node" => "levantar@a", "site" => "principal", "reachable" => true, "ready" => true,
              "capacity" => %{"per_s" => 0, "utilization" => nil}}

      assert {:error, why} = Autoscaler.measure(%{cluster: %{"nodes" => [off]}, topology: nil})
      assert why =~ "capacidad"
      assert {:error, _} = Autoscaler.measure(nil)
    end
  end

  describe "con las otras fallas" do
    setup do
      Lab.FakeShell.start()
      Application.put_env(:lab, :infra, "kind")
      on_exit(fn -> Application.delete_env(:lab, :infra) end)
    end

    test "valida el objetivo y el tope" do
      assert {:ok, %{target: 60, max: 5, min: 3}} = Autoscaler.options(%{})
      assert {:error, msg} = Autoscaler.options(%{"max" => 9})
      assert msg =~ "entre 3 y 6"
      assert {:error, _} = Autoscaler.options(%{"target" => 150})
    end

    test "con el HPA prendido no se prende" do
      Lab.FakeShell.respond(fn
        "kubectl", [_, _, "get", "hpa" | _] -> {:ok, Jason.encode!(%{"spec" => %{"minReplicas" => 3, "maxReplicas" => 6}, "status" => %{}})}
        _, _ -> nil
      end)

      start_supervised!(Autoscaler)
      assert {:error, msg} = Chaos.run("autoscaler_on", %{})
      assert msg =~ "apagá el HPA"
      refute Autoscaler.on?()
    end

    # El desastre no se bloquea: apaga el autoescalado él solo (ver Lab.Chaos)
    test "prendido, bloquea el HPA, escalar a mano y la vuelta; apagado, escalar anda" do
      start_supervised!(Autoscaler)
      assert {:ok, _} = Chaos.run("autoscaler_on", %{"target" => 70, "max" => 4})
      assert %{on: true, target: 70, max: 4, min: 3} = Autoscaler.status()

      for {id, params} <- [{"autoscale_on", %{}}, {"scale", %{"replicas" => 5}}, {"failback", %{}}] do
        assert {:error, msg} = Chaos.run(id, params)
        assert msg =~ "autoscaler_off"
      end

      refute Enum.any?(Lab.FakeShell.calls(), &match?({"kubectl", [_, _, "scale" | _]}, &1))

      assert {:ok, _} = Chaos.run("autoscaler_off", %{})
      refute Autoscaler.on?()
      assert {:ok, _} = Chaos.run("scale", %{"replicas" => 4})
    end

    test "si lo para su supervisor, queda apagado" do
      start_supervised!(Autoscaler)
      {:ok, _} = Chaos.run("autoscaler_on", %{})
      assert Autoscaler.on?()
      stop_supervised!(Autoscaler)
      refute Autoscaler.on?()
    end

    test "la capacidad se valida antes de llamar a la app" do
      assert {:error, msg} = Chaos.run("capacity", %{"per_s" => -1})
      assert msg =~ "per_s"
      assert {:error, _} = Chaos.run("capacity", %{"per_s" => "mucha"})
    end
  end

  describe "el ritmo de la carga" do
    test "se cambia con la carga corriendo, y se valida" do
      running = %{status: :running, run: "LAB-1", config: Load.defaults()}
      assert {:reply, {:ok, 100}, %{config: %{"rate" => 100}}} = Load.handle_call({:rate, 100}, nil, running)
      assert {:reply, {:error, msg}, _} = Load.handle_call({:rate, 0}, nil, running)
      assert msg =~ "rate"
      assert {:reply, {:error, msg}, _} = Load.handle_call({:rate, 100}, nil, %{running | status: :idle})
      assert msg =~ "no hay una carga"
    end

    test "un rechazo por saturación cuenta aparte, dentro de los no disponibles" do
      assert %{category: "503:saturated"} = Load.categorize({:ok, %Req.Response{status: 503, body: %{"reason" => "saturated"}}})
    end
  end
end

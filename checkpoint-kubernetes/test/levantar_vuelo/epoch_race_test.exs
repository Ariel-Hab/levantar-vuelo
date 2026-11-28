defmodule LevantarVuelo.EpochRaceTest do
  # Caso borde: dos primarios del mismo vuelo que se recuperan A LA VEZ.
  #
  # Cuándo pasa en el cluster: muere el nodo de un vuelo durante una partición.
  # Cada lado de la partición arranca su FlightServer (Horde es AP), o Horde
  # duplica el actor cuando la partición se cura.
  #
  # Antes, la época era solo un número: si los dos leían las réplicas antes de
  # que alguno escribiera su reclamo, los dos calculaban `época + 1`, quedaban
  # con la misma época, ninguno recibía `:stale_epoch` y los dos vendían el
  # único asiento. Ahora la época es `{n, pid}` y el reclamo es atómico (ver
  # ReplicaStore): una réplica no promete dos veces el mismo `n`, así que uno de
  # los dos gana y el otro se retira en su primera escritura.
  #
  # El test arma la intercalación peligrosa de forma determinista: frena el
  # ReplicaStore para que los dos reclamos queden en su mailbox a la vez.
  use ExUnit.Case, async: false

  alias LevantarVuelo.{Flight, FlightServer, ReplicaStore}

  @id "fl_carrera_epocas"

  setup do
    attrs = %{
      id: @id,
      airline: "Aerolineas Test",
      origin: "EZE",
      destination: "MAD",
      departs_at: ~U[2026-12-20 22:00:00Z],
      offer_ends_at: ~U[2099-01-01 00:00:00Z],
      capacity: %{window: 1, aisle: 0, middle: 0}
    }

    # El primario de la época 1 ya confirmó el vuelo y murió.
    {:ok, _} = ReplicaStore.replicate([node()], @id, {{1, :primario_muerto}, 0}, Flight.new(attrs))

    {:ok, attrs: attrs}
  end

  test "dos primarios que se recuperan a la vez no venden dos veces el mismo asiento",
       %{attrs: attrs} do
    store = Process.whereis(ReplicaStore)

    # 1. Frenamos el ReplicaStore y arrancamos dos FlightServer sin nombre:
    #    simulan los dos actores que Horde levantó en lados distintos de la partición.
    #    Los dos se quedan esperando la respuesta de su reclamo.
    :sys.suspend(store)
    {:ok, a} = GenServer.start(FlightServer, attrs)
    {:ok, b} = GenServer.start(FlightServer, attrs)
    on_exit(fn -> for pid <- [a, b], do: Process.exit(pid, :kill) end)

    wait_until(fn -> Process.info(store, :message_queue_len) == {:message_queue_len, 2} end)

    # 2. Soltamos el ReplicaStore. Los dos reclamos con n = 1 chocan con el
    #    primario muerto y reintentan con n = 2. Uno de los dos gana el 2 y el
    #    otro reintenta con 3. Terminan con épocas distintas.
    :sys.resume(store)

    # 3. Cada primario intenta vender la única ventanilla a un usuario distinto.
    #    El de época menor se retira con :stale_epoch en su primera escritura:
    #    la venta o, si el otro ya había reclamado con un n mayor, antes: al
    #    escribir la copia recuperada.
    results =
      for {pid, user, rid} <- [{a, "u1", "r1"}, {b, "u2", "r2"}] do
        with {:ok, ^rid} <- call(pid, {:reserve, user, rid}) do
          call(pid, {:assign_seats, rid, [:window]})
        end
      end

    # 4. Se vendió una sola vez, y el que no vendió ya no está.
    assert Enum.count(results, &(&1 == {:ok, [:window]})) == 1
    assert Enum.all?(results, &(&1 in [{:ok, [:window]}, {:error, :stale_epoch}, {:error, :retired}]))
    wait_until(fn -> Enum.count([a, b], &Process.alive?/1) == 1 end)

    [winner] = Enum.filter([a, b], &Process.alive?/1)
    winner_rid = if winner == a, do: "r1", else: "r2"

    # La réplica tiene exactamente la venta del ganador
    {:ok, {{{_, ^winner}, _}, replicated}} = ReplicaStore.fetch_latest([node()], @id)
    assert Map.keys(replicated.reservations) == [winner_rid]
    assert replicated.reservations[winner_rid].status == :confirmed
  end

  # Como GenServer.call, pero si el primario ya se retiró devuelve {:error, :retired}
  defp call(pid, msg) do
    GenServer.call(pid, msg)
  catch
    :exit, _ -> {:error, :retired}
  end

  defp wait_until(fun, tries \\ 100) do
    cond do
      fun.() -> :ok
      tries > 0 -> Process.sleep(10); wait_until(fun, tries - 1)
      true -> flunk("no se cumplió la condición a tiempo")
    end
  end
end

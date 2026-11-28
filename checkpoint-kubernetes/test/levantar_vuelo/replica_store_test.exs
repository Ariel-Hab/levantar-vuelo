defmodule LevantarVuelo.ReplicaStoreTest do
  use ExUnit.Case, async: true

  alias LevantarVuelo.ReplicaStore

  # El ReplicaStore ya está corriendo (lo levantó la Application). En los tests
  # hay un solo nodo, con factor y quórums de 1 (config/config.exs). Al
  # ReplicaStore no le importa el contenido de la copia ni quién es el dueño de
  # una época: usamos átomos para los dos.
  setup context do
    {:ok, id: "rs_#{:erlang.phash2(context.test)}", nodes: [node()]}
  end

  test "un vuelo que nadie tiene se lee como nil", %{id: id, nodes: nodes} do
    assert ReplicaStore.fetch_latest(nodes, id) == {:ok, nil}
  end

  test "guarda la copia y devuelve la más nueva", %{id: id, nodes: nodes} do
    assert {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :a}, 1}, :v1)
    assert {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :a}, 2}, :v2)
    assert ReplicaStore.fetch_latest(nodes, id) == {:ok, {{{1, :a}, 2}, :v2}}
  end

  test "una época nueva gana aunque tenga una versión menor", %{id: id, nodes: nodes} do
    {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :a}, 5}, :viejo)
    assert {:ok, _} = ReplicaStore.replicate(nodes, id, {{2, :b}, 3}, :nuevo)
    assert ReplicaStore.fetch_latest(nodes, id) == {:ok, {{{2, :b}, 3}, :nuevo}}
  end

  test "rechaza escrituras de una época vieja (fencing)", %{id: id, nodes: nodes} do
    {:ok, _} = ReplicaStore.replicate(nodes, id, {{2, :b}, 0}, :primario_nuevo)
    assert {:error, :stale_epoch} = ReplicaStore.replicate(nodes, id, {{1, :a}, 9}, :primario_viejo)
    assert ReplicaStore.fetch_latest(nodes, id) == {:ok, {{{2, :b}, 0}, :primario_nuevo}}
  end

  test "rechaza escrituras de otro dueño con el mismo n", %{id: id, nodes: nodes} do
    {:ok, _} = ReplicaStore.replicate(nodes, id, {{2, :a}, 1}, :de_a)
    assert {:error, :stale_epoch} = ReplicaStore.replicate(nodes, id, {{2, :b}, 2}, :de_b)
    assert ReplicaStore.fetch_latest(nodes, id) == {:ok, {{{2, :a}, 1}, :de_a}}
  end

  test "una copia repetida o más vieja de la misma época no pisa la que hay", %{id: id, nodes: nodes} do
    {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :a}, 3}, :v3)
    assert {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :a}, 3}, :v3)
    assert {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :a}, 2}, :v2)
    assert ReplicaStore.fetch_latest(nodes, id) == {:ok, {{{1, :a}, 3}, :v3}}
  end

  # En un solo nodo, los nodos a los que se reclama y las réplicas del vuelo
  # son el mismo: claim(nodes, nodes, ...)
  describe "reclamo (claim)" do
    test "un vuelo que nadie tiene se reclama sin copia", %{id: id, nodes: nodes} do
      assert ReplicaStore.claim(nodes, nodes, id, {1, :a}) == {:ok, nil, []}
    end

    test "devuelve la copia, quién la tiene, y desde ahí rechaza al primario anterior",
         %{id: id, nodes: nodes} do
      {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :a}, 1}, :venta_u1)

      assert ReplicaStore.claim(nodes, nodes, id, {2, :b}) == {:ok, {{{1, :a}, 1}, :venta_u1}, [node()]}
      assert {:error, :stale_epoch} = ReplicaStore.replicate(nodes, id, {{1, :a}, 2}, :venta_u2)
      assert {:ok, _} = ReplicaStore.replicate(nodes, id, {{2, :b}, 2}, :venta_u3)
    end

    # Es lo que impide que dos procesos queden con el mismo n
    test "un reclamo con n igual o menor al prometido se rechaza", %{id: id, nodes: nodes} do
      {:ok, nil, _} = ReplicaStore.claim(nodes, nodes, id, {2, :a})

      assert ReplicaStore.claim(nodes, nodes, id, {2, :b}) == {:error, {:preempted, {2, :a}}}
      assert ReplicaStore.claim(nodes, nodes, id, {1, :c}) == {:error, {:preempted, {2, :a}}}
      assert {:ok, nil, _} = ReplicaStore.claim(nodes, nodes, id, {3, :b})
    end

    # La carrera que antes perdía una venta: el primario nuevo leyó antes de
    # que el viejo escribiera. Con el reclamo, la lectura y la promesa son un solo
    # paso: si la venta llega antes la ve, y si llega después se rechaza.
    test "una escritura del primario viejo no puede quedar entre la lectura y la promesa",
         %{id: id, nodes: nodes} do
      {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :viejo}, 0}, :sin_ventas)
      {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :viejo}, 1}, :venta_u1)

      # El nuevo ve la venta de u1, que el viejo ya había confirmado
      assert {:ok, {_, :venta_u1}, _} = ReplicaStore.claim(nodes, nodes, id, {2, :nuevo})
      # Lo que el viejo intente después ya no se confirma
      assert {:error, :stale_epoch} = ReplicaStore.replicate(nodes, id, {{1, :viejo}, 2}, :venta_u2)
    end

    # Si cambiaron los nodos del cluster, la copia puede estar en uno que ya no
    # es réplica: el reclamo la encuentra, pero ese nodo no suma al quórum
    test "el quórum se cuenta solo entre las réplicas del vuelo", %{id: id, nodes: nodes} do
      {:ok, _} = ReplicaStore.replicate(nodes, id, {{1, :a}, 1}, :venta_u1)

      assert ReplicaStore.claim(nodes, [:"nadie@ningun-lado"], id, {2, :b}) == {:error, :no_quorum}
    end
  end

  describe "alta (create)" do
    test "guarda la copia inicial con la época 0, y el primer reclamo la ve", %{id: id, nodes: nodes} do
      assert {:ok, _} = ReplicaStore.create(nodes, id, :sin_ventas)
      assert ReplicaStore.claim(nodes, nodes, id, {1, :a}) == {:ok, {{{0, :alta}, 0}, :sin_ventas}, [node()]}
    end

    test "repetir el alta antes de que lo reclamen no cambia nada", %{id: id, nodes: nodes} do
      {:ok, _} = ReplicaStore.create(nodes, id, :sin_ventas)
      assert {:ok, _} = ReplicaStore.create(nodes, id, :sin_ventas)
    end

    test "dar de alta un vuelo que ya tiene primario da :stale_epoch", %{id: id, nodes: nodes} do
      {:ok, _} = ReplicaStore.create(nodes, id, :sin_ventas)
      {:ok, _, _} = ReplicaStore.claim(nodes, nodes, id, {1, :a})

      assert ReplicaStore.create(nodes, id, :otro) == {:error, :stale_epoch}
    end
  end

  describe "borrado (drop)" do
    test "borra la copia pero conserva la promesa (fencing)", %{id: id, nodes: nodes} do
      {:ok, _} = ReplicaStore.replicate(nodes, id, {{2, :b}, 1}, :v1)

      assert ReplicaStore.drop(nodes, id, {2, :b}) == :ok
      assert ReplicaStore.fetch_latest(nodes, id) == {:ok, nil}
      # Un primario viejo sigue rechazado en este nodo
      assert {:error, :stale_epoch} = ReplicaStore.replicate(nodes, id, {{1, :a}, 9}, :viejo)
    end

    test "un primario viejo no puede borrar la copia del vigente", %{id: id, nodes: nodes} do
      {:ok, _} = ReplicaStore.replicate(nodes, id, {{2, :b}, 1}, :v1)

      ReplicaStore.drop(nodes, id, {1, :a})
      assert ReplicaStore.fetch_latest(nodes, id) == {:ok, {{{2, :b}, 1}, :v1}}
    end
  end

  # Es lo que muestra GET /flights/:id/location como réplicas
  test "devuelve qué nodos guardaron la copia", %{id: id} do
    assert ReplicaStore.replicate([node(), :"nadie@ningun-lado"], id, {{1, :a}, 1}, :v1) == {:ok, [node()]}
  end

  test "si no contestan suficientes nodos no confirma, ni lee, ni reclama", %{id: id} do
    nadie = [:"nadie@ningun-lado"]
    assert ReplicaStore.replicate(nadie, id, {{1, :a}, 1}, :v1) == {:error, :no_quorum}
    assert ReplicaStore.fetch_latest(nadie, id) == {:error, :no_quorum}
    assert ReplicaStore.claim(nadie, nadie, id, {1, :a}) == {:error, :no_quorum}
  end
end

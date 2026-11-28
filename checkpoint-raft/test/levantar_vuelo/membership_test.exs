defmodule LevantarVuelo.MembershipTest do
  # La decisión de qué miembro sumar o sacar (Membership.next_change/3) es una
  # función pura: recibe los miembros actuales y los nodos vivos. Los cambios de
  # verdad, con ra y varios nodos, están en cluster_test.exs.
  use ExUnit.Case, async: false

  alias LevantarVuelo.{Membership, Replicas}

  @a :"levantar@10.0.0.1"
  @b :"levantar@10.0.0.2"
  @c :"levantar@10.0.0.3"
  @d :"levantar@10.0.0.4"
  @dr :"contingencia@10.0.1.1"
  @dr2 :"contingencia@10.0.1.2"

  setup do
    previous = Application.get_env(:levantar_vuelo, :replication)
    Application.put_env(:levantar_vuelo, :replication, factor: 3, timeout: 2_000)
    on_exit(fn -> Application.put_env(:levantar_vuelo, :replication, previous) end)
  end

  defp alive(nodes), do: MapSet.new(nodes)

  test "con todo en orden no cambia nada" do
    members = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@dr, :non_voter}]
    assert Membership.next_change("fl", members, alive([@a, @b, @c, @dr])) == :ok
  end

  test "si se cae un miembro y hay otro nodo, suma uno que entra a votar cuando se pone al día" do
    members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
    assert Membership.next_change("fl", members, alive([@a, @b, @d])) == {:add, @d, :promotable}
  end

  test "primero suma el reemplazo y recién cuando ya vota saca al caído" do
    # El reemplazo todavía está copiando: no se saca a nadie
    copying = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@d, :promotable}]
    assert Membership.next_change("fl", copying, alive([@a, @b, @d])) == :ok

    # Ya vota: ahora sí se saca al caído
    voting = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@d, :voter}]
    assert Membership.next_change("fl", voting, alive([@a, @b, @d])) == {:remove, @c}
  end

  test "un miembro fantasma (nodo vivo, proceso inexistente) se saca y después se vuelve a sumar" do
    members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
    ghosts = MapSet.new([@c])
    assert Membership.next_change("fl", members, alive([@a, @b, @c]), ghosts: ghosts) == {:remove, @c}

    without = [{@a, :voter}, {@b, :voter}]
    assert Membership.next_change("fl", without, alive([@a, @b, @c])) == {:add, @c, :promotable}
  end

  test "si no hay a quién sumar, deja al caído (puede ser una partición que se arregla)" do
    members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
    assert Membership.next_change("fl", members, alive([@a, @b])) == :ok
  end

  test "un nodo de contingencia vivo entra como miembro que no vota" do
    members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
    assert Membership.next_change("fl", members, alive([@a, @b, @c, @dr])) == {:add, @dr, :non_voter}
  end

  test "contingencia nunca entra como votante, aunque falten miembros" do
    members = [{@a, :voter}, {@b, :voter}]
    assert Membership.next_change("fl", members, alive([@a, @b, @dr])) == {:add, @dr, :non_voter}
  end

  test "si se cortó el enlace con contingencia, su miembro se queda (no hay reemplazo)" do
    members = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@dr, :non_voter}]
    assert Membership.next_change("fl", members, alive([@a, @b, @c])) == :ok
  end

  test "si el pod de contingencia se reemplazó, suma el nuevo y después saca el viejo" do
    members = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@dr, :non_voter}]
    assert Membership.next_change("fl", members, alive([@a, @b, @c, @dr2])) == {:add, @dr2, :non_voter}

    members = members ++ [{@dr2, :non_voter}]
    assert Membership.next_change("fl", members, alive([@a, @b, @c, @dr2])) == {:remove, @dr}
  end

  test "después del desastre, contingencia vota sola y suma la región principal cuando vuelve" do
    promoted = [{@dr, :voter}]
    assert Membership.next_change("fl", promoted, alive([@dr])) == :ok
    assert {:add, n, :promotable} = Membership.next_change("fl", promoted, alive([@dr, @a, @b, @c]))
    assert n in [@a, @b, @c]
  end

  test "cuando la región principal tiene sus 3 votando, contingencia deja de votar (failback)" do
    members = [{@dr, :voter}, {@a, :voter}, {@b, :voter}, {@c, :voter}]
    assert Membership.next_change("fl", members, alive([@dr, @a, @b, @c]), self: @dr) == {:remove, @dr}
  end

  # El bug que encontramos probando con contenedores: los 3 nuevos no llegaban a
  # arrancar, contingencia los contaba como votantes, se sacaba a sí misma y el
  # grupo quedaba sin ningún votante.
  test "mientras la región principal todavía copia, contingencia sigue votando" do
    members = [{@dr, :voter}, {@a, :promotable}, {@b, :promotable}, {@c, :promotable}]
    assert Membership.next_change("fl", members, alive([@dr, @a, @b, @c]), self: @dr) == :ok
  end

  test "el líder nunca se suma a sí mismo" do
    # Contingencia es líder pero no figura entre los miembros (estado raro): no se re-suma
    members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
    assert Membership.next_change("fl", members, alive([@dr, @a, @b, @c]), self: @dr) == :ok
  end

  describe "rebalanceo: la realidad sigue al hash" do
    # Un vuelo con sus copias en a, b y c para el que, al entrar d, el hash
    # prefiere a d y deja afuera a uno de los viejos (`out`)
    setup do
      {id, preferred} =
        Enum.find_value(1..1_000, fn i ->
          preferred = Replicas.nodes_for("fl_#{i}", [@a, @b, @c, @d], 3)
          if @d in preferred, do: {"fl_#{i}", preferred}
        end)

      [out] = [@a, @b, @c] -- preferred
      # El líder: un nodo viejo que sigue entre los preferidos
      [stays | _] = preferred -- [@d]

      %{id: id, preferred: preferred, out: out, stays: stays, old: [{@a, :voter}, {@b, :voter}, {@c, :voter}]}
    end

    test "si entra un nodo que el hash prefiere, se le suma una copia que copia antes de votar", ctx do
      all = alive([@a, @b, @c, @d])
      assert Membership.next_change(ctx.id, ctx.old, all, self: ctx.stays) == {:rebalance, {:add, @d, :promotable}}

      # Mientras copia no se toca nada: el grupo no está sano
      copying = ctx.old ++ [{@d, :promotable}]
      assert Membership.next_change(ctx.id, copying, all, self: ctx.stays) == :ok
    end

    test "cuando la copia nueva vota, sale la que quedó fuera del hash", ctx do
      # 4 votantes (mayoría 3) durante el cambio: la mayoría nunca baja
      voting = ctx.old ++ [{@d, :voter}]
      all = alive([@a, @b, @c, @d])
      assert Membership.next_change(ctx.id, voting, all, self: ctx.stays) == {:rebalance, {:remove, ctx.out}}
    end

    test "si la copia que sobra es la del líder, primero le pasa el liderazgo al preferido", ctx do
      voting = ctx.old ++ [{@d, :voter}]
      all = alive([@a, @b, @c, @d])
      [first | _] = ctx.preferred

      assert Membership.next_change(ctx.id, voting, all, self: ctx.out) == {:rebalance, {:transfer, first}}
      # En la vuelta siguiente, el líder nuevo la saca
      assert Membership.next_change(ctx.id, voting, all, self: first) == {:rebalance, {:remove, ctx.out}}
    end

    test "con las copias en su lugar, el liderazgo va al primero del hash", ctx do
      placed = for n <- ctx.preferred, do: {n, :voter}
      all = alive([@a, @b, @c, @d])
      [first, second, _] = ctx.preferred

      assert Membership.next_change(ctx.id, placed, all, self: second) == {:rebalance, {:transfer, first}}
      assert Membership.next_change(ctx.id, placed, all, self: first) == :ok
    end

    test "las reparaciones van antes y no son rebalanceo", ctx do
      # Falta el miembro de contingencia
      with_dr = alive([@a, @b, @c, @d, @dr])
      assert Membership.next_change(ctx.id, ctx.old, with_dr, self: ctx.stays) == {:add, @dr, :non_voter}

      # Se cayó el que quedaba afuera: es un reemplazo, aunque vaya al mismo nodo
      without_out = alive([@a, @b, @c, @d] -- [ctx.out])
      assert Membership.next_change(ctx.id, ctx.old, without_out, self: ctx.stays) == {:add, @d, :promotable}
    end

    test "sin freno en esta vuelta, solo repara", ctx do
      all = alive([@a, @b, @c, @d])
      assert Membership.next_change(ctx.id, ctx.old, all, self: ctx.stays, rebalance: false) == :ok
    end
  end

  # Cuánto se mueve al escalar: todos los vuelos terminan donde dice el hash,
  # cada uno mueve como mucho una copia y un líder, y el nodo nuevo recibe su
  # parte (con N = 4 y factor 3: copias en ~3/4 de los vuelos, lidera ~1/4).
  test "al pasar de 3 a 4 nodos, cada vuelo mueve como mucho una copia y el nuevo lidera ~1/4" do
    all = alive([@a, @b, @c, @d])

    results =
      for i <- 1..1_000 do
        id = "fl_#{i}"
        old = for n <- [@a, @b, @c], do: {n, :voter}
        # El vuelo nació con el líder que pedía el hash (ver Flights.create/1)
        leader = hd(Replicas.nodes_for(id, [@a, @b, @c], 3))
        {members, leader, moves} = settle(id, old, leader, all)

        preferred = Replicas.nodes_for(id, [@a, @b, @c, @d], 3)
        assert Enum.sort(Enum.map(members, &elem(&1, 0))) == Enum.sort(preferred)
        assert leader == hd(preferred)
        assert moves.add <= 1 and moves.transfer <= 1
        {leader, moves}
      end

    moved = Enum.count(results, fn {_, moves} -> moves.add == 1 end) / 1_000
    leads_new = Enum.count(results, fn {leader, _} -> leader == @d end) / 1_000
    assert_in_delta moved, 3 / 4, 0.05
    assert_in_delta leads_new, 1 / 4, 0.05
  end

  # Lo que espera el pestillo de /ready (LevantarVuelo.Health) antes de que un
  # pod nuevo se declare listo y Kubernetes borre el siguiente viejo
  describe "reparaciones pendientes" do
    test "con sus 3 votantes vivos no espera nada" do
      members = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@dr, :non_voter}]
      refute Membership.repair_pending?("fl", members, alive([@a, @b, @c, @d, @dr]), self: @a)
    end

    test "un votante en un nodo caído o que se está yendo (no está entre los vivos) espera su reemplazo" do
      members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
      assert Membership.repair_pending?("fl", members, alive([@a, @b, @d]), self: @a)
    end

    test "mientras el reemplazo copia, sigue esperando; cuando vota, espera que salga el caído" do
      copying = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@d, :promotable}]
      assert Membership.repair_pending?("fl", copying, alive([@a, @b, @d]), self: @a)

      voting = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@d, :voter}]
      assert Membership.repair_pending?("fl", voting, alive([@a, @b, @d]), self: @a)

      done = [{@a, :voter}, {@b, :voter}, {@d, :voter}]
      refute Membership.repair_pending?("fl", done, alive([@a, @b, @d]), self: @a)
    end

    test "con menos votantes que nodos principales disponibles, espera que se sume uno" do
      members = [{@a, :voter}, {@b, :voter}]
      assert Membership.repair_pending?("fl", members, alive([@a, @b, @c]), self: @a)
    end

    test "si no hay dónde reemplazar al caído, no hay nada que esperar" do
      members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
      refute Membership.repair_pending?("fl", members, alive([@a, @b]), self: @a)

      # Con 2 nodos principales, 2 votantes son todos los que le tocan
      refute Membership.repair_pending?("fl", [{@a, :voter}, {@b, :voter}], alive([@a, @b]), self: @a)
    end

    test "contingencia no cuenta: su miembro no vota" do
      members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
      # Le falta el miembro de contingencia: es una reparación, pero no cambia la mayoría
      assert Membership.next_change("fl", members, alive([@a, @b, @c, @dr]), self: @a) == {:add, @dr, :non_voter}
      refute Membership.repair_pending?("fl", members, alive([@a, @b, @c, @dr]), self: @a)

      # Pero si se está reemplazando un votante, no lo tapa el miembro de contingencia que falta
      copying = [{@a, :voter}, {@b, :voter}, {@d, :promotable}]
      assert Membership.repair_pending?("fl", copying, alive([@a, @b, @d, @dr]), self: @a)
    end

    test "el rebalanceo no cuenta: con el grupo completo, una copia que se suma no es una reparación" do
      # d entra al hash de algún vuelo: el rebalanceo le suma una copia
      {id, preferred} =
        Enum.find_value(1..1_000, fn i ->
          preferred = Replicas.nodes_for("fl_#{i}", [@a, @b, @c, @d], 3)
          if @d in preferred, do: {"fl_#{i}", preferred}
        end)

      [stays | _] = preferred -- [@d]
      old = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
      all = alive([@a, @b, @c, @d])
      assert Membership.next_change(id, old, all, self: stays) == {:rebalance, {:add, @d, :promotable}}
      refute Membership.repair_pending?(id, old, all, self: stays)
      refute Membership.repair_pending?(id, old ++ [{@d, :promotable}], all, self: stays)
      refute Membership.repair_pending?(id, old ++ [{@d, :voter}], all, self: stays)
    end

    # Lo encontramos en kind: matando 2 de 3 pods, el que quedaba seguía
    # creyéndose líder y los pods nuevos esperaban hasta el tope
    test "un líder que perdió la mayoría no espera nada: no puede confirmar cambios" do
      members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
      assert Membership.next_change("fl", members, alive([@a, @d]), self: @a) == {:add, @d, :promotable}
      refute Membership.repair_pending?("fl", members, alive([@a, @d]), self: @a)
    end

    test "un fantasma que vota espera que se saque y se vuelva a sumar" do
      members = [{@a, :voter}, {@b, :voter}, {@c, :voter}]
      assert Membership.repair_pending?("fl", members, alive([@a, @b, @c]), self: @a, ghosts: MapSet.new([@c]))
    end

    test "después del desastre, la región principal que vuelve espera hasta que contingencia deja de votar" do
      promoted = [{@dr, :voter}, {@a, :voter}, {@b, :voter}, {@c, :promotable}]
      assert Membership.repair_pending?("fl", promoted, alive([@dr, @a, @b, @c]), self: @dr)

      all_voting = [{@dr, :voter}, {@a, :voter}, {@b, :voter}, {@c, :voter}]
      assert Membership.repair_pending?("fl", all_voting, alive([@dr, @a, @b, @c]), self: @dr)

      back = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@dr, :non_voter}]
      refute Membership.repair_pending?("fl", back, alive([@dr, @a, @b, @c]), self: @a)
    end
  end

  test "al apagarse, el liderazgo va al votante preferido entre los otros nodos" do
    # a se va. d todavía copia y contingencia no vota: ninguno de los dos puede liderar
    members = [{@a, :voter}, {@b, :voter}, {@c, :voter}, {@d, :promotable}, {@dr, :non_voter}]
    expected = hd(Replicas.nodes_for("fl", [@b, @c], 2))
    assert Membership.preferred_leader("fl", members, alive([@b, @c, @d, @dr])) == expected
  end

  # Aplica los cambios de rebalanceo de un grupo hasta que no haya más, como
  # lo haría Membership vuelta a vuelta. Un promotable se pone al día al toque.
  defp settle(id, members, leader, alive, moves \\ %{add: 0, remove: 0, transfer: 0}, steps \\ 10) do
    if steps == 0, do: flunk("el rebalanceo de #{id} no termina: #{inspect(members)}")

    case Membership.next_change(id, members, alive, self: leader) do
      :ok ->
        {members, leader, moves}

      {:rebalance, {:add, n, :promotable}} ->
        assert Membership.next_change(id, members ++ [{n, :promotable}], alive, self: leader) == :ok
        settle(id, members ++ [{n, :voter}], leader, alive, bump(moves, :add), steps - 1)

      {:rebalance, {:remove, n}} ->
        settle(id, List.keydelete(members, n, 0), leader, alive, bump(moves, :remove), steps - 1)

      {:rebalance, {:transfer, n}} ->
        settle(id, members, n, alive, bump(moves, :transfer), steps - 1)
    end
  end

  defp bump(moves, key), do: Map.update!(moves, key, &(&1 + 1))
end

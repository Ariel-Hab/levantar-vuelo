defmodule LevantarVuelo.ClusterTest do
  # Tests multi-nodo: cada test levanta su propio cluster de VMs con
  # TestCluster. Son más lentos que el resto (unos segundos cada uno).
  #
  #   mix test --only cluster
  use ExUnit.Case, async: false

  alias LevantarVuelo.{Alert, AlertIndex, Contingencia, Flights, Health, Membership, Replicas, TestCluster}
  alias LevantarVuelo.Lab.Snapshot
  alias LevantarVuelo.TestCluster.{LabListener, Listener}

  @moduletag :cluster
  @moduletag timeout: 180_000

  describe "región principal" do
    setup do
      {main, []} = TestCluster.start(3)
      on_exit(fn -> stop_all(main) end)
      {:ok, peers: main}
    end

    test "si se cae el líder, los otros eligen uno nuevo y no se pierde ninguna venta", %{peers: peers} do
      [{p1, _} | _] = peers
      id = create_flight(p1, %{window: 2, aisle: 2, middle: 2})

      {:ok, "r1"} = TestCluster.call(p1, Flights, :reserve, [id, "u1", "r1"])
      {:ok, asientos} = TestCluster.call(p1, Flights, :assign_seats, [id, "r1", [:window, :aisle]])

      {:ok, %{leader: leader}} = TestCluster.call(p1, Flights, :location, [id])
      {dead, _} = List.keyfind(peers, leader, 1)
      term_before = local_term(dead, id)
      TestCluster.stop(dead)

      # Los dos que quedan votan un líder nuevo, en un término mayor
      {survivor, _} = Enum.find(peers, fn {_, node} -> node != leader end)
      flight = eventually(fn -> ok_value(TestCluster.call(survivor, Flights, :get, [id])) end)

      assert flight.reservations["r1"].status == :confirmed
      assert flight.reservations["r1"].seats == asientos
      assert flight.available == %{window: 1, aisle: 1, middle: 2}

      {:ok, %{leader: new_leader}} = TestCluster.call(survivor, Flights, :location, [id])
      assert new_leader != leader
      assert local_term(survivor, id) > term_before
    end

    test "con un solo nodo vivo no se confirma nada (CP)", %{peers: peers} do
      [{p1, _}, {p2, _}, {p3, _}] = peers
      id = create_flight(p1, %{window: 2, aisle: 2, middle: 2})
      {:ok, "r1"} = TestCluster.call(p1, Flights, :reserve, [id, "u1", "r1"])

      TestCluster.stop(p2)
      TestCluster.stop(p3)

      # Un miembro solo no es mayoría: ni escribe ni lee de forma consistente
      eventually(fn ->
        match?({:error, r} when r in [:timeout, :nodedown],
               TestCluster.call(p1, Flights, :reserve, [id, "u2", "r2"]))
      end)

      assert {:error, :timeout} = TestCluster.call(p1, Flights, :get, [id])
    end

    test "un nodo nuevo reemplaza a uno caído: copia el log y recién después vota", %{peers: peers} do
      [{p1, _} | _] = peers
      id = create_flight(p1, %{window: 2, aisle: 2, middle: 2})
      {:ok, "r1"} = TestCluster.call(p1, Flights, :reserve, [id, "u1", "r1"])

      # Se cae un nodo que no es el líder. Con 2 de 3 el grupo sigue andando.
      # Tampoco p1, que es por donde se le habla al cluster: el líder ahora es
      # el que prefiere el hash, no el nodo que creó el vuelo
      {:ok, %{leader: leader}} = TestCluster.call(p1, Flights, :location, [id])
      {dead, dead_node} = Enum.find(peers, fn {peer, node} -> node != leader and peer != p1 end)
      TestCluster.stop(dead)
      {:ok, "r2"} = TestCluster.call(p1, Flights, :reserve, [id, "u2", "r2"])

      # Entra un nodo nuevo (como un pod con otra IP): Membership lo suma y saca al caído
      alive = List.keydelete(peers, dead_node, 1)
      {new_peer, new_node} = TestCluster.join(alive)
      on_exit(fn -> TestCluster.stop(new_peer) end)

      expected = Enum.sort([new_node | Enum.map(alive, &elem(&1, 1))])

      eventually(fn ->
        with {:ok, %{members: members}} <- TestCluster.call(p1, Flights, :location, [id]) do
          Enum.sort(Enum.map(members, & &1.node)) == expected and
            Enum.all?(members, &(&1.membership == :voter))
        end
      end)

      # Su copia ya tiene las dos reservas, aunque no estaba cuando se hicieron.
      # El miembro se entera de que lo promovieron un poco después que el líder.
      status =
        eventually(fn ->
          s = TestCluster.call(new_peer, Flights, :local_status, [id])
          s && s.membership == :voter && s
        end)

      assert status.version == 3
    end

    # El pestillo de /ready (Health): un pod que arranca pregunta qué vuelos
    # esperan una reparación. Cuando la respuesta es "ninguno", cada vuelo
    # tiene sus 3 votantes en nodos vivos: Kubernetes ya puede borrar otro pod.
    test "un pod que arranca ve las reparaciones pendientes hasta que cada vuelo tiene sus 3 votantes",
         %{peers: peers} do
      [{p1, _} | _] = peers
      ids = for _ <- 1..4, do: create_flight(p1, %{window: 2, aisle: 2, middle: 2})

      # Se cae un nodo (no p1, por el que se le habla al cluster). Con 2 nodos
      # vivos no hay dónde reponer las copias: no hay nada que esperar
      {dead, dead_node} = Enum.find(peers, fn {peer, _} -> peer != p1 end)
      TestCluster.stop(dead)
      alive = List.keydelete(peers, dead_node, 1)

      # Cada vuelo tiene líder otra vez (un grupo sin líder no lo cuenta nadie)
      for id <- ids do
        eventually(fn ->
          match?({:ok, %{leader: l}} when l not in [nil, dead_node], TestCluster.call(p1, Flights, :location, [id]))
        end)
      end

      assert TestCluster.call(p1, Health, :pending_repairs, []) == {:ok, []}

      # Llega el reemplazo: ahora hay dónde, y los vuelos que tenían copia en el
      # caído esperan (todos: con 3 nodos, cada vuelo tenía una copia en cada uno)
      {new_peer, new_node} = TestCluster.join(alive)
      on_exit(fn -> TestCluster.stop(new_peer) end)
      assert {:ok, pending} = TestCluster.call(new_peer, Health, :pending_repairs, [])
      assert Enum.sort(pending) == Enum.sort(ids)

      eventually(fn -> TestCluster.call(new_peer, Health, :pending_repairs, []) == {:ok, []} end, 400)

      live = MapSet.new([new_node | Enum.map(alive, &elem(&1, 1))])

      for id <- ids do
        {:ok, %{members: members}} = TestCluster.call(p1, Flights, :location, [id])
        voters = for m <- members, m.membership == :voter, MapSet.member?(live, m.node), do: m.node
        assert length(voters) >= 3
        refute dead_node in Enum.map(members, & &1.node)
      end
    end

    test "al sumar un nodo, copias y líderes van adonde dice el hash; al apagarse, entrega sus liderazgos",
         %{peers: peers} do
      [{p1, _} | _] = peers
      :ok = TestCluster.call(p1, LabListener, :start, [])
      ids = for _ <- 1..8, do: create_flight(p1, %{window: 2, aisle: 2, middle: 2})

      {new_peer, new_node} = TestCluster.join(peers)
      on_exit(fn -> TestCluster.stop(new_peer) end)
      everyone = [{new_peer, new_node} | peers]
      nodes = Enum.map(everyone, &elem(&1, 1))

      # Cada vuelo termina con sus 3 votantes y su líder donde dice el hash
      for id <- ids do
        preferred = Replicas.nodes_for(id, nodes, 3)

        eventually(
          fn ->
            with {:ok, %{members: members, leader: leader}} <- TestCluster.call(p1, Flights, :location, [id]) do
              Enum.sort(for m <- members, m.membership == :voter, do: m.node) == Enum.sort(preferred) and
                length(members) == 3 and leader == hd(preferred)
            end
          end,
          400
        )
      end

      # Con 8 vuelos, el nodo nuevo está entre los preferidos de alguno (cada uno, 3 de 4)
      assert Enum.any?(ids, &(new_node in Replicas.nodes_for(&1, nodes, 3)))

      events = TestCluster.call(p1, LabListener, :received, [])
      assert Enum.any?(events, &(&1.type == :membership and &1.data.reason == :rebalance and &1.data.peer == new_node))

      # Apagado ordenado del líder de un vuelo: le pasa el liderazgo a otro antes de irse
      [id | _] = ids
      {:ok, %{leader: leader}} = TestCluster.call(p1, Flights, :location, [id])
      {leader_peer, _} = List.keyfind(everyone, leader, 1)
      :ok = TestCluster.call(leader_peer, Membership, :hand_off, [])

      eventually(fn ->
        match?({:ok, %{leader: l}} when l not in [nil, leader], TestCluster.call(p1, Flights, :location, [id]))
      end)

      events = TestCluster.call(p1, LabListener, :received, [])

      assert Enum.any?(
               events,
               &(&1.type == :leader_transfer and &1.data.flight == id and &1.data.reason == :shutdown)
             )
    end

    test "el laboratorio ve el cluster entero desde un nodo, y los eventos de los otros", %{peers: peers} do
      [{p1, _} | _] = peers
      id = create_flight(p1, %{window: 2, aisle: 2, middle: 2})

      # El estado de los 3 nodos, pedido a uno solo: un líder y dos seguidores
      %{nodes: nodes} = TestCluster.call(p1, Snapshot, :cluster, [])
      assert length(nodes) == 3 and Enum.all?(nodes, & &1.reachable)

      roles = for n <- nodes, f <- n.flights, f.id == id, do: f.raft_state
      assert Enum.sort(roles) == [:follower, :follower, :leader]

      # Un oyente en un nodo que no es el líder ve lo que pasa en los demás
      {:ok, %{leader: leader}} = TestCluster.call(p1, Flights, :location, [id])
      {dead, _} = List.keyfind(peers, leader, 1)
      {listener, listener_node} = Enum.find(peers, fn {_, n} -> n != leader end)
      :ok = TestCluster.call(listener, LabListener, :start, [])

      TestCluster.stop(dead)

      event =
        eventually(fn ->
          TestCluster.call(listener, LabListener, :received, [])
          |> Enum.find(&(&1.type == :raft_state and &1.data == %{flight: id, state: :leader}))
        end)

      assert event.node != leader

      events = TestCluster.call(listener, LabListener, :received, [])
      assert Enum.any?(events, &(&1.type == :node_down and &1.data.peer == leader))
      # Hay eventos emitidos en un nodo distinto al del oyente
      assert Enum.any?(events, &(&1.node != listener_node))
    end

    test "una alerta creada en un nodo se ve desde los otros", %{peers: peers} do
      [{p1, _}, _, {p3, _}] = peers
      alert = Alert.new(%{id: "a1", user_id: "u1", origin: "EZE", destination: "MAD", date: nil, month: nil})
      {:ok, _} = TestCluster.call(p1, AlertIndex, :add, [alert])

      vuelo = %{origin: "EZE", destination: "MAD", departs_at: ~U[2026-12-20 22:00:00Z]}
      eventually(fn -> TestCluster.call(p3, AlertIndex, :matching_users, [vuelo]) == {:ok, ["u1"]} end)
    end

    test "el aviso llega al usuario conectado a otro nodo que el del líder", %{peers: peers} do
      [{p1, _} | _] = peers
      id = create_flight(p1, %{window: 1, aisle: 0, middle: 0})
      {:ok, %{leader: leader}} = TestCluster.call(p1, Flights, :location, [id])

      # El usuario escucha desde un nodo distinto al del líder
      {listener, _} = Enum.find(peers, fn {_, node} -> node != leader end)
      :ok = TestCluster.call(listener, Listener, :start, ["u1"])

      # Compra el único asiento: el vuelo se agota y el líder avisa (es un efecto)
      {:ok, "r1"} = TestCluster.call(p1, Flights, :reserve, [id, "u1", "r1"])
      {:ok, _} = TestCluster.call(p1, Flights, :assign_seats, [id, "r1", [:window]])

      eventually(fn ->
        {:flight_closed, id, :sold_out} in TestCluster.call(listener, Listener, :received, ["u1"])
      end)
    end
  end

  describe "sitio de contingencia" do
    setup do
      {main, dr} = TestCluster.start(3, dr: 1)
      on_exit(fn -> stop_all(main ++ dr) end)
      {:ok, main: main, dr: hd(dr)}
    end

    test "contingencia copia cada vuelo como miembro que no vota", %{main: main, dr: {dr, dr_node}} do
      [{p1, _} | _] = main
      id = create_flight(p1, %{window: 2, aisle: 2, middle: 2})
      {:ok, "r1"} = TestCluster.call(p1, Flights, :reserve, [id, "u1", "r1"])

      eventually(fn ->
        with {:ok, %{members: members, commit_index: ci}} <- TestCluster.call(p1, Flights, :location, [id]) do
          Enum.any?(members, &(&1.node == dr_node and &1.membership == :non_voter and &1.match_index == ci))
        end
      end)

      status = eventually(fn -> TestCluster.call(dr, Flights, :local_status, [id]) end)
      assert status.site == :contingencia
      assert status.membership == :non_voter
      assert status.version == 2
    end

    test "borrar un vuelo lo saca de todos los nodos con sus datos, con mayoría o sin ella",
         %{main: main, dr: {dr, dr_node}} do
      [{p1, _}, {p2, _}, {p3, _}] = main
      everyone = main ++ [{dr, dr_node}]
      :ok = TestCluster.call(p1, LabListener, :start, [])
      membership = fn peer -> TestCluster.call(peer, Process, :whereis, [Membership]) end
      before = for {peer, _} <- everyone, do: membership.(peer)

      # Con líder: un comando del log, que cada miembro aplica y se borra. Se
      # pide desde un nodo cualquiera; contingencia (que no vota) también se borra
      id = create_flight(p1, %{window: 2, aisle: 2, middle: 2})
      {:ok, "r1"} = TestCluster.call(p1, Flights, :reserve, [id, "u1", "r1"])
      wait_dr_member(p1, id, dr_node)
      dirs = data_dirs(everyone, id)
      assert length(dirs) == 4

      assert {:ok, :orderly} = TestCluster.call(p2, Flights, :delete, [id])
      assert_gone(everyone, id, dirs)
      assert {:error, :not_found} = TestCluster.call(p1, Flights, :get, [id])

      # Sin mayoría: quedan 1 de los 3 votantes y contingencia. Ningún comando
      # se confirma, tampoco el de borrarse: se borra cada miembro a la fuerza
      id2 = create_flight(p1, %{window: 2, aisle: 2, middle: 2})
      wait_dr_member(p1, id2, dr_node)
      survivors = [{p1, nil}, {dr, dr_node}]
      dirs2 = data_dirs(survivors, id2)
      TestCluster.stop(p2)
      TestCluster.stop(p3)
      eventually(fn -> match?({:error, _}, TestCluster.call(p1, Flights, :get, [id2])) end)

      assert {:ok, :forced} = TestCluster.call(p1, Flights, :delete, [id2])
      assert_gone(survivors, id2, dirs2)

      # Membership de los que quedan siguió andando (no se cayó por un grupo que desapareció)
      assert membership.(p1) == hd(before)
      assert membership.(dr) == List.last(before)

      events = TestCluster.call(p1, LabListener, :received, [])
      assert Enum.any?(events, &(&1.type == :flight_deleted and &1.data.flight == id and &1.data.mode == :orderly))
      assert Enum.any?(events, &(&1.type == :flight_deleted and &1.data.flight == id2 and &1.data.mode == :forced))
    end

    test "contingencia no cuenta para el quórum", %{main: main, dr: {_dr, dr_node}} do
      [{p1, _}, {p2, _}, {p3, _}] = main
      id = create_flight(p1, %{window: 2, aisle: 2, middle: 2})
      wait_dr_member(p1, id, dr_node)

      # Quedan el principal p1 y contingencia: 2 nodos vivos, pero vota uno solo
      TestCluster.stop(p2)
      TestCluster.stop(p3)

      eventually(fn ->
        match?({:error, r} when r in [:timeout, :nodedown],
               TestCluster.call(p1, Flights, :reserve, [id, "u2", "r2"]))
      end)
    end

    test "al declarar el desastre, contingencia sigue vendiendo con lo que tenía", %{main: main, dr: {dr, dr_node}} do
      [{p1, _} | _] = main
      id = create_flight(p1, %{window: 2, aisle: 2, middle: 2})
      {:ok, "r1"} = TestCluster.call(p1, Flights, :reserve, [id, "u1", "r1"])
      {:ok, _} = TestCluster.call(p1, Flights, :assign_seats, [id, "r1", [:window]])
      wait_dr_member(p1, id, dr_node)
      eventually(fn -> match?(%{version: 3}, TestCluster.call(dr, Flights, :local_status, [id])) end)

      # Se pierde la región principal entera
      stop_all(main)

      # Sin promover, contingencia sola no puede (no vota)
      assert {:error, _} = TestCluster.call(dr, Flights, :reserve, [id, "u2", "r2"])

      {:ok, [{^id, :ok}]} = TestCluster.call(dr, Contingencia, :promote, [])

      flight = eventually(fn -> ok_value(TestCluster.call(dr, Flights, :get, [id])) end)
      assert flight.reservations["r1"].status == :confirmed
      assert flight.available.window == 1

      assert {:ok, "r2"} = TestCluster.call(dr, Flights, :reserve, [id, "u2", "r2"])
      assert TestCluster.call(dr, Flights, :local_status, [id]).raft_state == :leader
    end

    test "cuando vuelve la región principal, recupera los vuelos y contingencia deja de votar",
         %{main: main, dr: {dr, dr_node} = dr_peer} do
      [{p1, _} | _] = main
      id = create_flight(p1, %{window: 2, aisle: 2, middle: 2})
      {:ok, "r1"} = TestCluster.call(p1, Flights, :reserve, [id, "u1", "r1"])
      wait_dr_member(p1, id, dr_node)
      eventually(fn -> match?(%{version: 2}, TestCluster.call(dr, Flights, :local_status, [id])) end)

      stop_all(main)
      {:ok, [{^id, :ok}]} = TestCluster.call(dr, Contingencia, :promote, [])
      eventually(fn -> TestCluster.call(dr, Flights, :reserve, [id, "u2", "r2"]) == {:ok, "r2"} end)

      # Vuelve la región principal: 3 pods nuevos, vacíos y con otros nombres
      new_main =
        Enum.reduce(1..3, [], fn _, acc ->
          acc ++ [TestCluster.join([dr_peer | acc])]
        end)

      on_exit(fn -> stop_all(new_main) end)
      new_nodes = Enum.map(new_main, &elem(&1, 1))
      [{np1, _} | _] = new_main

      # Contingencia (líder) suma los 3 nuevos; cuando votan, deja de votar y
      # vuelve a entrar como copia
      eventually(
        fn ->
          with {:ok, %{members: members, leader: leader}} <- TestCluster.call(np1, Flights, :location, [id]) do
            roles = Map.new(members, &{&1.node, &1.membership})

            leader in new_nodes and roles[dr_node] == :non_voter and
              Enum.all?(new_nodes, &(roles[&1] == :voter)) and map_size(roles) == 4
          end
        end,
        400
      )

      {:ok, flight} = TestCluster.call(np1, Flights, :get, [id])
      assert Map.keys(flight.reservations) |> Enum.sort() == ["r1", "r2"]
    end
  end

  # Crea el vuelo desde el peer dado. Los miembros van a los 3 nodos principales.
  defp create_flight(peer, capacity) do
    id = "fl_cluster_#{System.unique_integer([:positive])}"

    attrs = %{
      id: id,
      airline: "AR",
      origin: "EZE",
      destination: "MAD",
      departs_at: ~U[2026-12-20 22:00:00Z],
      offer_ends_at: ~U[2099-01-01 00:00:00Z],
      capacity: capacity
    }

    :ok = TestCluster.call(peer, Flights, :create, [attrs])
    id
  end

  # Espera a que Membership sume el miembro de contingencia y lo ponga al día
  defp wait_dr_member(peer, id, dr_node) do
    eventually(fn ->
      with {:ok, %{members: members, commit_index: ci}} <- TestCluster.call(peer, Flights, :location, [id]) do
        Enum.any?(members, &(&1.node == dr_node and &1.match_index == ci))
      end
    end)
  end

  # La carpeta de datos del miembro del vuelo en cada peer (los que tengan uno)
  defp data_dirs(peers, id) do
    name = Flights.cluster_name(id)

    for {peer, _} <- peers,
        uid <- [TestCluster.call(peer, :ra_directory, :uid_of, [:default, name])],
        uid != :undefined,
        do: {peer, to_string(TestCluster.call(peer, :ra_env, :server_data_dir, [:default, uid]))}
  end

  # Ningún peer tiene el vuelo, ni su proceso, ni su carpeta de datos
  defp assert_gone(peers, id, dirs) do
    name = Flights.cluster_name(id)

    for {peer, _} <- peers do
      refute id in TestCluster.call(peer, Flights, :local_flight_ids, [])
      eventually(fn -> TestCluster.call(peer, Process, :whereis, [name]) == nil end)
    end

    for {peer, dir} <- dirs, do: refute(TestCluster.call(peer, File, :dir?, [dir]))
  end

  defp local_term(peer, id), do: TestCluster.call(peer, Flights, :local_status, [id]).term

  defp ok_value({:ok, value}), do: value
  defp ok_value(_), do: nil

  defp stop_all(peers), do: Enum.each(peers, fn {peer, _} -> TestCluster.stop(peer) end)

  # Reintenta `fun` cada 100 ms hasta que devuelva algo truthy (o 20 s)
  defp eventually(fun, tries \\ 200) do
    case fun.() do
      result when result not in [nil, false] ->
        result

      _ when tries > 0 ->
        Process.sleep(100)
        eventually(fun, tries - 1)

      other ->
        flunk("no se cumplió a tiempo, último resultado: #{inspect(other)}")
    end
  end
end

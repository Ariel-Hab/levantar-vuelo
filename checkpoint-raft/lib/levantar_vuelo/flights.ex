defmodule LevantarVuelo.Flights do
  @moduledoc """
  La API de los vuelos: crear, consultar, reservar, elegir asientos y borrar.
  La usan el Router y los tests.

  Cada vuelo es un grupo Raft de `ra` (ver `FlightMachine`). Sus miembros son
  procesos registrados con el mismo nombre (`:"vuelo:<id>"`) en varios nodos:
  3 que votan en la región principal y uno que no vota en contingencia. Uno de
  los que votan es el líder, elegido por los otros con sus votos.

  ## Cómo llega un pedido al vuelo

  El nodo que recibe el pedido HTTP puede no tener ningún miembro del vuelo.
  Le pregunta primero a los nodos que eligió el rendezvous hashing (ver
  `Replicas`), que casi siempre son los miembros, y después al resto. El primer
  nodo que tiene un miembro le pasa el pedido a `ra`, y `ra` lo reenvía al
  líder si ese miembro no lo es.

  El nombre de un vuelo es un átomo, y Erlang no borra nunca los átomos. Para
  no crear uno por cada id que llegue en un pedido (un GET de un vuelo
  inventado), solo se crea al dar de alta el vuelo; para buscarlo se usa
  `String.to_existing_atom/1` en el nodo que lo tiene. Igual cada vuelo creado
  deja su átomo en sus nodos: es un límite conocido (docs/tradeoffs.md).

  ## Errores

    * `{:error, :not_found}`: ningún nodo tiene un miembro del vuelo.
    * `{:error, :timeout}`: no se confirmó a tiempo. Puede ser que no haya
      quórum (no hay líder) o que esté lento. **El comando pudo haberse
      aplicado igual**: reserve y assign_seats son idempotentes para que el
      cliente pueda reintentar.
    * `{:error, :nodedown}`: el nodo que tenía el miembro se desconectó.
    * `{:error, :no_quorum}`: no hay suficientes nodos para crear el vuelo.
    * `{:error, :saturated}`: el nodo que atiende el vuelo superó su capacidad
      simulada (ver `Capacidad`; apagada por defecto). Se rechazó antes de
      llegar a Raft: **seguro que no se aplicó**.
    * Los errores de negocio de `Flight` llegan tal cual.
  """

  alias LevantarVuelo.{Capacidad, Clock, Flight, FlightMachine, Replicas, Site}
  alias LevantarVuelo.Lab.Events

  @system :default
  @machine {:module, FlightMachine, %{}}
  @prefix "vuelo:"

  # ---------------------------------------------------------------------------
  # API pública
  # ---------------------------------------------------------------------------

  @doc """
  Da de alta un vuelo: arranca su grupo Raft en los nodos que elige
  `Replicas.nodes_for/1`, con el líder en el primero, y le manda el primer
  comando, `{:create, flight}`. Devuelve `:ok`, `{:error, :already_exists}` o
  un error transitorio.

  Si el grupo ya existe pero el alta no llegó a confirmarse (falló a la
  mitad), reintentar el POST la completa.
  """
  def create(%{id: id} = attrs) do
    flight = Flight.new(attrs)

    # Para saber si ya existe alcanza con preguntarle a los nodos principales:
    # son los únicos donde un vuelo tiene miembros que votan. Contingencia no se
    # consulta: con el enlace cortado no contesta, y no por eso hay que dejar de
    # crear vuelos (lo encontró el laboratorio).
    case route(id, {:command, {:create, flight}}, Site.main_nodes()) do
      {:error, :not_found} -> start(id, flight)
      other -> other
    end
  end

  def get(flight_id), do: route(flight_id, {:query, :query_flight})

  def reserve(flight_id, user_id, reservation_id),
    do: route(flight_id, {:command, {:reserve, user_id, reservation_id}})

  def assign_seats(flight_id, reservation_id, wanted),
    do: route(flight_id, {:command, {:assign_seats, reservation_id, wanted}})

  @doc """
  Quién es el líder del vuelo y cómo está cada miembro (para pruebas y demos):
  `match_index` es hasta qué entrada del log tiene cada uno, según el líder.

  Si este nodo tiene un miembro, contesta él: con el enlace cortado, el sitio
  de contingencia no llega a los otros nodos, pero tiene que poder mostrar su
  propio estado (sin líder a la vista, muestra lo que sabe él).
  """
  def location(flight_id) do
    case local(flight_id, :location) do
      :not_here -> route(flight_id, :location)
      result -> result
    end
  end

  @doc """
  Cómo está el miembro del vuelo que vive en **este** nodo, o nil si no tiene.
  Sirve para mirar el sitio de contingencia: cuántas entradas va atrasado y
  qué edad tiene su copia según el reloj de este nodo.
  """
  def local_status(flight_id) do
    case local_server(flight_id) do
      nil -> nil
      server -> member_status(server)
    end
  end

  @doc "Los ids de los vuelos que tienen un miembro en este nodo."
  def local_flight_ids do
    for {name, _uid} <- local_servers(),
        @prefix <> id <- [Atom.to_string(name)],
        do: id
  end

  @doc "Los grupos Raft que tienen un miembro en este nodo: [{nombre, uid}]."
  def local_servers, do: :ra_directory.list_registered(@system)

  @doc "El nombre (átomo) del grupo Raft de un vuelo. Lo crea si no existía."
  def cluster_name(flight_id), do: String.to_atom(@prefix <> flight_id)

  @doc "El id del vuelo de un grupo Raft."
  def flight_id(cluster_name) do
    @prefix <> id = Atom.to_string(cluster_name)
    id
  end

  def machine, do: @machine
  def system, do: @system

  # ---------------------------------------------------------------------------
  # Alta
  # ---------------------------------------------------------------------------

  # Con menos de la mayoría de `factor` nodos no se crea: el vuelo quedaría
  # confirmado en un solo nodo (CP, igual que el resto de las escrituras).
  defp start(id, flight) do
    nodes = Replicas.nodes_for(id)

    if length(nodes) < majority(Replicas.factor()) do
      {:error, :no_quorum}
    else
      case start_cluster(cluster_name(id), nodes) do
        {:ok, started, _not_started} ->
          Events.emit(:flight_created, %{flight: id, members: Enum.map(started, &elem(&1, 1))})
          started |> run({:command, {:create, flight}}) |> elem(0)

        {:error, :cluster_not_formed} ->
          {:error, :no_quorum}

        {:error, _reason} = error ->
          error
      end
    end
  end

  defp majority(n), do: div(n, 2) + 1

  # ---------------------------------------------------------------------------
  # Baja
  # ---------------------------------------------------------------------------

  # Después de la baja ordenada, cuánto se espera a que cada miembro aplique
  # el comando y se borre solo, antes de borrar a la fuerza los que queden
  @delete_wait_ms 3_000

  @doc """
  Borra un vuelo: su grupo Raft en todos los nodos, con su log y sus ventas.
  Devuelve `{:ok, :orderly}`, `{:ok, :forced}`, `{:error, :not_found}` o
  `{:error, :nodedown}` (ningún nodo que contestó lo tiene, pero alguno no
  contestó).

    * **Con líder** (`:orderly`): `:ra.delete_cluster/2`. Es un comando más
      del log: cuando cada miembro lo aplica, se apaga y borra sus datos. El
      líder se borra último, cuando todos lo recibieron.
    * **Sin líder** (`:forced`), porque el grupo perdió la mayoría: ningún
      comando se puede confirmar, tampoco el de borrarse. Se borra a la
      fuerza (`:ra.force_delete_server/3`) el miembro de cada nodo que lo
      tenga. Raft no se entera: si del otro lado de una partición quedaba
      una mayoría con el vuelo, sigue viva (docs/tradeoffs.md, sección 19).

  En los dos casos, al final se barre cada nodo y se borra a la fuerza lo que
  haya quedado: un líder que espera a un miembro que no contesta, o un
  miembro que Membership arrancó justo mientras se borraba el grupo.

  Una compra en curso: si su comando entró al log antes que el de borrarse,
  se confirma (en un vuelo que enseguida deja de existir); si llegó después,
  el líder ya no lo acepta y el cliente recibe 503 o 404. Por eso el
  laboratorio solo borra vuelos a los que nadie les pide.

  Lo que no se borra: el átomo del nombre del grupo, en cada nodo que tuvo
  un miembro (Erlang no borra átomos, ver arriba), y un miembro en un nodo
  que no se alcanzaba al borrar: queda huérfano, sin líder, hasta que se
  repite el borrado.
  """
  def delete(flight_id) do
    nodes = [node() | Node.list()]

    case holders(flight_id, nodes) do
      {[], []} ->
        {:error, :not_found}

      {[], _silent} ->
        {:error, :nodedown}

      {holders, _silent} ->
        mode = if orderly_delete(flight_id, holders) == :ok, do: :orderly, else: :forced
        if mode == :orderly, do: await_gone(flight_id, nodes, now_ms() + @delete_wait_ms)
        sweep(flight_id, nodes)
        Events.emit(:flight_deleted, %{flight: flight_id, mode: mode, members: holders})
        {:ok, mode}
    end
  end

  @doc false
  # ¿Este nodo tiene un miembro del vuelo? Registrado en `ra` (corriendo o no),
  # o un proceso que todavía no terminó de borrarse (lo pregunta delete/1)
  def has_member?(flight_id), do: registered_server(flight_id) != nil or local_server(flight_id) != nil

  @doc false
  # La baja ordenada, en un nodo que tiene un miembro (por erpc, ver delete/1).
  # `ra` le manda el comando al líder, esté donde esté.
  def delete_cluster_here(flight_id) do
    with {_name, _node} = server <- registered_server(flight_id),
         {:ok, members, _leader} <- :ra.members({:local, server}),
         {:ok, _leader} <- :ra.delete_cluster(members, Replicas.timeout()) do
      :ok
    else
      # Sin líder no se confirma: {:error, :timeout}
      _ -> :no_leader
    end
  end

  @doc false
  # Borra a la fuerza el miembro de este nodo, si queda (por erpc, ver sweep/2)
  def force_delete_here(flight_id) do
    case registered_server(flight_id) do
      nil -> :none
      server -> :ra.force_delete_server(@system, server, Replicas.timeout())
    end
  end

  # {nodos que tienen un miembro, nodos que no contestaron}
  defp holders(flight_id, nodes) do
    results = :erpc.multicall(nodes, __MODULE__, :has_member?, [flight_id], Replicas.timeout())

    Enum.zip(nodes, results)
    |> Enum.reduce({[], []}, fn
      {n, {:ok, true}}, {yes, silent} -> {[n | yes], silent}
      {_n, {:ok, false}}, acc -> acc
      {n, _error}, {yes, silent} -> {yes, [n | silent]}
    end)
  end

  defp orderly_delete(flight_id, [first | _]) do
    :erpc.call(first, __MODULE__, :delete_cluster_here, [flight_id], Replicas.timeout() + 1_000)
  catch
    _, _ -> :no_leader
  end

  # Espera a que ningún nodo tenga el miembro (cada uno se borra al aplicar el
  # comando), con un límite
  defp await_gone(flight_id, nodes, deadline) do
    {left, _} = holders(flight_id, nodes)

    if left != [] and now_ms() < deadline do
      Process.sleep(200)
      await_gone(flight_id, nodes, deadline)
    end
  end

  defp sweep(flight_id, nodes) do
    :erpc.multicall(nodes, __MODULE__, :force_delete_here, [flight_id], Replicas.timeout() + 1_000)
  end

  defp now_ms, do: System.monotonic_time(:millisecond)

  # El miembro del vuelo registrado en este nodo (aunque su proceso no esté
  # corriendo), o nil. No crea el átomo si no existe (ver local_server/1).
  defp registered_server(flight_id) do
    name = String.to_existing_atom(@prefix <> flight_id)

    case :ra_directory.uid_of(@system, name) do
      :undefined -> nil
      _uid -> {name, node()}
    end
  rescue
    ArgumentError -> nil
  end

  # El grupo se arranca desde el primer nodo que eligió el hash: `ra` dispara
  # la primera elección en el miembro local, así que el vuelo nace con el
  # líder que prefiere el hash y Membership no tiene que moverlo después.
  defp start_cluster(name, [first | _] = nodes) do
    members = for n <- nodes, do: {name, n}
    :erpc.call(first, :ra, :start_cluster, [@system, name, @machine, members], 30_000)
  catch
    :error, {:erpc, :timeout} -> {:error, :timeout}
    :error, {:erpc, _reason} -> {:error, :nodedown}
  end

  # ---------------------------------------------------------------------------
  # Ruteo
  # ---------------------------------------------------------------------------

  defp route(flight_id, request, nodes \\ nil) do
    nodes = nodes || [node() | Node.list()]
    candidates = Enum.uniq(Replicas.nodes_for(flight_id) ++ nodes)

    Enum.reduce_while(candidates, {:error, :not_found}, fn n, acc ->
      case on_node(n, flight_id, request) do
        :not_here -> {:cont, acc}
        # Un nodo que no contesta (caído, o con el enlace cortado y Erlang
        # todavía sin darse cuenta): se sigue preguntando a los demás, pero si
        # nadie tiene el vuelo ya no se puede decir "no existe": quizás lo tenía él
        {:unreachable, _} -> {:cont, {:error, :nodedown}}
        result -> {:halt, result}
      end
    end)
  end

  defp on_node(n, flight_id, request) when n == node(), do: local(flight_id, request)

  # Que el NODO no conteste es distinto de que el grupo Raft no conteste
  # ({:error, :timeout} desde local/2, que sí es la respuesta: no hay quórum)
  defp on_node(n, flight_id, request) do
    :erpc.call(n, __MODULE__, :local, [flight_id, request], Replicas.timeout() + 1_000)
  catch
    :error, {:erpc, :noconnection} -> {:unreachable, :noconnection}
    :error, {:erpc, :timeout} -> {:unreachable, :timeout}
  end

  @doc false
  # Corre en el nodo que puede tener un miembro (lo llama on_node/3 por erpc).
  # Le cuenta al laboratorio por qué miembro pasó el pedido y quién era el
  # líder (ver Lab.Events).
  #
  # Antes de pasarle el pedido a Raft, lo cobra la capacidad simulada de este
  # nodo (ver Capacidad): espera su turno en la cola o se rechaza si está
  # llena. Se cobra acá, una sola vez, en el nodo que atiende el vuelo (casi
  # siempre el de su líder), no en el que recibió el pedido HTTP.
  def local(flight_id, request) do
    case local_server(flight_id) do
      nil ->
        :not_here

      server ->
        start = System.monotonic_time()

        case charge(request) do
          :ok ->
            {result, leader} = run(server, request)
            report(flight_id, request, result, leader, start)
            result

          # Rechazado antes de llegar a Raft: seguro que no se aplicó. No se
          # emite `command`: el líder nunca lo vio (el lab lo ve como un 503
          # en el evento `http` y en la capacidad del nodo)
          {:error, :saturated} = error ->
            error
        end
    end
  end

  # Ocupan al nodo los pedidos de los usuarios sobre un vuelo; lo interno
  # (location) y el alta de un vuelo, no
  defp charge({:command, {op, _, _}}) when op in [:reserve, :assign_seats], do: Capacidad.charge()
  defp charge({:query, :query_flight}), do: Capacidad.charge()
  defp charge(_request), do: :ok

  defp report(_flight_id, :location, _result, _leader, _start), do: :ok

  defp report(flight_id, request, result, leader, start) do
    Events.emit(:command, %{
      flight: flight_id,
      op: op_name(request),
      member: node(),
      leader: node_of(leader),
      result: result_tag(result),
      ms: System.convert_time_unit(System.monotonic_time() - start, :native, :millisecond)
    })
  end

  defp op_name({:command, command}) when is_tuple(command), do: elem(command, 0)
  defp op_name({:query, :query_flight}), do: :get
  defp op_name({:query, fun}), do: fun

  # :ok, o el motivo del error (:timeout, :flight_closed, :unavailable...)
  defp result_tag(:not_here), do: :not_here
  defp result_tag({:error, reason}) when is_atom(reason), do: reason
  defp result_tag({:error, reason, _detail}) when is_atom(reason), do: reason
  defp result_tag(_ok), do: :ok

  defp local_server(flight_id) do
    name = String.to_existing_atom(@prefix <> flight_id)
    if Process.whereis(name), do: {name, node()}
  rescue
    # Ese átomo no existe en este nodo: acá nunca hubo un miembro del vuelo
    ArgumentError -> nil
  end

  # ---------------------------------------------------------------------------
  # Pedidos a `ra`
  # ---------------------------------------------------------------------------

  # Un comando se agrega al log del líder y vuelve cuando lo confirmó la
  # mayoría y se aplicó. `reply` es lo que devolvió FlightMachine.apply/3.
  defp run(server, {:command, command}) do
    case :ra.process_command(server, command, Replicas.timeout()) do
      {:ok, reply, leader} -> {reply, leader}
      {:timeout, _} -> {{:error, :timeout}, nil}
      {:error, reason} -> {gone_or_error(reason), nil}
    end
  end

  # Lectura consistente: el líder confirma con la mayoría que sigue siendo
  # líder antes de contestar. Sin quórum no contesta (CP): un líder viejo
  # aislado no puede devolver un estado que ya cambió.
  defp run(server, {:query, fun}) do
    case :ra.consistent_query(server, {FlightMachine, fun, []}, Replicas.timeout()) do
      {:ok, result, leader} -> {result, leader}
      {:timeout, _} -> {{:error, :timeout}, nil}
      {:error, reason} -> {gone_or_error(reason), nil}
    end
  end

  defp run(server, :location) do
    # La vista del líder tiene el match_index de cada miembro. Si no hay líder
    # (sin quórum), se muestra lo que sabe este miembro.
    {members, leader} =
      case :ra.members_info(server, Replicas.timeout()) do
        {:ok, info, leader} -> {info, leader}
        _ -> local_members(server)
      end

    info = %{
      leader: node_of(leader),
      members:
        for {{_name, n}, peer} <- Enum.sort(members) do
          %{
            node: n,
            site: Site.of(n),
            membership: get_in(peer, [:voter_status, :membership]) || :unknown,
            match_index: Map.get(peer, :match_index)
          }
        end,
      commit_index: leader_commit_index(members, leader)
    }

    {{:ok, info}, leader}
  end

  # El miembro de este nodo ya no está: no existe (:noproc), o justo se está
  # borrando el vuelo ({:shutdown, :delete}, ver delete/1). Para el ruteo es
  # como si este nodo no lo tuviera: sigue preguntando a los demás.
  defp gone_or_error(reason) when reason in [:noproc, {:shutdown, :delete}], do: :not_here
  defp gone_or_error(reason), do: {:error, reason}

  defp local_members(server) do
    case :ra.members({:local, server}) do
      {:ok, ids, leader} -> {Map.new(ids, &{&1, %{}}), leader}
      _ -> {%{}, nil}
    end
  end

  defp leader_commit_index(members, leader) do
    case members do
      %{^leader => %{match_index: ci}} -> ci
      _ -> nil
    end
  end

  # El miembro local: rol, hasta dónde aplicó y la edad de su copia
  defp member_status(server) do
    metrics = :ra.key_metrics(server)

    info =
      case :ra.local_query(server, {FlightMachine, :query_info, []}) do
        {:ok, {_idx_term, info}, _leader} -> info
        _ -> %{version: nil, updated_at: nil}
      end

    %{
      node: node(),
      site: Site.local(),
      raft_state: metrics[:state],
      membership: metrics[:membership],
      term: metrics[:term],
      last_applied: metrics[:last_applied],
      commit_index: metrics[:commit_index],
      version: info.version,
      updated_at: info.updated_at,
      # Cuánto hace que cambió el vuelo, según el reloj de ESTE nodo contra la
      # hora del líder guardada en el log. Con relojes desfasados da cualquier
      # cosa, incluso negativo (ver docs/tradeoffs.md, sección 17).
      age_ms: info.updated_at && Clock.now_ms() - info.updated_at
    }
  end

  defp node_of({_name, n}), do: n
  defp node_of(_), do: nil
end

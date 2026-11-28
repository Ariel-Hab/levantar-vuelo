defmodule LevantarVuelo.Membership do
  @moduledoc """
  Mantiene los miembros de cada grupo Raft cuando cambian los nodos. Hay uno
  por nodo.

  Raft no decide solo a quién sumar: si se cae el nodo de un miembro, el grupo
  sigue con 2 de 3 (todavía hay mayoría), pero queda a una caída de perderla.
  En Kubernetes un pod reemplazado vuelve con **otra IP**, o sea otro nombre de
  nodo: para Raft es un nodo nuevo, no el viejo que volvió.

  Cada `@interval_ms`, y cuando entra o sale un nodo, este proceso revisa los
  vuelos cuyo **líder es de este nodo** (cada grupo lo revisa solo su líder,
  para que dos nodos no cambien el mismo grupo a la vez) y hace como mucho un
  cambio por grupo:

    1. Si hay menos de `factor` miembros en nodos principales vivos (votando, o
       copiando para votar), suma uno en el nodo principal que siga en el orden
       de `Replicas.nodes_for/1`. Entra
       como `promotable`: recibe el log y **recién cuando se puso al día pasa a
       votar** (lo hace `ra` solo). Así un miembro vacío no cuenta para el
       quórum mientras copia.
    2. Si ya hay `factor` que votan, saca un miembro cuyo nodo se cayó.
       Primero se suma el reemplazo y después se saca el caído: nunca baja la
       cantidad de miembros vivos.
    3. Cada nodo de contingencia vivo tiene que tener un miembro `non_voter`:
       recibe todo, pero no vota (ver `LevantarVuelo.Site`).
    4. Si un nodo de contingencia quedó votando (después de promoverlo, ver
       `LevantarVuelo.Contingencia`) y la región principal ya tiene `factor`
       miembros que votan, se lo saca; en la próxima vuelta vuelve a entrar
       como `non_voter`. Es la vuelta al sitio principal (failback).
    5. **Rebalanceo**, solo con el grupo sano: que la realidad siga al hash.
       Si un votante quedó fuera de los preferidos de `Replicas.nodes_for/3`
       (entró un nodo nuevo), se suma el preferido como `promotable`; cuando
       vota, se saca el que sobra. Con las copias en su lugar, el liderazgo
       pasa al preferido (`ra:transfer_leadership`). Como mucho
       `rebalance_per_round` cambios de rebalanceo por vuelta en cada nodo, para
       que escalar no copie todos los logs a la vez. Las reparaciones (1 a 4)
       van primero y no tienen freno.

  Raft permite un solo cambio de miembros a la vez, por eso es uno por vuelta.

  Para **sacar** a alguien solo cuentan los que ya votan, nunca los que todavía
  copian: si no, el grupo podría quedarse sin votantes (nos pasó probando el
  failback, cuando los miembros nuevos no llegaban a arrancar).

  Antes que nada, se sacan los **fantasmas**: miembros anotados en un nodo vivo
  cuyo proceso no existe. Aparecen si falló el arranque de un miembro, o si un
  pod nuevo recibe la IP (o sea el nombre de nodo) de uno viejo. En la vuelta
  siguiente ese nodo se vuelve a sumar, ahora sí con su proceso.

  Además:

    * Al arrancar, vuelve a levantar los miembros que este nodo tenía en disco
      (si se reinició el contenedor, ver el volumen en k8s/app/4-deployment.yaml).
    * Si un miembro de este nodo ya no figura en su grupo (lo sacaron mientras
      estaba desconectado), lo borra.
    * Al apagarse (SIGTERM de Kubernetes), le pasa sus liderazgos a otro
      votante y deja de recibir miembros (ver `hand_off/0`).
    * Le cuenta al chequeo de listo de un pod que arranca qué vuelos de los
      que lidera esperan una reparación (`repairs_pending/0`, ver
      `LevantarVuelo.Health`).
    * Si se borra un vuelo (`Flights.delete/1`) en medio de un cambio, el
      cambio falla y no pasa nada: en la vuelta siguiente el grupo ya no está.
  """
  use GenServer

  require Logger

  alias LevantarVuelo.{Flights, Replicas, Site}
  alias LevantarVuelo.Lab.Events

  @interval_ms 2_000

  # Tras un cambio de nodos, cuánto esperar antes de revisar: da tiempo a que
  # libcluster termine de conectar a todos
  @after_node_change_ms 500

  # true cuando este nodo terminó de relevantar sus miembros del disco
  @ready_key {__MODULE__, :ready}

  # true cuando este nodo se está apagando (ver hand_off/0)
  @leaving_key {__MODULE__, :leaving}

  # Al apagarse, cuánto espera como mucho a que los otros tomen los liderazgos
  @hand_off_ms 3_000

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "Revisa ya los grupos de este nodo (para tests y para la consola)."
  def reconcile_now, do: GenServer.call(__MODULE__, :reconcile, 30_000)

  @doc """
  Antes de apagarse (lo llama `LevantarVuelo.Application.prep_stop/1`): este
  nodo deja de recibir miembros y le pasa el liderazgo de cada vuelo que
  lidera al votante que prefiere el hash entre los otros nodos. Así sus vuelos
  no se quedan sin líder hasta que se elija otro.

  Si algo falla (no hay a quién pasarlo, el otro no está al día), no pasa
  nada: cuando el nodo se va, la elección lo resuelve como siempre.
  """
  def hand_off do
    :persistent_term.put(@leaving_key, true)
    GenServer.call(__MODULE__, :hand_off, @hand_off_ms + 5_000)
  catch
    :exit, _ -> :ok
  end

  # ---------------------------------------------------------------------------
  # GenServer
  # ---------------------------------------------------------------------------

  @impl true
  def init(nil) do
    :persistent_term.put(@ready_key, false)
    :persistent_term.erase(@leaving_key)
    :net_kernel.monitor_nodes(true)
    restart_local_members()
    # Recién ahora este nodo puede decir con certeza qué miembros tiene
    # corriendo (ver member_status/1)
    :persistent_term.put(@ready_key, true)
    schedule(@interval_ms)
    {:ok, nil}
  end

  @doc "¿Este nodo terminó de relevantar sus miembros del disco?"
  def ready?, do: :persistent_term.get(@ready_key, false)

  @doc "¿Este nodo se está apagando? (ver `hand_off/0`)"
  def leaving?, do: :persistent_term.get(@leaving_key, false)

  @doc false
  # Lo consultan los otros nodos, por erpc (ver available?/1): un nodo recibe
  # miembros y lidera vuelos si terminó de arrancar y no se está apagando.
  def available?, do: ready?() and not leaving?()

  @doc false
  # Lo llama el líder de un grupo, por erpc, para saber si el miembro que
  # tiene anotado en este nodo existe de verdad:
  #   :running   el proceso del miembro está corriendo
  #   :missing   este nodo no lo tiene: es un "fantasma" (ver next_change/4)
  #   :starting  este nodo todavía está relevantando sus miembros del disco
  def member_status(name) do
    cond do
      not :persistent_term.get(@ready_key, false) -> :starting
      Process.whereis(name) -> :running
      true -> :missing
    end
  end

  @doc false
  # Lo consulta el chequeo de listo de un pod que arranca (LevantarVuelo.Health),
  # por erpc a cada nodo: los ids de los vuelos que **este nodo lidera** y
  # esperan una reparación (ver repair_pending?/4). Cada grupo lo cuenta su
  # líder, como en la revisión; un grupo sin líder no lo cuenta nadie.
  #
  # Corre en el proceso del erpc, no en el GenServer: contesta aunque este
  # esté ocupado (por ejemplo, entregando liderazgos al apagarse). Es barato:
  # una consulta al proceso de cada grupo que lidera, sin pasar por la red.
  # No busca fantasmas (eso pide preguntarle a cada nodo por cada miembro): un
  # fantasma es raro, y Membership lo arregla igual.
  def repairs_pending do
    # Si este nodo se está apagando, su propia copia ya no cuenta
    alive = if leaving?(), do: MapSet.delete(alive_nodes(), node()), else: alive_nodes()

    for {name, _uid} <- Flights.local_servers(),
        :ra_leaderboard.lookup_leader(name) == {name, node()},
        pending_here?({name, node()}, alive),
        do: Flights.flight_id(name)
  end

  defp pending_here?({name, _} = server, alive) do
    {:ok, info, _leader} = :ra.members_info(server, 500)
    members = for {{^name, n}, peer} <- info, do: {n, membership(peer)}
    repair_pending?(Flights.flight_id(name), members, alive)
  catch
    # El grupo no contesta a tiempo o lo acaban de borrar: no se cuenta
    _, _ -> false
  end

  @impl true
  def handle_call(:reconcile, _from, state) do
    unless leaving?(), do: reconcile_all()
    {:reply, :ok, state}
  end

  def handle_call(:hand_off, _from, state) do
    hand_off_all()
    {:reply, :ok, state}
  end

  # Un nodo que se está apagando ya no cambia grupos: los revisan los otros
  @impl true
  def handle_info(:tick, state) do
    unless leaving?(), do: reconcile_all()
    schedule(@interval_ms)
    {:noreply, state}
  end

  def handle_info({event, _node}, state) when event in [:nodeup, :nodedown] do
    schedule(@after_node_change_ms)
    {:noreply, state}
  end

  def handle_info(_other, state), do: {:noreply, state}

  # Puede quedar más de un :tick en vuelo (el periódico y el de un cambio de
  # nodos). No pasa nada: revisar de más no cambia nada si está todo bien.
  defp schedule(ms), do: Process.send_after(self(), :tick, ms)

  # ---------------------------------------------------------------------------
  # Revisión
  # ---------------------------------------------------------------------------

  # El freno del rebalanceo: cuántos cambios (mover una copia o un líder) hace
  # este nodo por vuelta, entre todos sus grupos. 0 lo apaga.
  defp rebalance_per_round, do: Application.get_env(:levantar_vuelo, :rebalance_per_round, 5)

  defp reconcile_all do
    alive = alive_nodes()

    Enum.reduce(Flights.local_servers(), rebalance_per_round(), fn {name, _uid}, budget ->
      try do
        case reconcile({name, node()}, alive, budget > 0) do
          :rebalance -> budget - 1
          _ -> budget
        end
      catch
        # Un grupo con problemas (sin quórum, un nodo que no contesta) no
        # frena a los demás: se vuelve a intentar en la próxima vuelta
        kind, reason ->
          Logger.debug("Membership #{inspect(name)}: #{inspect({kind, reason})}")
          budget
      end
    end)
  end

  # Un nodo cuenta como vivo recién cuando terminó de arrancar. Otro nodo se
  # conecta apenas arranca su VM (por DNS), antes de que la aplicación (y ra)
  # estén cargadas: si se le intenta sumar un miembro en ese momento, el
  # arranque falla con :undef. Lo vimos probando con contenedores.
  # Un nodo que se está apagando tampoco cuenta: sus miembros se reemplazan y
  # no se le devuelven liderazgos.
  defp alive_nodes, do: MapSet.new([node() | Enum.filter(Node.list(), &available?/1)])

  defp available?(n) do
    :erpc.call(n, __MODULE__, :available?, [], 1_000) == true
  catch
    _, _ -> false
  end

  # Devuelve :rebalance si hizo (o intentó) un cambio de rebalanceo
  defp reconcile({name, _} = server, alive, rebalance?) do
    case :ra.members({:local, server}) do
      {:ok, _members, ^server} -> if confirmed_leader?(server), do: as_leader(server, alive, rebalance?)
      {:ok, _members, {^name, _} = leader} -> drop_if_removed(server, leader)
      _ -> :ok
    end
  end

  # Un líder que perdió el liderazgo y todavía no se enteró (pasa un instante
  # después de cada elección) cree que es líder. Si cambiara miembros, sus
  # cambios no se confirmarían nunca, pero sí arrancaría procesos en otros
  # nodos. Una lectura consistente necesita que la mayoría lo reconozca como
  # líder: si contesta él, lo es.
  defp confirmed_leader?(server) do
    match?(
      {:ok, _, ^server},
      :ra.consistent_query(server, {LevantarVuelo.FlightMachine, :query_info, []}, 1_000)
    )
  end

  # Solo el líder cambia los miembros de su grupo
  defp as_leader({name, _} = server, alive, rebalance?) do
    members = members_of(server)

    ghosts =
      for {n, _} <- members, n != node(), MapSet.member?(alive, n), remote_status(n, name) == :missing,
          into: MapSet.new(),
          do: n

    case next_change(Flights.flight_id(name), members, alive, ghosts: ghosts, rebalance: rebalance?) do
      :ok ->
        :ok

      {:rebalance, change} ->
        apply_change(server, change, :rebalance)
        :rebalance

      change ->
        apply_change(server, change, :repair)
    end
  end

  # [{nodo, membership}] según el líder
  defp members_of({name, _} = server) do
    {:ok, info, _leader} = :ra.members_info(server, Replicas.timeout())
    for {{^name, n}, peer} <- info, do: {n, membership(peer)}
  end

  # reason (:repair o :rebalance) viaja en los eventos del laboratorio
  defp apply_change(server, {:add, n, membership}, reason), do: add_member(server, n, membership, reason)
  defp apply_change(server, {:remove, n}, reason), do: remove_member(server, n, reason)
  defp apply_change(server, {:transfer, n}, reason), do: transfer_leadership(server, n, reason)

  # Si el nodo no contesta, no sabemos: se toma como vivo y se reintenta
  defp remote_status(n, name) do
    :erpc.call(n, __MODULE__, :member_status, [name], 1_000)
  catch
    _, _ -> :unknown
  end

  @doc false
  # Decide el próximo cambio para un grupo. Es una función pura para poder
  # probarla sin cluster:
  #
  #   members: [{nodo, membership}], los miembros según el líder
  #   alive:   el conjunto de nodos conectados (incluido el del líder)
  #   ghosts:  miembros anotados en un nodo vivo cuyo proceso no existe (el
  #            arranque falló, o un pod nuevo reusó la IP, o sea el nombre, de
  #            uno viejo). Para Raft siguen siendo miembros, pero no hacen nada.
  #   self:    el nodo del líder, que nunca se suma ni se saca a sí mismo por
  #            error (por defecto, este nodo)
  #   rebalance: false si ya no queda freno en esta vuelta: solo repara
  #
  # Devuelve :ok, un cambio de reparación ({:add, nodo, membership} o
  # {:remove, nodo}) o uno de rebalanceo: {:rebalance, cambio}, donde cambio
  # también puede ser {:transfer, nodo} (pasarle el liderazgo).
  #
  # Para SACAR a alguien solo cuentan los que votan de verdad (:voter). Un
  # :promotable todavía está copiando y quizás nunca termine: si se lo contara,
  # el grupo podría quedarse sin votantes.
  def next_change(flight_id, members, alive, opts \\ []) do
    flight_id |> look(members, alive, opts) |> decide(Keyword.get(opts, :rebalance, true))
  end

  @doc false
  # ¿Este grupo espera una reparación? Lo usa el chequeo de listo (ver
  # repairs_pending/0 y LevantarVuelo.Health) para que un pod nuevo no se
  # declare listo, y Kubernetes no borre el siguiente pod viejo, mientras haya
  # vuelos con una copia de menos. Mismos parámetros que next_change/4.
  #
  # Mira lo mismo que next_change/4 (no repite la cuenta): espera una
  # reparación si lo próximo que haría Membership es sumar o sacar un votante,
  # o si un reemplazo todavía está copiando. Es decir, si el grupo tiene un
  # votante en un nodo caído (o que se está yendo), menos votantes que los que
  # le tocan, o un `promotable` que todavía no vota.
  #
  # No cuentan:
  #   * el rebalanceo: con el grupo completo, una copia que se suma o un líder
  #     que se muda no deja a nadie a una caída de perder la mayoría;
  #   * contingencia: su miembro no vota, no cambia la mayoría;
  #   * lo que no se puede arreglar: un votante caído sin otro nodo principal
  #     donde reemplazarlo. No hay nada que esperar, y trabaría el arranque.
  #
  # Tampoco cuenta un grupo sin mayoría de votantes vivos, aunque este nodo
  # todavía se crea su líder: un líder de `ra` que perdió la mayoría no se
  # entera enseguida y sigue diciendo que es líder. No puede confirmar ningún
  # cambio de miembros, así que no hay reparación que esperar (lo encontramos
  # en kind: matando 2 de 3 pods, los pods nuevos esperaban hasta el tope).
  def repair_pending?(flight_id, members, alive, opts \\ []) do
    look = look(flight_id, members, alive, opts)
    votes? = &(&1 in look.voting_or_copying)
    voters = for {n, :voter} <- members, do: n
    majority? = Enum.count(voters, &MapSet.member?(alive, &1)) >= div(length(voters), 2) + 1

    case decide(look, false) do
      _ when not majority? -> false
      {:add, _n, :promotable} -> true
      {:remove, n} -> votes?.(n)
      # Un reemplazo que copia: el grupo todavía no tiene sus votantes
      _ -> look.copying? and length(look.main_voters) < look.factor
    end
  end

  # Lo que next_change/4 y repair_pending?/4 miran de un grupo
  defp look(flight_id, members, alive, opts) do
    ghosts = Keyword.get(opts, :ghosts, MapSet.new())
    self_node = Keyword.get(opts, :self, node())

    member_nodes = MapSet.new(members, &elem(&1, 0))
    works? = &(MapSet.member?(alive, &1) and not MapSet.member?(ghosts, &1))
    main? = &(Site.of(&1) == :principal)

    voters = for {n, :voter} <- members, do: n
    voting_or_copying = for {n, m} <- members, m in [:voter, :promotable], do: n

    # Los nodos principales vivos, del más al menos preferido por el hash
    ranking = ranking(flight_id, alive)
    dr_alive = alive |> MapSet.to_list() |> Site.dr_nodes()

    %{
      factor: Replicas.factor(),
      self: self_node,
      member_nodes: member_nodes,
      voting_or_copying: voting_or_copying,
      main_voters: Enum.filter(voters, &(works?.(&1) and main?.(&1))),
      main_in_progress: Enum.filter(voting_or_copying, &(works?.(&1) and main?.(&1))),
      dead_voters: Enum.reject(voting_or_copying, &MapSet.member?(alive, &1)),
      copying?: Enum.any?(members, &match?({_, :promotable}, &1)),
      ranking: ranking,
      candidate: Enum.find(ranking, &(&1 != self_node and not MapSet.member?(member_nodes, &1))),
      dr_alive: dr_alive,
      dr_missing: Enum.find(dr_alive, &(&1 != self_node and not MapSet.member?(member_nodes, &1))),
      dr_voting: Enum.find(voters, &(works?.(&1) and Site.of(&1) == :contingencia)),
      dead_dr: Enum.find(for({n, :non_voter} <- members, do: n), &(not MapSet.member?(alive, &1))),
      ghost: Enum.find(MapSet.to_list(ghosts), &(&1 != self_node and MapSet.member?(member_nodes, &1)))
    }
  end

  defp decide(g, rebalance?) do
    # Sano: ningún fantasma ni votante caído, nadie copiando para votar,
    # contingencia sin votar y la región principal con sus `factor` votantes,
    # uno de ellos este líder. Un miembro de contingencia caído no importa: no vota.
    healthy? =
      g.ghost == nil and g.dead_voters == [] and g.dr_voting == nil and
        length(g.main_voters) >= g.factor and g.self in g.main_voters and not g.copying?

    cond do
      # Un fantasma se saca primero: mientras figure como miembro, su nodo no
      # se puede volver a sumar. En la vuelta siguiente se suma de nuevo, bien.
      g.ghost != nil -> {:remove, g.ghost}
      length(g.main_in_progress) < g.factor and g.candidate != nil -> {:add, g.candidate, :promotable}
      length(g.main_voters) >= g.factor and g.dead_voters != [] -> {:remove, hd(g.dead_voters)}
      # Failback: la región principal ya tiene sus votantes al día
      length(g.main_voters) >= g.factor and g.dr_voting != nil -> {:remove, g.dr_voting}
      g.dr_missing != nil -> {:add, g.dr_missing, :non_voter}
      # Un miembro de contingencia caído se saca solo si hay otro vivo que lo reemplace
      g.dead_dr != nil and g.dr_alive != [] -> {:remove, g.dead_dr}
      healthy? and rebalance? -> rebalance(g.ranking, g.main_voters, g.member_nodes, g.self, g.factor)
      true -> :ok
    end
  end

  # Rebalanceo: que las copias y el líder sigan al hash. Un paso por vuelta:
  #
  #   1. Si hay un votante de más (el preferido que se sumó ya vota), sale el
  #      peor ubicado por el hash. Si es este nodo, primero le pasa el
  #      liderazgo al preferido: en la vuelta siguiente lo saca el líder nuevo.
  #   2. Si un votante quedó fuera de los preferidos, se suma el preferido que
  #      falta, como :promotable (igual que un reemplazo). Mientras dura hay
  #      factor + 1 votantes: la mayoría nunca se achica.
  #   3. Con las copias en su lugar, el liderazgo pasa al preferido.
  defp rebalance(ranking, main_voters, member_nodes, self_node, factor) do
    preferred = Enum.take(ranking, factor)
    misplaced = Enum.reject(main_voters, &(&1 in preferred))
    worst = ranking |> Enum.reverse() |> Enum.find(&(&1 in misplaced))
    missing = Enum.find(preferred, &(not MapSet.member?(member_nodes, &1)))
    leader = Enum.find(ranking, &(&1 in main_voters))

    change =
      cond do
        length(main_voters) > factor and worst == self_node -> {:transfer, leader}
        length(main_voters) > factor and worst != nil -> {:remove, worst}
        misplaced != [] and missing != nil -> {:add, missing, :promotable}
        leader != self_node -> {:transfer, leader}
        true -> nil
      end

    if change, do: {:rebalance, change}, else: :ok
  end

  @doc false
  # El líder que prefiere el hash: el primero de Replicas.nodes_for/3, entre
  # los nodos principales de `alive`, que vota en el grupo. Lo usa hand_off/0.
  def preferred_leader(flight_id, members, alive) do
    voters = for {n, :voter} <- members, do: n
    flight_id |> ranking(alive) |> Enum.find(&(&1 in voters))
  end

  defp ranking(flight_id, alive) do
    main_alive = alive |> MapSet.to_list() |> Site.main_nodes()
    Replicas.nodes_for(flight_id, main_alive, length(main_alive))
  end

  # Primero se anota el miembro nuevo en el log del grupo y después se arranca
  # su proceso en el otro nodo, como pide `ra`. Los dos con el mismo uid: es lo
  # que usa `ra` para saber que el `promotable` que se puso al día es ese.
  defp add_member({name, _} = server, n, membership, reason) do
    new = {name, n}
    uid = :ra.new_uid(Atom.to_string(name))
    conf = %{id: new, uid: uid, membership: membership}

    # Si en ese nodo quedó un proceso viejo de este grupo (no es miembro: lo
    # sacaron, o lo arrancó un líder que ya no era líder), se borra antes. Si
    # no, el arranque daría :already_started y el miembro anotado tendría otro
    # uid que el proceso que corre, y `ra` nunca lo promovería.
    if remote_status(n, name) == :running do
      :erpc.call(n, :ra, :force_delete_server, [Flights.system(), new])
    end

    with {:ok, members, _leader} <- :ra.members(server),
         {:ok, _, _} <- :ra.add_member(server, conf),
         :ok <- start_remote(n, name, conf, members) do
      Logger.info("Vuelo #{Flights.flight_id(name)}: nuevo miembro #{membership} en #{n} (#{reason})")

      Events.emit(:membership, %{
        flight: Flights.flight_id(name),
        action: :add,
        peer: n,
        membership: membership,
        reason: reason
      })
    else
      # Si quedó anotado pero no arrancó, es un fantasma: en la próxima vuelta
      # se saca y se vuelve a sumar
      other -> log_failure(name, "no se pudo sumar #{n}", other)
    end
  end

  defp start_remote(n, name, conf, members) do
    :erpc.call(n, :ra, :start_server, [Flights.system(), name, conf, Flights.machine(), members])
  catch
    kind, reason -> {:error, {:start_server, kind, reason}}
  end

  # Raft rechaza un cambio de miembros mientras otro no terminó, o si el líder
  # recién elegido todavía no confirmó nada en su término. Y `ra` no pasa el
  # liderazgo a un miembro que no tiene el log al día. Es normal y se
  # reintenta en la próxima vuelta: no merece un warning.
  #
  # :noproc es que el grupo ya no existe: lo borraron (Flights.delete/1) en
  # medio del cambio. Tampoco es un problema: en la próxima vuelta este nodo
  # ya no lo tiene y no lo revisa.
  defp log_failure(name, what, {:error, reason} = error)
       when reason in [:cluster_change_not_permitted, :not_up_to_date, :noproc],
       do: Logger.debug("Vuelo #{Flights.flight_id(name)}: #{what}: #{inspect(error)}")

  defp log_failure(name, what, reason),
    do: Logger.warning("Vuelo #{Flights.flight_id(name)}: #{what}: #{inspect(reason)}")

  defp remove_member({name, _} = server, n, reason) do
    case :ra.remove_member(server, {name, n}) do
      {:ok, _, _} ->
        Logger.info("Vuelo #{Flights.flight_id(name)}: se sacó el miembro de #{n} (#{reason})")
        Events.emit(:membership, %{flight: Flights.flight_id(name), action: :remove, peer: n, reason: reason})
        # Si el nodo está vivo (contingencia que vuelve a no votar), se borra
        # su proceso. Si está caído, lo borrará él mismo al volver (ver abajo).
        if n in Node.list(), do: :erpc.call(n, :ra, :force_delete_server, [Flights.system(), {name, n}])

      other ->
        log_failure(name, "no se pudo sacar #{n}", other)
    end
  end

  # `ra` le pide al otro miembro que arranque ya una elección, y contesta :ok
  # apenas lo pidió, no cuando terminó. Mientras tanto este líder no acepta
  # comandos: los que llegan esperan y se reenvían al líder nuevo. Solo se
  # puede pasar a un votante que tiene el log al día.
  defp transfer_leadership({name, _} = server, n, reason) do
    case :ra.transfer_leadership(server, {name, n}) do
      :ok ->
        Logger.info("Vuelo #{Flights.flight_id(name)}: liderazgo de #{node()} a #{n} (#{reason})")
        Events.emit(:leader_transfer, %{flight: Flights.flight_id(name), from: node(), to: n, reason: reason})
        :ok

      # El liderazgo cambió entre la revisión y el pedido, y ya lo tiene él
      :already_leader ->
        :ok

      other ->
        log_failure(name, "no se pudo pasar el liderazgo a #{n}", other)
        other
    end
  end

  # ---------------------------------------------------------------------------
  # Apagado: entregar los liderazgos
  # ---------------------------------------------------------------------------

  # Los otros nodos ya no cuentan a este como vivo (leaving?/0): no le
  # devuelven liderazgos y reemplazan sus copias.
  defp hand_off_all do
    alive = MapSet.delete(alive_nodes(), node())

    handed =
      for {name, _uid} <- Flights.local_servers(),
          hand_off_leadership({name, node()}, alive) == :ok,
          do: {name, node()}

    await_new_leaders(handed, System.monotonic_time(:millisecond) + @hand_off_ms)
  end

  defp hand_off_leadership({name, _} = server, alive) do
    with {:ok, _, ^server} <- :ra.members({:local, server}),
         target when target != nil <- preferred_leader(Flights.flight_id(name), members_of(server), alive) do
      transfer_leadership(server, target, :shutdown)
    end
  catch
    _, _ -> :error
  end

  # Espera (con un límite) a que los otros ganen la elección: si el nodo se
  # apagara antes, esos vuelos quedarían sin líder igual.
  defp await_new_leaders(servers, deadline) do
    pending = Enum.filter(servers, &still_leader?/1)

    if pending != [] and System.monotonic_time(:millisecond) < deadline do
      Process.sleep(100)
      await_new_leaders(pending, deadline)
    end
  end

  defp still_leader?(server) do
    match?({:ok, _, ^server}, :ra.members({:local, server}))
  catch
    _, _ -> false
  end

  # Un miembro de este nodo que su grupo ya no tiene (lo sacaron mientras este
  # nodo estaba aislado) no sirve para nada y confundiría al ruteo: se borra.
  # Solo si el líder contesta: si no, no sabemos.
  defp drop_if_removed(server, leader) do
    case :ra.members(leader, 1_000) do
      {:ok, members, _} ->
        unless server in members do
          Logger.info("Miembro #{inspect(server)} ya no está en su grupo: se borra")
          :ra.force_delete_server(Flights.system(), server)
        end

      _ ->
        :ok
    end
  end

  defp membership(peer), do: get_in(peer, [:voter_status, :membership]) || :voter

  # Si el contenedor se reinició, sus miembros siguen en disco (volumen
  # emptyDir del pod): se vuelven a levantar con su log y su voto. Un pod nuevo
  # empieza con el disco vacío y no tiene nada que levantar.
  defp restart_local_members do
    for {name, _uid} <- Flights.local_servers() do
      case :ra.restart_server(Flights.system(), {name, node()}) do
        :ok -> :ok
        {:error, reason} -> Logger.warning("No se pudo relevantar #{inspect(name)}: #{inspect(reason)}")
      end
    end
  end
end

defmodule LevantarVuelo.ReplicaStore do
  @moduledoc """
  Guarda copias de vuelos, de este nodo y de otros. Hay uno por nodo y es
  pasivo: solo guarda y devuelve. Lo usa el FlightServer para que el estado de
  un vuelo sobreviva a la caída de su nodo (ver docs/plan.md, sección 3).

  Cada copia lleva un sello `{época, versión}`. La época identifica a un
  primario: es `{n, dueño}`, donde `n` sube cada vez que un FlightServer nuevo
  toma el control del vuelo y `dueño` es el pid de ese proceso. La versión sube
  en cada cambio. Los sellos se comparan como tuplas: primero la época y
  después la versión.

  Para tomar el control, el FlightServer primero **reclama** el vuelo
  (`claim/4`, la fase prepare/promise de Paxos). En un solo paso, cada réplica:
    - promete no aceptar escrituras de otra época con `n` menor o igual, y
    - devuelve la copia que tiene.
  Como prometer y leer pasan en el mismo `handle_call`, ninguna escritura del
  primario anterior puede quedar "en el medio": o llegó antes y el reclamo la
  ve, o llega después y se rechaza.

  Reglas por vuelo (guarda la época prometida aparte de la copia):
    - `claim` con `n` menor o igual al prometido → `{:preempted, prometida}`.
      Así dos procesos no pueden quedar con el mismo `n` (un voto por término,
      como en Raft).
    - `put` de la época prometida, o de una con `n` mayor → se acepta.
    - `put` de cualquier otra época → `:stale_epoch` (fencing). Eso deja
      afuera a un primario viejo que todavía cree que manda.
    - `drop` de la época vigente → borra la copia pero conserva la promesa,
      para que el fencing siga funcionando en ese nodo.

  Al crear un vuelo se guarda su copia inicial con la época `{0, :alta}`
  (`create/3`), antes de que exista su FlightServer. Su `n` es menor que el de
  cualquier primario, así que el primer reclamo la supera.
  """
  use GenServer

  alias LevantarVuelo.Replicas

  @empty %{promised: nil, copy: nil}

  # Época de la copia inicial de un vuelo (ver create/3)
  @creation_epoch {0, :alta}

  # ---------------------------------------------------------------------------
  # API pública — la llama el FlightServer, desde el nodo donde esté
  # ---------------------------------------------------------------------------

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, %{}, name: __MODULE__)
  end

  @doc """
  Reclama el vuelo para la época `epoch = {n, dueño}`.

  Le pregunta a `nodes` (todos los nodos vivos, no solo las réplicas del
  vuelo): si cambiaron los nodos del cluster, la última copia confirmada puede
  estar en un nodo que ya no es réplica, y un primario viejo puede seguir
  escribiendo en las réplicas de antes. Preguntando a todos, el reclamo encuentra
  esa copia y la promesa le cierra el paso al primario viejo en cualquier nodo.

  El quórum se cuenta entre `replicas` (las réplicas del vuelo): tienen que
  contestar al menos `max(read_quorum, write_quorum)`. Así se cruza con el de
  cualquier escritura y con el de cualquier otro reclamo.

  Devuelve `{:ok, copia_más_nueva | nil, nodos_con_copia}`. Si algún nodo ya
  prometió un `n` igual o mayor, `{:error, {:preempted, época_prometida}}`. Si
  no contestan suficientes réplicas, `{:error, :no_quorum}`.
  """
  def claim(nodes, replicas, flight_id, epoch) do
    {replies, _sin_respuesta} =
      GenServer.multi_call(nodes, __MODULE__, {:claim, flight_id, epoch}, Replicas.timeout())

    promised = for {_node, {:error, {:preempted, p}}} <- replies, do: p
    from_replicas = Enum.count(replies, fn {node, _} -> node in replicas end)

    cond do
      promised != [] ->
        {:error, {:preempted, Enum.max(promised)}}

      from_replicas >= max(Replicas.read_quorum(), Replicas.write_quorum()) ->
        holders = for {node, {:ok, copy}} <- replies, copy != nil, do: {node, copy}
        latest = newest(Enum.map(holders, &elem(&1, 1)))
        {:ok, latest, Enum.map(holders, &elem(&1, 0))}

      true ->
        {:error, :no_quorum}
    end
  end

  @doc """
  Manda la copia al ReplicaStore de cada nodo y espera las respuestas.
  Devuelve `{:ok, nodos_que_la_guardaron}` si son al menos `write_quorum`,
  `{:error, :stale_epoch}` si alguno ya prometió otra época, o
  `{:error, :no_quorum}` si contestaron menos.
  """
  def replicate(nodes, flight_id, stamp, flight) do
    # multi_call manda el pedido a todos los nodos a la vez y espera hasta el
    # timeout. Los nodos caídos o sin ReplicaStore (todavía arrancando) no contestan.
    {replies, _sin_respuesta} =
      GenServer.multi_call(nodes, __MODULE__, {:put, flight_id, stamp, flight}, Replicas.timeout())

    cond do
      Enum.any?(replies, &match?({_node, {:error, :stale_epoch}}, &1)) -> {:error, :stale_epoch}
      length(replies) >= Replicas.write_quorum() -> {:ok, Enum.map(replies, &elem(&1, 0))}
      true -> {:error, :no_quorum}
    end
  end

  @doc """
  Guarda la copia inicial de un vuelo nuevo, con la época `{0, :alta}`. Igual
  que `replicate/4`: `{:ok, nodos}` si la guardan al menos `write_quorum`, o
  `{:error, :no_quorum}`. Si el vuelo ya tiene primario, algún nodo ya prometió
  una época mayor y devuelve `{:error, :stale_epoch}`: el vuelo ya existe.

  Repetir el alta antes de que lo reclamen no cambia nada (mismo sello).
  """
  def create(nodes, flight_id, flight),
    do: replicate(nodes, flight_id, {@creation_epoch, 0}, flight)

  @doc """
  Borra la copia del vuelo en `nodes`, que ya no son sus réplicas. Cada nodo
  conserva la época prometida (fencing). Solo la borra el primario vigente: un
  nodo que ya prometió otra época la ignora. Es limpieza: no espera quórum ni
  informa errores.
  """
  def drop(nodes, flight_id, epoch) do
    GenServer.multi_call(nodes, __MODULE__, {:drop, flight_id, epoch}, Replicas.timeout())
    :ok
  end

  @doc """
  Pide la copia del vuelo a cada nodo, sin reclamarlo (para tests y
  diagnóstico). Si contestan al menos `read_quorum`, devuelve
  `{:ok, {sello, flight}}` con la más nueva, o `{:ok, nil}` si ninguno la
  tiene. Si contestan menos, `{:error, :no_quorum}`.
  """
  def fetch_latest(nodes, flight_id) do
    {replies, _sin_respuesta} =
      GenServer.multi_call(nodes, __MODULE__, {:get, flight_id}, Replicas.timeout())

    if length(replies) >= Replicas.read_quorum() do
      {:ok, newest(for {_node, {:ok, copy}} <- replies, do: copy)}
    else
      {:error, :no_quorum}
    end
  end

  defp newest(copies),
    do: Enum.max_by(copies, fn {stamp, _flight} -> stamp end, &>=/2, fn -> nil end)

  # ---------------------------------------------------------------------------
  # Callbacks
  # ---------------------------------------------------------------------------

  @impl true
  def init(entries) do
    # El estado es un mapa: %{flight_id => %{promised: época | nil,
    #                                       copy: {{época, versión}, %Flight{}} | nil}}
    {:ok, entries}
  end

  @impl true
  def handle_call({:claim, flight_id, {n, _owner} = epoch}, _from, entries) do
    entry = Map.get(entries, flight_id, @empty)

    case entry.promised do
      # Ya hay un primario con un n igual o mayor
      {promised_n, _} = promised when n <= promised_n ->
        {:reply, {:error, {:preempted, promised}}, entries}

      # Promete y devuelve la copia en el mismo paso
      _ ->
        {:reply, {:ok, entry.copy}, Map.put(entries, flight_id, %{entry | promised: epoch})}
    end
  end

  def handle_call({:put, flight_id, {epoch, _version} = stamp, flight}, _from, entries) do
    entry = Map.get(entries, flight_id, @empty)

    if accepts?(entry.promised, epoch) do
      # Una época con n mayor que llega por put (su reclamo no pasó por esta
      # réplica) también cuenta como promesa.
      entry = %{entry | promised: epoch}

      entry =
        case entry.copy do
          # Ya tiene esta copia, o una más nueva del mismo primario: no cambia nada
          {seen_stamp, _} when stamp <= seen_stamp -> entry
          _ -> %{entry | copy: {stamp, flight}}
        end

      {:reply, :ok, Map.put(entries, flight_id, entry)}
    else
      # Hay otro primario vigente para este vuelo: rechaza (fencing)
      {:reply, {:error, :stale_epoch}, entries}
    end
  end

  def handle_call({:get, flight_id}, _from, entries) do
    case Map.get(entries, flight_id, @empty) do
      %{copy: nil} -> {:reply, :error, entries}
      %{copy: copy} -> {:reply, {:ok, copy}, entries}
    end
  end

  def handle_call({:drop, flight_id, epoch}, _from, entries) do
    case Map.fetch(entries, flight_id) do
      {:ok, %{promised: promised} = entry} ->
        if accepts?(promised, epoch) do
          {:reply, :ok, Map.put(entries, flight_id, %{entry | promised: epoch, copy: nil})}
        else
          {:reply, {:error, :stale_epoch}, entries}
        end

      :error ->
        {:reply, :ok, entries}
    end
  end

  defp accepts?(nil, _epoch), do: true
  defp accepts?(epoch, epoch), do: true
  defp accepts?({promised_n, _}, {n, _}), do: n > promised_n
end

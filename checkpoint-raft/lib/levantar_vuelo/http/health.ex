defmodule LevantarVuelo.Health do
  @moduledoc """
  Chequeos para Kubernetes (`GET /health` y `GET /ready`, ver Router).

  - **Vida** (`/health`, liveness): si falla, Kubernetes reinicia el contenedor.
    El log de Raft sobrevive (está en un volumen), pero mientras el nodo
    arranca sus miembros no votan. Por eso solo mira que la VM conteste: si el
    router responde, está vivo. No mira otros nodos ni el quórum: en una
    partición, Kubernetes reiniciaría los nodos de la minoría por nada.

  - **Listo** (`/ready`, readiness): si falla, Kubernetes no le manda tráfico,
    pero no lo reinicia. Y en una actualización (rolling update) no borra el
    siguiente pod viejo hasta que el nuevo esté listo. Un pod recién arrancado
    se declara listo cuando se cumplen dos cosas por primera vez:

      1. **Se unió al cluster.** Hasta que libcluster lo conecta (sondea el DNS
         cada 2 s) está solo, y contestaría 404 a vuelos que existen.
      2. **No quedan reparaciones pendientes en el cluster** (el "pestillo"):
         ningún vuelo con líder espera que Membership le reponga una copia
         (ver `Membership.repair_pending?/4`). Es esperar el "estado verde"
         antes de seguir con la actualización: si Kubernetes borrara el
         siguiente pod viejo mientras un vuelo todavía tiene 2 de 3 copias, y
         la otra estuviera en ese pod, el vuelo quedaría con 1 de 3, sin
         mayoría. Nos pasó desplegando con 54 vuelos.

    Desde esa primera vez, el pestillo queda abierto y vuelve la condición de
    siempre: unido al cluster, aunque después se quede sin pares. Con 2 de 3
    nodos caídos, el que queda tiene que seguir atendiendo (503 en las
    compras, pero las alertas y las lecturas andan). Si se pusiera no-listo,
    el Service se quedaría sin pods y todo daría error de conexión. Por lo
    mismo, que se caiga otro nodo más tarde no saca de servicio a los demás:
    el pestillo solo frena a un pod que arranca.

  Límites del pestillo (docs/tradeoffs.md, sección 14):

    * Tiene un tope: si pasan `@max_wait_ms` (3 min) desde que empezó a
      esperar, se declara listo igual, lo deja en el log y avisa al
      laboratorio. Si no, una reparación que no termina nunca (un nodo que no
      contesta, un miembro que no se pone al día) trabaría la actualización
      para siempre.
    * Un grupo sin líder no cuenta: no hay nada que esperar (Membership no lo
      puede reparar) y trabaría la actualización.
    * Lo cuenta el líder de cada grupo. En el instante de una elección el
      grupo no tiene líder y no lo cuenta nadie: si justo ahí era el único
      pendiente, el pestillo se abre antes de tiempo.

  Un nodo recién conectado todavía no es miembro de ningún vuelo: Membership lo
  suma en los segundos siguientes, aunque el pestillo esté cerrado (el
  pestillo solo dice si recibe tráfico). Mientras tanto atiende igual,
  pasándole los pedidos a los nodos que sí tienen miembros (ver Flights).
  """

  require Logger

  alias LevantarVuelo.Lab.Events
  alias LevantarVuelo.Membership

  @joined_key {__MODULE__, :joined}

  # El pestillo: :open desde que se abrió; antes, {:waiting, motivo, desde}
  # con lo último que vio el chequeo (lo muestra el laboratorio, ver gate/0).
  # Se escribe solo cuando cambia: escribir en :persistent_term es caro.
  @gate_key {__MODULE__, :gate}

  # El tope de la espera de reparaciones
  @max_wait_ms 180_000

  # Cuánto se espera la respuesta de cada nodo. El readinessProbe espera 3 s
  # (k8s/app/4-deployment.yaml).
  @ask_ms 1_500

  @doc "¿Este nodo puede recibir tráfico?"
  def ready?, do: check() == :ok

  @doc """
  `:ok`, o `{:waiting, motivo}` si todavía no está listo:

    * `:not_joined`: todavía no se unió al cluster;
    * `{:repairs, n}`: hay `n` vuelos esperando una reparación;
    * `{:no_answer, nodos, n}`: esos nodos no contestaron a tiempo, así que no
      se sabe si quedan reparaciones (`n`: las que contaron los demás).
  """
  def check do
    cond do
      standalone?() -> :ok
      gate_open?() and joined?() -> :ok
      not joined?() -> wait(:not_joined)
      true -> check_repairs()
    end
  end

  @doc "El motivo de `check/0` en palabras (la respuesta de `/ready`)."
  def reason_text(:not_joined), do: "todavía no se unió al cluster"

  def reason_text({:repairs, n}),
    do: "espera que se reparen #{n} #{if n == 1, do: "vuelo", else: "vuelos"} (les falta una copia)"

  def reason_text({:no_answer, nodes, _n}),
    do: "no contestaron #{Enum.join(nodes, ", ")}: no se sabe si quedan vuelos por reparar"

  @doc """
  El estado del pestillo para el laboratorio (`Lab.Snapshot`): lo que vio el
  último chequeo, sin volver a preguntar. `nil` si nadie llamó a `/ready`
  todavía (sin Kubernetes nadie lo llama), `%{open: true}`, o
  `%{open: false, reason: ..., pending: n, waiting_ms: ...}`.
  """
  def gate do
    case :persistent_term.get(@gate_key, nil) do
      nil -> nil
      :open -> %{open: true}
      {:waiting, reason, since} -> Map.merge(%{open: false, waiting_ms: now_ms() - since}, describe(reason))
    end
  end

  defp describe(:not_joined), do: %{reason: :not_joined}
  defp describe({:repairs, n}), do: %{reason: :repairs, pending: n}
  defp describe({:no_answer, nodes, n}), do: %{reason: :no_answer, nodes: nodes, pending: n}

  @doc false
  # La decisión del pestillo, pura para probarla sin cluster:
  #
  #   answer:    lo que contestaron los nodos (pending_repairs/0)
  #   waited_ms: cuánto hace que espera
  #
  # Devuelve {:open, :repaired}, {:open, :timeout} o {:waiting, motivo}.
  def decide(answer, waited_ms, max_wait_ms \\ @max_wait_ms) do
    case answer do
      {:ok, []} -> {:open, :repaired}
      _ when waited_ms >= max_wait_ms -> {:open, :timeout}
      {:ok, ids} -> {:waiting, {:repairs, length(ids)}}
      {:no_answer, nodes, ids} -> {:waiting, {:no_answer, nodes, length(ids)}}
    end
  end

  @doc false
  # Le pregunta a cada nodo (incluido este) qué vuelos lidera que esperan una
  # reparación (Membership.repairs_pending/0). {:ok, ids} o, si alguno no
  # contestó a tiempo, {:no_answer, nodos, ids}.
  #
  # Un nodo que se desconectó, o que todavía no levantó la aplicación (otro
  # pod que arranca), no lidera nada: no cuenta. Uno que no contesta a tiempo
  # sí puede liderar: mientras no conteste se espera (con el tope).
  #
  # Uno con una versión anterior, sin repairs_pending/0 (:undef), tampoco
  # cuenta: pasa una sola vez, en la primera actualización a esta versión. Lo
  # que lideran esos nodos no se espera; esperarlos trabaría cada pod hasta el
  # tope (docs/tradeoffs.md, sección 14).
  def pending_repairs do
    nodes = [node() | Node.list()]
    results = :erpc.multicall(nodes, Membership, :repairs_pending, [], @ask_ms)

    {ids, silent} =
      nodes
      |> Enum.zip(results)
      |> Enum.reduce({MapSet.new(), []}, fn
        {_n, {:ok, ids}}, {acc, silent} -> {MapSet.union(acc, MapSet.new(ids)), silent}
        {n, {:error, {:erpc, :timeout}}}, {acc, silent} -> {acc, [n | silent]}
        {_n, {:error, _}}, acc -> acc
      end)

    ids = Enum.sort(ids)
    if silent == [], do: {:ok, ids}, else: {:no_answer, Enum.sort(silent), ids}
  end

  defp check_repairs do
    case decide(pending_repairs(), now_ms() - waiting_since()) do
      {:open, how} -> open(how)
      {:waiting, reason} -> wait(reason)
    end
  end

  defp open(how) do
    waited = now_ms() - waiting_since()
    pending = pending_of(:persistent_term.get(@gate_key, nil))
    :persistent_term.put(@gate_key, :open)

    case how do
      :repaired ->
        Logger.info("Listo para recibir tráfico: no quedan vuelos esperando una reparación (esperó #{div(waited, 1000)} s)")
        Events.emit(:readiness, %{status: :ready, waited_ms: waited})

      :timeout ->
        Logger.warning(
          "Listo para recibir tráfico SIN esperar más: pasaron #{div(@max_wait_ms, 1000)} s y quedan vuelos " <>
            "por reparar (#{pending || "?"}). Si Kubernetes borra otro pod, alguno puede quedar sin mayoría."
        )

        Events.emit(:readiness, %{status: :timeout, waited_ms: waited, pending: pending})
    end

    :ok
  end

  # Cuántos vuelos esperaban, según el último chequeo
  defp pending_of({:waiting, reason, _since}), do: Map.get(describe(reason), :pending)
  defp pending_of(_), do: nil

  # Anota el motivo si cambió. Al laboratorio le avisa cuando cambia de clase
  # de motivo (unirse, esperar reparaciones, no contestaron): la cuenta de
  # cada momento va en el estado del nodo (gate/0), no en un evento por chequeo.
  defp wait(reason) do
    case :persistent_term.get(@gate_key, nil) do
      {:waiting, ^reason, _since} ->
        :ok

      previous ->
        since = since_of(previous)
        :persistent_term.put(@gate_key, {:waiting, reason, since})

        if kind(previous) != kind(reason) do
          Events.emit(:readiness, Map.merge(%{status: :waiting}, describe(reason)))
        end
    end

    {:waiting, reason}
  end

  defp kind({:waiting, reason, _since}), do: kind(reason)
  defp kind(reason) when is_tuple(reason), do: elem(reason, 0)
  defp kind(reason), do: reason

  # Desde cuándo espera reparaciones: el primer chequeo después de unirse al
  # cluster. El tope cuenta desde ahí (antes, un pod solo no tiene nada que esperar)
  defp waiting_since, do: since_of(:persistent_term.get(@gate_key, nil))

  defp since_of({:waiting, :not_joined, _since}), do: now_ms()
  defp since_of({:waiting, _reason, since}), do: since
  defp since_of(_), do: now_ms()

  defp gate_open?, do: :persistent_term.get(@gate_key, nil) == :open

  defp now_ms, do: System.monotonic_time(:millisecond)

  # Sin topologías de cluster (tests, `mix run` local) no hay a quién esperar
  defp standalone?, do: Application.get_env(:levantar_vuelo, :cluster_topologies, []) == []

  # La primera vez que ve otro nodo lo anota en :persistent_term (un valor
  # global de la VM, barato de leer), y desde ahí queda unido para siempre.
  defp joined? do
    cond do
      :persistent_term.get(@joined_key, false) ->
        true

      Node.list() != [] ->
        :persistent_term.put(@joined_key, true)
        true

      true ->
        false
    end
  end
end

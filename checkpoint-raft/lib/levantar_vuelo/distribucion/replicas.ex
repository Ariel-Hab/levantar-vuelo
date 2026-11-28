defmodule LevantarVuelo.Replicas do
  @moduledoc """
  Decide en qué nodos de la región principal van los miembros de cada vuelo
  (los que votan en su grupo Raft). La config está en config/config.exs
  (`:replication`).

  Usamos rendezvous hashing: cada nodo recibe un puntaje `hash({flight_id,
  nodo})` y los miembros van a los `factor` nodos con mayor puntaje. Todos los
  nodos calculan lo mismo sin hablar entre ellos. Cuando entra o sale un nodo,
  solo cambia la elección de los vuelos que lo tenían (o que ahora lo eligen)
  entre sus primeros `factor`.

  Dice dónde **deberían** estar los miembros, no dónde están: quiénes son lo
  sabe el propio grupo Raft (es parte de su log). Se usa para elegir dónde
  crear los miembros (y el líder: el primero), a quién sumar cuando falta uno,
  y para rebalancear: `LevantarVuelo.Membership` mueve copias y líderes hasta
  que la realidad coincide con el hash. Con N nodos y factor 3, un nodo que
  entra queda entre los 3 preferidos de ~3/N de los vuelos (cada uno mueve una
  sola copia) y es el primero de ~1/N (lidera esos).
  """

  alias LevantarVuelo.Site

  @doc """
  Los nodos de la región principal ordenados por preferencia para este vuelo,
  hasta `count`. Por defecto elige entre los nodos principales conectados.
  """
  def nodes_for(flight_id, nodes \\ Site.main_nodes(), count \\ factor()) do
    nodes
    |> Enum.sort_by(&{:erlang.phash2({flight_id, &1}), &1}, :desc)
    |> Enum.take(count)
  end

  @doc "Cuántos miembros que votan tiene cada vuelo."
  def factor, do: config(:factor)

  @doc "Cuánto se espera a que un comando se confirme (ms)."
  def timeout, do: config(:timeout)

  defp config(key) do
    :levantar_vuelo
    |> Application.fetch_env!(:replication)
    |> Keyword.fetch!(key)
  end
end

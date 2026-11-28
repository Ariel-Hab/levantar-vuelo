defmodule LevantarVuelo.Site do
  @moduledoc """
  En qué sitio está cada nodo: la región principal o el sitio de contingencia.

  - **Principal:** los nodos que atienden el tráfico. Cada vuelo tiene ahí sus
    3 miembros que votan.
  - **Contingencia:** otro país. Recibe todos los cambios de cada vuelo como
    miembro que **no vota** (`non_voter` en `ra`): no cuenta para el quórum, así
    que no frena las ventas, y sirve para recuperarse si se pierde la región
    principal (ver `LevantarVuelo.Contingencia`).

  El sitio sale del nombre del nodo: los de contingencia se llaman
  `contingencia@<IP>` (lo arma docker/entrypoint.sh con `NODE_BASENAME`); el
  resto son de la región principal.
  """

  @dr_prefix "contingencia"

  @doc "El sitio de `node`: :principal o :contingencia."
  def of(node) do
    if node |> Atom.to_string() |> String.starts_with?(@dr_prefix),
      do: :contingencia,
      else: :principal
  end

  def local, do: of(node())

  @doc "Los nodos de la región principal entre `nodes` (por defecto, los conectados)."
  def main_nodes(nodes \\ all_nodes()), do: Enum.filter(nodes, &(of(&1) == :principal))

  @doc "Los nodos de contingencia entre `nodes` (por defecto, los conectados)."
  def dr_nodes(nodes \\ all_nodes()), do: Enum.filter(nodes, &(of(&1) == :contingencia))

  defp all_nodes, do: [node() | Node.list()]
end

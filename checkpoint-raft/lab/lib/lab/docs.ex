defmodule Lab.Docs do
  @moduledoc """
  Los textos que enlazan los conceptos del dashboard:

    * **El resumen de estudio** (`GET /resumen`): un HTML fuera del repo, que se
      configura con `LAB_RESUMEN`. No tiene anclas, y sus títulos se repiten en
      el índice (un link por texto caería ahí). Por eso, al servirlo, se le
      agrega `id="rN"` a cada `<h2>`, en orden: `/resumen#r16` es la sección 16.
      El archivo en disco no se toca.
    * **Los docs del TP** (`GET /docs/:name`): solo los de `@allowed`, de la
      carpeta `docs/` del checkpoint. `doc.html` los muestra.
  """

  @allowed ~w(tradeoffs.md kubernetes.md laboratorio.md plan.md)

  @doc "El resumen con anclas, o `{:error, :not_found}`."
  def resumen do
    path = Application.get_env(:lab, :resumen)

    case path && File.read(path) do
      {:ok, html} -> {:ok, add_anchors(html)}
      _ -> {:error, :not_found}
    end
  end

  @doc "Agrega `id=\"r1\"`, `id=\"r2\"`… a cada `<h2`, en orden."
  def add_anchors(html) do
    [head | rest] = String.split(html, "<h2")

    rest
    |> Enum.with_index(1)
    |> Enum.reduce(head, fn {part, i}, acc -> acc <> ~s(<h2 id="r#{i}") <> part end)
  end

  @doc "Un doc del TP, si está en la lista permitida."
  def doc(name) when name in @allowed do
    case File.read(Path.join(Application.get_env(:lab, :docs_dir, "../docs"), name)) do
      {:ok, text} -> {:ok, text}
      _ -> {:error, :not_found}
    end
  end

  def doc(_name), do: {:error, :not_found}
end

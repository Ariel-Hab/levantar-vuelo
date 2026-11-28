defmodule Lab.SSEParser do
  @moduledoc """
  Parte el texto de un stream SSE en eventos. Los datos llegan en pedazos de
  cualquier tamaño: un evento puede venir cortado entre dos pedazos. `parse/1`
  devuelve los eventos completos y el resto, que se junta con el pedazo
  siguiente.

  Un evento termina con una línea en blanco. Las líneas que empiezan con `:`
  son comentarios (el servidor manda `: ping` para mantener viva la conexión).
  """

  @doc "Devuelve `{[%{event: tipo, data: texto, id: id}], resto}`."
  def parse(buffer) do
    blocks = String.split(buffer, "\n\n")
    {complete, [rest]} = Enum.split(blocks, -1)

    events =
      complete
      |> Enum.map(&parse_block/1)
      |> Enum.reject(&is_nil(&1.data))

    {events, rest}
  end

  defp parse_block(block) do
    block
    |> String.split("\n")
    |> Enum.reduce(%{event: nil, data: nil, id: nil}, fn
      ":" <> _comment, acc -> acc
      "event: " <> type, acc -> %{acc | event: type}
      "id: " <> id, acc -> %{acc | id: id}
      "data: " <> data, %{data: nil} = acc -> %{acc | data: data}
      "data: " <> data, acc -> %{acc | data: acc.data <> "\n" <> data}
      _other, acc -> acc
    end)
  end
end

defmodule Lab.Poll do
  @moduledoc """
  Cada cuánto `Lab.Cluster` le pide el estado al cluster.

  Por defecto es cada 1 s. Una elección de líder dura menos que eso, así que un
  experimento lo baja (por ejemplo a 500 ms) con `POST /api/poll`. Para que no
  quede bajo por olvido, el cambio vence solo a los 10 minutos y vuelve a 1 s.

  Se guarda en `:persistent_term`: lo lee `Lab.Cluster` en cada tick y casi
  nunca cambia.
  """

  @default_ms 1_000
  @lasts_ms 600_000

  @doc "Cambia el intervalo (entre 250 y 2000 ms) por los próximos 10 minutos."
  def set(ms, now \\ System.os_time(:millisecond))

  def set(ms, now) when is_integer(ms) and ms in 250..2_000 do
    until = now + @lasts_ms
    :persistent_term.put(__MODULE__, {ms, until})
    {:ok, %{ms: ms, until: until}}
  end

  def set(_ms, _now), do: {:error, "ms: un entero entre 250 y 2000"}

  @doc "El intervalo vigente: el último que se pidió, si no venció; si no, 1000."
  def current(now \\ System.os_time(:millisecond)) do
    case :persistent_term.get(__MODULE__, nil) do
      {ms, until} when now < until -> ms
      _ -> @default_ms
    end
  end
end

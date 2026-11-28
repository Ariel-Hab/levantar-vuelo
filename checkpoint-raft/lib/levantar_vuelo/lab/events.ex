defmodule LevantarVuelo.Lab.Events do
  @moduledoc """
  Eventos del cluster para el laboratorio: lo que pasa en cada nodo, en vivo.
  Los lee el dashboard por `GET /debug/events` (ver `Lab.SSE`).

  Funcionan igual que los avisos a los usuarios (`Notifier`): quien quiere
  escuchar se anota en un grupo de `:pg` (scope `:lab`), y `emit/2` le hace
  `send` a cada oyente, esté en el nodo que esté. Si nadie escucha, emitir es
  una lectura de una tabla local y nada más.

  Es best-effort: un evento se puede perder (un nodo que se cae, un oyente
  lento). El estado real se consulta en `GET /debug/cluster`.

  Cada evento lleva:

    * `type`: qué pasó (ver la tabla en docs/laboratorio.md)
    * `node`, `site`: dónde pasó
    * `at`: la hora **del nodo que lo emitió**, con su desfase (`Clock`). Dos
      eventos de nodos distintos no se pueden ordenar con confianza por `at`:
      es justamente lo que se ve al desfasar un reloj.
    * `seq`: un contador que solo crece dentro de cada nodo. Ordena los eventos
      de un mismo nodo aunque su reloj salte.
    * `data`: los detalles
  """

  alias LevantarVuelo.{Clock, Site}

  @scope :lab
  @group :events

  def scope, do: @scope

  @doc "Anota al proceso que llama como oyente. Recibe `{:lab_event, evento}`."
  def subscribe, do: :pg.join(@scope, @group, self())

  @doc """
  Emite un evento a todos los oyentes del cluster. Nunca falla: se llama desde
  procesos que no se pueden caer por esto (los miembros de los grupos Raft).
  """
  def emit(type, data \\ %{}) do
    case :pg.get_members(@scope, @group) do
      [] ->
        :ok

      pids ->
        event = %{
          type: type,
          node: node(),
          site: Site.local(),
          at: Clock.now_ms(),
          seq: System.unique_integer([:monotonic, :positive]),
          data: data
        }

        Enum.each(pids, &send(&1, {:lab_event, event}))
    end
  rescue
    # El scope de :pg todavía no arrancó (o ya terminó): no hay a quién avisar
    _ -> :ok
  end
end

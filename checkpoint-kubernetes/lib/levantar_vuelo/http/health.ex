defmodule LevantarVuelo.Health do
  @moduledoc """
  Chequeos para Kubernetes (`GET /health` y `GET /ready`, ver Router).

  - **Vida** (`/health`, liveness): si falla, Kubernetes reinicia el pod. Acá
    reiniciar un pod es borrar sus copias, así que solo mira que la VM conteste:
    si el router responde, está vivo. No mira otros nodos ni el quórum: en una
    partición, Kubernetes reiniciaría los nodos de la minoría y perderíamos
    copias por nada.

  - **Listo** (`/ready`, readiness): si falla, Kubernetes no le manda tráfico,
    pero no lo reinicia. Un pod recién arrancado está solo hasta que libcluster
    lo conecta (sondea el DNS cada 2 s), y mientras tanto contestaría 404 a
    vuelos que existen. Está listo cuando se unió al cluster **al menos una
    vez**. Después sigue listo aunque se quede sin pares: con 2 de 3 nodos
    caídos, el que queda tiene que seguir atendiendo (503 en las compras, pero
    las alertas y las lecturas andan). Si se pusiera no-listo, el Service se
    quedaría sin pods y todo daría error de conexión.

  Después de conectarse, Horde tarda unos 100 ms en sincronizar el registro
  (`sync_interval`). No lo esperamos explícitamente: Kubernetes chequea cada
  varios segundos.
  """

  @joined_key {__MODULE__, :joined}

  @doc "¿Este nodo puede recibir tráfico?"
  def ready?, do: standalone?() or joined?()

  # Sin topologías de cluster (tests, `mix run` local) no hay a quién esperar
  defp standalone?, do: Application.get_env(:levantar_vuelo, :cluster_topologies, []) == []

  # La primera vez que ve otro nodo lo anota en :persistent_term (un valor
  # global de la VM, barato de leer), y desde ahí queda listo para siempre.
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

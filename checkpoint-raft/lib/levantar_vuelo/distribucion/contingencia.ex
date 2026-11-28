defmodule LevantarVuelo.Contingencia do
  @moduledoc """
  Declarar el desastre: el sitio de contingencia toma el control de los vuelos.

  En contingencia cada vuelo tiene un miembro que **no vota**. Mientras la
  región principal funciona, recibe todos los cambios pero no cuenta para el
  quórum. Si se pierde la región principal entera, ese miembro no puede
  hacerse líder solo: Raft necesita la mayoría de los que votan, y estaban
  todos del otro lado.

  `promote/0` fuerza a cada miembro de este nodo a quedar como **único miembro
  que vota** de su grupo (`force_shrink_members_to_current_member` de `ra`): se
  elige líder solo y desde ahí acepta ventas. Es una decisión manual, como en
  la vida real, porque desde acá no se distingue "la región principal se
  cayó" de "se cortó el enlace". Lo corre `k8s/contingencia.sh desastre`.

  Lo que se pierde: los cambios que la región principal confirmó pero todavía
  no habían llegado acá (el RPO). Y si la región principal **no** estaba caída
  sino aislada, quedan dos líderes vendiendo el mismo vuelo: por eso, antes de
  promover, hay que apagar el sitio principal (en Kubernetes,
  `kubectl scale deployment/levantar-vuelo --replicas=0`).
  """

  require Logger

  alias LevantarVuelo.{Flights, Site}

  @doc """
  Promueve todos los miembros de este nodo. Solo corre en un nodo de
  contingencia. Devuelve `{:ok, [{vuelo, resultado}]}`.
  """
  def promote do
    if Site.local() != :contingencia do
      {:error, :not_contingencia}
    else
      results =
        for {name, _uid} <- Flights.local_servers() do
          result = :ra_server_proc.force_shrink_members_to_current_member({name, node()})
          Logger.warning("Contingencia: vuelo #{Flights.flight_id(name)} promovido: #{inspect(result)}")
          {Flights.flight_id(name), result}
        end

      LevantarVuelo.Lab.Events.emit(:promote, %{flights: length(results)})
      {:ok, results}
    end
  end
end

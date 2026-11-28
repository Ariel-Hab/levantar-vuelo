defmodule LevantarVuelo.Clock do
  @moduledoc """
  La hora de pared de este nodo, con un desfase opcional para simular un reloj
  mal sincronizado (ver docs/kubernetes.md, experimentos de contingencia).

  Los contenedores comparten el reloj de la máquina: no se le puede poner otra
  hora a uno solo. Linux puede correr el reloj monotónico de un contenedor
  ("time namespaces"), pero no el de pared. Por eso el desfase se simula acá,
  en la app.

  El desfase sale de la variable de entorno `CLOCK_SKEW_MS` (config/runtime.exs)
  y se puede cambiar en caliente desde la consola del nodo:

      LevantarVuelo.Clock.set_skew_ms(300_000)   # este nodo adelanta 5 minutos

  Solo lo usa el código que lee la hora para decidir algo en este nodo (cuándo
  vence la oferta, la edad de una copia). La hora que Raft guarda en cada
  entrada del log (`system_time`) es la del reloj real del líder.
  """

  @doc "Milisegundos desde 1970 según este nodo, con su desfase."
  def now_ms, do: System.os_time(:millisecond) + skew_ms()

  @doc "La fecha y hora actual según este nodo, con su desfase."
  def utc_now, do: DateTime.add(DateTime.utc_now(), skew_ms(), :millisecond)

  @doc "Milisegundos que faltan para `datetime` según este nodo (0 si ya pasó)."
  def ms_until(%DateTime{} = datetime) do
    max(DateTime.diff(datetime, utc_now(), :millisecond), 0)
  end

  def skew_ms, do: Application.get_env(:levantar_vuelo, :clock_skew_ms, 0)

  def set_skew_ms(ms) when is_integer(ms) do
    Application.put_env(:levantar_vuelo, :clock_skew_ms, ms)
    LevantarVuelo.Lab.Events.emit(:clock, %{skew_ms: ms})
    :ok
  end
end

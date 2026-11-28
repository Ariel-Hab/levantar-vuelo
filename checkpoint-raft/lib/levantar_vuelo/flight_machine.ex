defmodule LevantarVuelo.FlightMachine do
  @moduledoc """
  La máquina de estados de un vuelo. Cada vuelo es un **grupo Raft** de `ra`
  (la librería de RabbitMQ): 3 miembros en la región principal que votan, y
  uno en el sitio de contingencia que solo copia (ver `LevantarVuelo.Site`).

  Raft garantiza que todos los miembros aplican los mismos comandos en el mismo
  orden (total order broadcast). Un comando se confirma cuando lo guardó la
  mayoría de los que votan, y recién ahí se aplica. Este módulo dice qué hace
  cada comando con el estado: es lo que antes hacía el FlightServer, sin la
  parte de replicar, que ahora hace `ra`.

  Reglas para que todos los miembros terminen igual:

    * `apply/3` es **determinista**: el estado nuevo depende solo del estado
      anterior y del comando. No lee el reloj ni manda mensajes.
    * Lo que pasa "afuera" (avisar a los usuarios) se devuelve como **efecto**.
      `ra` ejecuta los efectos solo en el líder; los seguidores aplican el
      comando y los descartan.
    * La hora que queda guardada (`updated_at`) es `meta.system_time`: la hora
      del líder cuando agregó el comando al log. Viaja en el log, así que todos
      guardan el mismo número.

  El fin de la oferta (F6) es un timer del líder: al ser elegido calcula cuánto
  falta **con su reloj** y programa `{:timer, :offer_end, ms}`. Cuando vence,
  `ra` agrega `{:timeout, :offer_end}` al log y todos cierran el vuelo en el
  mismo punto. Si cambia el líder, el nuevo vuelve a calcular con su reloj.

  El estado es un mapa:

    * `flight`: el `%Flight{}` (nil hasta que se aplica `{:create, flight}`)
    * `version`: cuántos cambios tuvo el vuelo
    * `updated_at`: hora del líder (ms desde 1970) en el último cambio
  """
  @behaviour :ra_machine

  alias LevantarVuelo.{Clock, Flight, Notifier}
  alias LevantarVuelo.Lab.Events

  # Cada cuántos cambios se saca una foto del estado y se descarta el log
  # anterior (ver snapshot/2)
  @snapshot_every 64

  # Los roles de Raft que se le cuentan al laboratorio (ra pasa por otros
  # estados internos, como :recover, que no interesan para el dashboard)
  @reported_states [:leader, :follower, :candidate, :pre_vote, :await_condition, :eol]

  @impl :ra_machine
  def init(_config), do: %{flight: nil, version: 0, updated_at: nil}

  # --- Comandos ---------------------------------------------------------------

  # El vuelo arranca vacío y el primer comando del log lo crea. Así un miembro
  # que se suma más tarde y reproduce el log desde el principio llega al mismo
  # estado, sin depender de con qué config lo arrancaron.
  @impl :ra_machine
  def apply(meta, {:create, %Flight{} = flight}, %{flight: nil} = state) do
    state = %{state | flight: flight, version: 1, updated_at: meta.system_time}
    {state, :ok, offer_timer(flight)}
  end

  def apply(_meta, {:create, _flight}, state), do: {state, {:error, :already_exists}}

  # Un grupo que arrancó pero cuyo {:create, _} no llegó a confirmarse
  def apply(_meta, _command, %{flight: nil} = state), do: {state, {:error, :not_found}}

  # Reserva un lugar (F4). Overbooking permitido: no falla aunque no haya stock.
  def apply(meta, {:reserve, user_id, reservation_id}, state) do
    case Flight.reserve(state.flight, user_id, reservation_id) do
      {:ok, rid, flight} -> change(meta, state, flight, {:ok, rid}, [])
      error -> {state, error}
    end
  end

  # Elige asientos (F5). Si con esta compra se agota, Flight cierra el vuelo y
  # se avisa a todos los que tenían reserva.
  def apply(meta, {:assign_seats, reservation_id, wanted}, state) do
    case Flight.assign_seats(state.flight, reservation_id, wanted) do
      {:ok, flight, assigned} ->
        effects =
          if sold_out_now?(state.flight, flight),
            do: [notify(users_with_reservation(flight), {:flight_closed, flight.id, :sold_out})],
            else: []

        change(meta, state, flight, {:ok, assigned}, effects)

      error ->
        {state, error}
    end
  end

  # Venció el timer del fin de la oferta (F6)
  def apply(meta, {:timeout, :offer_end}, %{flight: %Flight{status: :open} = flight} = state) do
    {closed, cancelled_users} = Flight.close(flight, :expired)
    change(meta, state, closed, :ok, [notify(cancelled_users, {:flight_closed, flight.id, :expired})])
  end

  # Ya estaba cerrado (se agotó antes)
  def apply(_meta, {:timeout, :offer_end}, state), do: {state, :ok}

  def apply(_meta, _unknown, state), do: {state, {:error, :unknown_command}}

  # --- Cambios de rol ---------------------------------------------------------

  # Al ser elegido líder, programa el fin de la oferta según su reloj. Los
  # timers son del líder: si pierde el liderazgo, el próximo los vuelve a armar.
  #
  # Además avisa al laboratorio de cada cambio de rol de este miembro (ver
  # Lab.Events). Es un efecto "afuera" que no cambia el estado: no rompe el
  # determinismo, y si nadie escucha no hace nada.
  @impl :ra_machine
  def state_enter(raft_state, %{flight: %Flight{} = flight}) do
    if raft_state in @reported_states do
      Events.emit(:raft_state, %{flight: flight.id, state: raft_state})
    end

    if raft_state == :leader, do: offer_timer(flight), else: []
  end

  def state_enter(_raft_state, _state), do: []

  # --- Consultas (las corre `ra` sobre el estado, ver Flights) ----------------

  @doc false
  def query_flight(%{flight: nil}), do: {:error, :not_found}
  def query_flight(%{flight: flight}), do: {:ok, flight}

  @doc false
  def query_info(state), do: Map.take(state, [:version, :updated_at])

  @doc """
  Asientos vendidos y estado de venta, para el laboratorio (`Lab.Snapshot`).
  Vendidos = capacidad total menos disponibles.
  """
  def query_sales(%{flight: nil}), do: nil

  def query_sales(%{flight: %Flight{capacity: capacity, available: available, status: status}}) do
    total = capacity |> Map.values() |> Enum.sum()
    %{sold: total - (available |> Map.values() |> Enum.sum()), capacity: total, status: sale_status(status)}
  end

  defp sale_status(:open), do: "open"
  defp sale_status({:closed, :sold_out}), do: "sold_out"
  defp sale_status({:closed, :expired}), do: "expired"

  # --- Helpers ----------------------------------------------------------------

  # Si el estado no cambió (un pedido reintentado, ver Flight) no se cuenta
  # como cambio: la versión y la hora quedan igual.
  defp change(_meta, %{flight: flight} = state, flight, reply, effects),
    do: {state, reply, effects}

  defp change(meta, state, flight, reply, effects) do
    state = %{state | flight: flight, version: state.version + 1, updated_at: meta.system_time}
    {state, reply, effects ++ snapshot(meta, state)}
  end

  # Raft guarda cada comando en un log que crece para siempre. Cada
  # @snapshot_every cambios le decimos a `ra` que este estado ya resume todo lo
  # anterior (`release_cursor`): guarda una foto y borra el log viejo. Un
  # miembro nuevo recibe la foto en vez de reproducir todos los comandos.
  defp snapshot(%{index: index}, %{version: version} = state)
       when rem(version, @snapshot_every) == 0,
       do: [{:release_cursor, index, state}]

  defp snapshot(_meta, _state), do: []

  # Leer el reloj acá no rompe el determinismo: solo decide cuándo vence el
  # timer, no cambia el estado. El cierre lo hace el comando que el timer
  # agrega al log, igual en todos los miembros.
  defp offer_timer(%Flight{status: :open} = flight),
    do: [{:timer, :offer_end, Clock.ms_until(flight.offer_ends_at)}]

  defp offer_timer(_closed), do: []

  defp sold_out_now?(before, now),
    do: before.status == :open and now.status == {:closed, :sold_out}

  defp users_with_reservation(flight) do
    flight.reservations |> Map.values() |> Enum.map(& &1.user_id) |> Enum.uniq()
  end

  # Efecto: lo ejecuta solo el líder, después de confirmar el comando. Si el
  # líder se cae justo entre las dos cosas, el aviso se pierde (best-effort,
  # igual que antes; el estado real se consulta en la API).
  defp notify(users, event), do: {:mod_call, Notifier, :notify, [users, event]}
end

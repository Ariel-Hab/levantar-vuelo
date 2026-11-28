defmodule LevantarVuelo.Router do
  use Plug.Router

  require Logger

  alias LevantarVuelo.{Alert, AlertIndex, Flights, Health, Notifier, Params, SSE}

  plug Plug.Parsers,
    parsers: [:json],
    json_decoder: Jason

  # Un evento por pedido para el laboratorio (ver Lab.Events)
  plug LevantarVuelo.Lab.RequestEvents

  plug :match
  plug :dispatch

  # --- Laboratorio: estado del cluster, eventos en vivo, relojes (ver Lab.Router) ---
  forward "/debug", to: LevantarVuelo.Lab.Router

  # --- Vuelos ---

  # POST /flights — publica un vuelo (F1) y notifica alertas coincidentes (F3)
  post "/flights" do
    case Params.flight(conn.body_params) do
      {:ok, attrs} -> publish_flight(conn, attrs)
      {:error, message} -> json(conn, 400, %{error: message})
    end
  end

  # GET /flights/:id — estado y disponibilidad del vuelo
  get "/flights/:id" do
    case Flights.get(id) do
      {:ok, flight} ->
        body = %{
          id: flight.id,
          status: inspect(flight.status),
          available: flight.available,
          reservations_count: map_size(flight.reservations)
        }
        json(conn, 200, body)

      {:error, reason} ->
        error_response(conn, reason)
    end
  end

  # DELETE /flights/:id — borra el vuelo: su grupo Raft en todos los nodos,
  # con su log y sus ventas (ver Flights.delete/1). Es una operación de
  # administración (el laboratorio la usa para no acumular vuelos viejos):
  # no avisa a nadie, y una compra en curso puede quedar confirmada en un
  # vuelo que ya no existe.
  #
  #   mode: orderly (con líder: un comando de Raft que cada miembro aplica y se
  #         borra) o forced (sin mayoría: se borra cada miembro a la fuerza)
  delete "/flights/:id" do
    case Flights.delete(id) do
      {:ok, mode} -> json(conn, 200, %{flight_id: id, mode: mode})
      {:error, reason} -> error_response(conn, reason)
    end
  end

  # GET /flights/:id/location — quién es el líder del grupo Raft del vuelo y
  # cómo está cada miembro. Para pruebas y demos: saber qué pod matar.
  #
  #   members[].membership: voter (vota), promotable (copiando, va a votar),
  #                         non_voter (contingencia: copia pero no vota)
  #   members[].match_index: hasta qué entrada del log tiene, según el líder.
  #                          commit_index - match_index = cuántas va atrasado.
  #   this_node: el miembro de ESTE nodo, si tiene (ver Flights.local_status/1).
  #              En contingencia muestra su atraso y la edad de su copia.
  get "/flights/:id/location" do
    case Flights.location(id) do
      {:ok, info} ->
        body = %{
          flight_id: id,
          leader: info.leader,
          leader_container: container_name(info.leader),
          commit_index: info.commit_index,
          members: Enum.map(info.members, &Map.put(&1, :container, container_name(&1.node))),
          this_node: Flights.local_status(id)
        }
        json(conn, 200, body)

      {:error, reason} ->
        error_response(conn, reason)
    end
  end

  # --- Alertas ---

  # POST /alerts — crea una alerta (F2)
  #
  # En estos `with`, un {:error, texto} viene de Params (body inválido: 400) y
  # un {:error, átomo} viene del servicio (ver error_response).
  post "/alerts" do
    with {:ok, attrs} <- Params.alert(conn.body_params),
         {:ok, _} <- AlertIndex.add(Alert.new(attrs)) do
      json(conn, 201, %{alert_id: attrs.id})
    else
      {:error, message} when is_binary(message) -> json(conn, 400, %{error: message})
      {:error, reason} -> error_response(conn, reason)
    end
  end

  # DELETE /alerts/:id — elimina una alerta
  delete "/alerts/:id" do
    case AlertIndex.remove(id) do
      :ok -> send_resp(conn, 204, "")
      {:error, reason} -> error_response(conn, reason)
    end
  end

  # --- Reservas ---

  # POST /flights/:flight_id/reservations — reserva un lugar (F4)
  post "/flights/:flight_id/reservations" do
    with {:ok, rid, user_id} <- Params.reservation(conn.body_params),
         {:ok, rid} <- Flights.reserve(flight_id, user_id, rid) do
      json(conn, 201, %{reservation_id: rid})
    else
      {:error, message} when is_binary(message) -> json(conn, 400, %{error: message})
      {:error, reason} -> error_response(conn, reason)
    end
  end

  # POST /flights/:flight_id/reservations/:rid/seats — elige asientos (F5)
  post "/flights/:flight_id/reservations/:rid/seats" do
    with {:ok, wanted} <- Params.seats(conn.body_params),
         {:ok, assigned} <- Flights.assign_seats(flight_id, rid, wanted) do
      json(conn, 200, %{assigned: Enum.map(assigned, &to_string/1)})
    else
      {:error, message} when is_binary(message) ->
        json(conn, 400, %{error: message})

      {:error, :unavailable, disponibilidad} ->
        json(conn, 409, %{error: "sin disponibilidad", available: disponibilidad})

      {:error, reason} ->
        error_response(conn, reason)
    end
  end

  # --- Notificaciones ---

  # GET /users/:user_id/events — avisos al usuario por SSE (F3 y cierres de
  # vuelo). La respuesta queda abierta: probar con `curl -N`.
  get "/users/:user_id/events" do
    SSE.stream(conn, user_id)
  end

  # --- Chequeos para Kubernetes (ver Health) ---

  # GET /health — vida: si contesta, la VM está viva
  get "/health" do
    json(conn, 200, %{status: "ok"})
  end

  # GET /ready — listo para recibir tráfico: ya se unió al cluster y, la
  # primera vez, no quedan vuelos esperando una reparación (el pestillo)
  get "/ready" do
    case Health.check() do
      :ok -> json(conn, 200, %{status: "ready"})
      {:waiting, reason} -> json(conn, 503, %{status: "not_ready", reason: Health.reason_text(reason)})
    end
  end

  match _ do
    send_resp(conn, 404, "not found")
  end

  # ---------------------------------------------------------------------------
  # Helpers
  # ---------------------------------------------------------------------------

  # Flights.create/1 arranca el grupo Raft del vuelo en 3 nodos y le manda el
  # alta. 201 recién cuando el alta se confirmó en la mayoría (CP: no
  # confirmamos un vuelo que se pierde si se cae un nodo). Si no hay quórum da
  # 503, y reintentar completa el alta.
  defp publish_flight(conn, %{id: id} = attrs) do
    with :ok <- Flights.create(attrs),
         {:ok, flight} <- Flights.get(id) do
      # F3: busca usuarios con alertas que coinciden y los notifica.
      # El vuelo ya está creado: si no podemos consultar las alertas no
      # fallamos el POST, solo no notificamos (degradación).
      users =
        case AlertIndex.matching_users(flight) do
          {:ok, users} ->
            users

          {:error, reason} ->
            Logger.warning("No se notificaron las alertas del vuelo #{id}: #{inspect(reason)}")
            []
        end

      Notifier.notify(users, {:flight_published, id})
      json(conn, 201, %{flight_id: id, notified_users: length(users)})
    else
      {:error, :already_exists} ->
        json(conn, 409, %{error: "vuelo ya existe"})

      # Sin quórum, o un nodo que no contesta: falla transitoria
      {:error, reason} ->
        error_response(conn, reason)
    end
  end

  defp json(conn, status, body) do
    conn
    |> put_resp_content_type("application/json")
    |> send_resp(status, Jason.encode!(body))
  end

  # Traduce los errores de los servicios a respuestas HTTP, en un solo lugar.
  defp error_response(conn, :not_found), do: json(conn, 404, %{error: "vuelo no encontrado"})
  defp error_response(conn, :flight_closed), do: json(conn, 410, %{error: "vuelo cerrado"})

  # :noproc viene de AlertIndex (lo está reiniciando el supervisor),
  # :down, :nodedown y :timeout de cualquier servicio. En un vuelo, :timeout
  # casi siempre es que su grupo Raft no tiene líder (sin quórum) y
  # :no_quorum que no hay nodos suficientes para crearlo.
  # Son fallas transitorias: el cliente puede reintentar (por eso reserve y
  # assign_seats son idempotentes: con :timeout el cambio pudo haberse aplicado).
  defp error_response(conn, reason)
       when reason in [:noproc, :down, :nodedown, :timeout, :no_quorum],
    do: json(conn, 503, %{error: "servicio no disponible, reintentá", reason: reason})

  # El nodo del vuelo superó su capacidad simulada (ver Capacidad). A
  # diferencia de :timeout, el pedido no llegó a Raft: seguro que no se aplicó.
  defp error_response(conn, :saturated) do
    conn
    |> put_resp_header("retry-after", "1")
    |> json(503, %{error: "saturado: el nodo del vuelo superó su capacidad (simulada), reintentá", reason: :saturated})
  end

  # El resto son errores de negocio (ej. :reservation_not_found)
  defp error_response(conn, reason), do: json(conn, 422, %{error: inspect(reason)})

  # Los nodos se llaman "levantar@<IP del contenedor>". El DNS interno de Docker
  # también resuelve al revés, de IP a "<contenedor>.<red>"
  # (ej. "checkpoint-2-app-1.checkpoint-2_default"). Fuera de Docker (tests,
  # mix run) el nombre del nodo no tiene IP y devuelve nil.
  #
  # Se usa :inet_res (le pregunta directo al DNS) y no :inet.gethostbyaddr,
  # que mira antes /etc/hosts: ahí la IP propia del contenedor figura con su
  # ID (ej. "ed50c00a13b2"), no con su nombre.
  defp container_name(node) do
    with [_, host] <- String.split(to_string(node), "@"),
         {:ok, ip} <- :inet.parse_address(String.to_charlist(host)),
         {:ok, {:hostent, name, _aliases, _type, _len, _addrs}} <- :inet_res.gethostbyaddr(ip) do
      name |> to_string() |> String.split(".") |> hd()
    else
      _ -> nil
    end
  end
end

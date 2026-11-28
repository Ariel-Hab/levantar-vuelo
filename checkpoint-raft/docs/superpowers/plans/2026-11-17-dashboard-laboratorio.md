# Plan · Dashboard del laboratorio (fase 3)

**Objetivo:** construir el dashboard de la especificación `docs/superpowers/specs/2026-11-17-dashboard-laboratorio-design.md` (en adelante, **la spec**). Hay que leerla antes de empezar. Este plan dice en qué orden se hace y cómo se prueba cada paso. El qué y el porqué están en la spec, y no se repiten acá.

**Arquitectura en una línea:**
- **Backend:** el lab (Elixir) suma datos y rutas.
- **Navegador:** graba lo que llega por SSE y dibuja con Preact + htm, sin paso de compilación.
- **Lógica:** todo lo que calcula estados vive en `js/model`, que se prueba con `node --test`.

**Herramientas:**
- Elixir 1.20, en `lab/` y en la app.
- Node 18 o más nuevo, solo para pruebas. No usa dependencias de npm.
- Chrome o Edge.

**Cómo ejecutar cada tarea:**
1. Escribir la prueba y verla fallar.
2. Implementar lo mínimo para que pase.
3. Correr todas las pruebas del lado tocado.
4. Marcar la casilla.

**Comandos:**
```bash
cd checkpoint-raft/lab && mix test          # lab
cd checkpoint-raft && mix test              # app
cd checkpoint-raft/lab && node --test test/js/   # modelo JS
```

**Para mirar la interfaz sin cluster** (desde la Tarea B1):
```bash
cd checkpoint-raft/lab
LAB_INFRA=compose mix run --no-halt     # el lab arranca aunque no haya cluster; el stream llega igual
# http://127.0.0.1:4280/?replay=demo
```

---

## Avance

| Fecha | Hecho | Notas |
|---|---|---|
| 2026-11-17 | Tarea 0 y Fase A completa | Sin git: `checkpoint-raft/` sigue sin agregar, así que no hay commits. Lab: 40 pruebas; app: 113. `mix lab.record` probado contra el lab en modo compose, sin cluster. |
| 2026-11-17 | De B1: `vendor/` (htm 3.1.1 + Preact 10 con hooks, marked 12.0.2), `index.html`, `app.css`, `js/main.js` mínimo, `doc.html` completo (es de F2) | Se adelantaron porque A10 los sirve. |
| 2026-11-17 | Fase B completa, salvo las pruebas con sesiones reales (necesitan la Fase K) | 68 pruebas JS (`node --test test/js/`). `view.js` suma el estado `sin-datos`: el lab no pudo leer el cluster; ya está en la spec. La sesión `demo` se genera con `node test/js/make-demo.js`. |
| 2026-11-17 | Fase C: C1, C2 y C3 hechas; falta C4 (globos) | Verificado con capturas de Edge sin ventana (`msedge --headless --screenshot`) sobre `/?replay=demo&speed=4`, porque la extensión de Chrome no estaba conectada. **No se vio en movimiento** el recorrido de las partículas: en las capturas quedan cerca del origen, quizás por cómo el modo sin ventana maneja `requestAnimationFrame`. Hay que mirarlo en un navegador normal. |
| 2026-11-17 | Adelanto de la Fase D: `Panel.js` (pila con volver y cerrar), `FlightSummary.js` (D2, solo el texto; falta el modo elegido completo del diagrama: Service, carril y partículas internas), resumen de nodo y de región, `api.js` y "⚡ Matar al líder" | En una reproducción las acciones quedan deshabilitadas. Los demás paneles dicen "llega en una fase próxima". |
| 2026-11-17 | Arreglos de servidor | `Plug.Static` con `no-cache` (el navegador revalidaba poco). El lab sirve `priv/static` desde el código (`Lab.Web.Router.static_dir/0`): en Windows Mix copia `priv` a `_build` y los cambios no se veían sin reiniciar. Para el modo elegido del diagrama solo se anima la ficha que se muda (`movedAt`), no las que se reacomodan. |

| 2026-11-18 | Fases C (C4), D, E, F, G y H completas | 98 pruebas JS. Además del plan: `model/eventText.js` (cada evento en una línea, para detalle, historial y marcas), `model/flows.js` (el viaje de los pedidos del vuelo elegido) y `ui/bits.js` (piezas comunes de los paneles). Parámetros de URL nuevos para enlazar o revisar sin clics: `vuelo=<id>`, `panel=<tipo>:<id>` y `pausa=<s>`. En una reproducción se puede recorrer un experimento, con las acciones deshabilitadas. `espera.guardar` en los experimentos anota qué máquina o nodo tocó el usuario, para poder deshacerlo. Verificado con capturas de Edge sin ventana: globos, modo vuelo elegido, detalle técnico, nodo, contingencia, fallas, carga, concepto, experimento (en curso y terminado), ilustraciones y línea de tiempo. |
| 2026-11-18 | **Pendiente: Fase K y la verificación final en kind (V)** | No hay recursos libres: 1,5 GB de RAM y 5,7 GB en C:, con contenedores de otros proyectos corriendo. Hace falta que el usuario decida frenarlos y compactar el disco de Docker. Sin eso tampoco hay sesiones reales para B9. Tampoco se vio en un navegador normal: el movimiento de las partículas, arrastrar la línea de tiempo y los flujos de un experimento con clics. |

| 2026-11-19 | **Fase K y Fase V hechas** | Se frenaron con `docker stop` los contenedores de otros proyectos para liberar memoria. No se compactó el disco de Docker: el script pide administrador y apaga Docker Desktop, y no hizo falta. Se levantó kind (`k8s/up.sh`) y se grabaron 11 sesiones reales con los 10 experimentos. Los resultados están en `lab/README.md` ("Lo que se vio probándolo contra kind"). Las sesiones reales encontraron errores de la vista, ya corregidos: un pod matado de golpe se veía "apagándose"; un líder sin mayoría figuraba "vendiendo"; la vista olvidaba los miembros de un vuelo roto pasado un minuto; un pod se contaba dos veces mientras la topología no tenía su IP. También encontraron dos cosas del lab: medía "sin líder" contra un líder zombi, y no veía contingencia con el enlace cortado (ahora lee las dos regiones). Además se agregó el evento deducido `split_brain`, con su globo. 112 pruebas JS (11 sobre sesiones reales) y 42 del lab. |

| 2026-11-20 | Arreglo: a qué vuelo van los pedidos | Las líneas de los usuarios terminaban en el borde de la tarjeta (la tarjeta las tapaba) y, con 5 nodos, pasaban por detrás de las tarjetas de la primera fila. Ahora: las tarjetas principales van siempre en una fila (con 4 o más la región se ensancha), cada línea termina en una etiqueta con el nombre del vuelo sobre el borde de su tarjeta, y los vuelos de la carga actual van primero en la tarjeta. Los vuelos de cargas anteriores (`otherLoad` en `view.js`) se ven en gris, y Usuarios dice "N pedidos/s a los vuelos #1 a #3" y "en gris, vuelos de cargas anteriores: nadie les pide". El glosario usa los mismos nombres que el dashboard (#1… en vez de AR1…) y suma "De una carga anterior". Spec §4.2 actualizada. 114 pruebas JS. |

| 2026-11-20 | Rebalanceo, autoescalado y el experimento "¿El autoescalado ayuda?" | **Etapa 1 (app):** `Membership` rebalancea: con el grupo sano mueve copias y líderes adonde dice el hash (de a 5 cambios por vuelta, `REBALANCE_PER_ROUND`; 0 lo apaga), y un nodo que se apaga entrega sus liderazgos. Eventos: `membership` con `reason` (`repair`/`rebalance`) y `leader_transfer` (`rebalance`/`shutdown`). **Etapa 2:** HPA opcional (`k8s/extras/hpa.yaml`, `k8s/autoscale.sh`, fallas `autoscale_on`/`autoscale_off`, línea y botón en el panel de la región); el cliente de carga renueva conexiones. **Etapa 3 (lab y docs):** experimento 11 "¿El autoescalado ayuda?" y el 8 ("¿Escalar ayuda?") con la hipótesis nueva; medidas `escalado_s`, `rebalanceo` y `pedidos_por_lider`; chequeos `con_autoescalado` y `sin_carga`; un globo agrupado para el rebalanceo y uno por nodo para la entrega al apagarse; un pase de liderazgo no cuenta como caída (ni "buscando líder", ni tiempo sin líder, ni detección); un pod que empieza a borrarse con el nodo vivo se ve "apagándose" aunque el nodo se vaya antes (el HPA no deja acción del lab que lo explique); el deshacer espera cada falla y baja de a un pod. 137 pruebas JS (12 sobre sesiones reales, una nueva: `rebalanceo`) y 49 del lab. **Pendiente:** verificarlo en kind: grabar los experimentos 8 y 11 con la app nueva (la sesión `escalar` es de antes del rebalanceo). |

| 2026-11-21 | Capacidad simulada, autoescalador del lab y sin espera activa | **Por qué:** todos los pods comparten la CPU de la notebook, así que el HPA mide la máquina; para verlo escalar había que saturarla. **App:** `LevantarVuelo.Capacidad` (apagada por defecto, `CAPACITY_PER_S`): cada pedido de un usuario ocupa al nodo de su vuelo 1/N s durmiendo; con más de 0,5 s de cola, 503 `saturated`. `POST /debug/capacity` la fija en todos los nodos; un nodo que arranca la copia del vecino más viejo. `capacity` en el snapshot y evento `capacity`. `ERL_FLAGS` con `+sbwt none +sbwtdcpu none +sbwtdio none` en k8s y compose. **Lab:** `Lab.Autoscaler` (la cuenta del HPA cada 15 s con la utilización, tolerancia del 10 %, de 3 a 5 pods, sube 1 cada 30 s y baja 1 por minuto con 2 min de ventana), fallas `capacity`, `autoscaler_on`, `autoscaler_off`, mutuamente excluyente con el HPA; `PATCH /api/load` para cambiar el ritmo. **Dashboard:** barrita de utilización en cada tarjeta, la cuenta en el panel de la región, globos, conceptos `capacidad-simulada` y `autoescalador`, el exp. 11 reescrito y el 12 nuevo ("¿Y si un vuelo está muy pedido?"), medidas `autoescalador`, `utilizacion_por_nodo`, `rechazados` y `nodo_caliente`, chequeo `sin_autoescalador`. **Verificado en kind:** con 40/s por nodo y 60/s en 12 vuelos, 46 % y no cambió; a 100/s pidió el cuarto pod, que copió la capacidad y recibió un liderazgo en segundos; pero el hash repartió esos 12 vuelos 7, 5 y 0, y dos nodos quedaron saturados con el promedio en la tolerancia (por eso el exp. 11 usa 24 vuelos). Con 24 vuelos a 120/s: 72 % con 4 pods, subió a 5 y quedó en 56-58 % sin rechazos. **No se grabó sesión:** a 120 pedidos/s serían ~25 MB, y la memoria libre bajó a ~650 MB con 5 pods. **Falta:** correr los experimentos 11 y 12 desde el dashboard y grabarlos con menos carga. 67 pruebas del lab, 148 JS y 133 de la app. |

| 2026-11-21 | Pestillo de reparación en `/ready` y borrar vuelos | **Por qué:** un `up.sh` con 54 vuelos dejó a `LAB-78045-2` con 1 de 3 votantes (Kubernetes borró el siguiente pod viejo antes de reponer las copias del anterior), y los vuelos de cargas viejas se acumulaban (~0,5 CPU por pod sin carga). **App:** `/ready` de un pod que arranca espera, una sola vez, a que ningún vuelo con líder y mayoría espere una reparación (`Membership.repair_pending?/4`, que reusa `next_change/4`; `repairs_pending/0` por `:erpc.multicall`), con tope de 3 min, log y evento `readiness`; `readinessProbe.timeoutSeconds: 3`, `up.sh` espera 12 min. `DELETE /flights/:id` (`Flights.delete/1`): con líder `ra:delete_cluster`, sin mayoría `ra:force_delete_server` en cada nodo, más un barrido; evento `flight_deleted`. **Lab:** `delete_old` en la carga (por defecto borra los `LAB-` de cargas anteriores; casilla en el panel), acción `delete_old_flights`, link "borrarlos" en la leyenda de usuarios, tarjeta "arrancando · espera que se reparen N vuelos", globos, conceptos `listo-espera-reparacion` y `borrar-un-vuelo`; el dashboard saca los vuelos borrados sin "buscando líder". **Pruebas:** app 150 (con :peer: el pestillo y borrar con y sin mayoría), lab 68, JS 157. **En kind:** con 50 grupos, `rollout restart` en 49 s y ningún grupo perdió la mayoría (297 muestras cada 2 s); matando un pod de golpe, el reemplazo esperó con 50 pendientes ~2 s. Borrar 25 vuelos con líder: 2 s; 25 sin mayoría (matando 2 pods): a la fuerza. **Bug encontrado y arreglado:** un líder de `ra` sin mayoría se sigue creyendo líder y el pestillo lo contaba (los pods nuevos llegaron al tope de 3 min); ahora un grupo sin mayoría de votantes vivos no cuenta. |
| 2026-11-23 | Fallas de red de un nodo | **Por qué:** el usuario quería ver un nodo vivo al que no se escucha. **Lab:** `isolate_node`, `net_loss`, `heal_node`, `heal_network` con iptables en la máquina de kind (`pod` o `flight`); las fallas se leen de las máquinas en cada vuelta (`network` en el estado); con un nodo aislado, el lab pregunta otra vez con conexiones nuevas y usa la vista que más nodos alcanza, más lo que el aislado dice de sí (`best_snapshot`). **Dashboard:** etiqueta "✂ aislado" / "📉 pierde N %" en la tarjeta, botones en el panel del nodo, experimentos "¿Y si un nodo queda aislado, pero vivo?" y "¿Cuánta pérdida de red aguanta un líder?". **En kind:** aislando al líder, otros líderes en ~5 s y el aislado se cree líder con término 1; con 90 % de pérdida, otros líderes en menos de 10 s. **Límite:** sin latencia de verdad (el kernel de WSL2 no trae netem). Tests: lab 71, JS 168. |
| 2026-11-23 | Respuestas al líder e ilustración de la elección | **Respuestas:** con un vuelo elegido, partículas violetas de cada miembro al líder ("guardé hasta acá"), en un carril aparte; el dato es el mismo que el de las copias (su log avanzó: contestó). **Elección:** cuando el lab ve que el líder de un vuelo elegido se cayó (no un pase), un anillo por copia: "¿y el líder? (aten)" 1 s, después un temporizador de 1 a 2 s que se vacía, "candidata: pide votos" y "líder · término N"; las otras "escuchan al líder nuevo" y contingencia "no vota". Es una ilustración con los rangos de `ra` (`ra_server_proc.erl`: sin latidos por grupo; detecta con monitor de Erlang y aten, latidos entre nodos), marcada como tal; el ganador es el real (le toca el temporizador más corto). Pura en `model/election.js`, dibujo en `ui/Election.js`. JS 171. |
| 2026-11-23 | Carga después de un desastre, reiniciar y velocidad en la barra | **Por qué:** después de un desastre, arrancar una carga borraba los vuelos que atendía contingencia y no podía crear los nuevos en la principal caída. **Carga:** borra los vuelos viejos recién cuando creó los nuevos; con la principal sin pods listos va sola a contingencia y sigue con los vuelos que contingencia lidera (`reuse`), porque sin la principal no se puede crear un vuelo (nace con sus 3 votantes allá: `no_quorum`). **Reiniciar:** falla `reset` (carga, autoescalados, capacidad, red, enlace, relojes, máquinas y 3 pods; no borra vuelos) y botón "↺ Reiniciar" con confirmación en la barra. **Velocidad:** al lado de la pausa (0,25× a 4×); en vivo, menos de 1× pasa a cámara lenta desde ese momento. **En kind:** desastre → carga nueva sigue con los 3 vuelos de contingencia sin errores → `reset` vuelve a 3 pods y los vuelos vuelven a la principal. |
| 2026-11-23 | Columna de eventos en vez de globos | **Por qué:** los globos tapaban el diagrama con cada evento. **Ahora:** columna "Eventos" a la izquierda, ocultable (se recuerda en el navegador; cerrada, una pestaña con los nuevos sin leer). Lista los grupos de eventos de los últimos 15 min (los mismos textos y agrupación que los globos; `feedAt` en `model/bubbles.js` para lo anterior a abrir la página, y lo que se ve en vivo se guarda como se vio, porque el texto depende de la vista). Color a la izquierda: azul lo que hiciste, rojo errores, gris lo que pasó; "≈" deducido. Un clic abre el detalle: horario, qué debería pasar, "¿Por qué pasa esto?" (concepto) e "Ir a ese momento"; y su globo aparece en el diagrama junto a lo que pasó (es el único globo que se dibuja). `ui/EventFeed.js`. JS 172. |
| 2026-11-23 | El autoescalador arranca prendido | **Lab:** `Lab.Autoscaler.turn_on_at_start/0` (una tarea al arrancar) espera el estado del cluster y corre `autoscaler_on` (fija la capacidad en 40 si está en 0); no lo prende con el HPA prendido ni con la principal sin pods. `reset` lo deja prendido con 40/s. **Experimentos:** los que escalan a mano, declaran el desastre o vuelven lo apagan antes (chequeo `sin_autoescalador` con su arreglo) y lo prenden al final del deshacer; los de autoescalado deshacen con `autoscaler_on` en vez de capacidad 0. **Barra:** "⚙ Escalado ● auto" (verde) o "○ manual" (gris); sin datos no dice nada. En kind: al reiniciar el lab, prendido con 40/s en los 4 nodos. JS 172, lab 71. |
| 2026-11-23 | El desastre apaga el autoescalado solo | **Por qué:** con el autoescalador prendido al arrancar, "Declarar el desastre" fallaba ("apagá el autoescalador primero") y el aviso duraba segundos: parecía que no pasaba nada. **Ahora:** `disaster` apaga el autoescalador del lab (y el HPA) antes de apagar la principal; `failback` levanta los 3 pods y lo vuelve a prender. Escalar a mano y prender el HPA siguen bloqueados con él prendido. **En kind:** desastre con el autoescalador prendido → apagado, contingencia lidera; vuelta → 3 pods, autoescalador prendido con 40/s, los vuelos vuelven a la principal. Lab 71. |

**Para seguir:** nada del plan. Lo que queda abierto son decisiones del TP, no del dashboard: el exp. 10 muestra que promover sin cerco pierde ventas confirmadas, y el exp. 3 que un vuelo sin mayoría no se recupera solo.

---

## Tarea 0 · Preparar

- [x] **Git:** `checkpoint-raft/` todavía no está en git. Preguntarle al usuario si lo agrega antes de empezar, porque conviene commitear al final de cada tarea. Si no quiere, se trabaja sin commits.
- [x] **Leer las referencias:** la spec completa, `lab/priv/static/glosario.html` (abrirlo en el navegador) y las dos maquetas de `docs/superpowers/specs/2026-11-17-dashboard-laboratorio/`.
- [x] **Leer el resumen de estudio:** §R17 ("Preguntas tipo examen") en `C:\ariel\facu\iasc\repaso-arquitecturas-concurrentes.html`. Se usa en la Fase F.
- [x] **Línea base:** `mix test` en `lab/` (24 pruebas) y en la app, todo en verde.

Kind **no** hace falta hasta la Fase K. Las fases A a H se prueban con pruebas automáticas y con una sesión sintética (`demo`).

---

## Fase A · Backend

### A1 · `FlightMachine.query_sales/1` (app)

**Archivos:** `lib/levantar_vuelo/flight_machine.ex`, `test/levantar_vuelo/flight_machine_test.exs`.

- [x] **Prueba**, en `flight_machine_test.exs`, que ya tiene `flight/2`, `meta/2` y `created/1`:
```elixir
describe "query_sales/1" do
  test "sin vuelo, nil" do
    assert FlightMachine.query_sales(FlightMachine.init(%{})) == nil
  end

  test "vendidos = capacidad - disponibles, y el estado como texto" do
    state = created(flight(%{window: 2, aisle: 1, middle: 0}))
    {state, {:ok, _}, _} = FlightMachine.apply(meta(2), {:reserve, "u1", "r1"}, state)
    {state, _reply, _} = FlightMachine.apply(meta(3), {:assign_seats, "r1", [:window]}, state)
    assert FlightMachine.query_sales(state) == %{sold: 1, capacity: 3, status: "open"}
  end

  test "agotado y vencido" do
    state = created()
    closed = put_in(state.flight.status, {:closed, :sold_out})
    assert %{status: "sold_out"} = FlightMachine.query_sales(closed)
    expired = put_in(state.flight.status, {:closed, :expired})
    assert %{status: "expired"} = FlightMachine.query_sales(expired)
  end
end
```
  Antes de escribirla, mirar la forma exacta de `{:assign_seats, ...}` en las pruebas que ya existen y copiarla.
- [x] **Implementar**, junto a `query_flight/1`:
```elixir
@doc "Asientos vendidos y estado de venta, para el laboratorio (Lab.Snapshot)."
def query_sales(%{flight: nil}), do: nil
def query_sales(%{flight: %Flight{capacity: cap, available: avail, status: status}}) do
  capacity = cap |> Map.values() |> Enum.sum()
  %{sold: capacity - (avail |> Map.values() |> Enum.sum()), capacity: capacity, status: sale_status(status)}
end
defp sale_status(:open), do: "open"
defp sale_status({:closed, :sold_out}), do: "sold_out"
defp sale_status({:closed, :expired}), do: "expired"
```

### A2 · El snapshot suma `sales` y `members` en los líderes (app)

**Archivos:** `lib/levantar_vuelo/lab/snapshot.ex`, `test/levantar_vuelo/lab_test.exs` (describe "GET /debug/cluster").

- [x] **Prueba:** agregar al final del test que ya existe, "muestra cada nodo con su reloj…":
```elixir
assert %{"sold" => 0, "capacity" => _, "status" => "open"} = flight["sales"]
assert [%{"node" => n, "membership" => "voter"}] = flight["members"]
assert n == to_string(node())
```
- [x] **Implementar** en `local_flights/0`. El presupuesto total es de 500 ms; una vez pasado, no se consulta más.
```elixir
@extras_budget_ms 500

defp local_flights do
  deadline = System.monotonic_time(:millisecond) + @extras_budget_ms

  for {name, _uid} <- Flights.local_servers() do
    metrics = :ra.key_metrics({name, node()})
    base = %{id: ..., raft_state: metrics[:state], ...}   # lo que ya está

    if metrics[:state] == :leader and System.monotonic_time(:millisecond) < deadline,
      do: Map.merge(base, leader_extras(name)),
      else: base
  end
end

# Solo el líder sabe la lista completa de miembros, y su máquina de estados está al día
defp leader_extras(name) do
  server = {name, node()}
  sales =
    case :ra.local_query(server, {LevantarVuelo.FlightMachine, :query_sales, []}, 100) do
      {:ok, {_index_term, %{} = sales}, _leader} -> %{sales: sales}
      _ -> %{}
    end
  members =
    case :ra.members_info(server, 100) do
      {:ok, info, _leader} ->
        %{members: for({{_, n}, peer} <- info, do: %{node: n, membership: get_in(peer, [:voter_status, :membership]) || :voter})}
      _ -> %{}
    end
  Map.merge(sales, members)
catch
  _, _ -> %{}
end
```
- [x] Actualizar el `@moduledoc`: ya no todo es "local y barato". Explicar las dos consultas al líder y el presupuesto.
- [x] Correr `mix test` en la app.

### A3 · `lab_at` y `lab_seq` en cada evento (lab)

**Archivos:** `lab/lib/lab/event_hub.ex`, `lab/test/lab_test.exs` (describe "EventHub").

- [x] **Prueba:**
```elixir
test "cada evento y cada estado llevan la hora y el orden del lab" do
  EventHub.subscribe()
  EventHub.emit(:prueba_seq, %{})
  EventHub.publish(%{"source" => "cluster", "type" => "x"})
  EventHub.broadcast_state(%{y: 1})
  assert_receive {:hub_event, %{type: :prueba_seq, lab_at: t1, lab_seq: s1}}
  assert_receive {:hub_event, %{"type" => "x", lab_at: t2, lab_seq: s2}}
  assert_receive {:hub_state, %{y: 1, lab_at: _, lab_seq: s3}}
  assert s1 < s2 and s2 < s3 and t1 <= t2
end
```
- [x] **Implementar.** En `handle_cast({:publish, ...})` y en `handle_cast({:state, ...})`, antes de repartir, `Map.merge(event, %{lab_at: System.os_time(:millisecond), lab_seq: System.unique_integer([:monotonic, :positive])})`. Se ponen en el GenServer para que el orden de `lab_seq` sea el orden en que se reparten. Los eventos del cluster tienen claves en texto; `lab_at` y `lab_seq` van como átomos y Jason los codifica igual.
- [x] Documentar los dos campos en el `@moduledoc`.

### A4 · Intervalo de consulta: `Lab.Poll` y `POST /api/poll` (lab)

**Archivos:**
- Nuevo: `lab/lib/lab/poll.ex`.
- Se modifican: `lab/lib/lab/cluster.ex`, `lab/lib/lab/web/router.ex` y `lab/test/lab_test.exs`.

- [x] **Prueba** (sin procesos: `Lab.Poll` guarda en `:persistent_term`):
```elixir
describe "intervalo de consulta" do
  setup do: on_exit(fn -> Lab.Poll.set(1_000) end)

  test "acepta de 250 a 2000 ms y vuelve sola a 1000 a los 10 minutos" do
    assert {:ok, %{ms: 500, until: until}} = Lab.Poll.set(500, 0)
    assert until == 600_000
    assert Lab.Poll.current(599_999) == 500
    assert Lab.Poll.current(600_000) == 1_000
    assert {:error, _} = Lab.Poll.set(100)
    assert {:error, _} = Lab.Poll.set("500")
  end

  test "por HTTP" do
    opts = Lab.Web.Router.init([])
    conn = conn(:post, "/api/poll", %{"ms" => 500}) |> Lab.Web.Router.call(opts)
    assert conn.status == 200
    conn = conn(:post, "/api/poll", %{"ms" => 5}) |> Lab.Web.Router.call(opts)
    assert conn.status == 400
  end
end
```
- [x] **Implementar `Lab.Poll`:**
  - `set(ms, now \\ System.os_time(:millisecond))` guarda `{ms, now + 600_000}`.
  - `current(now \\ ...)` devuelve el `ms` guardado si todavía no venció y, si no, 1000.
- [x] **En `Lab.Cluster`:**
  - el `Process.send_after(self(), :tick, Lab.Poll.current())`;
  - la topología se pide por tiempo: se guarda `topology_at` y se manda `:topology` cuando pasaron 3000 ms desde la última (sacar `@topology_every`);
  - `public/1` agrega `poll_ms: Lab.Poll.current()`.
- [x] **Ruta** `post "/api/poll"`: con `{:ok, body}` contesta 200 y con `{:error, msg}` contesta 400.
- [x] Agregarla al `@moduledoc` del router.

### A5 · Más datos de Kubernetes en la topología (lab)

**Archivos:** `lab/lib/lab/infra.ex` (tipos), `lab/lib/lab/infra/kind.ex`, `lab/lib/lab/infra/compose.ex`, `lab/test/infra_test.exs`.

- [x] **Pruebas (kind):**
  - Agregar `"spec" => %{"unschedulable" => true}` a `worker2` en `@nodes`.
  - Agregar un pod en `ContainerCreating`:
    ```elixir
    %{"metadata" => %{"name" => "levantar-vuelo-new", "labels" => %{"app" => "levantar-vuelo"}},
      "spec" => %{"nodeName" => "levantar-vuelo-raft-worker2"},
      "status" => %{"phase" => "Pending",
                    "containerStatuses" => [%{"ready" => false, "restartCount" => 0,
                                              "state" => %{"waiting" => %{"reason" => "ContainerCreating"}}}]}}
    ```
  - Responder `kubectl get deployment levantar-vuelo -o json` con `%{"spec" => %{"replicas" => 3}, "status" => %{"readyReplicas" => 2}}`.
  - Afirmar:
    - `main == %{desired: 3, ready: 2}`;
    - la máquina `worker2` con `schedulable: false` y las demás con `true`;
    - el pod nuevo con `waiting: "ContainerCreating"`, `ip: nil` y `erlang_node: nil`;
    - los demás pods con `waiting: nil`.
  - Si la consulta del deployment falla, `main: nil` y la topología sale igual.
- [x] **Prueba (compose):** la topología trae `main: nil` y cada pod `waiting: nil`.
- [x] **Implementar:**
  - `machine/2`: `schedulable: get_in(item, ["spec", "unschedulable"]) != true`.
  - `pod/1`: `waiting: get_in(status, ["state", "waiting", "reason"])`.
  - `topology/0`: además, `main: deployment_status()`, con `kubectl_json(["get", "deployment", @main_app])`; ante un error, `nil`.
  - En compose, agregar las dos claves en `nil`.
  - Actualizar `@type pod`, `@type machine` y el `@callback topology`.
  - `readyReplicas` no viene cuando vale 0: usar `|| 0`.

### A6 · Carga por vuelo: `by_flight` (lab)

**Archivos:** `lab/lib/lab/load.ex`, `lab/test/lab_test.exs` (describe "generador de carga").

- [x] **Prueba** sobre `Load.stats/1`, con un estado armado a mano:
```elixir
test "las estadísticas de cada segundo separan por vuelo" do
  r = fn flight, category, ms -> %{op: "reserve", flight: flight, category: category, ms: ms} end
  state = %{run: "LAB-1", started_at: System.os_time(:millisecond), config: %{"rate" => 10},
            inflight: %{}, window: %{skipped: 0, results: [
              r.("A", "ok", 10), r.("A", "negocio:409", 12), r.("A", "503:sin_quorum", 5),
              r.("A", "error:timeout", 5000), r.("B", "ok", 20), r.("B", "http:500", 30)]}}
  %{by_flight: by} = Load.stats(state)
  assert by["A"] == %{rps: 4, ok: 1, rejected: 1, unavailable: 1, no_answer: 1, error: 0, p99_ms: 5000}
  assert by["B"] == %{rps: 2, ok: 1, rejected: 0, unavailable: 0, no_answer: 0, error: 1, p99_ms: 30}
end
```
- [x] **Implementar** en `stats/1`: `by_flight: by_flight(results)`.
  - Agrupar por `flight`, ignorando los resultados sin `flight`, como `crash`.
  - El categorizador va aparte, `kind_of/1`:
    - `"ok"` → `ok`;
    - `"negocio:" <> _` → `rejected`;
    - `"503:" <> _` → `unavailable`;
    - `"error:" <> _` → `no_answer`;
    - el resto → `error`.
  - `p99_ms` usa `percentile/2`.
  - Verificar que el resultado de `timed/3` lleva `flight`. Ya lo lleva: `Map.merge(%{op:, flight:, ms:}, ...)`.

### A7 · Vaciar y reabrir una máquina (lab)

**Archivos:** `lab/lib/lab/infra.ex`, `infra/kind.ex`, `infra/compose.ex`, `lab/lib/lab/chaos.ex`, `lab/test/infra_test.exs`, `lab/test/lab_test.exs`.

- [x] **Pruebas:**
  - kind:
    - `Kind.drain_machine("levantar-vuelo-raft-worker")` arma `["--context", _, "drain", "levantar-vuelo-raft-worker", "--ignore-daemonsets", "--delete-emptydir-data", "--timeout=150s"]`;
    - `uncordon_machine` arma `[..., "uncordon", name]`.
  - compose: los dos devuelven `{:error, "no disponible en compose"}`.
  - Chaos:
    - en compose, `drain_machine` y `uncordon_machine` no están en el catálogo (como `stop_machine`);
    - en kind, una máquina que no está en la topología da error sin ejecutar `kubectl drain`.
- [x] **Implementar:**
  - `@callback drain_machine(name) :: result()` y `@callback uncordon_machine(name) :: result()`.
  - En kind, `kubectl(args, timeout: 170_000)` para el drain.
  - En chaos, dos entradas con `only: "kind"`:
    - `drain_machine`:
      - título: "Vaciar una máquina (drain)";
      - descripción: "Saca sus pods respetando el PDB y la cierra a pods nuevos.";
      - hipótesis: "El PDB deja sacar un pod por vez: si vaciás otra máquina enseguida, espera a que el reemplazo esté listo. Listo no es 'copias al día': medí si algún vuelo queda sin mayoría."
    - `uncordon_machine`:
      - título: "Reabrir una máquina";
      - hipótesis: nil.
  - Los dos `do_run` usan `find_machine/1`.
  - El dashboard siempre las llama async (sin `?wait=true`).
- [x] Sumar las dos acciones a la tabla de fallas de `lab/README.md`.

### A8 · El resumen y los docs del TP (lab)

**Archivos:**
- Nuevo: `lab/lib/lab/docs.ex`.
- Se modifican: `lab/lib/lab/web/router.ex`, `lab/config/runtime.exs`, `lab/test/lab_test.exs`.

- [x] **Pruebas:**
```elixir
describe "documentos" do
  test "el resumen sale con anclas r1, r2… en cada h2, en orden" do
    html = "<h1>x</h1><h2 class=\"page\">Uno</h2><p>..</p><h2>Dos</h2>"
    assert Lab.Docs.add_anchors(html) ==
             "<h1>x</h1><h2 id=\"r1\" class=\"page\">Uno</h2><p>..</p><h2 id=\"r2\">Dos</h2>"
  end

  test "GET /resumen y GET /docs/:name (solo los permitidos)" do
    dir = Path.join(System.tmp_dir!(), "lab-docs-#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    File.write!(Path.join(dir, "resumen.html"), "<h2>A</h2>")
    File.write!(Path.join(dir, "tradeoffs.md"), "## 1. Algo")
    Application.put_env(:lab, :resumen, Path.join(dir, "resumen.html"))
    Application.put_env(:lab, :docs_dir, dir)
    on_exit(fn -> Application.delete_env(:lab, :resumen); Application.delete_env(:lab, :docs_dir) end)
    opts = Lab.Web.Router.init([])

    conn = conn(:get, "/resumen") |> Lab.Web.Router.call(opts)
    assert conn.status == 200 and conn.resp_body =~ ~s(<h2 id="r1">)
    conn = conn(:get, "/docs/tradeoffs.md") |> Lab.Web.Router.call(opts)
    assert conn.status == 200 and conn.resp_body =~ "## 1. Algo"
    conn = conn(:get, "/docs/..%2Fmix.exs") |> Lab.Web.Router.call(opts)
    assert conn.status == 404
  end

  test "sin resumen configurado, 404 que explica LAB_RESUMEN" do
    Application.put_env(:lab, :resumen, "/no/existe.html")
    on_exit(fn -> Application.delete_env(:lab, :resumen) end)
    conn = conn(:get, "/resumen") |> Lab.Web.Router.call(Lab.Web.Router.init([]))
    assert conn.status == 404 and conn.resp_body =~ "LAB_RESUMEN"
  end
end
```
- [x] **Implementar `Lab.Docs`:**
  - `add_anchors/1`: `String.split(html, "<h2")`, y a cada parte desde la segunda se le antepone `~s(<h2 id="r#{i}")`.
  - `resumen/0` → `{:ok, html} | {:error, :not_found}`.
  - `doc(name)`: solo `~w(tradeoffs.md kubernetes.md laboratorio.md plan.md)`.
  - **Config en `runtime.exs`** (fuera de test):
    - `resumen: System.get_env("LAB_RESUMEN", Path.expand("../../../repaso-arquitecturas-concurrentes.html"))`;
    - `docs_dir: Path.expand("../docs")`.
    - Las dos rutas son relativas al directorio desde donde corre el lab (`lab/`).
- [x] **Rutas:**
  - `get "/resumen"` (text/html);
  - `get "/docs/:name"` (`text/markdown; charset=utf-8`).
- [x] Documentar `LAB_RESUMEN` en la tabla de variables del README.

### A9 · Sesiones grabadas: `mix lab.record` y `/fixtures` (lab)

**Archivos:**
- Nuevos: `lab/lib/lab/recording.ex`, `lab/lib/mix/tasks/lab.record.ex`, la carpeta `lab/test/fixtures/sesiones/` con un `.gitkeep`.
- Se modifican: `router.ex` y `lab/test/lab_test.exs`.

- [x] **Pruebas:**
```elixir
describe "sesiones grabadas" do
  test "un evento SSE del lab se vuelve un frame" do
    state = %{event: "state", data: ~s({"lab_at":10,"lab_seq":3,"cluster":null})}
    assert %{kind: "state", lab_at: 10, lab_seq: 3, data: %{"cluster" => nil}} = Lab.Recording.frame(state)
    ev = %{event: "chaos", data: ~s({"lab_at":11,"lab_seq":4,"type":"chaos"})}
    assert %{kind: "event", lab_at: 11, lab_seq: 4} = Lab.Recording.frame(ev)
  end

  test "solo nombres simples" do
    assert Lab.Recording.valid_name?("muere-el-lider.json")
    refute Lab.Recording.valid_name?("../x.json")
    refute Lab.Recording.valid_name?("X.json")
  end

  test "GET /fixtures/:name sirve una sesión y rechaza nombres raros" do
    # escribir test/fixtures/sesiones/prueba-test.json, pedirlo, borrarlo en on_exit
  end
end
```
- [x] **Implementar `Lab.Recording`:**
  - `frame/1`;
  - `valid_name?/1`, con `~r/^[a-z0-9-]+\.json$/`;
  - `dir/0`, que es `Path.expand("test/fixtures/sesiones")`, relativo a `lab/`;
  - `write!(name, frames, meta)`.
- [x] **Mix task** `mix lab.record <segundos> [nombre]`:
  - El nombre por defecto es `sesion-<hora>`.
  - `Application.ensure_all_started(:req)`.
  - `Req.get!("http://127.0.0.1:#{port}/api/events", into: fn {:data, chunk}, acc -> ... end, receive_timeout: ...)`, con el mismo patrón de `Lab.Upstream` (buffer + `SSEParser.parse/1`).
  - Corta a los N segundos con `Task.yield` y escribe el archivo.
  - Mensaje final: cuántos frames y la ruta.
- [x] **Ruta** `get "/fixtures/:name"`: valida el nombre y sirve el archivo con `application/json`.

### A10 · Las páginas: `/` es el dashboard y `/consola` la consola (lab)

**Archivos:**
- `git mv` (o mover) `lab/priv/static/index.html` → `consola.html`.
- Nuevo: `index.html` mínimo, que en la Tarea B1 se llena.
- Se modifican: `router.ex`, `lab/test/lab_test.exs` (describe "páginas") y el README.

- [x] **Prueba:** ajustar "la consola enlaza al glosario…":
  - `/consola` contiene `href="/glosario"`;
  - `/` contiene `<div id="app">`;
  - `/doc.html` se sirve.
- [x] **Implementar:**
  - `get "/consola"`.
  - `Plug.Static`: sacar el `only` fijo y usar `only: ~w(app.css doc.html vendor js)`. Hay que confirmar que `only` acepta prefijos de carpeta (en Plug, `only` compara el primer segmento del path). Agregar una prueba que pida `/js/main.js`.
- [x] **README:**
  - cambiar "consola provisoria" por el dashboard;
  - agregar `LAB_RESUMEN`, `/api/poll`, `/resumen`, `/docs`, `mix lab.record` y `?replay=`;
  - actualizar la cantidad de pruebas.

**Cierre de la Fase A:** `mix test` en verde en el lab y en la app.

---

## Fase K · Kind: verificar el lab y grabar sesiones reales

Necesita memoria libre. Si no la hay, **se puede postergar** y seguir con B a H usando la sesión sintética. Pero antes de dar el dashboard por terminado hay que hacerla.

- [x] Correr `C:\ariel\dfv\compact-docker-vhdx.ps1` y liberar ~2 GB de RAM (frenar otros contenedores).
- [x] Levantar el entorno: `cd checkpoint-raft && sh k8s/up.sh`, y en `lab/`, `mix run --no-halt`.
- [x] Verificar contra kind lo que el README del lab solo probó en compose: `/api/state` trae máquinas, pods y `main`; `kill_leader`, `cut_dr`/`heal_dr`, `drain_machine`/`uncordon_machine`. Anotar en el README lo que salga distinto.
- [x] Grabar sesiones con `mix lab.record` en `lab/test/fixtures/sesiones/`, cada una de 60 a 120 s y con carga encendida (`rate` 20):
  - `normal`: todo funcionando.
  - `muere-el-lider`: `kill_leader` a mitad de la grabación.
  - `drain`: `drain_machine` y después `uncordon_machine`.
  - `escalar-a-1`: `scale 1` y después `scale 3`.
  - `desastre`: `cut_dr`, esperar 20 s, `disaster`. Después `failback` y `heal_dr` fuera de la grabación.
- [x] Revisar a ojo que cada archivo tenga frames `state` con `topology.main`, `sales` y `members`, y eventos con `lab_seq`. Si un archivo pesa más de ~5 MB, achicar la grabación.

---

## Fase B · Base del frontend y modelo

Convenciones:
- módulos ES (`export`), sin dependencias;
- `js/model` y `js/data/recorder.js` no tocan `window` ni `document`;
- las pruebas viven en `lab/test/js/*.test.js` y usan `node:test` y `node:assert/strict`.

### B1 · Andamiaje y librerías

**Archivos:**
- Nuevos:
  - `lab/package.json`, con `{"private": true, "type": "module"}`;
  - `lab/priv/static/vendor/preact-htm.js` y `vendor/marked.js`;
  - `lab/priv/static/index.html`, `app.css` y `js/main.js`;
  - `lab/test/js/smoke.test.js`.

- [x] **Bajar las librerías una vez y copiarlas al proyecto:**
  - `curl -L -o lab/priv/static/vendor/preact-htm.js https://unpkg.com/htm@3.1.1/preact/standalone.module.js`
  - `curl -L -o lab/priv/static/vendor/marked.js https://cdn.jsdelivr.net/npm/marked@12.0.2/lib/marked.esm.js`
  - Anotar las versiones en un comentario arriba de cada archivo.
  - Verificar que el standalone exporta `html`, `render`, `useState`, `useEffect`, `useMemo`, `useRef` y `useReducer`. Si falta alguno, bajar `preact@10.x` y `htm` por separado.
- [x] **`index.html`:**
  - `<div id="app">` y `<script type="module" src="/js/main.js">`;
  - `app.css` con los tokens de la spec §2 (los mismos de `glosario.html`), `body` con fondo `--paper`, sin scroll horizontal y `prefers-reduced-motion`.
- [x] **`main.js`:** muestra "Conectando…" con Preact.
- [x] **`smoke.test.js`:** importa un módulo de `js/model` y verifica que `node --test test/js/` corre.

### B2 · Sesión sintética `demo`

Sirve para mirar la interfaz sin cluster en todas las fases siguientes.

**Archivos:** `lab/test/js/builders.js` y `lab/test/js/make-demo.js` (nuevos).

- [x] **`builders.js`:** funciones que arman estados con la forma real de `/api/state`, basada en el JSON de la spec §8 y en lo grabado en la Fase K si ya existe:
  - `node({short, site, flights, reachable, ready})`;
  - `flight({id, state, term, leader, sales, members})`;
  - `pod({name, ip, machine, terminating, waiting})`;
  - `state({nodes, pods, machines, main, dr_link, load})`;
  - `event(type, data, lab_at)`.
- [x] **`make-demo.js`:** escribe `lab/test/fixtures/sesiones/demo.json`. Son 90 s con 3 nodos principales, contingencia y 6 vuelos con carga:
  - a los 20 s cae el nodo que lidera 2 vuelos: uno elige líder enseguida y el otro tarda 3 s;
  - a los 25 s aparece un pod nuevo que arranca;
  - a los 50 s, drain de una máquina: un pod pasa a apagándose y después se apagó;
  - a los 70 s se corta el enlace con contingencia y el atraso crece.
- [x] Correrlo: `node test/js/make-demo.js`.

### B3 · `js/data/stream.js` y `js/data/replay.js`

- [x] **Pruebas** (`stream.test.js`), sobre las funciones puras:
  - `toFrame("state", data)` → `{kind: "state", lab_at, lab_seq, data}`;
  - los eventos con `kind: "event"`;
  - `nextDelay(intentos)`: 1000, 2000, 4000 y después siempre 5000.
- [x] **Implementar `connect(onFrame, onStatus)`:**
  - `EventSource("/api/events")`, que escucha `state` y cada tipo de evento con `onmessage`/`addEventListener`;
  - al cortarse, cierra y reintenta con `nextDelay`;
  - `onStatus("ok" | "reconectando")`.
- [x] **Implementar `replay(name, onFrame, {speed})`:**
  - baja `/fixtures/<name>.json` y entrega los frames respetando las diferencias de `lab_at`;
  - pura en la parte de planificar: `schedule(frames, startAt)` → `[{at, frame}]`, con prueba.

### B4 · `js/data/recorder.js`

- [x] **Pruebas:**
  - `push` ignora un `lab_seq` repetido (reconexión);
  - `stateAt(t)` devuelve el último `state` con `lab_at <= t`, y `null` antes del primero;
  - `eventsBetween(a, b)` devuelve los eventos con `a < lab_at <= b`, ordenados por `(lab_at, lab_seq)`;
  - con `windowMs: 1000`, al entrar uno de `t=2500` se descartan los de `lab_at < 1500`;
  - con `maxEvents: 3`, se descartan los más viejos;
  - los `http` y `command` no se guardan uno por uno: `requestsAt(segundo)` devuelve conteos por `(flight, entrada, líder, resultado)` y como mucho 20 muestras por segundo;
  - por cada `state` nuevo se llama a `deriveEvents(anterior, nuevo)` (B5) y los eventos que devuelve quedan grabados con `derived: true`;
  - `range()` → `{from, to}`.
- [x] **Implementar** `createRecorder({windowMs = 600_000, maxEvents = 100_000})`:
  - arreglos ordenados y búsqueda binaria por `lab_at`;
  - descarte desde el principio con un índice, sin `shift` en bucles.

### B5 · `js/model/derive.js`

- [x] **Pruebas.** Cada una compara dos estados armados con `builders.js`:
  - un pod nuevo en la topología → `{type: "pod_new", pod}`;
  - un pod que pasa a `terminating: true` → `pod_terminating`;
  - un pod que desaparece: `pod_gone`, con `after_terminating: true|false`;
  - una máquina que pasa a `schedulable: false` → `machine_cordoned`, y al revés, `machine_uncordoned`;
  - `dr_link` de conectado a cortado → `dr_cut`, y al revés, `dr_healed`;
  - el líder de un vuelo que cambia de nodo → `leader_moved {flight, from, to, term}`;
  - con estados iguales, `[]`.
- [x] **Implementar.** Cada evento deducido lleva `lab_at` del estado nuevo, `derived: true` y `source: "derivado"`.

### B6 · `js/model/names.js`

- [x] **Pruebas:**
  - `nodeShort("levantar@10.244.1.2")` → `"1.2"`;
  - `nodeShort("levantar@nodo1")` → `"nodo1"`;
  - `podShort("levantar-vuelo-7c9f-x7k2")` → `"…x7k2"`;
  - `flightShort("LAB-12345-1", "LAB-12345")` → `"#1"`;
  - `flightShort("LAB-99345-2", "LAB-12345")` → `"345-2"`;
  - `flightShort("AR1")` → `"AR1"`;
  - `flightShort("VUELOLARGO")` → `"VUELO"`.
- [x] **Implementar.**

### B7 · `js/model/view.js`: nodos y su ciclo de vida

API: `buildView(rec, t, sel = {})`. La forma completa de la vista va en un comentario JSDoc al principio del archivo:

```js
// View = { t, infra, conn, regions: {principal, contingencia}, machines, flights: {[id]: FlightV},
//          users: {rps, noAnswer, lines}, problems: {seekingLeader, cannotSell}, drLink, raw }
// NodeV = { key, pod, erlang, short, site, state, step, reason, since, machine, leads: [id], copies,
//           rpsIn, skewMs, raw }
//   state ∈ arrancando | funcionando | no-contesta | apagandose | se-apago | caido
```

- [x] **Pruebas,** una por fila de la tabla de la spec §4.3, cada una armando 1 a 3 estados en un recorder:
  - pod sin `machine` → `arrancando`, `step: "esperando máquina"`;
  - con máquina y sin IP → `"creando el contenedor"`, con el nombre corto de la máquina;
  - con IP y el nodo no está en el snapshot (o `ready: false`) → `"uniéndose al cluster"`;
  - `restarts` subió respecto de 60 s antes, o `waiting: "CrashLoopBackOff"` → `"reiniciando: vuelve con su log"`;
  - `reachable && ready` y sin `terminating` → `funcionando`;
  - `reachable: false` en el snapshot → `no-contesta`;
  - `terminating: true` y responde → `apagandose`:
    - con un `chaos` `drain_machine` de su máquina en los últimos 60 s, `reason: "vaciaste worker 2"`;
    - con un `scale`, `"bajaste a N réplicas"`;
    - con un `kill_pod` no forzado, `"borraste el pod"`;
    - sin ninguno, `"Kubernetes lo está sacando"`;
    - siempre con `deduced: true`;
  - pasó por `apagandose` y desaparece → `se-apago` durante 10 s, y después no está;
  - desaparece sin pasar por `apagandose` → `caido`, con `since`; se va 10 s después de que el pod ya no está en la topología;
  - `leads`: los vuelos cuyo líder es ese nodo;
  - en compose (`machines: []`, `main: null`) funciona igual.
- [x] **Implementar.**
  - Las tarjetas salen de la **unión** de los pods de la topología y los nodos del snapshot, unidos por `erlang_node`.
  - Para "antes" se miran los estados de los últimos 60 s (`rec.statesBetween(t - 60_000, t)`). No hay índices aparte.

### B8 · `view.js`: vuelos

- [x] **Pruebas:**
  - con líder y `sales.status: "open"` → `vendiendo`, con `home` = el nodo del líder;
  - `sold_out` → `agotado`; `expired` → `cerrado`;
  - sin líder y con mayoría viva → `buscando-lider`, con `home` = el último líder visto en 60 s, o si no, el primer miembro;
  - sin mayoría viva → `no-puede-vender`. Ejemplo: `members` con 3 votantes y 2 nodos caídos;
  - `members` del líder, o el último grabado si ahora no hay líder;
  - un miembro en un nodo caído → `lost: true`;
  - `majority` = `floor(voters/2) + 1`;
  - `leader_moved` en los últimos 5 s → `movedFrom`, `movedAt`;
  - sin `sales` en el snapshot → el último `sales` visto, con `stale: true`;
  - el rol de cada miembro para el vuelo elegido:
    - `raft_state` → `lider | copia | candidato | pre-voto`;
    - `membership: promotable` → `poniendose-al-dia`;
    - `non_voter` → `respaldo`;
    - `lost` → `perdida`;
  - `drLag`: el `commit_index` del líder menos el `last_index` de la copia en contingencia.
- [x] **Implementar.**

### B9 · `view.js`: regiones, usuarios y problemas

- [x] **Pruebas:** cada frase de la tabla de la spec §4.3, en su orden de prioridad:
  - "Apagada · contingencia atiende";
  - "Sin respuesta";
  - "N vuelos no pueden vender";
  - "Funcionando con X de Y nodos · N vuelos buscando líder";
  - "· Kubernetes está levantando N pods";
  - "· Kubernetes está apagando N pods";
  - "Funcionando · atiende todos los pedidos".
- [x] **Pruebas de contingencia:**
  - "En espera · no atiende";
  - "Atiende sola · decide N vuelos", después de `promote` o cuando sus miembros son `voter`;
  - la copia "sin enlace", "copia al día" (atraso ≤ 10) o "atrasada N ventas".
- [x] **Pruebas de usuarios:** las líneas salen del `by_flight` del último `load_stats` en `t` (o de ninguno), con `rps`, `ok`, `error + unavailable` y `noAnswer`.
- [x] **Pruebas de problemas:** cuántos vuelos buscan líder y cuántos no pueden vender, para la barra.
- [x] **Pruebas con la sesión `demo`:** en t=10 s todo funciona; en t=21 s hay un nodo caído y un vuelo buscando líder; en t=52 s hay un pod apagándose.
- [x] (Fase K) Cuando existan las sesiones de la Fase K, sumar una prueba por cada una con 2 o 3 instantes clave.

### B10 · `js/model/layout.js`

API: `layout(view, {width, height, showMachines})` → `{regions, nodes: {key: rect}, chips: {id: rect & {compact}}, overflow: {key: n}, users, service, lines: [{id, from, to, width}]}`.

- [x] **Pruebas:**
  - De 1 a 6 nodos principales con un ancho de 1000 px: las tarjetas no se superponen y quedan dentro del rectángulo de la región.
  - Contingencia siempre a la derecha.
  - Hasta 6 fichas por nodo en tamaño normal (48×54).
  - Con 7 o más, las fichas pasan a compactas y aparece `overflow[key] = n` cuando no entran.
  - Las líneas de vuelos en fichas compactas se juntan en una por nodo.
  - El grosor de la línea va de 1 a 8 px, proporcional a `rps` sobre el máximo.
  - Con 0 vuelos, sin líneas. Con 30 vuelos en 3 nodos, sin superposiciones.
  - Con `showMachines`, cada máquina tiene un rectángulo que contiene las tarjetas de sus pods.
- [x] **Implementar.**
  - Las medidas de la maqueta aprobada son la referencia: tarjetas de 176 de ancho en un lienzo de unos 900, fichas de 48×54 y el carril a la altura de las fichas más 20.
  - El SVG usa `viewBox`, así que el layout trabaja en coordenadas fijas (por ejemplo 1000×560) y el navegador escala.

**Cierre de la Fase B:** `node --test test/js/` en verde.

---

## Fase C · El diagrama al entrar

Referencia: la maqueta aprobada, momentos 1 y 2, y el glosario para cada símbolo. Cada componente recibe la vista y el layout ya calculados; no calcula estados.

### C1 · App, barra y regiones

**Archivos:** `js/main.js`, `js/ui/App.js`, `js/ui/TopBar.js`, `js/ui/Diagram.js`, `js/ui/Region.js`, `js/ui/NodeCard.js`, `js/model/ui-state.js` (con su prueba).

- [x] **Pruebas de `ui-state.js`:** un reducer puro con acciones `select(flight)`, `deselect`, `push(panel)`, `pop`, `closeAll`, `pause(t)`, `seek(t)`, `live`, `toggleMachines`.
  - `pop` sobre el resumen de un vuelo también deselecciona.
  - Elegir un vuelo apila su resumen.
  - `live` pone `t = null`.
- [x] **`main.js`:**
  - con `?replay=<name>`, usa `replay`; si no, `connect`;
  - todo frame va al recorder;
  - redibuja con `requestAnimationFrame` como mucho 4 veces por segundo, o al cambiar el estado de la interfaz.
- [x] **TopBar:** los elementos de la spec §4.1. Los botones de paneles todavía no abren nada.
- [x] **Diagram:** SVG con `viewBox` y las dos regiones, con título y frase.
- [x] **NodeCard:**
  - cada estado con su dibujo del glosario: borde que corre en `arrancando`, al revés en `apagandose`, rastro en lápiz en `se-apago`, rojo punteado en `caido`;
  - el `step` o `reason` como subtexto;
  - "≈" si es deducido.
- [x] **Verificar a mano** con `?replay=demo`: los nodos cambian de estado en los segundos 20, 25 y 50 de la sesión.

### C2 · Fichas, usuarios y líneas

**Archivos:** `js/ui/FlightChip.js`, `js/ui/UsersLines.js`, `js/ui/Particles.js`.

- [x] **FlightChip:**
  - nombre corto, punto de estado, pedidos/s o la palabra, y la barrita de asientos;
  - ámbar parpadeando si busca líder;
  - en modo compacto, solo el punto y el nombre;
  - el "+N" de `overflow`.
- [x] **UsersLines:** el ícono de usuarios, la frase y una línea por vuelo (o por nodo) con el grosor del layout.
- [x] **Particles:**
  - un solo bucle `requestAnimationFrame`;
  - como máximo 150 partículas en pantalla;
  - la tasa por línea sale de `users.lines` (verde para ok, rojo para error, violeta para sin respuesta);
  - con `prefers-reduced-motion`, no dibuja nada.
- [x] **Verificar a mano:** a los 20 s de `demo`, la línea del vuelo que busca líder se pone violeta.

### C3 · Transiciones y máquinas

**Archivos:** `FlightChip.js` (mudanza), `js/ui/Machines.js`.

- [x] **Mudanza:** cuando `movedAt` es reciente, la ficha se anima 600 ms desde la posición en `movedFrom` (con transform CSS) y deja el rastro en lápiz "X se mudó" durante 5 s.
- [x] **Máquinas** (con "☐ Ver máquinas", oculto en compose):
  - rectángulos con luces;
  - "cerrada" (con el ícono del glosario) si `schedulable: false`;
  - "apagada" con rayado si `running: false`.

### C4 · Globos

**Archivos:** `js/model/bubbles.js` (con prueba), `js/ui/Bubble.js`.

- [x] **Pruebas** de `bubblesAt(rec, t, view)`, que devuelve los globos activos en `t`:
  - uno por fila de la tabla de la spec §4.4;
  - texto, ancla (el nodo, el vuelo o la región), concepto, `deduced` y `expected` ("Qué debería pasar ahora ✎");
  - duran 6 s;
  - como mucho 3; los del mismo tipo en la misma ventana se agrupan ("3 vuelos eligieron líder nuevo");
  - las acciones del usuario (`chaos` empezó, `load`) salen en tono neutro.
- [x] **Bubble:**
  - oscuro, junto al ancla;
  - si el mouse está encima, no se va;
  - "¿Por qué pasa esto? ▸" queda conectado en la Fase F; mientras tanto, desactivado.

---

## Fase D · Paneles y profundidad

### D1 · Panel lateral (pila)

**Archivos:** `js/ui/Panel.js`, `App.js`.

- [x] **Panel:**
  - de unos 360 px a la derecha; el diagrama se achica;
  - "‹ volver" cuando hay más de uno en la pila, y ✕;
  - `Esc` hace `pop`.
- [x] **Teclado global** (spec §4.8): `Esc`, `Espacio` (en la Fase E), `←`/`→` (en la Fase E) y `?` (abre `/glosario` en otra pestaña).

### D2 · Elegir un vuelo

**Archivos:** `js/ui/FlightSummary.js`, `Diagram.js`, `Particles.js`.

- [x] **Clic en una ficha:** `select`. Con un vuelo elegido:
  - los demás vuelos a opacidad 0,33, sin sus líneas;
  - las fichas azules de las copias, con su rol (`members` de la vista);
  - "respaldo" punteado en contingencia;
  - la píldora del Service.
- [x] **Viaje de pedidos:**
  - las partículas Usuarios → Service → nodo de entrada → líder salen de `rec.requestsAt(segundo)`, filtrado por el vuelo; las muestras dicen el nodo de entrada (`http.node`) y el líder (`command.leader`);
  - el carril va debajo de las fichas;
  - partículas azules del líder a cada miembro cuando su `last_index` avanzó entre los dos últimos estados.
- [x] **FlightSummary:** el texto de la spec §4.5 armado con la vista, más "Ver detalle técnico ▸", "? ¿Cómo se guarda un vuelo en varios nodos?" y "⚡ Matar al líder" (que llama a `api.chaos("kill_leader", {flight})`).

### D3 · Detalle técnico y datos crudos

**Archivos:** `js/ui/FlightDetail.js`, `js/ui/RawData.js`.

- [x] **FlightDetail.** Referencia: la maqueta de detalle técnico, paso 3.
  - Grupo Raft: líder y hace cuánto, término y quórum.
  - Log por miembro: barras con `last_index`, la línea de commit y el atraso de contingencia.
  - Los últimos 8 eventos del vuelo.
  - Cada término con su `?`, que se conecta en la Fase F.
- [x] **RawData:** `{ }` muestra el JSON del vuelo o nodo en `t`, con `lab_at` y `at`.

### D4 · Panel de nodo, panel de región y acciones

**Archivos:** `js/api.js`, `js/ui/NodePanel.js`, `js/ui/RegionPanel.js`, `js/ui/Confirm.js`.

- [x] **`api.js`:**
  - `chaos(action, params)` → `POST /api/chaos/:action` (async, 202);
  - `load.start(params)`, `load.stop()`, `poll(ms)` y `history()`;
  - los errores se muestran en un globo.
- [x] **NodePanel** y **RegionPanel:** el contenido y las acciones de la tabla de la spec §4.6.
- [x] **Confirm:** confirmación dentro del panel para desastre, `scale` a 0 o 1 y promover, con un botón rojo explícito. Nunca `window.confirm`.

### D5 · Vuelos, Carga y Fallas

**Archivos:** `js/ui/FlightsPanel.js`, `js/ui/LoadPanel.js`, `js/ui/ChaosPanel.js`.

- [x] **FlightsPanel:**
  - la lista (primero los que tienen problemas);
  - "ver como tabla", con la matriz de vuelos por nodos;
  - un clic en una fila hace `select`.
- [x] **LoadPanel:**
  - el formulario con los parámetros y una línea de ayuda cada uno (los textos salen de la tabla del README);
  - arrancar y parar;
  - una serie de 60 s de pedidos/s y p99, como sparkline SVG, sacada de los `load_stats` grabados.
- [x] **ChaosPanel:**
  - el catálogo de `GET /api/chaos`, con la hipótesis de cada acción;
  - los parámetros como listas armadas con la vista: pods, máquinas, vuelos, nodos.

### D6 · Tooltips

- [x] Nivel 2: un `<title>` o un tooltip propio de una línea en nodos, fichas, regiones y líneas (spec §4.7).

---

## Fase E · Pausa y línea de tiempo

### E1 · `js/model/playback.js`

- [x] **Pruebas:**
  - `nextEvent(rec, t)` y `prevEvent(rec, t)` saltan al `lab_at` del evento siguiente o anterior, sin contar los `http` y `command`;
  - `advance(t, dtReal, speed)` → `t + dtReal * speed`, sin pasar de `rec.range().to`;
  - `marks(rec)` separa "lo que hiciste" (`chaos` empezó, `load`, `clock`) de "lo que pasó" (`node_down`, `leader_moved`, `membership`, `pod_*`, `promote`, `dr_cut`), cada una con color y texto.
- [x] **Implementar.**

### E2 · Timeline e historial

**Archivos:** `js/ui/Timeline.js`, `js/ui/History.js`.

- [x] **Timeline:**
  - `Espacio` o ⏸ → `pause(now)`; sube la barra con la hora del lab y "hace N s";
  - ⏮ ⏭ y ← →;
  - ▶ con 0.25×, 0.5× y 1×;
  - se puede arrastrar;
  - marcas arriba y abajo, con tooltip y clic para saltar;
  - "Volver a EN VIVO".
  - Mientras está pausada, el diagrama y los globos se dibujan en `t`.
- [x] **History:** el cajón 📜 con los eventos hasta `t`, filtros por vuelo, nodo y tipo, y clic para saltar.
- [x] **Verificar a mano** con `demo`: pausar en el segundo 25 y recorrer con → la caída, el líder nuevo y la mudanza.

---

## Fase F · Conceptos

### F1 · Contenido: `js/content/concepts.js`

- [x] **Pruebas** (`content.test.js`):
  - hay 30 conceptos con los `id` de la tabla de la spec §5;
  - cada uno tiene `frase`, `como`, `enElTp`, `examen.pregunta`, `examen.respuesta`, `fuentes.r` o `fuentes.t`, `relacionados` (ids que existen) y `ahora` (función o `null`);
  - los `fuentes.r` están entre 1 y 18 y los `fuentes.t` entre 1 y 17;
  - los `ilustracion` son `eleccion`, `copia-commit` o `desastre`.
- [x] **Escribir el texto** de cada concepto a partir de sus fuentes, en palabras comunes primero. Las preguntas de examen salen de §R17; si una no tiene pareja ahí, se escribe en el mismo estilo.
- [x] Las funciones `ahora(view, sel)` arman la línea con datos reales, por ejemplo "Ahora en AR1: 3 votantes vivos de 3 · mayoría 2". Las de `quorum`, `lider`, `eleccion-y-termino`, `contingencia` y `rpo-rto` se prueban con la sesión `demo`.

### F2 · Tarjeta de concepto y links

**Archivos:** `js/ui/ConceptCard.js`, `lab/priv/static/doc.html`.

- [x] **ConceptCard:**
  - las capas de la spec §5;
  - el examen desplegable;
  - los relacionados apilan otro concepto;
  - los links abren en una pestaña nueva: `/resumen#rN` y `/doc.html?f=tradeoffs.md#sN`.
- [x] **Globos:** "¿Por qué pasa esto? ▸" abre el concepto con el bloque "Qué debería pasar ahora ✎" del globo.
- [x] **Conectar los `?`** del detalle técnico y del resumen del vuelo.
- [x] **`doc.html`:**
  - baja `/docs/<f>` y lo convierte con `marked`;
  - a cada `h2` que empieza con "N." le da `id="sN"`;
  - salta a `location.hash`;
  - lleva un link "← Laboratorio".

---

## Fase G · Experimentos

### G1 · `js/model/measure.js`

- [x] **Pruebas,** una por medida de la tabla de la spec §7, sobre recorders armados con builders y sobre `demo`:
  - `sin_lider_s`, `sin_respuesta`, `termino`, `atraso_contingencia`, `ventas_perdidas`, `reemplazo_pod_s`;
  - `deteccion_erlang_s`, `deteccion_raft_s`, `deteccion_k8s_s`, `pedidos_por_nodo`, `sin_quorum`.
  - Cada una devuelve `{valor, texto}` o `{valor: null, texto: "no se pudo medir: …"}`.
  - `ventas_perdidas` recibe además el resultado de `/api/history`.
- [x] **Implementar.**

### G2 · `js/model/experiment.js`

- [x] **Pruebas:**
  - `start(def, ctx)` reemplaza `{vuelo}` en los textos y parámetros;
  - `check(run, view)` evalúa `antes`;
  - `tick(run, rec, now)`:
    - un paso con `espera` se completa cuando aparece el evento que coincide con `donde`, después del inicio del paso;
    - pasado `plazo_s`, queda en `no-paso` con el texto "No pasó lo esperado: encontraste algo", y se puede seguir;
  - el paso `medir` junta las medidas y evalúa `cumple`;
  - `undoActions(run)` devuelve las acciones de `deshacer` en orden.
- [x] **Implementar** como funciones puras sobre un objeto `run`.

### G3 · Contenido: `js/content/experiments.js`

- [x] **Pruebas** (en `content.test.js`):
  - hay 10 experimentos con la tabla de la spec §7;
  - toda acción `chaos` existe en el catálogo del lab, comparando contra una lista copiada en la prueba que hay que mantener al día;
  - toda medida existe en `measure.js`;
  - todo `concepto` existe;
  - Raft, CAP y Fallas tienen al menos uno con `examen`;
  - el 10 tiene `avanzado: true`.
- [x] **Escribir los 10,** con los pasos, el "Mirá:", los plazos y el `deshacer` de la spec §7.

### G4 · Panel de experimento

**Archivos:** `js/ui/ExperimentPanel.js`, `TopBar.js`.

- [x] **La lista agrupada por tema.** Al elegir uno:
  - muestra la hipótesis y "Antes de empezar", con [arreglar];
  - los pasos con su botón, que llama a `api.js`;
  - el "Mirá:" resalta en el diagrama (halo azul más un globo);
  - "[Ir a ese momento ⏸]" pausa en el `ir_a`;
  - el resultado y "¿Se cumplió?";
  - la pregunta de examen y el concepto;
  - "Dejar todo como estaba".
- [x] **Al empezar**, `api.poll(500)`; al terminar o cerrar, `api.poll(1000)`.
- [x] **La barra** muestra "🧪 paso N de M" y no deja empezar otro experimento.
- [x] Si se pausa, el experimento sigue: `tick` corre sobre la grabación con el `now` real.

---

## Fase H · Ilustraciones en lápiz

**Archivos:** `js/ui/Illustrations.js`.

- [x] **Las tres ilustraciones de la spec §5:** elección, copia y commit, y desastre y RPO.
  - Son SVG con el filtro `#pencil` del glosario y unos 8 s de animación CSS.
  - Tienen botón de repetir y la marca "✎ ilustración".
  - Usan los nombres cortos de los nodos del vuelo elegido, o "A", "B", "C".
- [x] Se abren desde "▶ ver cómo funciona ✎" en los conceptos que tienen `ilustracion`.
- [x] Con `prefers-reduced-motion`, en lugar de la animación se ven los tres cuadros quietos, uno al lado del otro.

---

## Fase V · Verificación final

- [x] `mix test` (lab y app) y `node --test test/js/`, todo en verde.
- [x] Recorrer a mano en kind (Fase K hecha) los 10 experimentos. Por cada uno, anotar en `lab/README.md` ("Lo que se vio probándolo") si se cumplió la hipótesis y lo que salió distinto. El 7 y el 10 se esperan como hallazgos.
- [x] Revisar contra la spec:
  - §2: nada abierto al entrar y ningún vuelo elegido solo;
  - §4.7: los seis niveles;
  - §11: los límites documentados en el README.
- [x] Actualizar `docs/laboratorio.md`: la fase 3 hecha, con el link a la spec.
- [x] Borrar la nota de "consola provisoria" del README del lab, si quedó alguna.

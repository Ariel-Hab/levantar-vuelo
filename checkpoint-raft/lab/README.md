# Laboratorio de Levantar Vuelo

Un programa que corre **en tu PC, al lado del cluster**, y sirve para mirarlo, cargarlo y romperlo a propósito. Es la fase 2 de [docs/laboratorio.md](../docs/laboratorio.md):

- **Lee el estado del cluster** (`/debug/cluster` de la app) y la topología del entorno: máquinas, pods y si el enlace con contingencia está cortado.
- **Reenvía los eventos en vivo** del cluster (`/debug/events`) y les suma los propios: fallas inyectadas, estadísticas de carga.
- **Genera carga** contra la API de vuelos: pedidos por segundo, mezcla de operaciones y un "vuelo caliente". Guarda las compras confirmadas e inciertas para verificar después (fase 4).
- **Inyecta fallas:** matar pods o al líder de un vuelo, reiniciar contenedores, cortar el enlace, desfasar relojes, declarar el desastre, volver a la región principal.
- **Autoescala** (prendido al arrancar el lab, con 40 pedidos/s por nodo; lo apagan los experimentos que escalan a mano y "↺ Reiniciar" lo vuelve a prender): con una capacidad simulada por nodo, hace la cuenta del HPA cada 15 s y suma o saca pods principales (ver "Capacidad simulada y autoescalador").

- **Sirve el dashboard** (fase 3) en `http://127.0.0.1:4280`, con su [glosario visual](http://127.0.0.1:4280/glosario). El diseño está en [la spec](../docs/superpowers/specs/2026-11-17-dashboard-laboratorio-design.md) y el avance, en [el plan](../docs/superpowers/plans/2026-11-17-dashboard-laboratorio.md). Los datos sin dibujar siguen en `/consola`.

## Correrlo

Necesita Elixir en la máquina y el CLI del entorno: `docker` siempre, y `kubectl` para kind.

### Contra docker compose (más liviano, ~1 GB)

```bash
cd checkpoint-raft
docker compose up -d --build        # 3 nodos, contingencia (localhost:4002), nginx (localhost:4000)
cd lab
mix deps.get
LAB_INFRA=compose mix run --no-halt  # en PowerShell: $env:LAB_INFRA="compose"; mix run --no-halt
```

### Contra kind (Kubernetes, ~2 GB)

```bash
cd checkpoint-raft
sh k8s/up.sh                        # región principal en localhost:4180, contingencia en 4181
cd lab
mix run --no-halt                   # LAB_INFRA=kind es el valor por defecto
```

El lab escucha **solo en `127.0.0.1:4280`**, porque ejecuta `kubectl` y `docker` en tu máquina. Para cortarlo: Ctrl+C dos veces.

| Variable | Por defecto | Para qué |
|---|---|---|
| `LAB_INFRA` | `kind` | `kind` o `compose` |
| `LAB_PORT` | `4280` | Puerto del lab (el 4200 suele estar ocupado por Angular) |
| `LAB_TARGET` / `LAB_DR_TARGET` | kind: `localhost:4180` / `4181`; compose: `4000` / `4002` | Entradas de la región principal y de contingencia |
| `KUBE_CONTEXT` | `kind-levantar-vuelo-raft` | Contexto de kubectl |
| `COMPOSE_PROJECT`, `COMPOSE_DIR` | `checkpoint-raft`, `..` | Proyecto y carpeta de docker compose |
| `LAB_RESUMEN` | `../../../repaso-arquitecturas-concurrentes.html` | El resumen de estudio que enlazan los conceptos del dashboard (`/resumen`) |

## API

```bash
curl -s 127.0.0.1:4280/api/state          # cluster + topología + carga, en un JSON
curl -N 127.0.0.1:4280/api/events         # todo en vivo (SSE); cada segundo, event: state
curl -s 127.0.0.1:4280/api/chaos          # las fallas disponibles, con su hipótesis
curl -s 127.0.0.1:4280/api/history        # compras confirmadas e inciertas por vuelo
curl -X POST 127.0.0.1:4280/api/poll -H "Content-Type: application/json" -d '{"ms": 500}'
                                          # leer el estado cada 0,5 s (250 a 2000; vuelve a 1 s a los 10 min)
```

Cada evento y cada estado llevan `lab_at` (la hora del lab al recibirlo) y `lab_seq` (un contador que solo crece). El dashboard ordena con esos dos: la hora de cada nodo (`at`) puede estar desfasada a propósito.

El estado trae, además del cluster:
- `poll_ms`: el intervalo actual.
- `autoscaler`: el autoescalador del lab. `{on: false}` apagado; prendido, `{on: true, target, min, max, every_s, last}`, con `last` la última cuenta (los datos del evento `autoscaler`, más `at`). Las grabaciones de antes del 2026-11-21 no lo traen.
- En la topología:
  - `main` (`{desired, ready}`): los pods principales que pide el Deployment contra los que están listos.
  - `autoscale`: el HPA, solo en kind. `{on: false}` si está apagado; prendido, `{on: true, min, max, current, desired, cpu, target}`, con `cpu` y `target` en % de la CPU que pide cada pod (`cpu` es null hasta la primera medición). En compose, null.
  - `schedulable` en cada máquina: es `false` después de vaciarla.
  - `waiting` en cada pod, con el motivo de la espera, por ejemplo `ContainerCreating`.
- En los vuelos que lidera cada nodo: `sales` (asientos vendidos y estado de venta) y `members` (los miembros con su tipo).
- En cada nodo, `readiness`: el pestillo de `/ready` (`LevantarVuelo.Health`). `{open: true}`; o, mientras un pod que arranca espera que se reparen los vuelos, `{open: false, reason: "repairs", pending, waiting_ms}` (`reason` también puede ser `not_joined` o `no_answer`, con `nodes`). null si nadie llamó a `/ready` (compose) o en las grabaciones viejas. El dashboard dibuja ese pod "arrancando · espera que se reparen N vuelos".
- En cada nodo, `capacity`: la capacidad simulada (`LevantarVuelo.Capacidad`). `{per_s, utilization, served, rejected, queue_ms, window_s}`: pedidos/s que atiende (0 = sin límite), % del tiempo ocupado en los últimos `window_s` (10) segundos (null si está apagada), pedidos atendidos y rechazados en esa ventana, y cuánto esperaría uno que llega ahora. Falta en las grabaciones viejas.

### Páginas y documentos

| Ruta | Qué es |
|---|---|
| `/` | el dashboard (ver los parámetros abajo) |
| `/glosario` | qué significa cada símbolo |
| `/consola` | los datos de la API sin dibujar |
| `/resumen` | el resumen de estudio, con anclas `#r1`…`#r18` por sección |
| `/doc.html?f=tradeoffs.md#s7` | los docs del TP (`tradeoffs`, `kubernetes`, `laboratorio`, `plan`); `#sN` es la sección N |

Parámetros de `/`, para enlazar un momento o revisar sin clics:

| Parámetro | Qué hace |
|---|---|
| `replay=<sesión>` (`&speed=4`) | reproduce una sesión grabada en vez de conectarse en vivo |
| `vuelo=<id>` | arranca con ese vuelo elegido |
| `panel=<tipo>:<id>` | arranca con un panel abierto: `concept:quorum`, `experiment:desastre`, `node:<pod>`, `region:contingencia`, `flights`, `load`, `chaos`… |
| `pausa=<s>` | pausa en el segundo `s` de la grabación |

Teclado: `Esc` vuelve un paso, `Espacio` pausa o reanuda, `←` `→` van de evento en evento estando pausado y `?` abre el glosario.

### Sesiones grabadas

```bash
mix lab.record 120 muere-el-lider     # con el lab corriendo en otra terminal
```

Graba lo que llega por `/api/events` durante 120 s en `test/fixtures/sesiones/muere-el-lider.json`. Después, `http://127.0.0.1:4280/?replay=muere-el-lider` la reproduce, y las pruebas del modelo del dashboard la usan.

### Carga

```bash
curl -X POST 127.0.0.1:4280/api/load -H "Content-Type: application/json" -d '{
  "rate": 40, "flights": 3, "capacity": 200, "hot": 0.5,
  "mix": {"reserve": 45, "assign": 35, "get": 20}, "duration_s": 60, "target": "principal"}'
curl -s 127.0.0.1:4280/api/load            # estado y serie por segundo (req/s, p50/p95/p99, resultados)
curl -X PATCH 127.0.0.1:4280/api/load -H "Content-Type: application/json" -d '{"rate": 120}'
                                           # otro ritmo, con los mismos vuelos (evento load, status "ritmo")
curl -X DELETE 127.0.0.1:4280/api/load     # parar
```

| Parámetro | Por defecto | Qué es |
|---|---|---|
| `rate` | 20 | Pedidos por segundo (1 a 2000) |
| `flights` | 3 | Vuelos que crea para la corrida (`LAB-<corrida>-<n>`) |
| `capacity` | 100 | Asientos de cada tipo por vuelo |
| `hot` | 0 | Proporción de pedidos al primer vuelo (0 a 1) |
| `mix` | 45/35/20 | Porcentajes de `reserve`, `assign` (comprar un asiento `any`) y `get` |
| `duration_s` | null | Segundos; null sigue hasta pararla |
| `target` | `principal` | `contingencia` para vender ahí después de un desastre |
| `delete_old` | true | Antes de crear los vuelos, borra los de cargas anteriores (`LAB-` que no son de la corrida nueva; nunca otros). `false` los deja |

**Vuelos de cargas anteriores.** Cada vuelo es un grupo Raft que gasta CPU aunque nadie le pida: el líder manda latidos y Membership lo revisa cada 2 s. Con 54 vuelos acumulados, cada pod de kind gastaba ~0,5 CPU sin carga. Por eso, por defecto, una carga nueva borra antes los de las anteriores (evento `load` con `status: "borrando"` y la cantidad), con `DELETE /flights/:id` en la app, de a 4 a la vez. Sin líder (un vuelo que perdió la mayoría), la app lo borra a la fuerza en cada nodo. En el panel de la carga hay una casilla para dejarlos; en la leyenda de los usuarios ("en gris, vuelos de cargas anteriores…"), un link para borrarlos; y está la acción `delete_old_flights`.

Cada pedido es una tarea aparte. Si hay más de 400 en vuelo, los nuevos no se lanzan y se cuentan como `skipped`: el cliente no da abasto.

Las conexiones se renuevan: uno de cada 50 pedidos va con `Connection: close`, el servidor contesta y cierra, y el pool abre otra cuando la necesita. En kind, cada conexión nueva pasa por el NodePort y kube-proxy le elige un pod al azar. Sin esto, las conexiones abiertas (keep-alive) quedaban con los pods del arranque y los pods nuevos no recibían pedidos (experimento 8). Es por cantidad de pedidos, no por tiempo: a 2000 pedidos/s son 40 conexiones nuevas por segundo.

Los resultados se agrupan así:
- `ok`;
- `negocio:409/410/422`;
- `503:<motivo>`; `503:saturated` es un rechazo de la capacidad simulada (cuenta aparte en `by_flight`, como `saturated`);
- `error:<tipo>`, que son errores de conexión o timeouts del cliente (5 s).

Una compra que dio 503 o timeout queda como **incierta**: pudo haberse aplicado igual. Salvo `503:saturated`: el nodo la rechazó antes de pasarla a Raft, así que seguro no se aplicó.

### Fallas

```bash
curl -X POST "127.0.0.1:4280/api/chaos/kill_leader?wait=true" -H "Content-Type: application/json" -d '{"flight": "LAB-12345-1"}'
curl -X POST "127.0.0.1:4280/api/chaos/cut_dr?wait=true" -H "Content-Type: application/json" -d '{}'
```

Sin `?wait=true` contesta enseguida (202) y el resultado llega como evento `chaos`.

| Acción | Parámetros | Qué hace |
|---|---|---|
| `kill_pod` | `pod`, `force` | Borra el pod (en compose, mata el contenedor) |
| `kill_leader` | `flight` | Busca el líder del vuelo y mata su pod de golpe |
| `restart_pod` | `pod` | Reinicia el contenedor: mismo pod, misma IP, vuelve con su log |
| `scale` | `replicas` (0 a 6) | Cantidad de pods principales |
| `stop_machine`, `start_machine` | `machine` | Solo kind: apaga o prende una máquina |
| `drain_machine`, `uncordon_machine` | `machine` | Solo kind: vacía la máquina respetando el PDB (`kubectl drain`) o la reabre |
| `reset` | — | Deja todo como al principio: para la carga, apaga los autoescalados, capacidad 0, cura la red y el enlace, relojes en hora, prende y reabre las máquinas y vuelve a 3 pods principales (después de un desastre, es la vuelta). No borra vuelos. También está en la barra de arriba ("↺ Reiniciar") |
| `cut_dr`, `heal_dr` | — | Corta o reconecta el enlace con contingencia (iptables) |
| `isolate_node` | `pod` o `flight` (el pod de su líder) | Solo kind: el pod queda vivo pero sin red con los otros pods (iptables en su máquina). El lab le sigue llegando |
| `net_loss` | `pod` o `flight`, `loss_pct` (1 a 100) | Solo kind: el pod pierde ese porcentaje de los paquetes con los otros pods. No hay latencia: el kernel de Docker Desktop no trae netem |
| `heal_node`, `heal_network` | `pod` o `flight` / — | Solo kind: saca la falla de red de un pod, o de todos |
| `clock` | `node`, `skew_ms` | Desfasa el reloj de un nodo |
| `promote` | — | Promueve contingencia **sin** apagar la principal (cerebro partido) |
| `disaster` | — | Borra la región principal (con sus logs) y promueve contingencia |
| `failback` | — | Vuelve a tener 3 pods principales |
| `autoscale_on` | — | Solo kind: instala metrics-server si falta y aplica `k8s/extras/hpa.yaml` (de 3 a 6 pods según la CPU), como `sh k8s/autoscale.sh on` |
| `autoscale_off` | — | Solo kind: borra el HPA. Quedan los pods que haya |
| `capacity` | `per_s` (0 a 10000) | Capacidad simulada de cada nodo en pedidos/s, en las dos regiones (`POST /debug/capacity` de la app). 0 = sin límite |
| `autoscaler_on` | `target` (10 a 95, 60 por defecto), `max` (3 a 6, 5 por defecto) | Prende el autoescalador del lab. No se prende con el HPA prendido |
| `autoscaler_off` | — | Lo apaga. Quedan los pods que haya |
| `delete_old_flights` | — | Borra los vuelos `LAB-` que no son de la carga actual (los grises), con `DELETE /flights/:id` de la app: con líder, un comando de Raft; sin mayoría, a la fuerza en cada nodo. No toca vuelos que no empiecen con `LAB-` |

Los nombres de pods y máquinas se validan contra la topología, y los comandos se arman con listas de argumentos, nunca con strings de shell.

**Con un autoescalado prendido** (el HPA o el del lab), él decide cuántos pods principales hay: desharía un `scale` en ~15 s y se pelearía con `disaster` y `failback`. Por eso esas tres fallan con "apagá el autoescalado primero" (o "el autoescalador del lab"), en vez de apagarlo sin avisar. Los dos tampoco se prenden juntos. Los experimentos que escalan a mano los piden apagados antes de empezar (con `[arreglar]`).

### Capacidad simulada y autoescalador

Todos los pods comparten la CPU de la máquina: el HPA mediría la notebook, no cada pod. Por eso hay una **capacidad simulada** (`LevantarVuelo.Capacidad` en la app): cada nodo atiende hasta N pedidos/s, cada pedido lo ocupa 1/N s (durmiendo, sin gastar CPU) y, si tendría que esperar más de 0,5 s, contesta 503 `saturated`. Se cobra en el nodo que atiende el vuelo (el del líder), no en el que recibe el pedido. Un pod nuevo la copia de sus vecinos al arrancar.

El **autoescalador** (`Lab.Autoscaler`) hace cada 15 s la cuenta del HPA con la utilización promedio de los nodos principales listos: `pods = ⌈pods × utilización / objetivo⌉`, sin cambios dentro del ±10 %, entre 3 y `max`. Sube de a un pod cada 30 s y baja de a uno por minuto, con 2 minutos de ventana. Emite un evento `autoscaler` por cuenta (con `decision`: `sube`, `baja`, `queda`, `sin-datos` o `error`, y `why`) y uno `autoscaler_scale` cuando cambia la cantidad de pods.

```bash
curl -X POST "127.0.0.1:4280/api/chaos/capacity?wait=true" -H "Content-Type: application/json" -d '{"per_s": 40}'
curl -X POST 127.0.0.1:4280/api/load -H "Content-Type: application/json" -d '{"rate": 60, "flights": 12, "capacity": 5000}'
curl -X POST "127.0.0.1:4280/api/chaos/autoscaler_on?wait=true" -H "Content-Type: application/json" -d '{"target": 60, "max": 5}'
curl -X PATCH 127.0.0.1:4280/api/load -H "Content-Type: application/json" -d '{"rate": 120}'
```

El porqué y los límites, en [tradeoffs.md](../docs/tradeoffs.md), sección 18.

## Cómo está hecho

```
lib/lab/
├── application.ex     árbol de supervisión
├── infra.ex           lo que el lab necesita del entorno (behaviour)
├── infra/kind.ex      kubectl + docker sobre las máquinas de kind
├── infra/compose.ex   docker sobre los contenedores de compose
├── shell.ex           ejecuta comandos (en los tests, un doble)
├── cluster.ex         lee /debug/cluster de las dos regiones y la topología, cada segundo
├── upstream.ex        se conecta a /debug/events y reenvía (se reconecta solo)
├── sse_parser.ex      parte el stream SSE en eventos
├── event_hub.ex       reparte eventos a los dashboards (guarda los últimos 300)
├── load.ex            generador de carga y estadísticas por segundo
├── history.ex         compras confirmadas e inciertas (para la fase 4)
├── chaos.ex           catálogo de fallas, validación y ejecución
├── autoscaler.ex      el autoescalador del lab (la cuenta del HPA con la capacidad simulada)
├── poll.ex            cada cuánto se lee el estado (POST /api/poll)
├── docs.ex            el resumen con anclas y los docs del TP
├── recording.ex       sesiones grabadas (mix lab.record, /fixtures)
└── web/               API (router.ex) y stream para el dashboard (sse.ex)
lib/mix/tasks/lab.record.ex   mix lab.record
priv/static/index.html    el dashboard (fase 3, en construcción: ver el plan)
priv/static/consola.html  los datos de la API sin dibujar (/consola)
priv/static/glosario.html glosario visual: los símbolos del dashboard y cómo se profundiza (/glosario)
priv/static/doc.html      visor de los docs del TP
priv/static/vendor/       Preact + htm y marked, copiados (sin npm ni paso de compilación)
priv/static/js/data/      la conexión (stream.js), la reproducción (replay.js) y la grabación de 10 min (recorder.js)
priv/static/js/model/     lo que calcula estados, sin tocar la página: view.js, layout.js, derive.js…
priv/static/js/ui/        los componentes que dibujan (Preact)
test/js/                  pruebas del modelo (node --test) y make-demo.js, que arma la sesión sintética "demo"
```

```bash
mix test                  # 68 pruebas, sin cluster: los comandos pasan por Lab.FakeShell
node --test test/js/      # 157 pruebas del modelo del dashboard, 12 sobre sesiones reales de kind (Node 18 o más nuevo, sin dependencias)
node test/js/make-demo.js # vuelve a generar test/fixtures/sesiones/demo.json
```

**Ver el dashboard sin cluster:** con el lab corriendo (alcanza `LAB_INFRA=compose mix run --no-halt`, aunque no haya contenedores), abrí `http://127.0.0.1:4280/?replay=demo&speed=2`. Son 90 s con un nodo que cae, un pod de reemplazo, una máquina que se vacía y el enlace con contingencia cortado. El lab sirve los archivos de `priv/static` tal cual: un cambio se ve al recargar la página.

## Límites del dashboard

Están a propósito (spec §11):
- **Grabación:** se pierde al recargar la página y no se exporta. La línea de tiempo aparece recién al pausar.
- **Navegador:** pensado para Chrome o Edge en una laptop, no para el teléfono.
- **Líneas de pedidos:** al entrar cuentan solo la carga del lab. Los pedidos de afuera (Postman) aparecen únicamente en el viaje de pedidos de un vuelo elegido.
- **Copias del líder:** se dibujan cuando avanza el log entre dos lecturas del estado, no mensaje por mensaje.
- **Topología:** se lee cada 3 s, así que las fases de Kubernetes se ven con hasta 3 s de atraso. Erlang avisa al instante.
- **docker compose:** no hay máquinas, ni "vaciar máquina", ni deseados contra listos.

Y del sistema, que los experimentos muestran:
- El lab arranca con el autoescalador del lab prendido (`Lab.Autoscaler.turn_on_at_start/0`: espera el estado del cluster y corre `autoscaler_on`, que fija la capacidad en 40 si está en 0; no lo prende con el HPA prendido ni con la principal sin pods). Mientras está prendido, escalar a mano, el desastre y la vuelta se bloquean: los experimentos que los usan lo apagan antes y lo prenden al deshacer. Hay dos autoescalados que no se prenden juntos: el del lab, con la capacidad simulada (fallas `capacity` y `autoscaler_on`), y el HPA, con la CPU (`sh k8s/autoscale.sh on` o la falla `autoscale_on`, solo en kind).
- Al sumar pods, Membership rebalancea: les mueve copias y el liderazgo de algunos vuelos (de a 5 cambios por vuelta en cada nodo, `REBALANCE_PER_ROUND`). Al sacarlos, de a uno: un pod que se apaga entrega sus liderazgos pero no sus copias, y bajar dos de golpe puede dejar vuelos sin mayoría. Por eso "Dejar todo como estaba" baja de a un pod, con 30 s entre uno y otro.
- Un vuelo caliente no se divide: con la capacidad simulada, su nodo queda al 100 % aunque se sumen pods.
- La utilización sigue a los vuelos que lidera cada nodo, no a los pedidos que entran por él. Con pocos vuelos, el hash puede repartirlos desparejo.
- `/ready` de un pod que arranca espera que ningún vuelo necesite una reparación, una sola vez y con un tope de 3 min (ver [kubernetes.md](../docs/kubernetes.md), 5.3). El PDB y el rolling update siguen contando pods listos, no quórum: lo que pase después (otra caída, un `scale` que baja dos) no lo frena.

## Lo que se vio probándolo contra kind

Los 10 primeros experimentos quedaron grabados en `test/fixtures/sesiones/` (`?replay=<nombre>`) y tienen su prueba en `test/js/sesiones.test.js`. Carga de 20 pedidos/s salvo donde se indica. Se grabaron el 2026-11-19, antes del rebalanceo (2026-11-20): el 8 hay que volver a medirlo; el 11 se midió a mano el 2026-11-21, sin grabar, y el 12 todavía no se corrió. La sesión `rebalanceo` sí es con la app de ahora: con 3 nodos estables y 6 vuelos nuevos, el rebalanceo no movió nada (los vuelos nacen con el líder que prefiere el hash).

| # | Experimento (sesión) | Hipótesis | Lo que se midió |
|---|---|---|---|
| 1 | Muere el líder (`muere-el-lider`) | Líder nuevo en < 2 s | ✗ **4,8 s.** `kubectl delete --force` borra el objeto, pero el contenedor siguió vivo ~2 s: el nodo se reconectó y volvió a figurar como líder (mismo término) antes de irse. Recién después hubo líder nuevo (término 2). 0 pedidos sin respuesta: sin líder la app contesta 503 al instante. |
| 2 | Reemplazo de una copia (`reemplazo`) | Sigue vendiendo con 2/3; primero se agrega, después se saca | ✓ La copia nueva entró y la perdida salió en menos de 1 s, en cada vuelo. Ningún vuelo sin mayoría. 3 pods listos otra vez a los 6,8 s. |
| 3 | Sin mayoría (`escalar-a-1`) | No venden ni leen (503) | ✓ Los 12 vuelos sin mayoría, incluidos los que tenían el líder en el pod que quedó (un líder sin mayoría sigue diciéndose líder un rato). **Volver a 3 pods no los arregla:** los pods nuevos llegan vacíos y, sin mayoría, no se los puede sumar. |
| 4 | Desastre (`desastre`) | Contingencia atiende sola; se pierde lo vendido después del corte | ✓ **152 asientos confirmados perdidos** (64, 36 y 52 por vuelo) con el enlace cortado 25 s antes. Borrar la región principal tardó 38 s. |
| 5 | Volver (`failback`) | La principal se rearma con lo vendido en contingencia | ✓ A los 22 s el liderazgo volvió a la principal; contingencia, otra vez respaldo y al día. |
| 6 | Apagar una máquina (`apagar-maquina`) | Raft en segundos; Erlang hasta ~1 min; Kubernetes ~1 min y medio | Raft ✓ 4,7 s. Kubernetes ✓ 82 s. **Erlang ✗ 4,7 s:** al apagar el contenedor de kind desaparece su red y las conexiones se cortan; el minuto de `net_ticktime` es para un nodo que se cuelga sin cortarlas. |
| 7 | Qué protege el PDB (`drain` y `escalar-a-1`) | El drain saca de a uno; medir si queda algún vuelo sin mayoría; el salto de 3 a 1 sí los deja | ✓ El PDB sacó un pod por vez (worker 2 tenía dos). **En esta corrida ningún vuelo quedó sin mayoría:** Membership repuso cada copia en 1 a 3 s, antes del desalojo siguiente. El hueco existe, pero no se dio. El salto de 3 a 1 (exp. 3) dejó todo sin mayoría. |
| 8 | Escalar con un vuelo caliente (`escalar`, 40 pedidos/s, 80 % al primero) | Los nodos nuevos quedan vacíos | ✓ Sin vuelos ni copias. Además no recibieron pedidos: el cliente de carga reusa sus conexiones abiertas (keep-alive) con los pods viejos. Desde entonces renueva sus conexiones (ver "Carga"). **La hipótesis cambió con el rebalanceo:** ahora los nodos nuevos reciben copias y algunos liderazgos en segundos, y lo que no mejora es el vuelo caliente (un solo líder). Falta volver a medirlo en kind. |
| 9 | Un reloj miente (`reloj`) | Raft ni se entera | ✓ Ninguna elección ni cambio de término; los pedidos de ese nodo llegan con su hora 300 s adelantada. |
| 10 | Promover sin desastre (`promover`) | Dos regiones venden el mismo vuelo | ✓ **Dos líderes a la vez** (término 1 en la principal, 2 en contingencia). **Al reconectar ganó contingencia y se perdieron ventas confirmadas:** el vuelo quedó con 178 vendidos contra 460 confirmados por el cliente (y 179 contra 491 en otra corrida). |
| 11 | ¿El autoescalado ayuda? (sin grabar; reescrito el 2026-11-21 con la capacidad simulada y el autoescalador del lab) | Con 40/s por nodo, 60 pedidos/s no escalan; a 120/s pide 5 pods, los suma de a uno, el rebalanceo les pasa vuelos y la utilización baja | Medido a mano, sin el dashboard: con 12 vuelos a 60/s, 46 % y no cambió; a 100/s pidió el cuarto pod (66 %), que copió la capacidad y recibió un liderazgo en segundos. Pero el hash repartió los 12 vuelos 7, 5 y 0: dos nodos al 100 % rechazando, con el promedio dentro de la tolerancia (53 a 57 %) aun a 120/s. Con 24 vuelos a 120/s: 72 % con 4 pods, subió a 5 y quedó en 56-58 % sin rechazos. Por eso el experimento usa 24 vuelos. |
| 12 | ¿Y si un vuelo está muy pedido? (nuevo, sin correr) | El nodo del vuelo caliente queda al 100 % aunque el autoescalador sume pods | Falta correrlo. |

Para ver esto el lab tuvo que **leer las dos regiones**: con el enlace cortado, la principal ve a contingencia como "no contesta", aunque sigue andando y vendiendo. Ahora usa lo que contingencia dice de sí misma (`Lab.Cluster.merge_sites/2`).

## Lo que se vio probándolo contra docker compose

- **Matar al líder en plena carga (40 req/s):** el vuelo eligió otro líder sin que bajara la tasa (latencia mediana ~15 ms). Hubo un `502` y 5 timeouts de 5 s. No los causó Raft: nginx siguió mandando pedidos a la IP del contenedor muerto hasta volver a resolver el DNS (cada 5 s). Esos timeouts quedaron como compras inciertas en el historial.
- **Desastre con el enlace cortado:** el cliente tenía 127 y 140 compras confirmadas en dos vuelos; contingencia, promovida, tenía 58 y 64. Las ventas hechas después del corte se perdieron. Es el RPO, medido.
- **Failback:** contingencia sumó los 3 contenedores nuevos como `promotable`, se sacó cuando votaron, y el nuevo líder la volvió a sumar como `non_voter`. El vuelo terminó con las 60 reservas que tenía contingencia más las 40 vendidas ahí durante el desastre.
- **Un bug de la app, ya corregido:** con el enlace cortado no se podían crear vuelos (503). El alta le preguntaba también a contingencia si el vuelo existía, y contingencia no contestaba.

# Laboratorio: ver, estresar y romper el cluster

El objetivo es un laboratorio para **ver** el cluster funcionando (nodos, grupos Raft, líderes, pedidos que viajan), **generarle carga** y **romperlo a propósito** (matar pods, cortar enlaces, desfasar relojes) para comprobar que se comporta como decimos. Es *chaos engineering*:

1. Definir el "estado normal" que el sistema tiene que mantener. Por ejemplo: nunca se venden más asientos que la capacidad, y ninguna venta confirmada desaparece.
2. Escribir una hipótesis. Por ejemplo: "si mato al líder de un vuelo, en menos de 2 s hay otro y no se pierde ninguna venta".
3. Inyectar la falla e intentar refutarla.

## Fases

| Fase | Qué | Estado |
|---|---|---|
| 1. Observabilidad en la app | `GET /debug/cluster`, `GET /debug/events` y `POST /debug/clock` | ✅ Hecha |
| 2. Backend del laboratorio | Junta el estado, genera carga, inyecta fallas (`kubectl`, `docker`). Ver [lab/README.md](../lab/README.md) | ✅ Hecha |
| 3. Dashboard | Topología, grupos Raft, pedidos en vivo, conceptos, experimentos guiados, pausa y rebobinado. Ver la [spec](superpowers/specs/2026-11-17-dashboard-laboratorio-design.md) y el [plan](superpowers/plans/2026-11-17-dashboard-laboratorio.md) | ✅ Hecho; verificado en kind con los 10 experimentos ([resultados](../lab/README.md#lo-que-se-vio-probándolo-contra-kind-los-10-experimentos)) |
| 4. Verificador y catálogo | Revisa las invariantes después de cada experimento; experimentos con su hipótesis | Pendiente |

---

## Fase 1: lo que expone la app

Todo vive bajo `/debug` (`LevantarVuelo.Lab.Router`). Solo anda con el laboratorio prendido: `LAB_ENABLED=true`. Viene prendido en desarrollo, en los tests, en `docker-compose.yml` y en los manifiestos de `k8s/app/`; en producción viene apagado. No pide autenticación: es para un cluster de prueba.

### `GET /debug/cluster`: el estado de todo el cluster

```bash
curl -s localhost:4180/debug/cluster
```

El nodo que recibe el pedido le pregunta a cada nodo conectado por su estado (`:erpc.multicall`, 1,5 s de espera) y devuelve uno por nodo:

```json
{
  "observed_by": "levantar@10.244.1.2",
  "at": 1794858410918,
  "nodes": [
    {
      "node": "contingencia@10.244.4.2", "site": "contingencia", "reachable": true, "ready": true,
      "readiness": {"open": true}, "uptime_ms": 812345,
      "clock": {"now_ms": 1794858710918, "skew_ms": 300000, "os_ms": 1794858410918},
      "connected": ["levantar@10.244.1.2", "levantar@10.244.2.2", "levantar@10.244.3.2"],
      "memory_mb": 64, "processes": 512, "run_queue": 0, "alerts": 3,
      "capacity": {"per_s": 0, "utilization": null, "served": 0, "rejected": 0, "queue_ms": 0, "window_s": 10},
      "flights": [
        {"id": "AR1", "raft_state": "follower", "membership": "non_voter", "term": 2,
         "commit_index": 14, "last_applied": 14, "last_index": 14, "leader": "levantar@10.244.2.2"}
      ]
    }
  ]
}
```

- **`reachable: false`:** el nodo está conectado pero no contestó a tiempo.
- **`clock`:** `now_ms` es la hora del nodo con su desfase; `os_ms`, la de la máquina.
- **`connected`:** a quién ve ese nodo. En una partición, dos nodos se contradicen, y eso es parte de lo que se quiere ver.
- **`flights`:** un elemento por cada miembro de un grupo Raft que vive en ese nodo. El líder sale de lo que **ese** nodo sabe.
- **`readiness`:** el pestillo de `/ready` (`LevantarVuelo.Health`): `{"open": true}`, o `{"open": false, "reason": "repairs", "pending": 7, "waiting_ms": 9000}` mientras un pod que arranca espera que se reparen los vuelos (ver [tradeoffs.md](tradeoffs.md), sección 14). Es lo último que vio el chequeo de Kubernetes, sin volver a preguntar; `null` si nadie llamó a `/ready` (docker compose).
- **`capacity`:** la capacidad simulada del nodo (`LevantarVuelo.Capacidad`, apagada por defecto): pedidos/s que atiende, % ocupado en los últimos 10 s, y pedidos atendidos y rechazados en esa ventana. Se cambia con `POST /debug/capacity {"per_s": 40}`, en todos los nodos conectados a la vez (ver [tradeoffs.md](tradeoffs.md), sección 18).

Es barato (lee contadores y tablas locales de `ra`, sin llamar a los procesos de los grupos), así que se puede pedir cada segundo.

### `GET /debug/events`: lo que pasa, en vivo

```bash
curl -N localhost:4180/debug/events
```

Es un stream SSE con los eventos de **todos** los nodos, no solo del que atiende la conexión:

```
id: 576460752303423
event: command
data: {"node":"levantar@10.244.1.2","site":"principal","at":1794858410918,"seq":576460752303423,
       "data":{"flight":"AR1","op":"reserve","member":"levantar@10.244.1.2","leader":"levantar@10.244.2.2","result":"ok","ms":4}}
```

| Evento | Lo emite | `data` | Para ver |
|---|---|---|---|
| `http` | El nodo donde entró el pedido | `method`, `path`, `status`, `ms`, `flight` | Por dónde entra cada pedido y cuánto tarda |
| `command` | El nodo con el miembro que lo pasó a `ra` | `flight`, `op`, `member`, `leader`, `result`, `ms` | El viaje del pedido hasta el líder |
| `flight_created` | El nodo que creó el grupo | `flight`, `members` | Dónde quedan los miembros |
| `flight_deleted` | El nodo que recibió el `DELETE /flights/:id` | `flight`, `mode` (`orderly`: con líder, un comando del log; `forced`: sin mayoría, a la fuerza en cada nodo), `members` | Que un vuelo deja de existir, y cómo se borró |
| `raft_state` | Cada miembro, al cambiar de rol | `flight`, `state` (`leader`, `follower`, `candidate`, `pre_vote`...) | Elecciones |
| `membership` | El líder del grupo | `flight`, `action` (`add`/`remove`), `peer`, `membership`, `reason` (`repair`: reponer una copia; `rebalance`: moverla adonde dice el hash) | Reemplazo de miembros, rebalanceo, failback |
| `leader_transfer` | El líder viejo, al pasar el liderazgo | `flight`, `from`, `to`, `reason` (`rebalance`: al primero del hash; `shutdown`: el nodo se apaga) | El líder cambia sin una caída: rebalanceo y apagado ordenado |
| `node_up`, `node_down` | Cada nodo, sobre otro | `peer` | Particiones: quién dejó de ver a quién |
| `notify` | El nodo que manda avisos a usuarios | `event`, `flight`, `users` | Broadcast best-effort |
| `alert` | El nodo donde se creó o borró | `action`, `id` | El CRDT: cuándo llega a cada nodo (comparar `alerts` en `/debug/cluster`) |
| `clock` | El nodo cuyo reloj cambió | `skew_ms` | Relojes desfasados |
| `capacity` | El nodo cuya capacidad simulada cambió | `per_s`, `source` (`set`: la fijaron; `inherited`: la copió de un vecino al arrancar), `from` | El autoescalador del lab |
| `promote` | Contingencia | `flights` | Desastre |
| `readiness` | Un nodo que arranca, desde su `/ready` | `status` (`waiting`, con `reason` y `pending`; `ready`, con `waited_ms`; `timeout`: pasó el tope de 3 min, con `pending`) | El pestillo: un pod nuevo no se declara listo mientras algún vuelo espera una reparación |
| `dropped` | El propio stream | `node`, `count` | Que el cliente no dio abasto y se perdieron eventos |

Detalles que importan para el dashboard:

- **`at` es la hora del nodo que emitió el evento, con su desfase.** Ordenar eventos de nodos distintos por `at` no es confiable: con un reloj desfasado, un nodo puede "emitir en el pasado". `seq` solo crece dentro de cada nodo y ordena sus eventos aunque su reloj salte. Es la diferencia entre reloj físico y orden lógico, y se ve a simple vista.
- **Es best-effort.** Si un nodo se cae, sus últimos eventos se pueden perder. Si el cliente no da abasto (más de 10.000 eventos esperando), se descartan y llega un `dropped`. El estado real se lee de `/debug/cluster`.
- **Si nadie escucha, no cuesta nada:** emitir es leer una tabla local.
- **No se emiten** los pedidos a `/debug`, los chequeos de Kubernetes ni las conexiones SSE de los usuarios.

### `POST /debug/clock`: desfasar un reloj

```bash
curl -X POST localhost:4180/debug/clock -H "Content-Type: application/json" \
  -d '{"skew_ms": 300000, "node": "contingencia@10.244.4.2"}'
```

Sin `node`, desfasa el del nodo que recibe el pedido. Es lo mismo que `sh k8s/contingencia.sh reloj`, pero por HTTP, para que lo use el dashboard.

---

## Fase 2: el backend

Es un proyecto aparte, [`lab/`](../lab/README.md), que corre en tu PC en `127.0.0.1:4280`. Funciona contra kind o contra docker compose (`LAB_INFRA`); `docker-compose.yml` ahora trae también el contenedor de contingencia (`localhost:4002`).

Ofrece:
- **Estado:** `/api/state`, con el cluster y la topología.
- **Eventos:** `/api/events`, los del cluster más los del lab.
- **Carga:** `/api/load`.
- **Historial:** `/api/history`, las compras confirmadas e inciertas.
- **Fallas:** `/api/chaos`, cada una con su hipótesis.

### Lo que encontró probándolo

| Experimento | Resultado |
|---|---|
| Matar al líder con 40 req/s | Líder nuevo sin que baje la tasa. Un `502` y 5 timeouts por nginx, que siguió mandando a la IP muerta hasta resolver el DNS de nuevo (5 s). No pasa con un Service de Kubernetes. |
| Cortar el enlace y declarar el desastre | El cliente tenía 127 y 140 compras confirmadas; contingencia, 58 y 64. Las ventas posteriores al corte se perdieron: el RPO, medido. |
| Vender en contingencia y volver | Las ventas hechas durante el desastre llegaron a la región principal nueva. Contingencia volvió a `non_voter`. |
| **Bug, corregido:** crear vuelos con el enlace cortado | Daba 503: el alta le preguntaba a contingencia si el vuelo existía, y Erlang tarda ~1 minuto en dar por caído a un nodo que no contesta. Ahora el alta solo pregunta a los nodos principales, y el ruteo, si un nodo no contesta, sigue con los demás. |
| **Bug del lab, corregido:** cortar con un contenedor muerto | Docker 29 informa la IP de un contenedor parado como `invalid IP`. El lab valida las IPs y, si un corte falla a la mitad, lo deshace. |

---

## Fase 3: el dashboard

Lo sirve el mismo lab en `http://127.0.0.1:4280`. El diagrama es la pantalla: regiones, un nodo por pod con los vuelos que lidera, y una línea por vuelo desde los usuarios. Todo lo demás se abre con un clic:
- un vuelo muestra sus copias y el viaje de los pedidos;
- el detalle técnico muestra término, quórum, log y commit;
- cada término tiene su concepto, con la explicación y una pregunta de examen;
- hay 10 experimentos guiados.

Al pausar aparece una línea de tiempo con los últimos 10 minutos. Se puede probar sin cluster con una sesión grabada: `/?replay=demo`. El diseño completo está en la [spec](superpowers/specs/2026-11-17-dashboard-laboratorio-design.md), y lo que falta en la tabla "Avance" del [plan](superpowers/plans/2026-11-17-dashboard-laboratorio.md).

---

## Cómo se va a ver cada abstracción

Esta tabla fue la idea inicial y guió las fases 2 y 3. Cómo se ve cada cosa en el dashboard terminado está en el [glosario visual](../lab/priv/static/glosario.html) (`/glosario`). Cada abstracción del sistema tiene su forma de verse y su fuente de datos:

| Abstracción | Cómo se ve | De dónde sale |
|---|---|---|
| Sitio | Dos regiones: principal y contingencia | `site` |
| Máquina de Kubernetes | Una caja por worker | `kubectl` (fase 2) |
| Pod (= nodo de Erlang) | Un círculo dentro de su máquina, con su reloj | `/debug/cluster` |
| Conexiones entre nodos | Líneas; rojas si se cortan | `connected`, `node_down` |
| Vuelo (= grupo Raft) | Un punto por miembro, con una marca en el líder; la forma según `membership` | `flights` |
| Quórum | Semáforo por vuelo: votantes vivos contra mayoría | `flights` + `reachable` |
| Log de Raft | Barra por miembro: `last_applied` contra el `commit_index` del líder | `flights` |
| Término | Número que sube en cada elección; línea de tiempo | `term`, `raft_state` |
| Pedido | Partícula: entrada → miembro → líder | `http`, `command` |
| Distribución | Mapa de calor de miembros y líderes por nodo | `flights` |
| Alertas (CRDT) | Cantidad por nodo, convergiendo | `alerts`, `alert` |
| Contingencia | Atraso en entradas y edad de la copia según su reloj | `flights`, `clock`, `/flights/:id/location` |
| Estrés | Pedidos por segundo, latencia (p50, p99), errores por tipo | `http` (fase 2: generador de carga) |

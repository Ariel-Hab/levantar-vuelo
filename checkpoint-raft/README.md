# Checkpoint Raft — Consenso y sitio de contingencia

Este checkpoint parte de [checkpoint-kubernetes](../checkpoint-kubernetes/) y reemplaza la réplica hecha a mano (Horde, quórum y épocas) por **Raft**, con [`ra`](https://hex.pm/packages/ra), la librería de RabbitMQ. Cada vuelo es un grupo Raft: sus 3 miembros eligen al líder con sus votos, y una venta se confirma cuando la guardó la mayoría.

Además agrega un **sitio de contingencia**: un pod "en otro país" que recibe todos los cambios pero no vota, y que se promueve a mano si se pierde la región principal.

El porqué de cada decisión está en [docs/tradeoffs.md](docs/tradeoffs.md). El plan y lo que se verificó, en [docs/plan.md](docs/plan.md).

---

## Índice

1. [Qué cambió](#1-qué-cambió)
2. [Cómo correrlo](#2-cómo-correrlo)
3. [Arquitectura](#3-arquitectura)
4. [Estructura del código](#4-estructura-del-código)
5. [API HTTP](#5-api-http)
6. [Tests](#6-tests)
7. [Documentación](#7-documentación)

---

## 1. Qué cambió

| Problema | Antes (checkpoint-kubernetes) | Ahora |
|---|---|---|
| Quién atiende cada vuelo | Horde elige un nodo (registro AP) | El líder del grupo Raft, elegido por votos |
| Que el estado sobreviva a una caída | Quórum de copias (2 de 3) hecho a mano | El log de Raft, confirmado en la mayoría |
| Nunca dos primarios vendiendo | Épocas (fencing) | Términos de Raft: un voto por término |
| Lecturas | Desde la memoria del primario (podían estar viejas) | Consistentes: el líder confirma con la mayoría |
| Un nodo nuevo recibe los vuelos | Re-replicación | `Membership` lo suma al grupo; copia el log y recién después vota |
| Se reinicia un contenedor | Volvía vacío | Vuelve con su log (volumen `emptyDir`) |
| Se pierde la región entera | Se pierde todo | El sitio de contingencia tiene una copia y se promueve a mano |

Sigue igual: el dominio (`Flight`), las alertas (DeltaCrdt), los avisos por SSE con `:pg`, la API HTTP y la idempotencia de reservas y compras.

---

## 2. Cómo correrlo

### Con Kubernetes (kind): región principal + contingencia

```bash
sh k8s/up.sh                    # cluster de 5 máquinas: control, 3 principales, 1 de contingencia
curl localhost:4180/health      # región principal
curl localhost:4181/health      # sitio de contingencia
sh k8s/contingencia.sh estado   # pods de cada sitio y si el enlace está cortado
sh k8s/down.sh                  # borra el cluster
```

El cluster se llama `levantar-vuelo-raft` y usa los puertos 4180 y 4181, así puede convivir con el de `checkpoint-kubernetes`. Ojo con la memoria: necesita unos 2 GB libres en Docker.

Guía, experimentos (matar al líder, cortar el enlace con contingencia, desfasar relojes, declarar el desastre) y qué hacer si algo falla: **[docs/kubernetes.md](docs/kubernetes.md)**.

### Con Docker

```bash
docker compose up --build       # 3 nodos + contingencia (localhost:4002) + nginx (localhost:4000) + plano de control (4001)
```

### Laboratorio

Para mirar el cluster, cargarlo e inyectarle fallas (con kind o con docker compose): **[lab/README.md](lab/README.md)**.

### Sin Docker (un solo nodo)

```bash
mix deps.get
mix run --no-halt               # localhost:4000; el log de Raft queda en tmp/ra
```

Con un solo nodo y la config por defecto (factor 3) no se pueden crear vuelos: hacen falta 2 nodos para la mayoría. Para probar solo, `config :levantar_vuelo, :replication, factor: 1` (es lo que usan los tests).

### Consola dentro del cluster

```bash
kubectl exec -it deploy/levantar-vuelo -- sh -c 'iex --name consola@$POD_IP --cookie $RELEASE_COOKIE --hidden --remsh levantar@$POD_IP'
```

```elixir
LevantarVuelo.Flights.location("AR1")        # líder y miembros, con hasta dónde copió cada uno
LevantarVuelo.Flights.local_status("AR1")    # el miembro de este nodo: rol, término, atraso
LevantarVuelo.Flights.local_flight_ids()     # vuelos con un miembro en este nodo
:ra.members({:"vuelo:AR1", node()})          # la API de ra directo
LevantarVuelo.Clock.set_skew_ms(300_000)     # adelantar 5 minutos el reloj de este nodo
```

`--hidden` es obligatorio: sin eso, la consola cuenta como un nodo más y puede recibir miembros. Para salir, Ctrl+C dos veces; nunca `System.halt()` (apaga el nodo remoto).

---

## 3. Arquitectura

```
                     Región principal (3 máquinas)                      Contingencia (otro país)
              ┌───────────────────────────────────────────────┐       ┌───────────────────────┐
Cliente ─▶    │  levantar@A          levantar@B          levantar@C │       │  contingencia@D        │
:4180         │  ┌──────────┐       ┌──────────┐       ┌──────────┐│       │  ┌──────────┐          │
              │  │ AR1 ★    │──────▶│ AR1      │       │ AR1      ││──────▶│  │ AR1      │ no vota  │ ◀── :4181
              │  │ LA5      │       │ LA5 ★    │       │ LA5      ││       │  │ LA5      │          │
              │  └──────────┘       └──────────┘       └──────────┘│       │  └──────────┘          │
              │   ★ = líder de ese vuelo (lo eligen los 3 con sus votos)  │       │                        │
              │  AlertIndex (CRDT) ◀──▶ ... ◀──▶ :pg (avisos)       │◀─────▶│  AlertIndex, :pg       │
              └───────────────────────────────────────────────┘       └───────────────────────┘
```

Cada vuelo tiene 4 miembros: 3 que votan en la región principal y uno que solo copia en contingencia. Los líderes de los distintos vuelos quedan repartidos entre los nodos.

### Árbol de supervisión de cada nodo

```
LevantarVuelo.Supervisor  (one_for_one)
├── Cluster.Supervisor          libcluster: conecta los nodos (Docker/Kubernetes)
├── AlertIndex  (rest_for_one)  alertas
│   ├── DeltaCrdt                 el mapa de alertas, replicado
│   └── CrdtNeighbours            le dice al CRDT con qué nodos sincronizar
├── :pg (scope :avisos)         agenda de oyentes de avisos
├── Membership                  suma y saca miembros de los grupos Raft
└── Bandit + Router             HTTP en el puerto 4000

(aparte, bajo la aplicación :ra)
ra_system "default"             el log en disco (WAL) y un proceso por cada miembro
                                de cada grupo Raft que vive en este nodo
```

### Escribir: reservar o elegir asientos

```
Router (nodo X) ── Flights.reserve ──▶ algún nodo con un miembro de AR1 (erpc)
                                         │ ra:process_command
                                         ▼
                                       líder de AR1
                                         1. agrega el comando a su log
                                         2. lo manda a los otros miembros (y a contingencia)
                                         3. ¿lo guardó la mayoría de los que votan? → confirmado
                                         4. FlightMachine.apply/3 calcula el estado nuevo
                                            (en todos los miembros, en el mismo orden)
                                         5. responde; si el vuelo se cerró, avisa (efecto)
```

### Se cae el líder

```
Se cae el nodo del líder de AR1
  1. los otros 2 miembros dejan de recibir sus latidos
  2. uno se postula en un término nuevo y el otro le da su voto
     (solo se lo da si su log está al menos tan al día como el propio)
  3. con 2 de 3 votos es el nuevo líder: atiende pedidos
  4. Membership, en el líder nuevo, suma un miembro en otro nodo si hay
```

---

## 4. Estructura del código

```
lib/levantar_vuelo/
├── application.ex           árbol de supervisión y arranque del sistema de ra
├── flight.ex                dominio puro del vuelo (sin cambios)
├── flight_machine.ex        máquina de estados de un vuelo para ra (determinista; efectos en el líder)
├── flights.ex               API de los vuelos: crear, consultar, reservar, ubicar, borrar; ruteo al grupo
├── alert.ex, alert_index.ex alertas en un DeltaCrdt (sin cambios)
├── distribucion/
│   ├── replicas.ex          en qué 3 nodos principales van los miembros (rendezvous hashing)
│   ├── membership.ex        suma y saca miembros; relevanta los del disco al arrancar
│   ├── site.ex              región principal o contingencia, según el nombre del nodo
│   ├── contingencia.ex      declarar el desastre: promover contingencia
│   ├── clock.ex             la hora del nodo, con desfase configurable (experimentos)
│   └── crdt_neighbours.ex   vecinos del CRDT de alertas
└── http/                    router, params, sse, health (con el pestillo de /ready), notifier, safe_call
k8s/
├── kind.yaml                5 máquinas: control, 3 principales, 1 de contingencia
├── up.sh, down.sh           levantar y borrar todo
├── contingencia.sh          cortar el enlace, desfasar relojes, desastre, failback
└── app/                     manifiestos (6-contingencia.yaml es el sitio de contingencia)
```

---

## 5. API HTTP

Los endpoints de vuelos, reservas, alertas y avisos siguen igual ([checkpoint-1/README.md](../checkpoint-1/README.md#5-api-http--endpoints-y-ejemplos)). Lo que cambió:

### Ver el grupo Raft de un vuelo

```bash
curl localhost:4180/flights/AR1/location
```

```json
{
  "flight_id": "AR1",
  "leader": "levantar@10.244.1.2",
  "commit_index": 5,
  "members": [
    {"node": "contingencia@10.244.4.2", "site": "contingencia", "membership": "non_voter", "match_index": 5},
    {"node": "levantar@10.244.1.2", "site": "principal", "membership": "voter", "match_index": 5},
    {"node": "levantar@10.244.2.2", "site": "principal", "membership": "voter", "match_index": 5},
    {"node": "levantar@10.244.3.2", "site": "principal", "membership": "voter", "match_index": 5}
  ],
  "this_node": {"raft_state": "leader", "term": 1, "last_applied": 5, "version": 3, "age_ms": 4576, "...": "..."}
}
```

- `membership`:
  - `voter`: vota;
  - `promotable`: está copiando y va a votar;
  - `non_voter`: es contingencia, copia pero no vota.
- `commit_index - match_index`: cuántas entradas del log va atrasado cada miembro.
- `this_node`: el miembro del nodo que atendió el pedido. Pedido a `localhost:4181`, muestra el atraso de contingencia y la edad de su copia según su reloj (`age_ms`).

### Borrar un vuelo

```bash
curl -X DELETE localhost:4180/flights/AR1
# {"flight_id":"AR1","mode":"orderly"}
```

Borra el grupo Raft del vuelo en todos los nodos, con su log y sus ventas. `mode`: `orderly` si tenía líder (un comando del log que cada miembro aplica y se borra) o `forced` si no tenía mayoría (se borra cada miembro a la fuerza). Es una operación de administración: no avisa a nadie. El laboratorio la usa para no acumular vuelos de cargas anteriores, que gastan CPU aunque nadie les pida. Ver [docs/tradeoffs.md](docs/tradeoffs.md), sección 19.

### Listo para recibir tráfico (`/ready`)

`GET /ready` contesta 200 cuando el nodo se unió al cluster y, la primera vez, cuando ningún vuelo espera una reparación. Mientras tanto, 503 con el motivo (`"espera que se reparen 7 vuelos (les falta una copia)"`). Así una actualización de Kubernetes no borra el siguiente pod viejo mientras un vuelo repone una copia. Ver [docs/kubernetes.md](docs/kubernetes.md), 5.3.

### Laboratorio (`/debug`)

Para ver el cluster en vivo (y la base del dashboard del laboratorio). Andan si `LAB_ENABLED=true`, que es lo que traen `docker-compose.yml` y `k8s/app/`:

```bash
curl -s localhost:4180/debug/cluster    # el estado de cada nodo: reloj, conexiones y sus miembros Raft
curl -N localhost:4180/debug/events     # los eventos de todo el cluster, en vivo (SSE)
curl -X POST localhost:4180/debug/clock -H "Content-Type: application/json" -d '{"skew_ms": 300000}'
```

Detalle de cada campo y de cada evento: [docs/laboratorio.md](docs/laboratorio.md).

### Errores

| Código | Cuándo |
|---|---|
| 400 | Body inválido |
| 404 | El vuelo no existe |
| 409 | El vuelo ya existe, o no hay asientos |
| 410 | El vuelo está cerrado |
| 422 | Error de negocio |
| 503 | Falla transitoria. `timeout`: el grupo no tiene líder (sin quórum) o está lento, y **el cambio pudo haberse aplicado igual**. `no_quorum`: no hay nodos suficientes para crear el vuelo. Se puede reintentar: las operaciones son idempotentes |

---

## 6. Tests

```bash
mix test                    # todo, unos 2 minutos
mix test --exclude cluster  # sin los multi-nodo: unos segundos
mix test --only cluster     # solo los multi-nodo
```

| Archivo | Qué prueba |
|---|---|
| `flight_machine_test.exs` | La máquina de estados sola: alta, cambios, versión, hora del líder, avisos como efectos, timer de la oferta, fotos del log |
| `flights_test.exs` | La API en un nodo: reservas, asientos, cierre por oferta, recuperación del log si se cae el proceso, que buscar un vuelo inexistente no cree átomos, borrar un vuelo con sus datos |
| `membership_test.exs` | Qué miembro sumar o sacar en cada situación, incluidos los fantasmas y el failback; qué cuenta como reparación pendiente para el pestillo de `/ready` |
| `lab_test.exs` | Laboratorio: eventos (con la hora del nodo), estado del nodo, `/debug/cluster`, `/debug/clock`, apagado da 404 |
| `cluster_test.exs` | **Multi-nodo** con `:peer`: muere el líder, CP con un nodo, un nodo nuevo reemplaza a uno caído, contingencia copia y no vota, desastre y failback, el laboratorio ve todo el cluster desde un nodo, un pod que arranca ve las reparaciones pendientes, borrar un vuelo con y sin mayoría |
| `flight_test.exs`, `alert_test.exs`, `notifier_test.exs`, `params_test.exs`, `router_test.exs`, `replicas_test.exs`, `safe_call_test.exs` | Igual que antes |

Los tests de un solo nodo usan factor 1 (`config/config.exs`). Los multi-nodo usan la config real: factor 3.

---

## 7. Documentación

- **[docs/tradeoffs.md](docs/tradeoffs.md)**: decisiones, alternativas descartadas, tiempo y orden, y límites conocidos.
- **[docs/plan.md](docs/plan.md)**: por qué Raft, cómo se planificó y qué se verificó.
- **[docs/kubernetes.md](docs/kubernetes.md)**: guía de Kubernetes y experimentos, incluidos los de contingencia.
- **[docs/laboratorio.md](docs/laboratorio.md)**: el laboratorio para ver, estresar y romper el cluster; qué expone la app en `/debug` y qué encontró.
- **[lab/README.md](lab/README.md)**: el backend del laboratorio (carga, fallas, eventos).
- El diseño anterior (Horde, quórum y épocas) sigue documentado en [checkpoint-kubernetes](../checkpoint-kubernetes/docs/tradeoffs.md).

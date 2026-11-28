# Levantar Vuelo en Kubernetes

Esta guía levanta el cluster de 3 nodos en Kubernetes, en tu máquina, con [kind](https://kind.sigs.k8s.io/). Está pensada como primera aproximación a Kubernetes: explica cada pieza a medida que aparece y termina con experimentos para ver qué hace Kubernetes y qué hace nuestro sistema cuando algo se cae.

> **Estado:** probado el 4/11/2026 con kind v0.33.0 (Kubernetes 1.37) sobre Docker Desktop con WSL2. Funcionaron todos los experimentos de la sección 5; los tiempos que aparecen son los medidos. En el camino aparecieron dos problemas de este entorno, ya resueltos en los manifiestos: Docker con cgroup v1 y el límite de archivos abiertos de containerd (ver [Si algo falla](#7-si-algo-falla)).

## Índice

1. [Las piezas de Kubernetes que usamos](#1-las-piezas-de-kubernetes-que-usamos)
2. [De docker compose a Kubernetes](#2-de-docker-compose-a-kubernetes)
3. [Levantarlo](#3-levantarlo)
4. [Mirar qué hay](#4-mirar-qué-hay)
5. [Experimentos](#5-experimentos)
6. [Por qué así](#6-por-qué-así)
7. [Si algo falla](#7-si-algo-falla)
8. [Lo que no hicimos](#8-lo-que-no-hicimos)

---

## 1. Las piezas de Kubernetes que usamos

Kubernetes es un sistema que corre contenedores en varias máquinas. No le decís "arrancá este contenedor": le describís **cómo querés que esté todo** ("3 copias de esta imagen, accesibles en tal puerto") en archivos YAML, y Kubernetes se encarga de llegar a ese estado y mantenerlo. Si un contenedor se muere, crea otro; si se cae una máquina, mueve sus contenedores a otra.

| Pieza | Qué es | Dónde está |
|---|---|---|
| **Cluster** | El conjunto de máquinas que maneja Kubernetes | Lo crea `k8s/kind.yaml` |
| **Nodo** | Una máquina del cluster. El **nodo de control** corre Kubernetes en sí; los **workers** corren nuestros contenedores | Con kind, cada nodo es un contenedor de Docker |
| **Pod** | La unidad mínima: uno o más contenedores con una IP propia. Acá, un pod = un nodo de Erlang | Los crea el Deployment |
| **Deployment** | "Quiero N pods iguales, siempre". Los recrea si mueren y los reemplaza de a uno al actualizar | `k8s/app/4-deployment.yaml` |
| **Service** | Un nombre y una IP estables para un grupo de pods, que pueden ir y venir | `k8s/app/3-service-http.yaml` |
| **Service headless** | Un Service sin IP propia: solo un nombre DNS que devuelve las IPs de los pods | `k8s/app/2-service-nodos.yaml` |
| **Secret** | Datos sensibles (contraseñas) que los pods reciben como variables de entorno | `k8s/app/1-secret-cookie.yaml` |
| **Probes** | Chequeos que Kubernetes le hace a cada pod: si arrancó, si está vivo, si le puede mandar tráfico | En el Deployment |
| **PodDisruptionBudget** | Cuántos pods se pueden sacar a la vez en un mantenimiento | `k8s/app/5-pdb.yaml` |
| **Etiquetas** (*labels*) | Pares clave/valor en cada objeto. Así se encuentran las piezas: el Service manda tráfico a los pods con `app: levantar-vuelo` | En todos los manifiestos |
| **kubectl** | La línea de comandos para hablar con el cluster | Viene con Docker Desktop |
| **Contexto** | A qué cluster le habla `kubectl`. kind crea el contexto `kind-levantar-vuelo` | `kubectl config get-contexts` |
| **kind** | Arma un cluster de Kubernetes con contenedores de Docker como nodos | `winget install Kubernetes.kind` |

Cada manifiesto en `k8s/app/` tiene comentarios que explican cada campo. Conviene leerlos en orden (1 a 5) después de esta sección.

## 2. De docker compose a Kubernetes

Lo que hacía cada pieza de `docker-compose.yml`, y qué la reemplaza:

| docker compose | Kubernetes | Qué cambia |
|---|---|---|
| Servicio `app` con `replicas: 3` | Deployment con `replicas: 3` | Si un pod muere, Kubernetes crea otro solo. En compose quedaba muerto |
| DNS de Docker: `app` → IPs de las réplicas | Service headless `levantar-vuelo-nodos` | Mismo mecanismo: libcluster pregunta por un nombre y recibe IPs. Solo cambia el nombre (`CLUSTER_DNS_QUERY`) |
| nginx en el puerto 4000 | Service `levantar-vuelo` (NodePort), en `localhost:4080` | Además, solo manda tráfico a pods listos (`/ready`) |
| `RELEASE_COOKIE` en `environment` | Secret `levantar-vuelo-cookie` | La cookie no queda escrita en el Deployment |
| `hostname -i` en el entrypoint | Variable `POD_IP` (downward API) | El único cambio en nuestro código: `docker/entrypoint.sh` usa `POD_IP` si está |
| Plano de control (`control/`, puerto 4001) | `kubectl` | Matar, apagar y levantar nodos se hace con `kubectl` y `docker` (ver experimentos) |
| No había | Probes, PodDisruptionBudget, anti-afinidad | Cosas que compose no tiene: ver [Por qué así](#6-por-qué-así) |

La aplicación es la misma imagen que en docker compose: Horde, la réplica con quórum, las épocas y las alertas no saben que corren en Kubernetes.

## 3. Levantarlo

### Requisitos

- **Docker Desktop**, con unos **1,5 GB de memoria libres** para el cluster. Medido: el nodo de control usa ~710 MB y cada worker con su pod ~250-300 MB. Docker tiene el tope en tu `.wslconfig` (hoy 4 GB): si hay otros proyectos corriendo, frená algunos mientras probás (`docker ps` para ver cuáles, `docker stats --no-stream` para ver cuánto usa cada uno; `docker run --rm alpine:3.19 free -m` muestra cuánto queda disponible).
- **kubectl**: viene con Docker Desktop (`kubectl version --client`).
- **kind**: `winget install Kubernetes.kind`. Después abrí una terminal nueva para que lo encuentre (`kind version`).
- El puerto **4080** libre: es donde queda la API.

### Un solo comando

Desde la raíz del proyecto, en Git Bash:

```bash
sh k8s/up.sh
```

Hace 5 pasos y muestra cada uno. La primera vez tarda unos minutos (crear el cluster, construir la imagen, copiarla a los nodos):

1. `kind create cluster --config k8s/kind.yaml`: crea los 4 contenedores-nodo y deja `kubectl` apuntando al cluster nuevo.
2. `docker build -t levantar-vuelo:dev .`: la misma imagen que usa docker compose.
3. `kind load docker-image levantar-vuelo:dev`: copia la imagen a los nodos. Los nodos de kind no ven las imágenes de tu Docker; sin este paso, los pods quedan en `ErrImageNeverPull`.
4. `kubectl apply -f k8s/app/`: le pasa a Kubernetes los 5 manifiestos.
5. `kubectl rollout status deployment/levantar-vuelo`: espera a que estén los 3 pods.

Cuando termina:

```bash
curl localhost:4080/health   # → {"status":"ok"}
```

Si cambiás el código, volvé a correr `sh k8s/up.sh`: reconstruye la imagen y reemplaza los pods de a uno.

### Bajarlo

```bash
sh k8s/down.sh                # borra el cluster entero
kubectl delete -f k8s/app/    # o: saca solo la aplicación y deja el cluster
```

## 4. Mirar qué hay

```bash
kubectl get nodes                        # las 4 "máquinas": 1 de control y 3 workers
kubectl get pods -o wide                 # los pods, su IP y en qué nodo está cada uno
kubectl get services                     # los dos Services (y "kubernetes", que es del sistema)
kubectl get endpointslices               # qué IPs hay detrás de cada Service
kubectl describe pod <nombre-del-pod>    # todo sobre un pod; al final, los eventos
kubectl get events --sort-by=.lastTimestamp   # qué viene pasando en el cluster
kubectl logs <nombre-del-pod>            # los logs de un pod (agregá -f para seguirlos)
kubectl logs <nombre-del-pod> --previous # los logs de antes del último reinicio
```

En `kubectl get pods`, la columna `READY` dice `1/1` cuando el pod pasó el readinessProbe: o sea, cuando ya se unió al cluster de Erlang. Un pod recién creado pasa un rato por `0/1`.

Los nombres de los pods son como `levantar-vuelo-5d8f7c9b6-x2kqp`: nombre del Deployment, una marca de la versión de la plantilla y un sufijo al azar.

### Consola de Erlang dentro de un pod

Desde **PowerShell** (en Git Bash, `kubectl exec -it` puede fallar con "Unable to use a TTY"; ahí anteponé `winpty`):

```bash
kubectl exec -it deploy/levantar-vuelo -- sh -c 'iex --name consola@$POD_IP --cookie $RELEASE_COOKIE --hidden --remsh levantar@$POD_IP'
```

`deploy/levantar-vuelo` elige uno de los pods. Adentro valen los mismos comandos que en docker compose (README, "Consola dentro del cluster"), con las mismas advertencias: `--hidden` es obligatorio, y para salir Ctrl+C dos veces, nunca `System.halt()`.

### Dónde vive un vuelo

`GET /flights/:id/location` funciona igual, pero el campo `container` sale del DNS inverso de Docker y en Kubernetes viene en `null`. Para saber qué pod es, buscá la IP del campo `node` (`levantar@10.244.x.y`) en `kubectl get pods -o wide`.

## 5. Experimentos

Para todos, conviene tener una segunda terminal mirando los pods en vivo:

```bash
kubectl get pods -o wide -w
```

Primero, un vuelo con una compra (la fecha de fin de oferta tiene que ser futura):

```bash
curl -X POST localhost:4080/flights -H "Content-Type: application/json" -d '{
  "id": "AR1", "airline": "Aerolineas", "origin": "EZE", "destination": "MAD",
  "departs_at": "2027-01-20T22:00:00Z", "offer_ends_at": "2027-01-10T18:00:00Z",
  "capacity": {"window": 2, "aisle": 2, "middle": 2}}'
curl -X POST localhost:4080/flights/AR1/reservations -H "Content-Type: application/json" \
  -d '{"reservation_id": "r1", "user_id": "u1"}'
curl -X POST localhost:4080/flights/AR1/reservations/r1/seats -H "Content-Type: application/json" \
  -d '{"seats": ["window"]}'
curl localhost:4080/flights/AR1/location
```

### 5.1. Matar un pod

```bash
kubectl delete pod <el pod donde vive AR1>
```

**Qué mirar:** en la terminal con `-w`, el pod pasa a `Terminating` y aparece uno nuevo (`ContainerCreating` → `Running 0/1` → `Running 1/1`). Mientras tanto, `curl localhost:4080/flights/AR1` sigue mostrando la compra, y `/location` muestra otro nodo y la época + 1.

**Por qué:** pasan dos cosas independientes. Nuestro sistema levanta el vuelo en otro nodo de Erlang (Horde) y lo recupera de las réplicas. Kubernetes, por su lado, ve que hay 2 pods en vez de 3 y crea uno nuevo. Cuando el nuevo se une, la re-replicación le copia los vuelos que le tocan.

**Medido:** el pod nuevo estuvo listo en unos 20 s, y al rato `/location` ya lo mostraba entre las réplicas de AR1, sin que hubiera otra venta.

`kubectl delete pod` es un apagado ordenado: Kubernetes le manda SIGTERM y espera hasta 30 s (`terminationGracePeriodSeconds`). Para una caída de golpe: `kubectl delete pod <pod> --grace-period=0 --force`.

### 5.2. Escalar

```bash
kubectl scale deployment levantar-vuelo --replicas=4
kubectl scale deployment levantar-vuelo --replicas=3
```

**Qué mirar:** con 4, `/location` de un vuelo puede mostrar el nodo nuevo entre las réplicas sin que haya habido otra venta (re-replicación: le toca ser réplica a algunos vuelos). Con 3 de nuevo, Kubernetes elige un pod y lo borra.

**Medido:** con 4 pods, las réplicas de AR1 pasaron a ser el pod nuevo y otros dos, y el primario dejó de tener copia. Con 4 nodos, a cada vuelo le tocan 3 de los 4, y el primario no tiene por qué ser uno de ellos. Al volver a 3, Kubernetes borró justo uno de los que tenían copia, y AR1 siguió con su compra.

**Ojo:** el cuarto pod no tiene un worker para él solo, así que comparte máquina con otro (la anti-afinidad es "preferida", no obligatoria: ver [Por qué así](#6-por-qué-así)).

`kubectl scale` cambia el cluster pero no el archivo: el próximo `kubectl apply` vuelve a 3.

### 5.3. Actualizar sin cortar el servicio (rolling update)

```bash
kubectl rollout restart deployment/levantar-vuelo
kubectl rollout status deployment/levantar-vuelo
```

**Qué mirar:** en la terminal con `-w`, los pods se reemplazan de a uno. Aparece uno nuevo, pasa a `1/1`, unos 10 s después se borra uno viejo, y así. Nunca hay menos de 3 listos. Mientras tanto, los vuelos siguen contestando.

**Por qué:** es la estrategia del Deployment: `maxSurge: 1` (uno de más), `maxUnavailable: 0` (ninguno de menos) y `minReadySeconds: 10` (tiempo para que los vuelos se copien al pod nuevo antes de bajar el siguiente). Es lo mismo que hace `k8s/up.sh` cuando cambiás el código.

**Medido:** reemplazar los 3 pods tardó 45 s. Consultando AR1 una vez por segundo, los 47 pedidos dieron 200. Al final no quedaba ningún pod original y AR1 tenía la misma compra, con época nueva y copias en los 3 pods nuevos.

### 5.4. Vaciar una máquina para mantenimiento (drain)

```bash
kubectl drain levantar-vuelo-worker --ignore-daemonsets   # vacía el worker y lo marca como no usable
kubectl get pods -o wide                                  # su pod se fue a otro worker
kubectl uncordon levantar-vuelo-worker                    # vuelve a estar disponible
```

**Qué mirar:** el pod del worker se borra y se crea en otro. Si vaciás un segundo worker enseguida, `drain` se queda esperando ("Cannot evict pod as it would violate the pod's disruption budget") hasta que el reemplazo esté listo.

**Por qué:** el PodDisruptionBudget (`maxUnavailable: 1`) no deja sacar un segundo pod mientras falte uno. Sin él, vaciar 2 workers seguidos bajaría 2 de los 3 nodos de Erlang: los vuelos quedarían sin quórum (503).

**Ojo con dónde quedan:** al vaciar 2 workers, los 3 pods terminan en el tercero (la anti-afinidad es "preferida" y no había otro lugar). Si se cayera esa máquina, se caerían los 3 nodos de Erlang a la vez. `uncordon` no los reparte: Kubernetes no mueve pods que ya están corriendo.

Para repartirlos, borrá uno de los pods que comparten máquina (`kubectl delete pod <pod>`): su reemplazo va al worker vacío. `kubectl rollout restart` **no** alcanza: lo probamos y dejó dos pods en el mismo worker, porque cuando el scheduler ubicó los nuevos, los viejos todavía ocupaban los otros.

### 5.5. Se cae una máquina

```bash
docker stop levantar-vuelo-worker2     # "apagar" un worker (es un contenedor)
kubectl get nodes -w                   # en otra terminal: el nodo pasa a NotReady
```

**Qué mirar:** hay dos tiempos distintos. Medido apagando el worker donde vivía AR1:

| Momento | Desde el `docker stop` |
|---|---|
| AR1 vuelve a funcionar en otro nodo (época + 1) | **~4 s** |
| La máquina termina de apagarse | ~6 s |
| Kubernetes marca el nodo `NotReady` | ~55 s |
| Kubernetes crea el pod de reemplazo en otro worker | ~1 min 26 s |
| El reemplazo está listo | **~1 min 37 s** |

- **Los vuelos:** al apagarse la máquina, el pod recibe SIGTERM y se cierran sus conexiones. Erlang ve caerse ese nodo enseguida y Horde levanta sus vuelos en los otros dos.
- **Kubernetes:** marca el nodo `NotReady` recién cuando deja de tener noticias de él (~50 s), y después espera los 30 s de `tolerationSeconds` antes de crear el pod en otro worker. Sin esa línea del Deployment serían más de 5 minutos.

Mientras tanto hay 2 nodos de Erlang: alcanza para el quórum (2 de 3), así que las compras siguen andando.

```bash
docker start levantar-vuelo-worker2    # la máquina vuelve
```

Cuando vuelve, Kubernetes no le devuelve su pod: el reemplazo quedó compartiendo máquina con otro. Para repartirlos, ver el final de 5.4.

**Variante, máquina colgada:** `docker pause levantar-vuelo-worker2` congela el worker sin cerrar sus conexiones. Los pedidos a sus vuelos se quedan esperando (timeout) hasta que Erlang da el nodo por caído, lo que tarda hasta ~1 minuto (`net_ticktime`), y recién ahí Horde los mueve. Con `docker unpause`, el nodo congelado vuelve creyendo que todavía tiene sus vuelos: es una partición que se cura. Lo probamos: el vuelo terminó con época nueva, un solo dueño y la compra intacta (fencing). El nodo viejo además desaparece, porque Kubernetes ya había decidido reemplazar su pod.

### 5.6. Readiness: un pod que no está listo no recibe tráfico

Durante cualquiera de los experimentos de arriba, mirá un pod recién creado:

```bash
kubectl describe pod <pod-nuevo>      # en Events: "Readiness probe failed ... 503"
kubectl describe endpointslices -l kubernetes.io/service-name=levantar-vuelo
```

**Qué mirar:** mientras el pod está `0/1`, en los endpoints del Service HTTP su IP figura con `Ready: false` (lo vimos al escalar a 4), y `curl localhost:4080` nunca le llega. En el Service headless (`-l kubernetes.io/service-name=levantar-vuelo-nodos`) figura como listo, porque tiene `publishNotReadyAddresses: true`: si no, los otros nodos no lo encontrarían en el DNS y nunca se uniría.

## 6. Por qué así

| Decisión | Por qué | Alternativa descartada |
|---|---|---|
| **Deployment** | Los pods son intercambiables: no tienen disco, y el nombre del nodo de Erlang sale de la IP. Arrancan los 3 a la vez y se encuentran por DNS | **StatefulSet**: da nombres fijos (`levantar-vuelo-0`, `-1`...) y un disco por pod. Sería el camino para persistir las copias (ver "Se caen los 3 nodos" en los límites de [tradeoffs](tradeoffs.md#límites-conocidos)). Además arranca los pods de a uno, esperando que cada uno esté listo: el primero nunca se pondría listo, porque está solo |
| **Service headless para libcluster** | Es lo mismo que el DNS de Docker: no hubo que tocar `config/runtime.exs` | `Cluster.Strategy.Kubernetes`, que le pregunta a la API de Kubernetes: necesita permisos (RBAC) y es más para explicar |
| **`publishNotReadyAddresses: true`** | Un pod está listo cuando se unió al cluster, y para unirse lo tienen que encontrar en el DNS | Sin esto, ningún pod se pondría listo nunca |
| **NodePort + `extraPortMappings`** | Es lo más directo con kind: `localhost:4080` llega al Service | **Ingress**: hay que instalar un controlador (ingress-nginx) en el cluster. **LoadBalancer**: en kind necesita un componente extra |
| **Anti-afinidad "preferida"** | Cada pod en un worker distinto, para que una máquina caída se lleve una sola copia de cada vuelo | **"Obligatoria"**: durante un rolling update hay 4 pods y 3 workers; el cuarto no podría arrancar y la actualización se trabaría |
| **`maxUnavailable: 0`, `maxSurge: 1`, `minReadySeconds: 10`** | En una actualización nunca hay menos de 3 nodos, y cada nodo nuevo recibe sus copias antes de bajar el siguiente | Los valores por defecto (25 %) podrían bajar un nodo antes de que el nuevo esté listo |
| **PodDisruptionBudget `maxUnavailable: 1`** | Un mantenimiento nunca baja 2 nodos a la vez (quórum) | Sin PDB, un `drain` de 2 workers seguidos deja a los vuelos sin quórum |
| **`tolerationSeconds: 30`** | Volver a tener 3 pods en ~1,5 min cuando se cae una máquina, y no en 5 | Los 5 minutos por defecto están pensados para no reaccionar ante cortes cortos de red |
| **Probes**: startup y liveness en `/health`, readiness en `/ready` | Reiniciar un pod borra sus copias: liveness solo mira que la VM conteste. Ver [tradeoffs](tradeoffs.md), sección 12 | Liveness que mire el quórum: en una partición reiniciaría los nodos de la minoría |
| **`imagePullPolicy: Never` + `kind load`** | La imagen no está publicada en ningún registro; si falta, el error es claro (`ErrImageNeverPull`) | Un registro local de imágenes: más piezas para el TP |
| **Namespace `default`** | El cluster es solo para esto: menos `-n` en cada comando | Un namespace propio separa aplicaciones en un cluster compartido |
| **Cookie en un Secret del repo** | Simple para el TP | En un cluster real se crea aparte (`kubectl create secret`) y no se sube al repo |

## 7. Si algo falla

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| `kind: command not found` | La terminal se abrió antes de instalar kind | Abrir una terminal nueva |
| `kind create cluster` falla en "Starting control-plane" con `could not bootstrap the admin user ... context deadline exceeded` | El kubelet no arranca porque Docker usa cgroup v1 (Docker Desktop sobre WSL2 con kernel 5.15). Se ve con `docker info --format '{{.CgroupVersion}}'` | `k8s/kind.yaml` ya trae `failCgroupV1: false`, que lo deja arrancar igual. Lo de fondo es pasar WSL a cgroup v2: en `.wslconfig`, bajo `[wsl2]`, `kernelCommandLine = cgroup_no_v1=all`, y `wsl --shutdown` (reinicia Docker y todos sus contenedores) |
| `kind create cluster` falla por el puerto | Algo usa el 4080 | Cambiar `hostPort` en `k8s/kind.yaml` y recrear el cluster (`sh k8s/down.sh`, `sh k8s/up.sh`) |
| Pod en `ErrImageNeverPull` | La imagen no se copió a los nodos | `kind load docker-image levantar-vuelo:dev --name levantar-vuelo` |
| Pod en `Pending` | No hay lugar en los nodos (memoria) | `kubectl describe pod <pod>`, mirar Events. Liberar memoria en Docker |
| Pod en `CrashLoopBackOff` | El contenedor arranca y se muere | `kubectl logs <pod> --previous` |
| Pod en `OOMKilled` | Pasó el límite de 512 Mi | Subir `limits.memory` en el Deployment |
| Pod en `CrashLoopBackOff` sin nada en los logs, con `exitCode: 137` al segundo de arrancar | El kernel lo mató por memoria, aunque Kubernetes no lo marque `OOMKilled` (pasa con cgroup v1). Se ve con `docker exec levantar-vuelo-worker dmesg \| grep -i oom`. Nos pasó: la VM de Erlang reservaba ~500 MB porque el límite de archivos abiertos en el pod es ~1.000 millones | El Deployment ya trae `ERL_FLAGS="+Q 65536"` |
| Pods `Running` pero `0/1` por mucho tiempo | No se unen al cluster de Erlang | Ver abajo |
| `curl localhost:4080` no conecta | El cluster se creó con otro `kind.yaml`, o no hay pods listos | `docker ps` (el nodo de control tiene que mostrar `127.0.0.1:4080->30080`) y `kubectl get pods` |
| `kubectl exec -it` dice "Unable to use a TTY" | Git Bash | Usar PowerShell, o anteponer `winpty` |
| Una actualización se queda trabada: un pod nuevo `Running 0/1` y los viejos rotos | Los pods viejos no funcionan (por ejemplo, la versión anterior se caía al arrancar). El nuevo está solo y nunca se pone listo, porque `/ready` pide haberse unido al cluster; con `maxUnavailable: 0`, Kubernetes no saca ningún viejo hasta que el nuevo esté listo. Nos pasó al arreglar el problema de memoria | Borrar el Deployment y volver a aplicarlo, así arrancan los 3 nuevos juntos: `kubectl delete deployment levantar-vuelo` y `kubectl apply -f k8s/app/` |

**Pods que no se unen.** Revisá en este orden:

1. El DNS devuelve las IPs de los pods:
   ```bash
   kubectl run dns-test --rm -it --restart=Never --image=busybox:1.36 -- nslookup levantar-vuelo-nodos.default.svc.cluster.local
   ```
   Tiene que listar una IP por pod.
2. Los logs de un pod: `kubectl logs <pod>`. libcluster avisa cuando no puede conectarse.
3. La cookie es la misma en todos (viene del mismo Secret, así que debería): `kubectl exec <pod> -- printenv RELEASE_COOKIE`.

**Un solo pod nunca se pone listo.** Es lo esperado: `/ready` pide haberse unido al cluster al menos una vez, y solo no tiene con quién. Con `replicas: 1` el pod nunca recibe tráfico. Para correr un solo nodo, mejor `mix run` sin Docker (README).

## 8. Lo que no hicimos

- **Persistencia:** las copias siguen en memoria. Si se caen los 3 pods, se pierde todo (ver límites en [tradeoffs](tradeoffs.md#límites-conocidos)). Haría falta un StatefulSet con un volumen por pod.
- **Ingress:** la entrada es un NodePort. Con un Ingress habría rutas, TLS y un dominio.
- **Escalado automático (HPA):** Kubernetes podría agregar pods según la carga. Agregar o sacar nodos mueve copias (re-replicación), así que habría que pensar cuándo conviene.
- **Registro de imágenes:** la imagen se copia a mano con `kind load`. En un cluster real se publica en un registro (Docker Hub, GHCR) y los nodos la bajan.
- **Helm o Kustomize:** sirven para parametrizar los manifiestos (un valor por entorno). Con un solo entorno, YAML plano es más claro.
- **NetworkPolicies:** hoy cualquier pod del cluster puede hablarle a los nuestros, incluido el puerto de distribución de Erlang. La cookie es la única protección.

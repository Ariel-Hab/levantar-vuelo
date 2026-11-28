# Levantar Vuelo en Kubernetes — versión Raft

Esta guía levanta la versión Raft en Kubernetes, en tu máquina, con [kind](https://kind.sigs.k8s.io/): una región principal de 3 pods y un sitio de contingencia de 1 pod, cada uno en su máquina. Termina con experimentos para ver qué hace Raft y qué hace Kubernetes cuando algo se cae, se corta o se desfasa.

Las piezas de Kubernetes (pod, Deployment, Service, probes, PodDisruptionBudget...) están explicadas en la guía de [checkpoint-kubernetes](../../checkpoint-kubernetes/docs/kubernetes.md#1-las-piezas-de-kubernetes-que-usamos). Acá solo va lo que cambia.

> **Estado:** los manifiestos y scripts están revisados y la imagen se arma. La aplicación se probó en contenedores de Docker (3 principales y contingencia) con:
> - matar al líder;
> - reiniciar un contenedor;
> - cortar el enlace con `iptables`;
> - desastre, con la venta perdida durante el corte;
> - vuelta al sitio principal, con IPs reusadas.
>
> **Todavía no se levantó este cluster de kind de 5 máquinas**: hacen falta ~2 GB libres en Docker. Los experimentos dicen qué se espera ver; si algo no coincide, anotalo acá.

## Índice

1. [Qué cambia respecto de checkpoint-kubernetes](#1-qué-cambia-respecto-de-checkpoint-kubernetes)
2. [Levantarlo](#2-levantarlo)
3. [Mirar qué hay](#3-mirar-qué-hay)
4. [Un vuelo para los experimentos](#4-un-vuelo-para-los-experimentos)
5. [Experimentos con la región principal](#5-experimentos-con-la-región-principal)
6. [Experimentos con contingencia](#6-experimentos-con-contingencia)
7. [Por qué así](#7-por-qué-así)
8. [Si algo falla](#8-si-algo-falla)
9. [Lo que no hicimos](#9-lo-que-no-hicimos)

---

## 1. Qué cambia respecto de checkpoint-kubernetes

| Pieza | Antes | Ahora |
|---|---|---|
| Cluster de kind | `levantar-vuelo`: control + 3 workers | `levantar-vuelo-raft`: control + 3 workers con `sitio: principal` + 1 worker con `sitio: contingencia` |
| Puertos | `localhost:4080` | `localhost:4180` (principal) y `localhost:4181` (contingencia) |
| Imagen | `levantar-vuelo:dev` | `levantar-vuelo-raft:dev` |
| Deployment principal | 3 pods sin disco | 3 pods con `nodeSelector: sitio: principal` y un volumen `emptyDir` en `/data` para el log de Raft |
| Contingencia | No había | `k8s/app/6-contingencia.yaml`: Deployment de 1 pod (`contingencia@<IP>`) y su Service NodePort |
| Experimentos | `kubectl` y `docker` | Además, `k8s/contingencia.sh` |
| Autoescalado | No había | El autoescalador del lab, prendido al arrancar el laboratorio, con una capacidad simulada por nodo (5.6); o o el HPA por CPU (`k8s/autoscale.sh` con `k8s/extras/hpa.yaml`) |

Que el nombre y los puertos sean otros permite tener los dos clusters a la vez, aunque consumen bastante memoria. Si no usás el otro: `kind delete cluster --name levantar-vuelo`.

## 2. Levantarlo

### Requisitos

- **Docker Desktop** con unos **2 GB de memoria libres**. Es una estimación a partir de lo medido en checkpoint-kubernetes: el nodo de control usaba ~710 MB y cada worker con su pod ~250-300 MB. Para ver cuánto queda: `docker run --rm alpine:3.19 free -m`.
- **kubectl** (viene con Docker Desktop) y **kind** (`winget install Kubernetes.kind`).
- Los puertos **4180** y **4181** libres.

### Un solo comando

Desde la raíz de `checkpoint-raft`, en Git Bash:

```bash
sh k8s/up.sh
```

Crea el cluster si no existe, arma la imagen, la copia a las máquinas, aplica los manifiestos y espera a los dos Deployments. Si tu red necesita los `extra_hosts` para bajar dependencias:

```bash
BUILD_FLAGS="--add-host repo.hex.pm:151.101.193.91 --add-host builds.hex.pm:151.101.193.91" sh k8s/up.sh
```

```bash
curl localhost:4180/health     # región principal
curl localhost:4181/health     # contingencia
```

### Bajarlo

```bash
sh k8s/down.sh                 # borra el cluster entero
```

## 3. Mirar qué hay

```bash
kubectl get nodes -L sitio            # las 5 máquinas y en qué sitio está cada una
kubectl get pods -o wide -L app       # los pods: en qué máquina, con qué IP
sh k8s/contingencia.sh estado         # lo mismo, más si el enlace está cortado
```

**Todo junto y en vivo:** el laboratorio (`cd lab && mix run --no-halt`, ver [lab/README.md](../lab/README.md)) muestra los nodos, los grupos Raft y los eventos, genera carga e inyecta las mismas fallas de la sección 6.

**Consola de Erlang** en un pod (desde PowerShell; en Git Bash anteponé `winpty`):

```bash
kubectl exec -it deploy/levantar-vuelo -- sh -c 'iex --name consola@$POD_IP --cookie $RELEASE_COOKIE --hidden --remsh levantar@$POD_IP'
kubectl exec -it deploy/levantar-vuelo-contingencia -- sh -c 'iex --name consola@$POD_IP --cookie $RELEASE_COOKIE --hidden --remsh contingencia@$POD_IP'
```

**El grupo Raft de un vuelo:** `GET /flights/:id/location` (ver el README). El campo `container` sale vacío en Kubernetes: para saber qué pod es, buscá la IP del nodo (`levantar@10.244.x.y`) en `kubectl get pods -o wide`.

## 4. Un vuelo para los experimentos

```bash
curl -X POST localhost:4180/flights -H "Content-Type: application/json" -d '{
  "id": "AR1", "airline": "Aerolineas", "origin": "EZE", "destination": "MAD",
  "departs_at": "2027-01-20T22:00:00Z", "offer_ends_at": "2027-01-10T18:00:00Z",
  "capacity": {"window": 2, "aisle": 2, "middle": 2}}'
curl -X POST localhost:4180/flights/AR1/reservations -H "Content-Type: application/json" \
  -d '{"reservation_id": "r1", "user_id": "u1"}'
curl -X POST localhost:4180/flights/AR1/reservations/r1/seats -H "Content-Type: application/json" \
  -d '{"seats": ["window"]}'
curl localhost:4180/flights/AR1/location
```

En `/location` tienen que aparecer **4 miembros**: 3 `voter` y el de contingencia como `non_voter`, todos con el mismo `match_index` que el `commit_index`. El de contingencia lo suma `Membership` a los pocos segundos de crear el vuelo.

Para todos los experimentos conviene una segunda terminal con `kubectl get pods -o wide -w`.

## 5. Experimentos con la región principal

### 5.1. Matar el pod del líder

```bash
kubectl delete pod <pod del líder de AR1> --grace-period=0 --force
```

**Qué se espera:**
- Los otros dos miembros dejan de recibir latidos y uno pide votos en un término nuevo. En menos de un segundo hay otro líder (en contenedores de Docker medimos ~0,5 s).
- `curl localhost:4180/flights/AR1` sigue mostrando la compra.
- En `/location` aparece otro `leader`, y en `this_node` un `term` mayor.
- Mientras tanto Kubernetes crea un pod nuevo. **Tiene otra IP**, o sea otro nombre de nodo: para Raft es un nodo nuevo.
- `Membership`, en el líder, lo suma como `promotable`. Cuando copió el log pasa a `voter`, y recién ahí se saca al miembro del pod muerto.

**Por qué:** la elección es de Raft; los miembros nuevos los maneja `Membership` ([tradeoffs](tradeoffs.md), sección 7).

### 5.2. Reiniciar el contenedor (no el pod)

```bash
kubectl exec <pod> -- kill 1     # mata el proceso principal: Kubernetes reinicia el contenedor
```

**Qué se espera:** el pod sigue siendo el mismo (misma IP, mismo nombre de nodo) y la columna `RESTARTS` sube. Al arrancar, `Membership` vuelve a levantar sus miembros desde el volumen, con su log y su voto, y se ponen al día como seguidores.

**Por qué importa:** si el contenedor volviera sin su log, ese miembro se habría olvidado de lo que votó y confirmó (ver [tradeoffs](tradeoffs.md), sección 8).

### 5.3. Rolling update

```bash
kubectl rollout restart deployment/levantar-vuelo
```

**Qué se espera:**
- Los pods se reemplazan de a uno: `maxSurge: 1`, `maxUnavailable: 0` y `minReadySeconds: 10`. Kubernetes crea un pod nuevo; cuando está **listo** y pasaron los 10 s, borra un pod viejo y crea el nuevo siguiente, todo a la vez.
- El pod viejo, al apagarse, entrega sus liderazgos. Los líderes de sus vuelos reponen la copia que tenía: suman un miembro `promotable` en otro nodo (casi siempre el pod nuevo) y, cuando vota, sacan el del pod que se fue.
- **El pod nuevo no se declara listo hasta que no queden reparaciones** (el pestillo de `/ready`, `LevantarVuelo.Health`). Mientras tanto `/ready` contesta 503 con el motivo, y Kubernetes no sigue con el siguiente pod viejo:

  ```bash
  kubectl get pods -w        # el pod nuevo queda 0/1 un rato
  # El Service no le manda pedidos a un pod que no está listo: se le pregunta directo
  kubectl port-forward pod/<pod nuevo> 4999:4000 &
  curl -s localhost:4999/ready
  # {"status":"not_ready","reason":"espera que se reparen 7 vuelos (les falta una copia)"}
  kubectl logs <pod nuevo> | grep -i listo
  ```

  En el dashboard del lab, la tarjeta del pod dice "arrancando · espera que se reparen N vuelos".
- Al final, ningún pod original y todos los vuelos con 3 votantes.

**Por qué el pestillo.** Kubernetes no sabe nada de Raft: "listo" era "se unió al cluster". Con pocos vuelos, los 10 s de `minReadySeconds` alcanzaban para reponer las copias del pod anterior. Con 54 vuelos no: Kubernetes borró el siguiente pod viejo mientras algunos vuelos todavía tenían 2 de 3 copias, y uno (`LAB-78045-2`) perdió la otra y quedó con 1 de 3, sin mayoría. Ahora "listo", para un pod que arranca, es "se unió **y** ningún vuelo con líder espera una reparación": un votante en un nodo caído o que se está yendo, menos votantes de los que tocan, o un reemplazo que todavía copia. No cuentan el rebalanceo (con el grupo completo no hay riesgo) ni los vuelos sin líder (no hay nada que esperar).

**El pestillo se abre una sola vez.** Después, `/ready` vuelve a ser "unido": si más tarde se cae otro nodo, los pods que ya estaban listos siguen listos. Si no, una falla sacaría del Service a todos a la vez. Tiene un **tope de 3 min**: pasado ese tiempo se declara listo igual y lo deja en el log (`Listo para recibir tráfico SIN esperar más`). Por eso `up.sh` espera hasta 12 min el `rollout status`. No va en el `startupProbe`: si un arranque se pasara del límite, Kubernetes reiniciaría el contenedor.

**Para verificar:** consultá un vuelo una vez por segundo durante todo el proceso; no tendría que dar error. Y contá, antes y después, cuántos vuelos tienen líder (`GET /debug/cluster`): ninguno que tenía mayoría tendría que perderla.

### 5.4. Dos nodos caídos: CP

```bash
kubectl scale deployment/levantar-vuelo --replicas=1
```

**Qué se espera:** con un solo votante vivo no hay mayoría. Comprar y leer dan 503 (`timeout`), y las alertas siguen andando. Contingencia **no** ayuda: no vota.

Para volver: `kubectl scale deployment/levantar-vuelo --replicas=3`.

### 5.5. Se cae una máquina

```bash
docker stop levantar-vuelo-raft-worker2
```

**Qué se espera:**
- Si el líder de AR1 estaba ahí, los otros eligen otro en segundos.
- Kubernetes tarda ~1 min en marcar la máquina `NotReady` y 30 s más (`tolerationSeconds`) en crear el pod en otro lado. Como `nodeSelector` pide `sitio: principal`, el pod va a otra máquina principal, nunca a la de contingencia.

### 5.6. Autoescalado (opcional)

Por defecto hay 3 pods y la cantidad se cambia a mano. Hay dos formas de que cambie sola, las dos apagadas por defecto. No se pueden prender juntas: las dos querrían decidir cuántos pods hay.

- **El autoescalador del laboratorio, con una capacidad simulada** (el recomendado para estudiar). Cada nodo atiende hasta N pedidos/s que fijamos nosotros, sin gastar CPU, y el lab hace la cuenta del HPA con esa utilización.
- **El HPA de Kubernetes, con la CPU.** Es el de verdad, pero acá todos los pods comparten la CPU de la notebook: mide la máquina, no cada pod.

El porqué, en [tradeoffs](tradeoffs.md), sección 18.

#### Con el autoescalador del laboratorio

Con el lab corriendo ([lab/README.md](../lab/README.md)):

```bash
# 1. Capacidad de cada nodo: 40 pedidos/s (0 = sin límite, como viene)
curl -X POST "127.0.0.1:4280/api/chaos/capacity?wait=true" -H "Content-Type: application/json" -d '{"per_s": 40}'
#    (sin el lab, directo a la app: curl -X POST localhost:4180/debug/capacity -H "Content-Type: application/json" -d '{"per_s": 40}')
# 2. Carga, y el autoescalador (objetivo 60 %, de 3 a 5 pods)
curl -X POST 127.0.0.1:4280/api/load -H "Content-Type: application/json" -d '{"rate": 60, "flights": 24, "capacity": 5000}'
curl -X POST "127.0.0.1:4280/api/chaos/autoscaler_on?wait=true" -H "Content-Type: application/json" -d '{"target": 60, "max": 5}'
# 3. Más carga, con los mismos vuelos
curl -X PATCH 127.0.0.1:4280/api/load -H "Content-Type: application/json" -d '{"rate": 120}'
# Para mirar la cuenta: el panel de la región principal del dashboard, o
curl -s 127.0.0.1:4280/api/state     # campo autoscaler.last, y capacity en cada nodo
```

**Qué hace:**
- Cada pedido de un usuario (reservar, comprar, consultar) ocupa al nodo que atiende su vuelo, el de su líder, 1/40 s. Si tendría que esperar más de 0,5 s en la cola, contesta 503 `saturated`. La utilización de cada nodo es qué parte de los últimos 10 s estuvo ocupado.
- Cada 15 s el lab promedia la utilización de los nodos principales listos y cuenta `pods = ⌈pods × utilización / objetivo⌉`, sin cambios entre el 54 y el 66 % (tolerancia del 10 %), entre 3 y 5 pods.
- Frena como el HPA de abajo: sube de a un pod cada 30 s; baja de a uno por minuto, después de 2 minutos queriendo menos.
- Escala el Deployment con `kubectl scale`, igual que la falla `scale`. Un pod nuevo copia la capacidad de sus vecinos.

**Qué se espera:**
- A 60 pedidos/s los 3 nodos quedan cerca del 50 % y no cambia nada.
- A 120 pedidos/s llegan al ~100 %: algunos pedidos dan 503 `saturated` y pide 5 pods, de a uno. Cada pod nuevo arranca al 0 % y se ocupa recién cuando el rebalanceo le pasa vuelos ([tradeoffs](tradeoffs.md), sección 7). Con 5 pods la utilización baja hacia el 60 %.
- El reparto es por vuelo: con pocos vuelos el hash puede dejar un nodo con muchos y otro con ninguno. Ahí un nodo queda al 100 % con el promedio debajo del objetivo, y el autoescalador no hace nada (se vio en kind con 12 vuelos).
- Con un vuelo caliente (`"hot": 0.4` en la carga), su nodo sigue al 100 % aunque se sumen pods.

Para apagarlo: falla `autoscaler_off` (quedan los pods que haya), capacidad en 0, y bajar a 3 de a un pod. El experimento "¿El autoescalado ayuda?" del dashboard lo hace en orden con "Dejar todo como estaba".

#### Con el HPA (la CPU de verdad)

kind no trae metrics-server, el que mide la CPU de cada pod: el script lo instala.

```bash
sh k8s/autoscale.sh on        # metrics-server (si falta) y k8s/extras/hpa.yaml
kubectl get hpa -w            # en otra terminal: CPU medida/objetivo y pods, en vivo
sh k8s/autoscale.sh status    # por qué decidió lo que decidió, y la CPU de cada pod
sh k8s/autoscale.sh off       # borra el HPA; quedan los pods que haya
```

Desde el lab: las fallas `autoscale_on` y `autoscale_off`, o el panel de la región principal, que muestra la línea "Autoescalado: CPU 72 % (objetivo 60 %) · quiere 5 pods".

**Qué hace** (el porqué de cada número está en los comentarios de `k8s/extras/hpa.yaml`):
- Entre 3 y 6 pods. Con menos de 3, la caída de un pod dejaría vuelos sin mayoría.
- Objetivo: 60 % de la CPU que **pide** cada pod (`requests.cpu: 100m`), o sea 60 milicores en promedio. No es el 60 % de la máquina.
- Sube de a un pod cada 30 s.
- Baja de a un pod por minuto, y solo si la CPU estuvo baja 2 minutos. Cada pod que se va se lleva una copia de algunos vuelos, y así Membership la repone antes de que se vaya el siguiente. El PDB no frena estas bajas: bajar réplicas no es un desalojo.

**Para verlo escalar**, carga sostenida desde el lab, sin vuelo caliente:

```bash
curl -X POST 127.0.0.1:4280/api/load -H "Content-Type: application/json" \
  -d '{"rate": 200, "flights": 6, "capacity": 5000, "duration_s": 300}'
```

**Qué se espera:**
- En `kubectl get hpa -w`, `TARGETS` pasa de `<unknown>/60%` a la CPU medida (~1 min después de prenderlo). Con la carga supera el 60 % y `REPLICAS` sube de a uno.
- Los pods nuevos reciben pedidos: el cliente de carga del lab renueva sus conexiones (ver [lab/README.md](../lab/README.md), "Carga"). Qué copias y líderes reciben: ver [tradeoffs](tradeoffs.md), sección 7.
- Cuando termina la carga, 2 minutos sin cambios y después un pod menos por minuto hasta volver a 3. Ningún vuelo debería quedar sin mayoría.

Si con 200 pedidos/s no pasa del 60 %, subí `rate`. La VM de Erlang corre sin espera activa (`+sbwt none` en `ERL_FLAGS`): en reposo casi no usa CPU, así que lo que mide el HPA es trabajo. Igual, todos los pods comparten los núcleos de la notebook: con mucha carga se frena todo, el lab incluido.

**Mientras esté prendido, el HPA es el dueño de `spec.replicas`:**
- Un `kubectl scale` dura hasta su próxima vuelta (~15 s). Antes de 5.4, 6.4 y 6.6, apagalo. El lab no deja hacer `scale`, `disaster` ni `failback`: contesta "apagá el autoescalado primero". Lo mismo con el autoescalador del lab prendido.
- No vuelvas a correr `up.sh`: su `kubectl apply` pone `replicas: 3` de golpe.
- Con más de 3 pods, alguna máquina tiene 2. Si se cae esa, un vuelo puede perder 2 de sus 3 copias.

Al apagarlo, metrics-server queda instalado (`kubectl top` también lo usa). Para sacarlo, el comando está en `autoscale.sh off`.

## 6. Experimentos con contingencia

### 6.1. Mirar la copia de contingencia

```bash
curl -s localhost:4181/flights/AR1/location
```

`this_node` es el miembro de contingencia:
- `membership: non_voter`;
- `raft_state: follower`;
- `last_applied` igual al `commit_index` del líder;
- `age_ms`: cuánto hace que cambió el vuelo, según el reloj de contingencia.

### 6.2. Cortar el enlace entre países

```bash
sh k8s/contingencia.sh cortar
# vendé algo en la región principal
curl -X POST localhost:4180/flights/AR1/reservations -H "Content-Type: application/json" -d '{"reservation_id": "r2", "user_id": "u2"}'
curl -s localhost:4180/flights/AR1/location      # el match_index de contingencia quedó atrás
curl -s localhost:4181/flights/AR1/location      # this_node.last_applied no avanza
sh k8s/contingencia.sh unir
```

**Qué se espera:**
- La región principal sigue vendiendo como si nada: contingencia no vota, así que no frena las ventas.
- La diferencia entre el `commit_index` del líder y el `match_index` de contingencia son las ventas que **se perderían** si ahora hubiera un desastre (el RPO).
- Al unir, contingencia se pone al día sola.

**Detalles:**
- El corte se hace con `iptables` en la máquina de contingencia. `docker pause` **no** sirve para esto: el kernel sigue guardando los paquetes del contenedor congelado y se los entrega al descongelarlo. Lo vimos probando.
- Erlang tarda hasta ~1 minuto en dar por caídos a los del otro lado (`net_ticktime`). Pasado ese tiempo, un `GET /flights/AR1` a contingencia da 503: no tiene a quién preguntarle por una lectura consistente.

### 6.3. Relojes desfasados

```bash
sh k8s/contingencia.sh reloj -300000        # contingencia atrasa 5 minutos
curl -s localhost:4181/flights/AR1/location   # this_node.age_ms negativo: una copia "del futuro"
sh k8s/contingencia.sh reloj 0
```

**Qué se espera:** `age_ms` es la hora de contingencia menos la hora del líder guardada en el log. Con el reloj atrasado da negativo, algo imposible. Medir atraso en segundos entre dos máquinas depende de que sus relojes coincidan. El atraso en entradas del log (`commit_index - last_applied`) no depende de ningún reloj.

**Variante, el fin de la oferta:**
1. Creá un vuelo cuya oferta termine en 3 minutos.
2. Adelantá 5 minutos el reloj de contingencia (`reloj 300000`).
3. Declará el desastre (6.4).

Cuando contingencia queda de líder, calcula el fin de la oferta con su reloj: para ella ya pasó, y cierra el vuelo enseguida. El cierre en sí es un comando del log, así que todos los miembros cierran en el mismo punto.

### 6.4. Declarar el desastre

```bash
sh k8s/contingencia.sh desastre
curl localhost:4181/flights/AR1                 # el vuelo, con lo que tenía contingencia
curl -X POST localhost:4181/flights/AR1/reservations -H "Content-Type: application/json" -d '{"reservation_id": "r3", "user_id": "u3"}'
```

**Qué hace el script:**
1. Apaga la región principal (`kubectl scale ... --replicas=0`) y espera a que se borren los pods. Con ellos se borran sus logs: es la región perdida.
2. Promueve contingencia (`Contingencia.promote/0`). Cada miembro de contingencia queda como **único votante** de su grupo, se elige líder solo y sigue vendiendo.

**Qué se espera:**
- Antes de promover, contingencia sola no puede vender: da 503, porque no vota.
- Después de promover, vende.
- Si antes cortaste el enlace (6.2) y vendiste, esas ventas no están: es el RPO.

**Cuidado con los `timeout`:** un pedido que dio `timeout` antes de promover puede aplicarse igual cuando contingencia queda de líder, porque quedó esperando un líder. Lo vimos probando. Por eso las operaciones son idempotentes.

### 6.5. Cerebro partido (para ver por qué el script apaga primero)

```bash
sh k8s/contingencia.sh cortar
sh k8s/contingencia.sh promover     # SIN apagar la región principal
# vendé el último asiento del mismo vuelo en los dos lados
curl -X POST localhost:4180/... ; curl -X POST localhost:4181/...
```

**Qué se espera:** los dos lados confirman la venta. La región principal tiene mayoría entre sus 3; contingencia es la única votante de su versión del grupo. Son dos grupos que ya no se hablan. Es exactamente lo que el script evita apagando primero, y lo que en la vida real se evita apagando a la fuerza el sitio viejo (STONITH).

Para limpiar: `sh k8s/contingencia.sh unir`. Lo más simple es borrar el pod de contingencia (`kubectl delete pod -l app=levantar-vuelo-contingencia`); el nuevo entra como `non_voter` y copia de la región principal.

### 6.6. Volver al sitio principal (failback)

Después de 6.4:

```bash
sh k8s/contingencia.sh volver
curl -s localhost:4180/flights/AR1/location
```

**Qué se espera:**
1. Los 3 pods nuevos entran vacíos y con IPs nuevas.
2. `Membership`, en contingencia (que es líder), los suma de a uno como `promotable` y les copia el log.
3. Cuando los 3 votan, saca a contingencia; el líder pasa a ser uno de la región principal.
4. En la vuelta siguiente, contingencia vuelve a entrar como `non_voter`.

Las ventas hechas durante el desastre quedan. Hay un test multi-nodo que lo cubre.

**Ojo con las IPs:** si Kubernetes le da a un pod nuevo la IP de uno viejo, el nodo nuevo tiene el mismo nombre que un miembro anterior. `Membership` lo detecta como "fantasma" (anotado pero sin proceso), lo saca y lo vuelve a sumar. Lo vimos en contenedores de Docker, que reusan IPs enseguida.

## 7. Por qué así

| Decisión | Por qué | Alternativa descartada |
|---|---|---|
| **Una máquina aparte para contingencia** (`nodeSelector`) | Que cortarle la red a esa máquina sea cortar el enlace entre países, sin tocar la región principal | Ponerlo en una máquina principal: un corte se llevaría también a un votante |
| **`emptyDir` para el log de Raft** | Sobrevive al reinicio del contenedor (un votante no se olvida de lo que votó) y se borra con el pod (un pod nuevo es un miembro nuevo) | **StatefulSet con disco persistente**: arranca los pods de a uno esperando que estén listos, y nuestro `/ready` pide haberse unido al cluster. Además, contingencia ya cubre la pérdida de la región |
| **`/ready` espera las reparaciones, una vez** (5.3) | Que una actualización no borre el siguiente pod viejo mientras un vuelo repone una copia. Se abre una sola vez, con un tope de 3 min | **En el `startupProbe`**: si se pasa del límite, Kubernetes reinicia el contenedor. **Mirar las reparaciones siempre**: una falla dejaría a todos los pods no-listos a la vez. **Subir `minReadySeconds`**: un número fijo no alcanza con muchos vuelos y sobra con pocos |
| **Seguir con Deployment** | Los pods son intercambiables: `Membership` maneja que cambien de nombre | StatefulSet, ver arriba |
| **Promoción manual** | Desde contingencia no se distingue "se cayó la región" de "se cortó el enlace" | Automática: necesitaría un tercer sitio que desempate |
| **Contingencia busca a la región principal por DNS**, no al revés | Alcanza con que se conecte un lado; Erlang conecta al resto | Un Service headless para contingencia: no hace falta |
| **El corte con `iptables` en la máquina** | En kind, los pods de distintas máquinas se hablan con sus propias IPs, y todo pasa por la cadena FORWARD de la máquina | `docker network disconnect`: aísla la máquina también del nodo de control y de los clientes. `docker pause`: no corta, congela |
| **Puertos 4180 y 4181** | Poder tener el cluster de checkpoint-kubernetes al mismo tiempo | Reusar el 4080 |

El resto (probes, PDB, anti-afinidad, tolerations) sigue igual: ver [checkpoint-kubernetes/docs/kubernetes.md](../../checkpoint-kubernetes/docs/kubernetes.md#6-por-qué-así).

## 8. Si algo falla

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| `kind create cluster` falla por el puerto | Algo usa el 4180 o el 4181 | Cambiar `hostPort` en `k8s/kind.yaml` |
| Faltan máquinas o no tienen la etiqueta `sitio` | El cluster se creó con otro `kind.yaml` | `sh k8s/down.sh` y `sh k8s/up.sh` |
| Pod de contingencia en `Pending` | No hay máquina con `sitio: contingencia` | `kubectl get nodes -L sitio` |
| Pods en `Pending` por memoria | Docker no tiene lugar | `docker stats --no-stream`; frenar otros proyectos |
| En `/location` falta el miembro de contingencia | `Membership` lo suma a los pocos segundos de crear el vuelo, si contingencia está conectada | `sh k8s/contingencia.sh estado` (¿enlace cortado?) y los logs del pod |
| Un miembro queda en `promotable` para siempre | No logra copiar el log | Logs del líder: `kubectl logs <pod> \| grep -i miembro` |
| Un pod nuevo queda `0/1` en una actualización | Espera que se reparen los vuelos (5.3): `/ready` dice cuántos | Esperar. Si pasan 3 min se declara listo solo y lo deja en su log (`SIN esperar más`): mirar qué vuelo no se repara (los logs del líder) |
| Se acumulan vuelos viejos y los pods gastan CPU sin carga | Cada vuelo es un grupo Raft con sus latidos | Borrarlos: `curl -X DELETE localhost:4180/flights/<id>`, o desde el lab (falla "Borrar los vuelos de cargas anteriores") |
| `contingencia.sh` falla en `rpc` | No encuentra el pod o la cookie | `kubectl get pods -L app`, `kubectl get secret levantar-vuelo-cookie` |
| `curl localhost:4181/flights/...` da 503 con el enlace cortado | Esperado: contingencia no puede hacer una lectura consistente sola | `this_node` en `/location` sí contesta |

Los problemas de este entorno (cgroup v1, archivos abiertos de containerd) ya están resueltos en los manifiestos: ver [checkpoint-kubernetes/docs/kubernetes.md](../../checkpoint-kubernetes/docs/kubernetes.md#7-si-algo-falla).

## 9. Lo que no hicimos

- **Latencia entre países:** el kernel de Docker Desktop no tiene `netem`, que es lo que usan `tc`, Chaos Mesh y Pumba para demorar paquetes. Hace falta una VM con Linux.
- **Promoción automática con un tercer sitio** que desempate.
- **Más de un pod de contingencia:** funciona (cada uno es un `non_voter` más), pero no lo probamos.
- **Ingress, registro de imágenes, Helm, NetworkPolicies:** igual que en checkpoint-kubernetes. El HPA está, pero apagado por defecto (5.6).

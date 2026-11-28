# Decisiones de diseño y tradeoffs — Checkpoint 2

Igual que en el checkpoint 1, este documento registra qué decidimos, por qué y qué descartamos. En este checkpoint el sistema pasa de un nodo a un cluster de 3: casi todas las decisiones son sobre qué pasa cuando hay varios nodos y alguno se cae.

Al final hay una sección de **límites conocidos**: cosas que el sistema no resuelve y que aceptamos a conciencia.

---

## 1. Encontrar los nodos: libcluster con el DNS de Docker

**Decisión: `Cluster.Strategy.DNSPoll`.**

**Por qué:**
Con `docker compose up --scale app=3`, el DNS interno de Docker responde al nombre `app` con la IP de cada réplica. libcluster le pregunta cada 2 segundos y se conecta a las IPs nuevas. No hay que escribir la lista de nodos en ningún lado, y escalar a 4 funciona solo.

La única condición es que cada nodo se llame `levantar@<su IP>`, porque así arma los nombres libcluster. Lo resuelve `docker/entrypoint.sh`, que lee la IP del contenedor al arrancar.

**Alternativa descartada: lista fija de nodos (`Epmd`).**
Hay que conocer los nombres de antemano y no sirve si las IPs cambian o se agregan réplicas.

---

## 2. Horde para registrar y supervisar los vuelos

**Decisión: `Horde.Registry` y `Horde.DynamicSupervisor` en lugar de `Registry` y `DynamicSupervisor`.**

**Por qué:**
Cualquier nodo tiene que poder encontrar cualquier vuelo (`Horde.Registry`), y si se cae un nodo sus vuelos tienen que volver a arrancar en otro (`Horde.DynamicSupervisor`). El cambio en el código fue chico: la línea del `via` y el `start_child`.

**Lo que hay que saber de Horde: es AP.**
Su estado (qué vuelo vive en qué proceso) es un CRDT que se sincroniza entre nodos cada cierto tiempo (lo bajamos de 300 a 100 ms). Eso tiene dos consecuencias:

- Durante un instante, otro nodo no encuentra un vuelo recién creado. `FlightServer` reintenta 3 veces cada 100 ms antes de responder 404.
- Si un nodo se cae antes de contarle a los demás que arrancó un vuelo, nadie lo reinicia (ver límites).

Además, Horde reinicia el vuelo **vacío**: arranca un proceso nuevo con los datos de creación, sin las reservas. Por eso hace falta la réplica (punto 3).

**Opciones que elegimos:**
- `UniformDistribution`, y no `UniformQuorumDistribution` (ver abajo).
- `process_redistribution: :passive` (el valor por defecto): con `:active`, cuando entra un nodo Horde mueve vuelos hacia él, matándolos y arrancándolos de nuevo. Sería un failover innecesario.

### Sin el quórum de Horde

**Problema:** empezamos con `UniformQuorumDistribution`, que apaga todos los procesos de un nodo cuando cree que quedó en minoría, y después no los vuelve a levantar. Al caerse 2 de 3 nodos, el que queda puede creerlo un instante: si ve a un caído como muerto antes de sacarlo de la lista de miembros, le quedan 2 miembros con 1 vivo y, según cómo se ordenen los nombres de los nodos, no llega a la mayoría. Sus vuelos desaparecían: 404 para siempre, aunque tuvieran copias. Lo encontramos leyendo el código de Horde 0.9.1 (`handle_quorum_change` en `dynamic_supervisor_impl.ex`).

**Decisión: `UniformDistribution`**, que reparte igual pero no mira el quórum.

**Por qué alcanza:** lo que impide la doble venta en una partición no es el quórum de Horde sino el de réplicas y las épocas (puntos 3 y 4). Un vuelo del lado de la minoría no junta quórum de réplicas y contesta 503.

**Costo:**
- En una partición, la minoría también levanta los vuelos del otro lado. No consiguen quórum: contestan 503 y reintentan hasta que se cura. Al curarse, `Horde.Registry` ve dos procesos con el mismo nombre y mata uno.
- El primario viejo que quedó en la minoría no se apaga: sigue contestando lecturas, que pueden estar viejas (ver límites, "Lecturas sin quórum"). Sus escrituras dan 503.

### Reinicios: `:transient` y `:ignore`

**Problema:** `FlightServer` usaba el reinicio por defecto, `:permanent`, y Horde reiniciaba al vuelo aunque terminara con `{:shutdown, _}`. Un primario viejo que se retiraba por fencing (punto 4) volvía a arrancar. Y si al reiniciarse el nombre del vuelo ya lo tenía otro proceso, el arranque fallaba con `{:error, {:already_started, pid}}`: Horde lo reintentaba y, después de 3 reinicios en 5 s, apagaba el supervisor de procesos del nodo, con todos sus vuelos adentro.

**Decisión:**
- `restart: :transient`: se reinicia si se cae por un error, no si se retira con `{:shutdown, _}`.
- Si el nombre ya está tomado, `start_link` devuelve `:ignore` en vez del error: Horde lo da por terminado. `POST /flights` lo contesta con 409.

### Cuando el registro pierde el nombre de un vuelo

**Problema:** en los tests de cluster vimos que, cuando entra un nodo, `Horde.Registry` a veces borra el nombre de un vuelo vivo en todos los nodos (unos 450 ms después). El proceso sigue andando y con sus copias al día, pero nadie lo encuentra: 404 para siempre. No encontramos la causa dentro de Horde.

**Decisión:** un rato después de cada cambio de nodos (1 a 1,5 s), cada vuelo se fija si sigue en el registro. Si no está, se vuelve a registrar. Si el nombre lo tiene otro proceso, se retira: nadie le puede mandar pedidos, y el otro es el que encuentran todos.

**Costo:** una búsqueda en una tabla local por vuelo en cada cambio de nodos. Entre que se pierde el nombre y el chequeo, el vuelo da 404 (alrededor de 1 s).

---

## 3. Réplica con quórum: los asientos son CP

**Decisión: cada cambio de un vuelo se copia en 3 nodos y se confirma cuando lo guardaron 2 (W = 2). Para recuperar un vuelo se leen 2 copias (R = 2).**

**Por qué:**
Como R + W > N (2 + 2 > 3), la escritura confirmada y la lectura de recuperación siempre comparten al menos un nodo, y ese nodo tiene la última versión. Toda compra confirmada sobrevive a la caída de cualquier nodo.

**Costo:**
- Cada escritura suma una ida y vuelta de red. Las lecturas no, porque salen de la memoria del primario.
- Cada vuelo ocupa memoria en 3 nodos.
- Si se caen 2 de 3 nodos no se puede escribir (503). Es justamente la elección CP: preferimos rechazar a confirmar algo que se puede perder.

**Detalle de implementación:** `GenServer.multi_call` espera a los 3 nodos (o hasta 1 s), no al segundo que contesta. Es más simple, pero un nodo lento demora todas las escrituras hasta ese segundo.

**Alternativas descartadas:**
- Base de datos externa: resolvería la persistencia, pero saca del TP justamente el problema de distribución.
- Sin réplica: un vuelo vuelve vacío cada vez que se cae su nodo.

---

## 4. Épocas (fencing): un solo primario por vuelo

**Problema:**
Puede haber dos procesos del mismo vuelo a la vez. Por ejemplo, el viejo quedó trabado por una pausa larga, o una partición de red se curó y Horde ve los dos. Si los dos escriben, cada uno puede juntar quórum con réplicas distintas: doble venta.

**Decisión: cada copia lleva un sello `{época, versión}`, y la época es `{n, pid}`.**
- `n` sube cada vez que un proceso nuevo toma el vuelo. El pid hace que dos procesos nunca tengan la misma época.
- Al recuperarse, el proceso **reclama** el vuelo (`ReplicaStore.claim/4`, la fase prepare/promise de Paxos). En un solo paso, cada nodo promete rechazar las otras épocas y devuelve su copia. Un nodo no promete dos veces el mismo `n` (un voto por término, como en Raft): si ya prometió uno igual o mayor, el proceso reintenta con `n + 1`.
- Después escribe la copia recuperada con la época nueva en sus réplicas (la fase 2 de Paxos). Así las réplicas atrasadas o vacías quedan al día sin esperar a una venta.
- Cada `ReplicaStore` acepta escrituras de la época prometida o de una con `n` mayor. Rechaza las demás (`:stale_epoch`).
- El primario viejo, al recibir ese rechazo, se detiene con `{:shutdown, :stale_epoch}`. Con ese motivo, Horde no lo reinicia.

**Por qué el reclamo es atómico y la época lleva el pid.** La primera versión leía las réplicas, calculaba `época + 1` y después escribía el reclamo. Eso dejaba dos huecos:
- Dos procesos que se recuperaban a la vez leían la misma época, los dos reclamaban `época + 1` y ninguno era rechazado. Los dos vendían el mismo asiento (`test/levantar_vuelo/epoch_race_test.exs`).
- Si el primario viejo escribía entre la lectura y el reclamo del nuevo, el nuevo pisaba esa venta ya confirmada.

**Costo:** al arrancar un vuelo nuevo, un reclamo y una escritura. En un failover son dos reclamos, porque el primero siempre choca con la época del primario muerto. No se suma nada en cada escritura.

---

## 5. Dónde van las copias: rendezvous hashing

**Decisión: factor 3, elegido por hash.** Cada nodo recibe el puntaje `hash({vuelo, nodo})` y las copias van a los 3 de mayor puntaje (`Replicas.nodes_for/1`).

**Por qué:**
- Con 3 nodos son los 3. Con 4 o más, cada vuelo usa 3 y la carga se reparte.
- Todos los nodos calculan lo mismo sin hablar entre ellos.
- Cuando entra o sale un nodo, solo cambian de lugar las copias de los vuelos afectados.

**Alternativas descartadas:**
- "En todos los otros nodos": más simple con 3 fijos, pero al escalar el quórum dejaría de ser 2 de 3.
- `libring`, el hash ring que trae Horde: su `key_to_nodes/3` no da la vuelta al final del anillo. Con 3 nodos, 61 de cada 10.000 vuelos recibían 1 o 2 nodos en vez de 3, y con quórum 2 algunos no se podrían escribir nunca. Hay un test que cubre esto.

### Cuando cambian los nodos: re-replicación

**Problema:** un nodo que vuelve de una caída vuelve con el `ReplicaStore` vacío, y uno nuevo (de 3 a 4) puede pasar a ser réplica de un vuelo sin tener su copia. Si las copias solo se escriben con cada venta, mientras tanto el vuelo tiene una copia menos, y si en ese lapso se cae otro nodo se puede perder lo último. Sumar y sacar nodos (Kubernetes, autoscaling) lo vuelve frecuente.

**Decisión: el primario de cada vuelo se re-replica cuando cambia el cluster.**
- Cada `FlightServer` escucha `:net_kernel.monitor_nodes`. Si se cae un nodo, deja de contarlo como réplica al día: aunque vuelva, vuelve vacío.
- Al entrar o salir un nodo recalcula sus réplicas. Si a alguna le falta la copia, se la manda sin esperar a una venta. Después la borra de los nodos que dejaron de ser réplicas (`ReplicaStore.drop/3`), que conservan la promesa de época para que el fencing siga funcionando ahí.
- Cada vuelo espera un tiempo al azar de hasta 500 ms antes de re-replicarse, para que no escriban todos a la vez.
- Al recuperarse, el vuelo reclama en **todos** los nodos vivos, no solo en sus réplicas: si cambió el cluster, la última copia confirmada puede estar en un nodo que ya no es réplica. El quórum se sigue contando entre las réplicas.

En sistemas reales esto se llama *anti-entropía*. Hay un test multi-nodo que lo cubre: se cae un nodo, entra otro, y el nuevo recibe la copia sin que haya otra venta.

---

## 6. La recuperación no bloquea a Horde, y sin quórum el vuelo no se cae

**Decisión:** `init` devuelve enseguida y la recuperación corre en `handle_continue`. Si no hay quórum, el vuelo contesta 503 a todo y reintenta.

**Por qué:**
- `init` bloquea al supervisor que está arrancando el proceso, y recuperar implica hablar con otros nodos.
- Si la recuperación fallara tirando el proceso, Horde lo reiniciaría en loop hasta agotar sus reinicios.

Los reintentos esperan cada vez más (1 s, 2 s, 4 s… hasta 10 s), un tiempo al azar dentro de ese tope. Cuando se cae un nodo, todos sus vuelos se recuperan a la vez: así no reintentan todos juntos, y si no hay forma de recuperarlos (ver abajo) no cargan al cluster preguntando cada segundo.

### Crear es escribir la copia inicial

**Problema:** al recuperarse, "ninguna réplica tiene copia" se tomaba como "es un vuelo nuevo". Al crearlo es cierto, pero también pasa en un reinicio si las copias se perdieron (por ejemplo, vuelven dos nodos vacíos y el que tenía la copia no contesta). El vuelo renacía sin reservas y se podían revender asientos. El proceso no puede distinguir los dos casos: Horde lo reinicia con los mismos datos con que se creó.

**Decisión:** `POST /flights` primero guarda la copia inicial en quórum de réplicas (`FlightServer.create/1`, con la época `{0, :alta}`) y recién después arranca el proceso. Así todo vuelo que existe tiene copia. Si un reclamo no encuentra ninguna, el vuelo no la inventa: contesta 503 y reintenta.

- Desde adentro no se distingue "el nodo con la copia está lento o aislado" de "la copia se perdió". Ante la duda, CP: mejor 503 que vender sobre un estado inventado.
- Si el vuelo ya existe, sus réplicas prometieron la época de un primario (`n` ≥ 1), la copia inicial se rechaza con `:stale_epoch` y el `POST` da 409.
- `POST /flights` responde 201 recién cuando el vuelo terminó de reclamarse en quórum. Crear un vuelo también es CP.

**Costo:** una escritura más al crear un vuelo. Vender no cambia.

---

## 7. Alertas: DeltaCrdt (AP)

**Decisión: un `DeltaCrdt` (AWLWWMap) con todas las alertas, copiado en cada nodo.** Cada nodo busca coincidencias en su copia local.

**Por qué:**
Crear una alerta no depende de otros nodos, y un nodo nuevo recibe todas las que ya existían. Es la elección AP del checkpoint 1: si un aviso se pierde, no es grave.

**Costo:** una alerta tarda hasta unos 100 ms en llegar a los otros nodos. Si en ese lapso se publica un vuelo que coincide desde otro nodo, ese usuario no recibe el aviso.

**Detalle:** DeltaCrdt no sabe qué nodos existen. `CrdtNeighbours` le pasa la lista de vecinos cada vez que entra o sale un nodo, igual que hace `Horde.NodeListener` para Horde.

**Alternativa descartada: quórum, como los asientos.** El costo de consistencia no se justifica para un aviso.

---

## 8. Notificaciones: SSE y `:pg`

**Decisión:** `GET /users/:id/events` deja abierta la respuesta (SSE sobre Plug). La conexión es un proceso que se anota como oyente del usuario en `:pg` (grupos de procesos, viene con Erlang). Para avisar, el `Notifier` le pide a `:pg` los pids de los oyentes y les hace `send`.

**Por qué:**
- Los avisos van en un solo sentido y son best-effort. SSE alcanza y se prueba con `curl -N`.
- El problema de fondo es encontrar el pid de la conexión del usuario, que puede estar en otro nodo. `:pg` es justo eso: una agenda de procesos por grupo, con un proceso por nodo que se sincroniza con los demás.
- Resuelve el punto 5 del checkpoint 1: el `FlightServer` ya no espera a notificar, porque `send` no espera a que el otro lea el mensaje.

**Alternativa descartada: Phoenix.PubSub.** Fue la primera versión. Por dentro usa `:pg`: le agrega nombres de topics y entrega por nodo, pero no hacía falta. Con `:pg` hay una dependencia menos y queda a la vista que un aviso es un `send` a un pid. Conviene volver a Phoenix.PubSub si en la entrega final se usa Phoenix (por ejemplo, para LiveDashboard). También se sacó un `Task.Supervisor` que mandaba los avisos en una tarea aparte: con `send` no hace falta.

**Alternativa descartada: WebSocket con Phoenix Channels.** Es bidireccional, que no hace falta, y obligaba a migrar la capa web a Phoenix.

**Límites:**
- Si el usuario no está conectado, el aviso se pierde. No hay inbox.
- Una conexión recién abierta tarda unos milisegundos en aparecer en la agenda de los otros nodos.

---

## 9. Idempotencia: reintentar siempre es seguro

**Problema:** un `:timeout` o un 503 no dicen si el pedido se aplicó. Por ejemplo, la escritura pudo llegar a una réplica sin llegar a quórum, y aparecer después en una recuperación. El cliente tiene que poder reintentar sin duplicar nada.

**Decisión:**
- `reserve`: el mismo `reservation_id` del mismo usuario no cambia nada.
- `assign_seats`: la reserva guarda el pedido. Repetir el mismo pedido devuelve los mismos asientos, aunque esa compra haya agotado el vuelo.

---

## 10. Límite de mailbox (load shedding)

**Decisión:** si un `FlightServer` tiene más de 1.000 pedidos en cola, contesta 503 enseguida en vez de atenderlos.

**Por qué:**
Un actor por vuelo atiende de a un pedido, y cada escritura espera a las réplicas. Si un vuelo muy demandado acumula cola, los últimos esperarían más que el timeout del cliente (5 s): se procesarían para nadie. Mejor fallar rápido y que reintenten.

**Costo:** en un pico, algunos clientes reciben 503 en vez de esperar.

---

## 11. Validación de entrada

**Decisión:** el módulo `Params` valida cada body y el router contesta 400 con un mensaje. Antes, un body incompleto daba 500.

Los asientos pasan por una lista blanca en vez de `String.to_atom/1`. Los átomos nunca se liberan: un cliente mandando textos distintos podía llenar la tabla de átomos y tirar la VM.

---

## 12. Chequeos para Kubernetes: vida y listo

**Decisión:** `GET /health` (liveness) contesta 200 si la VM responde, sin mirar nada más. `GET /ready` (readiness) contesta 200 cuando el nodo se unió al cluster **al menos una vez** (ver `LevantarVuelo.Health`).

**Por qué:**
- Si falla el chequeo de vida, Kubernetes reinicia el pod, y acá eso es borrar sus copias. Si mirara otros nodos o el quórum, en una partición reiniciaría los nodos de la minoría por nada.
- Si falla el de listo, Kubernetes solo deja de mandarle tráfico. Un pod recién arrancado está solo hasta que libcluster lo conecta (sondea el DNS cada 2 s), y mientras tanto contestaría 404 a vuelos que existen.
- `/ready` no mira el quórum: con 2 de 3 nodos caídos, el que queda tiene que seguir atendiendo (503 en las compras, pero las alertas y las lecturas andan). Si se pusiera no-listo, el Service se quedaría sin pods y todo daría error de conexión.

**Ojo:** el Service headless que usa libcluster tiene que publicar también los pods no listos (`publishNotReadyAddresses: true`). Si no, un pod no listo no aparece en el DNS, no se une al cluster y nunca se pone listo.

Los chequeos están configurados en `k8s/app/4-deployment.yaml`. El resto de las decisiones de Kubernetes (Deployment y no StatefulSet, PodDisruptionBudget, anti-afinidad, cómo se actualiza) están en [kubernetes.md](kubernetes.md#6-por-qué-así).

---

## 13. Plano de control aparte

**Decisión:** un servicio separado (`control/`, puerto 4001) levanta y baja contenedores con el socket de Docker.

**Por qué:** manejar contenedores no es responsabilidad del sistema de vuelos. Sirve para las demos de failover, y es la base para evaluar autoscaling en la entrega final.

**Riesgo:** el socket de Docker da control total sobre los contenedores de la máquina. Por eso el servicio escucha solo en localhost y solo acepta contenedores del servicio `app` de este proyecto.

---

## 14. Tiempo y orden

No escribimos ningún reloj de Lamport ni vectorial, pero las ideas aparecen. Esta sección dice dónde, y en qué partes dependemos del reloj de cada máquina.

| Concepto | Dónde aparece |
|---|---|
| Reloj lógico (Lamport) | El sello `{época, versión}` de las copias (punto 4) |
| Orden total con secuenciador | El primario numera las escrituras de su vuelo |
| Broadcast best-effort, FIFO por par | Los avisos del `Notifier` (punto 8) |
| Gossip sin orden de entrega | Las alertas en DeltaCrdt (punto 7) y el estado de Horde |
| Version vectors | Adentro de DeltaCrdt: los "dots" |
| Reloj físico | El fin de la oferta (`offer_ends_at`) y el "last-write-wins" de las alertas |

### Relojes lógicos: el sello de las copias

- `versión` es un contador local que sube en cada cambio confirmado. Es la primera regla de Lamport.
- `n`, el número de la época, sigue la regla de recepción de Lamport, `max(propio, recibido) + 1`. Si un reclamo choca con una promesa mayor, el proceso reintenta con `n_prometido + 1` (`FlightServer.recover/2`). Si una réplica recibe un `put` con un `n` mayor, lo adopta como promesa.
- Los sellos se comparan como tuplas y dan un orden total de las versiones de un vuelo.

**Por qué alcanza un contador y no hace falta un reloj vectorial:**
- Cada vuelo tiene un solo escritor, el primario, y el fencing deja afuera a cualquier otro. No hay escrituras concurrentes que detectar.
- Los relojes vectoriales hacen falta cuando varios nodos aceptan escrituras del mismo dato a la vez, como en Dynamo o Riak. Ahí hay que detectar los conflictos para resolverlos después.
- Elegir CP para los asientos (punto 3) evita ese problema.

### Broadcast

**Escrituras de un vuelo: orden total con secuenciador.**
- El primario hace de secuenciador: le asigna la versión a cada cambio y lo manda a las réplicas.
- Las épocas resuelven qué pasa cuando ese secuenciador se cae y otro toma su lugar. Es lo que agregan Paxos o Raft.
- El orden es por vuelo. No hay orden entre vuelos distintos, y no hace falta.

**Avisos: best-effort.**
- Erlang garantiza orden FIFO entre un par de procesos: los avisos de un vuelo a una conexión llegan en el orden en que se mandaron.
- Entre emisores distintos no hay orden causal ni total. Por ejemplo, entre dos vuelos, o entre el router y un vuelo.
- Si el emisor se cae a mitad del envío, algunos usuarios reciben el aviso y otros no. No cumple la propiedad de acuerdo (*agreement*) del broadcast confiable.

**Alertas: gossip.**
- DeltaCrdt manda los cambios cada 100 ms y no garantiza el orden de entrega.
- Un CRDT no necesita ese orden: unir dos copias da lo mismo en cualquier orden, y también si un cambio llega dos veces.
- Para decidir *add-wins*, DeltaCrdt marca cada alta con un "dot" `{nodo, contador}` y guarda qué dots vio cada copia. Ese registro es un version vector: con él sabe si un borrado vio un alta o si fueron concurrentes.

### Reloj físico

**El "last-write-wins" de las alertas no compara tiempo real.**
- DeltaCrdt (0.6.5) usa como timestamp el `System.monotonic_time(:nanosecond)` del nodo que escribe (`aw_lww_map.ex`).
- El tiempo monotónico de Erlang no se puede comparar entre nodos: cada VM lo cuenta desde su propio origen.
- Cuando dos nodos escriben la misma alerta a la vez, no gana la escritura más nueva sino la del nodo con el número más alto. En la práctica suele ser el que lleva más tiempo prendido. Ver límites.

**Fin de la oferta.**
- `offer_ends_at` se guarda como hora UTC.
- El nodo que levanta el vuelo calcula cuánto falta con su propio reloj (`ms_until/1`). Si después de un failover el vuelo queda en un nodo con el reloj corrido, el cierre se corre lo mismo.
- La espera en sí la mide `Process.send_after` con el reloj monotónico. Si el reloj de pared se ajusta después de programar el cierre, la espera no cambia.

**Timeouts.**
- Las réplicas esperan hasta 1 s. Erlang da por caído a un nodo que no responde en 45 a 75 s (`net_ticktime`).
- En un sistema asincrónico, un timeout no distingue un nodo lento de uno caído. Por eso un primario que creíamos muerto puede volver, y lo que lo frena son las épocas (punto 4).

---

## Límites conocidos

| Límite | Qué pasa | Por qué lo aceptamos |
|---|---|---|
| **Se caen los 3 nodos** | Todo está en memoria: las copias, el estado de Horde y las alertas. Si se caen los 3 a la vez (o uno detrás de otro sin dar tiempo a re-replicar), se pierde todo: los vuelos dan 404. | Replicar protege contra que se caiga 1 de 3, no contra una caída total: para eso hace falta escribir en disco (copias y promesas de época, con un volumen por pod) y revivir los vuelos al arrancar. Es otro problema de diseño. En Kubernetes se baja la probabilidad repartiendo los pods en nodos distintos y con un PodDisruptionBudget. |
| **Vuelo sin copias: 503 para siempre** | Con 4 nodos o más, si se caen juntas las 3 réplicas de un vuelo y sobrevive otro nodo, Horde lo reinicia pero ninguna réplica tiene copia: contesta 503 y reintenta cada hasta 10 s, para siempre. | Desde adentro no se distingue de una copia que está en un nodo lento. Rendirse convertiría una caída temporal en una pérdida definitiva. |
| **Vuelo huérfano** | Horde a veces no reinicia un vuelo en ningún nodo: 404 para siempre, aunque los datos estén en las réplicas. Lo vimos en dos casos: el nodo del vuelo se cae menos de ~100 ms después de crearlo (Horde no llegó a avisar a los otros nodos), o se caen dos nodos casi juntos y uno era el del vuelo (con 1 s entre las dos caídas no pasó). | Lo encontramos con los tests multi-nodo. Se puede resolver con un proceso que revise las réplicas y reviva los vuelos sin proceso; lo probamos y lo descartamos por complejo para el TP. |
| **Nombre perdido fuera del chequeo** | El vuelo se fija si sigue en el registro solo un rato después de cada cambio de nodos (sección 2). Si Horde perdiera el nombre más tarde, el vuelo daría 404 hasta el próximo cambio de nodos. | Solo lo vimos ~450 ms después de que entra un nodo, y el chequeo corre después. Chequear siempre, cada pocos segundos, cubriría cualquier momento a cambio de un temporizador más por vuelo. |
| **Lecturas sin quórum** | `GET /flights/:id` contesta desde la memoria del primario. En una partición, un primario aislado puede devolver datos viejos: Horde no lo apaga (sección 2). | Las escrituras sí son CP, que es lo que protege de la doble venta. |
| **Dos nodos caídos** | Con 1 de 3 nodos no se confirma nada (503). | Es la elección CP. |
| **Un `ReplicaStore` por nodo** | Todas las copias de un nodo pasan por un solo proceso, que puede ser un cuello de botella. | Alcanza para la carga del TP. Se podría partir en varios procesos o usar ETS. |
| **Nodos de diagnóstico** | Horde y la réplica cuentan cualquier nodo visible. Un `iex --remsh` común se vuelve miembro del cluster. | Para inspeccionar, conectarse con `--hidden`. |
| **"Last-write-wins" entre nodos** | Si dos nodos escriben al mismo tiempo la misma alerta (mismo id) con datos distintos, queda una de las dos, no necesariamente la más nueva (sección 14). Las escrituras en secuencia y los borrados no tienen este problema: se resuelven con los dots. | Hacen falta dos `POST /alerts` concurrentes con el mismo id, que elige el cliente, en nodos distintos. Arreglarlo pide un timestamp comparable entre nodos, como un reloj híbrido (HLC), dentro de DeltaCrdt. |
| **Reloj de cada nodo y fin de la oferta** | Cada nodo calcula el cierre de la oferta con su reloj. Si los relojes difieren, después de un failover el vuelo cierra antes o después, por esa diferencia. | Con Docker todos los contenedores usan el reloj de la máquina. En Kubernetes con varias máquinas, NTP deja la diferencia en milisegundos. |

---

## Pendiente para la entrega final

| Tema | Notas |
|---|---|
| Métricas con Prometheus y Grafana | |
| Pruebas de carga con k6 | Ver cuándo aparece el límite de mailbox |
| Inbox persistente de notificaciones | Hoy los avisos son best-effort |
| Autoscaling | Kubernetes (HPA) o extender el plano de control. Ojo: los nodos tienen estado. Hay que bajarlos de a uno y dar tiempo a que los vuelos se re-repliquen. |

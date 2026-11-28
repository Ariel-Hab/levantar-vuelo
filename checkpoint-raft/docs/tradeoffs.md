# Decisiones de diseño y tradeoffs — Checkpoint Raft

Este checkpoint parte de `checkpoint-kubernetes` y cambia una sola cosa de fondo: **la réplica de los vuelos ahora es Raft**, con `ra`, la librería de RabbitMQ. Antes la armábamos a mano: Horde elegía en qué nodo vivía cada vuelo y un protocolo propio de quórum con épocas evitaba que dos procesos vendieran el mismo asiento. Ese diseño está documentado en [checkpoint-kubernetes/docs/tradeoffs.md](../../checkpoint-kubernetes/docs/tradeoffs.md), secciones 2 a 6.

Además se agrega un **sitio de contingencia**: un nodo "en otro país" que recibe todos los cambios pero no vota, y que se promueve a mano si se pierde la región principal.

Al final hay una sección de **límites conocidos**: cosas que el sistema no resuelve y que aceptamos a conciencia.

---

## 1. Encontrar los nodos: libcluster con DNS

**Decisión: `Cluster.Strategy.DNSPoll`**, igual que antes. En Docker le pregunta al DNS por `app`; en Kubernetes, al Service headless `levantar-vuelo-nodos`. Cada nodo se llama `levantar@<su IP>` (`docker/entrypoint.sh`).

**Lo nuevo:** el nodo de contingencia se llama `contingencia@<IP>` (`NODE_BASENAME`). Le pregunta al mismo DNS por los nodos de la región principal y se conecta a ellos; una vez conectado a uno, Erlang lo conecta con todos. Por el nombre, la app sabe en qué sitio está cada nodo (`LevantarVuelo.Site`).

---

## 2. Raft en lugar de Horde y la réplica propia

**Problema.** La réplica anterior tenía dos mecanismos que tenían que ponerse de acuerdo:

- **Horde** decidía en qué nodo corría cada vuelo, con un registro que es un CRDT (AP).
- **Las épocas** evitaban que dos procesos del mismo vuelo confirmaran ventas a la vez.

Como Horde es AP, a veces había dos procesos del mismo vuelo, y las épocas frenaban al viejo. Funcionaba, pero varios límites venían de esa combinación:

- el vuelo huérfano (Horde no lo reiniciaba en ningún lado);
- el nombre perdido en el registro;
- las lecturas sin quórum de un primario aislado.

**Decisión: cada vuelo es un grupo Raft** (`FlightMachine`), con 3 miembros que votan en la región principal. El líder lo eligen los miembros con sus votos. Un solo mecanismo decide quién es el líder y garantiza que nadie más confirme ventas.

**El protocolo anterior ya era casi Raft.** Así se corresponden las piezas:

| Raft (`ra`) | Réplica anterior |
|---|---|
| Término | Época `n` |
| Un voto por término | `claim`: cada réplica promete no aceptar épocas anteriores |
| Líder | Primario (el FlightServer) |
| Se confirma con la mayoría | `replicate` con quórum de 2 de 3 |
| Índice del log | Versión |
| Solo gana una elección quien tiene el log al día | El que reclama se queda con la copia más nueva del quórum |

Diferencias reales:

- **Quién elige al líder:** antes Horde, ahora los votos.
- **Qué se copia:** antes el vuelo entero; ahora los comandos (un log), con una foto del estado cada tanto.

**Por qué `ra` y no un Raft propio.** En la industria nadie escribe su propio consenso: es muy fácil equivocarse, y Jepsen sigue encontrando bugs en implementaciones maduras. `ra` está probado con Jepsen, es de Erlang y está hecha para correr miles de grupos por nodo: RabbitMQ crea uno por cada cola "quorum". Ya demostramos que entendemos el protocolo escribiendo el anterior.

**Lo que se sacó:** Horde (registro y supervisor), `ReplicaStore`, las épocas, la re-replicación, el chequeo del nombre perdido y el límite de mailbox.

**Costo:**

- El log va a disco (sección 8).
- Cada vuelo deja un átomo en los nodos donde tiene miembros (sección 13).
- Cada grupo manda sus propios latidos: con muchos vuelos es tráfico de fondo, aunque no haya ventas.

---

## 3. Un grupo Raft por vuelo

**Decisión: un grupo por vuelo, no uno para todo el sistema.**

**Por qué:**

- **Los vuelos son independientes.** No hace falta ordenar las ventas de un vuelo respecto de las de otro, así que no hace falta un único líder.
- **Los líderes quedan repartidos.** Cada vuelo tiene el suyo, y el líder va al primer nodo que elige el hash (sección 6), así que los líderes se distribuyen entre los nodos. La carga de escritura se reparte, también después de sumar nodos.
- **Es lo que hacen los sistemas reales:** CockroachDB y TiKV tienen un grupo Raft por rango de datos ("multi-raft"), Spanner un grupo Paxos por fragmento, y RabbitMQ uno por cola.

**Alternativa descartada: un solo grupo Raft para todos los vuelos.** Un solo líder serializaría todas las ventas del sistema y concentraría la carga en un nodo.

---

## 4. La máquina de estados: determinista, y los efectos solo en el líder

**Decisión:** `FlightMachine.apply/3` calcula el estado nuevo a partir del anterior y del comando, usando el módulo `Flight` del checkpoint 1. No lee el reloj ni manda mensajes. Lo que pasa afuera, como avisar a los usuarios, se devuelve como **efecto**, y `ra` lo ejecuta solo en el líder.

**Por qué:** todos los miembros aplican los mismos comandos en el mismo orden. Si `apply` dependiera de algo local (el reloj, un dato del nodo), cada miembro podría terminar con un estado distinto.

**Detalles:**

- **El vuelo se crea con el primer comando del log** (`{:create, flight}`), no con la config del grupo. Así un miembro que se suma después y reproduce el log llega al mismo estado. Si el alta falla a la mitad (el grupo arrancó pero el comando no se confirmó), repetir el `POST` la completa.
- **La hora que se guarda es la del líder.** `updated_at` es `meta.system_time`, la hora del líder cuando agregó el comando al log. Viaja en el log, así que todos guardan el mismo número.
- **El fin de la oferta es un timer del líder.** Al ser elegido, el líder calcula cuánto falta **con su reloj** y programa `{:timer, :offer_end, ms}`. Cuando vence, `ra` agrega `{:timeout, :offer_end}` al log y todos cierran el vuelo en el mismo punto. Si cambia el líder, el nuevo vuelve a calcular con su reloj.
- **Cada 64 cambios se saca una foto del estado** (`release_cursor`) y se borra el log anterior. Un miembro nuevo recibe la foto en vez de reproducir todos los comandos.

**Costo: los avisos son "a lo sumo una vez", y a veces dos.** Si el líder se cae entre confirmar el comando y ejecutar el efecto, el aviso se pierde. Al cambiar de líder, `ra` puede repetir algún efecto. Los avisos ya eran best-effort (sección 11); el estado real se consulta en la API.

---

## 5. Lecturas consistentes

**Decisión:** `GET /flights/:id` usa `ra:consistent_query`. Antes de contestar, el líder confirma con la mayoría que sigue siendo líder.

**Por qué:** antes, un primario aislado en una partición seguía contestando lecturas desde su memoria, que podían estar viejas (era un límite conocido). Ahora, sin quórum, la lectura da 503. Leer también es CP.

**Costo:** cada lectura suma una ronda con la mayoría.

**Alternativa descartada: leer de la copia local** (`local_query`). Es más rápido, pero un miembro atrasado o aislado devolvería datos viejos.

---

## 6. Dónde van los miembros: rendezvous hashing

**Decisión: igual que antes, factor 3 elegido por hash** (`Replicas.nodes_for/1`), pero solo entre los nodos de la región principal. El hash ordena los nodos para cada vuelo: los 3 primeros llevan las copias que votan y **el primero lleva el líder**.

**El hash dice dónde deberían estar, no dónde están.** Quiénes son los miembros lo sabe el propio grupo: es parte de su log. El hash se usa para:

- **Crear:** el grupo arranca desde el primer nodo del hash. `ra` dispara la primera elección en el miembro local, así que el vuelo nace con el líder que pide el hash (`Flights.start_cluster/2`).
- **Reparar:** cuando falta una copia, se suma en el siguiente nodo del hash (sección 7).
- **Rebalancear:** si la realidad no coincide con el hash, `Membership` mueve copias y líderes hasta que coincida (sección 7).

**Por qué rebalancear.** Sin rebalanceo, los nodos que se suman quedan vacíos: no reciben copias de los vuelos que ya existen ni lideran nada. Lo midió el laboratorio, en el experimento "escalar". Escalar solo servía para los vuelos nuevos.

**Cuánto se mueve al escalar.** Es la gracia del rendezvous hashing: al entrar un nodo, el orden entre los nodos viejos no cambia. Con N nodos y factor 3:

- El nodo nuevo entra entre los 3 preferidos de **~3/N de los vuelos**, y cada uno de esos mueve **una sola copia** (la del nodo viejo que quedó cuarto).
- Es el primero de **~1/N de los vuelos**: solo esos cambian de líder.
- El resto no se toca.

De 3 a 4 nodos: el 75 % de los vuelos mueve una copia y el 25 % cambia de líder. De 3 a 5 de golpe: 1,2 copias por vuelo en promedio y el 40 % cambia de líder. Hay tests que lo cuentan (`replicas_test.exs`, `membership_test.exs`).

**Lo que no resuelve: un vuelo caliente.** Rebalancear reparte vuelos entre nodos, pero todas las ventas de un vuelo pasan por su único líder. Sumar nodos no acelera un vuelo muy pedido.

**Alternativa descartada: no rebalancear y usar el hash solo para crear.** Era lo que teníamos: más simple, pero escalar no repartía la carga.

**Alternativa descartada: libring.** Su `key_to_nodes/3` no da la vuelta al final del anillo: con 3 nodos, 61 de cada 10.000 vuelos recibían menos de 3 nodos. Hay un test que cubre esto.

**Para llegar a un vuelo:** el nodo que recibe el pedido HTTP le pregunta primero a los nodos que eligió el hash (casi siempre son los miembros) y después al resto. El primero que tiene un miembro le pasa el pedido a `ra`, y `ra` lo reenvía al líder si ese miembro no lo es (`Flights.route/3`).

- **Si un nodo no contesta, se sigue preguntando a los demás.** No contestar no es lo mismo que "no lo tengo". Con el enlace cortado, Erlang tarda ~1 minuto en dar por caído a contingencia, y mientras tanto le preguntaba y se trababa.
- **El alta solo pregunta a los nodos principales**, que son los únicos donde un vuelo puede tener miembros que votan.

Lo encontró el laboratorio: con el enlace cortado no se podían crear vuelos.

---

## 7. Reemplazar miembros caídos y rebalancear: `Membership`

**Problema:** Raft no decide solo a quién sumar. Si se cae el nodo de un miembro, el grupo sigue con 2 de 3 (todavía hay mayoría), pero queda a una caída de perderla. Y en Kubernetes un pod reemplazado vuelve con **otra IP**, o sea otro nombre de nodo: para Raft es un nodo nuevo, no el viejo que volvió.

**Decisión: un proceso `Membership` por nodo**, que cada 2 s (y cuando entra o sale un nodo) revisa los grupos cuyo líder está en ese nodo. Hace como mucho un cambio por grupo y por vuelta, porque Raft permite un solo cambio de miembros a la vez. Primero las **reparaciones**:

1. **Faltan votantes:** si hay menos de 3 miembros que votan en nodos vivos, suma uno en el siguiente nodo del hash. Entra como `promotable`: recibe el log y **recién cuando se pone al día pasa a votar** (lo hace `ra` solo). Así un miembro vacío no cuenta para el quórum mientras copia.
2. **Hay un caído:** si ya hay 3 que votan, saca a un miembro cuyo nodo se cayó. Primero se suma el reemplazo y después se saca el caído: nunca baja la cantidad de miembros vivos.
3. **Contingencia:** cada nodo de contingencia vivo tiene que tener un miembro que no vota (sección 9).

Lo hace solo el líder de cada grupo, para que dos nodos no cambien el mismo grupo a la vez. La decisión es una función pura (`Membership.next_change/4`) con sus tests.

**Si no hay a quién sumar, no saca a nadie.** Con 3 nodos y uno caído, el caído se queda en el grupo: puede ser una partición que se arregla, y sacarlo no mejora nada.

**Para sacar solo cuentan los que ya votan.** Un `promotable` todavía está copiando y quizás nunca termine. Si se lo contara, el grupo podría quedarse sin votantes: nos pasó probando el failback con contenedores.

**Fantasmas.** Un miembro anotado en un nodo vivo cuyo proceso no existe se saca primero, y en la vuelta siguiente se vuelve a sumar bien. Aparece si falló el arranque de un miembro, o si un pod nuevo recibe la IP (o sea, el nombre) de uno viejo. Docker y Kubernetes reusan IPs.

**Solo cuentan los nodos que terminaron de arrancar y no se están apagando.** Un nodo se conecta a los demás apenas arranca su VM, antes de que la aplicación esté cargada. Sumarle un miembro en ese momento falla.

**Limpieza:** si un miembro de este nodo ya no figura en su grupo (lo sacaron mientras el nodo estaba aislado), se borra.

**Rebalanceo: que la realidad siga al hash** (sección 6). Solo si no hay nada que reparar y el grupo está sano: sin fantasmas, sin votantes caídos, nadie copiando y los 3 votantes en la región principal. Un paso por vuelta:

1. **Mover una copia:** si un votante quedó fuera de los 3 preferidos (porque entró un nodo que el hash prefiere), se suma el preferido como `promotable`, igual que un reemplazo.
2. **Sacar la que sobra:** cuando el nuevo ya vota, el grupo tiene 4 votantes (mayoría 3) y sale el peor ubicado por el hash. Durante el cambio la mayoría nunca baja de 3.
3. **Si la que sobra es la del líder,** primero le pasa el liderazgo al preferido. En la vuelta siguiente la saca el líder nuevo: cada grupo lo revisa solo su líder.
4. **Mover el líder:** con las copias en su lugar, si el líder no es el primero del hash, se lo pasa (`ra:transfer_leadership`). `ra` le pide a ese miembro que arranque ya una elección; mientras tanto el líder viejo no acepta comandos, y los que llegan esperan y se reenvían. Solo se puede pasar a un votante con el log al día: si no lo está, se reintenta en la vuelta siguiente.

**Por qué con freno:** cada nodo hace como mucho 5 cambios de rebalanceo por vuelta (`rebalance_per_round`, `REBALANCE_PER_ROUND`; 0 lo apaga). Sumar un nodo no dispara copiar todos los logs a la vez. Las reparaciones no tienen freno: una copia caída es más urgente que una mal ubicada.

**Por qué las reparaciones primero:** el rebalanceo mejora la carga; la reparación, la tolerancia a fallas. Y un grupo que está copiando o con un caído ya tiene un cambio en curso.

**Alternativa descartada: sacar primero la copia mal ubicada y después sumar la nueva.** El grupo quedaría con 2 votantes mientras la nueva copia: una caída más y se pierde la mayoría.

**Al apagarse, entrega sus liderazgos.** Kubernetes baja un pod con SIGTERM y 30 s de gracia, y Erlang lo toma como un apagado ordenado. Antes de bajar los procesos (`Application.prep_stop/1`), el nodo:

1. se marca como "yéndose": los otros dejan de contarlo como vivo, no le devuelven liderazgos y reemplazan sus copias (reparación 1);
2. le pasa el liderazgo de cada vuelo que lidera al votante preferido por el hash entre los otros;
3. espera hasta 3 s a que los otros ganen la elección.

Sin esto, sus vuelos quedaban sin líder hasta que los demás notaran que se fue. Si algo falla, no pasa nada: la elección lo resuelve como antes.

**Costo:** cada 2 s, por cada vuelo con líder en el nodo, una consulta a su grupo. Con muchos vuelos conviene revisar menos seguido o solo cuando cambian los nodos. Al escalar, cada copia que se mueve se copia entera (la foto del estado y el log que sigue), y cada líder que se mueve es una elección: un instante sin vender ese vuelo. Mover una copia lleva 2 o 3 vueltas (sumar, esperar que vote, sacar) y el líder una más: unos 4 a 8 s por vuelo.

---

## 8. El log en disco

**Decisión:** `ra` guarda el log de cada grupo en disco: primero en un log compartido por todos los grupos del nodo (WAL) y después en archivos por grupo. En Kubernetes va en un volumen `emptyDir`, que sobrevive a un reinicio del contenedor y se borra con el pod. Al arrancar, `Membership` vuelve a levantar los miembros que había en disco.

**Por qué importa que sobreviva al reinicio del contenedor:** un miembro que vuelve sin su log se olvidó de a quién votó y qué confirmó. Con eso puede ayudar a elegir un líder al que le faltan ventas confirmadas. Por ejemplo:

1. Una venta se confirma en A y C.
2. C se reinicia vacío.
3. A se cae.
4. B, que no tenía la venta, le pide el voto a C, y C se lo da porque no tiene nada.
5. B queda de líder sin esa venta.

Con el volumen, C vuelve con su log (mismo pod, misma IP, mismo nombre de nodo).

**Por qué está bien que se borre con el pod:** un pod nuevo tiene otra IP, o sea otro nombre, y entra como miembro nuevo (sección 7).

**Costo:** escribir a disco en cada confirmación. El WAL rota a los 64 MB (`config/config.exs`; por defecto son 512).

**Alternativa descartada: StatefulSet con un disco persistente por pod.** Daría nombres fijos y datos que sobreviven a borrar el pod. Pero arranca los pods de a uno esperando que cada uno esté listo, y nuestro `/ready` pide haberse unido al cluster: el primero nunca se pondría listo. Con el sitio de contingencia, perder los 3 pods ya no es perderlo todo.

---

## 9. Sitio de contingencia

**Decisión:** un pod aparte (`k8s/app/6-contingencia.yaml`), en otra máquina, que en cada vuelo es un miembro **que no vota** (`non_voter` en `ra`). Recibe todos los cambios en orden, pero no cuenta para el quórum.

**Por qué no vota:** con dos sitios no hay forma de repartir los votos para que la mayoría sobreviva a perder cualquiera de los dos:

| Reparto (principal + contingencia) | Qué pasa |
|---|---|
| 3 + 0 | Contingencia no puede tomar el control sola |
| 2 + 1 | Si se cae el principal, se pierde la mayoría |
| 2 + 2 | Si se cae cualquiera, se pierde la mayoría |

Por eso en la vida real se hace consenso dentro de la región y copia asincrónica al otro sitio, y alguien declara el desastre a mano. La otra opción es un tercer sitio que solo desempate, como el "arbiter" de MongoDB. Raft tiene la pieza para esto: etcd lo llama "learner", y CockroachDB tiene réplicas que no votan en otras regiones.

**Declarar el desastre** (`Contingencia.promote/0`, `sh k8s/contingencia.sh desastre`). Primero se apaga la región principal y después se fuerza a cada miembro de contingencia a quedar como **único votante** de su grupo (`force_shrink_members_to_current_member` de `ra`). Se elige líder solo y sigue vendiendo con lo que tenía.

**Es manual a propósito:** desde contingencia no se distingue "la región principal se cayó" de "se cortó el enlace".

**Lo que se pierde (RPO):** las ventas que la región principal confirmó pero que todavía no habían llegado a contingencia. Si el enlace estaba cortado, pueden ser muchas. Es el overbooking de la vida real: alguien tiene un pasaje que el sistema ya no conoce, y se compensa.

**Cerebro partido:** si se promueve contingencia **sin** apagar la región principal (que estaba aislada, no caída), quedan dos líderes vendiendo el mismo vuelo. En la vida real se apaga a la fuerza el sitio viejo antes de promover (STONITH, "shoot the other node in the head"). El script tiene `promover` aparte, para ver qué pasa.

**Vuelta al sitio principal (failback): automática.** Cuando vuelven los pods de la región principal, que son pods nuevos y vacíos:

1. `Membership`, en contingencia (que ahora es líder), los suma como `promotable`.
2. Les copia el log.
3. Cuando los 3 votan, saca a contingencia.
4. En la vuelta siguiente, contingencia vuelve a entrar como miembro que no vota.

Hay un test multi-nodo que lo cubre de punta a punta.

---

## 10. Alertas: DeltaCrdt (AP)

**Decisión: un `DeltaCrdt` (AWLWWMap) con todas las alertas, copiado en cada nodo**, igual que antes. Cada nodo busca coincidencias en su copia local. Ahora también se copia en contingencia (es un vecino más).

**Por qué:** crear una alerta no depende de otros nodos, y un nodo nuevo recibe todas las que ya existían. Si un aviso se pierde, no es grave.

**Costo:** una alerta tarda hasta unos 100 ms en llegar a los otros nodos.

**Detalle:** DeltaCrdt antes venía como dependencia de Horde; ahora está declarado en `mix.exs`. `CrdtNeighbours` le pasa la lista de vecinos cada vez que entra o sale un nodo.

---

## 11. Notificaciones: SSE y `:pg`

**Decisión:** igual que antes. `GET /users/:id/events` deja la respuesta abierta (SSE), la conexión se anota en `:pg`, y el `Notifier` hace `send` a los oyentes de cada usuario, estén en el nodo que estén.

**Lo que cambió:** el aviso de "vuelo cerrado" lo manda el líder del grupo Raft, como efecto, después de confirmar el cierre (sección 4).

**Límites:** si el usuario no está conectado, el aviso se pierde. No hay inbox.

---

## 12. Idempotencia: reintentar siempre es seguro

**Problema:** con Raft sigue pasando que un `:timeout` no dice si el pedido se aplicó. El comando pudo quedar en el log y confirmarse después, por ejemplo cuando se elige un líder nuevo.

**Decisión:**

- `reserve`: el mismo `reservation_id` del mismo usuario no cambia nada.
- `assign_seats`: repetir el mismo pedido devuelve los mismos asientos, aunque esa compra haya agotado el vuelo.

---

## 13. Validación de entrada y átomos

**Decisión:** el módulo `Params` valida cada body y el router contesta 400. Los asientos pasan por una lista blanca en vez de `String.to_atom/1`.

**Lo nuevo: el nombre de cada grupo Raft es un átomo** (`:"vuelo:AR1"`), porque `ra` registra sus procesos con nombre. Los átomos nunca se liberan. Para que un `GET` de un vuelo inventado no cree uno, el átomo se crea solo al dar de alta el vuelo; para buscarlo se usa `String.to_existing_atom/1` en el nodo que puede tenerlo (hay un test). Igual, cada vuelo creado deja su átomo en sus nodos: ver límites.

---

## 14. Chequeos para Kubernetes: vida y listo

**Decisión:** `GET /health` (liveness) contesta 200 si la VM responde, igual que antes. `GET /ready` (readiness) contesta 200 cuando el nodo se unió al cluster **al menos una vez** y, en esa primera vez, **no queda ningún vuelo esperando una reparación** (`LevantarVuelo.Health`). Es un pestillo: hasta abrirse contesta 503 con el motivo ("espera que se reparen 7 vuelos"); abierto, vuelve a ser "unido".

**Por qué:**

- Si el chequeo de vida mirara el quórum, en una partición Kubernetes reiniciaría los nodos de la minoría por nada.
- Reiniciar ya no borra los datos (el log está en el volumen), pero mientras arranca ese miembro no vota.
- `/ready` no mira el quórum: con 2 de 3 nodos caídos, el que queda tiene que seguir atendiendo las alertas y contestando 503 en las compras.

**El pestillo de reparación.** En una actualización (`kubectl rollout restart`, o `k8s/up.sh`), Kubernetes da por listo al pod nuevo y, pasados los 10 s de `minReadySeconds`, borra el siguiente pod viejo. No sabe de Raft. Cuando se va un pod, sus vuelos quedan con 2 de 3 copias hasta que `Membership` repone la tercera (sección 7). Con pocos vuelos, los 10 s alcanzaban; desplegando con 54 no: Kubernetes borró el siguiente pod viejo antes de terminar, y el vuelo `LAB-78045-2`, que tenía en ese pod su otra copia, quedó con 1 de 3, sin mayoría. Para siempre: Membership no puede reparar un grupo sin líder.

La solución es esperar el "estado verde" antes de seguir: un pod que arranca no se declara listo mientras algún vuelo con líder espera una reparación. Kubernetes no sigue con el siguiente pod viejo hasta que este esté listo (`maxUnavailable: 0`), así que cuando lo borra, cada vuelo tiene sus 3 copias y perder una lo deja con 2. El drain con el PDB se beneficia igual: el segundo drain espera a que el reemplazo del primero esté listo.

- **Qué es una reparación pendiente** (`Membership.repair_pending?/4`): el grupo tiene un votante en un nodo caído o que se está yendo, menos votantes de los que tocan con los nodos principales disponibles, o un reemplazo (`promotable`) que todavía copia. Reusa la decisión de `next_change/4`: está pendiente si lo próximo que haría Membership es sumar o sacar un votante, o si un reemplazo copia.
- **Qué no cuenta:** los grupos **sin líder o sin mayoría de votantes vivos** (un líder de `ra` que perdió la mayoría sigue diciendo que es líder un buen rato: lo vimos en kind matando 2 de 3 pods, y los pods nuevos esperaban hasta el tope); no tienen nada que esperar: Membership no los puede reparar, y trabarían la actualización para siempre; el **rebalanceo** (con el grupo completo, una copia que se suma no deja a nadie a una caída de perder la mayoría); **contingencia** (no vota); un votante caído **sin otro nodo donde reponerlo** (no hay nada que esperar).
- **Cómo se pregunta:** el pod que arranca le pide a cada nodo, con `:erpc.multicall`, los vuelos que lidera y esperan una reparación (`Membership.repairs_pending/0`). Cada grupo lo cuenta su líder, como en la revisión. Un nodo que no contesta a tiempo hace esperar; uno que se desconectó o todavía no levantó la aplicación, no (no lidera nada).
- **Una sola vez.** Si `/ready` mirara las reparaciones siempre, una falla en cualquier nodo pondría no-listos a todos los pods a la vez, y el Service se quedaría sin pods justo cuando los vuelos todavía venden con 2 de 3. Solo hace falta frenar al pod que arranca.
- **No va en el `startupProbe`:** si un arranque se pasa de su límite, Kubernetes reinicia el contenedor, y esperar reparaciones no es estar colgado.
- **`minReadySeconds: 10` se queda** como margen ("que no se caiga apenas arrancó"), pero ya no es lo que protege. `up.sh` espera el `rollout status` hasta 12 min (antes 5) por el tope de abajo.

**Límites del pestillo:**

- **Tope de 3 min.** Si pasa ese tiempo desde que se unió, se declara listo igual, lo deja en el log (`Listo para recibir tráfico SIN esperar más`) y emite un evento `readiness` con `status: timeout` (el lab lo muestra en rojo). Sin tope, una reparación que no termina nunca (un miembro que no se pone al día, un nodo colgado que no contesta) trabaría la actualización para siempre. Con el tope, en ese caso puede volver a pasar lo de `LAB-78045-2`.
- **El instante de una elección.** Un grupo sin líder no lo cuenta nadie. Si el pestillo pregunta justo cuando el único grupo pendiente está eligiendo líder (por ejemplo, el pod viejo se fue sin entregarlo), se abre antes de tiempo.
- **No busca fantasmas** (miembros anotados cuyo proceso no existe): habría que preguntarle a cada nodo por cada miembro. Son raros, y Membership los arregla igual.
- **La primera actualización a esta versión** no está protegida del todo: los pods viejos no tienen `Membership.repairs_pending/0` y no se los cuenta (esperarlos trabaría cada pod hasta el tope). Los vuelos que lideran ellos no se esperan. Desde la segunda actualización, todos los nodos contestan.
- **Lo que pasa después** no lo frena: si se cae otro pod mientras se reparan los vuelos (una falla, o un `kubectl scale` que baja dos), el pestillo de los pods que ya estaban listos no se vuelve a cerrar.
- **Cuesta tiempo:** cada paso de la actualización espera que se repongan las copias del pod anterior. Con 54 vuelos, Membership repone las de todos en la misma vuelta (las reparaciones no tienen freno), y cada una lleva 2 o 3 vueltas de 2 s.

---

## 15. Plano de control aparte

**Decisión:** igual que antes. Un servicio separado (`control/`, puerto 4001) levanta y baja contenedores con el socket de Docker, en docker compose. En Kubernetes, lo mismo se hace con `kubectl` y `k8s/contingencia.sh`.

---

## 16. Observabilidad para el laboratorio

**Decisión:** la app expone su estado y sus eventos bajo `/debug` (`LevantarVuelo.Lab`), para un dashboard que se va a construir aparte. Detalle en [laboratorio.md](laboratorio.md).

- **`/debug/cluster` junta el estado de todos los nodos desde cualquiera** (`:erpc.multicall`). Así el laboratorio necesita una sola entrada, y no tiene que llegar a cada pod.
- **Los eventos viajan por `:pg`, como los avisos a usuarios.** Si nadie escucha, emitir no cuesta nada. Los cambios de rol los emite `FlightMachine.state_enter/2`: es un efecto "afuera" que no cambia el estado, así que no rompe el determinismo.
- **Cada evento lleva la hora del nodo (con su desfase) y un contador por nodo.** El dashboard puede mostrar por qué no se pueden ordenar eventos de nodos distintos por su hora.

**Alternativa descartada: Prometheus + Grafana.** Sirven para métricas agregadas (pedidos por segundo, latencia), no para ver *qué* pedido fue a *qué* líder, ni una elección en vivo. Pueden sumarse después para las métricas.

**Costo y riesgo:**
- `/debug` no pide autenticación y permite desfasar relojes. Viene apagado en producción (`LAB_ENABLED`).
- Bajo carga, el stream de eventos puede ser grande: descarta lo que el cliente no alcanza a leer.

---

## 17. Tiempo y orden

Esta sección dice dónde aparecen los relojes lógicos, los tipos de broadcast y el reloj de cada máquina.

| Concepto | Dónde aparece |
|---|---|
| Reloj lógico (Lamport) | El término de Raft, y el índice del log |
| Total order broadcast | Raft: todos los miembros aplican los mismos comandos en el mismo orden |
| Broadcast best-effort | Los avisos del `Notifier` |
| Gossip sin orden de entrega | Las alertas en DeltaCrdt |
| Version vectors | Adentro de DeltaCrdt: los "dots" |
| Reloj físico, solo para avanzar | Los timeouts de elección y los latidos de Raft |
| Reloj físico, para decidir | El fin de la oferta y la edad de la copia de contingencia |

### Relojes lógicos

- **El término es un reloj de Lamport.** Un candidato sube el término en 1 para pedir votos. Si un miembro recibe un mensaje con un término mayor que el suyo, lo adopta (`max(propio, recibido)`) y, si era líder, deja de serlo. Es la misma regla que tenían las épocas.
- **El índice del log ordena los comandos de un vuelo.** El par (término, índice) identifica cada entrada: dos miembros con la misma entrada en el mismo índice tienen todo el log igual hasta ahí.
- **Alcanza con un contador, no hace falta un reloj vectorial**, porque en cada grupo escribe uno solo: el líder. Los relojes vectoriales hacen falta cuando varios aceptan escrituras del mismo dato a la vez (Dynamo, Riak), para detectar conflictos.

### Broadcast

- **Las ventas: total order broadcast.** Es exactamente lo que da Raft. Total order broadcast y consenso son equivalentes (Chandra y Toueg, 1996). El líder hace de secuenciador, y la elección resuelve qué pasa cuando el secuenciador se cae. El orden es por vuelo: entre vuelos distintos no hay orden, ni hace falta.
- **Contingencia recibe el mismo broadcast**, pero no participa del acuerdo. Por eso puede ir atrasada: las entradas confirmadas que todavía no le llegaron son las que se perderían en un desastre.
- **Los avisos: best-effort.** Erlang garantiza FIFO entre un par de procesos, y nada más. Entre emisores distintos (el router que avisa "publicado" y el líder que avisa "cerrado") no hay orden causal.
- **Las alertas: gossip.** No hace falta orden de entrega: unir dos copias de un CRDT da lo mismo en cualquier orden.

### Reloj físico

**Raft usa el reloj solo para avanzar, nunca para decidir qué es verdad.** Un timeout de elección o un latido perdido hacen que se elija otro líder, pero qué está confirmado lo deciden los votos. Si los relojes de las máquinas difieren, las elecciones pueden tardar más, pero nunca se confirman dos ventas del mismo asiento.

**Fin de la oferta.** El líder calcula cuánto falta con su reloj (`LevantarVuelo.Clock`). Si después de un failover el líder queda en un nodo con el reloj corrido, el cierre se corre lo mismo. El cierre en sí es un comando del log: todos los miembros cierran en el mismo punto, aunque sus relojes digan otra cosa.

**Edad de la copia de contingencia.** `GET /flights/:id/location` en contingencia (`this_node`) muestra su atraso de dos formas:

- **En entradas del log** (`commit_index` contra `last_applied`): es un reloj lógico y no depende de ningún reloj de pared.
- **En milisegundos** (`age_ms`): la hora de **contingencia** menos la hora del **líder** guardada en el log. Si los relojes difieren, da cualquier cosa, incluso un número negativo: una copia "del futuro".

A `Seconds_Behind_Master` de MySQL le pasa algo parecido. El experimento está en [kubernetes.md](kubernetes.md), sección 6.

**Relojes desfasados a propósito.** Los contenedores comparten el reloj de la máquina, y Linux no deja correr el reloj de pared de un solo contenedor. Por eso el desfase se simula en la app: variable `CLOCK_SKEW_MS`, o en caliente con `sh k8s/contingencia.sh reloj <ms>`. Afecta solo al código que lee la hora con `Clock`, no a la hora que `ra` guarda en el log.

**El "last-write-wins" de las alertas no compara tiempo real.** DeltaCrdt usa `System.monotonic_time` del nodo que escribe, y el tiempo monotónico de Erlang arranca en el mismo valor en todas las VMs y crece con el tiempo que lleva prendida cada una. Cuando dos nodos escriben la misma alerta a la vez, gana la del nodo que lleva más tiempo prendido, no la más nueva. Ver límites.

---

## 18. Capacidad simulada y autoescalador del laboratorio

**Problema:** el autoescalado de Kubernetes (el HPA, [kubernetes.md](kubernetes.md) 5.6) mira la CPU de cada pod. En el laboratorio todos los pods corren en la misma notebook y comparten su CPU: lo que mide es la máquina, no el pod. Para verlo escalar habría que saturar la notebook entera, y con ella el lab, Docker, kind y el navegador. Encima la VM de Erlang, por defecto, gasta CPU girando mientras espera trabajo (espera activa), así que la medición exagera.

**Decisión: una capacidad simulada por nodo, y un autoescalador en el lab que mira esa utilización.** Las dos cosas vienen apagadas.

- **Capacidad** (`LevantarVuelo.Capacidad`): cada nodo atiende hasta N pedidos por segundo. Es un servidor con una cola "virtual" (solo se guarda cuándo se libera el nodo): cada pedido lo ocupa 1/N s, espera su turno durmiendo (`Process.sleep`, que no gasta CPU) y, si la espera pasaría de 0,5 s, se rechaza con 503 `saturated`. Un rechazo así es seguro: el pedido no llegó a Raft, no es un timeout. La utilización es qué parte de los últimos 10 s estuvo ocupado el nodo, de 0 a 100 %: la "CPU simulada".
- **Dónde se cobra:** solo los pedidos de los usuarios (reservar, comprar, consultar), una vez, en el nodo que atiende el vuelo (`Flights.local/2`). Es el primero del hash que tiene un miembro, casi siempre el líder (sección 7). Así la carga sigue a los vuelos, como el trabajo de verdad de Raft: el líder ordena y replica cada venta. Las consecuencias son las que se quieren estudiar: un pod nuevo suma capacidad recién cuando el rebalanceo le pasa liderazgos, y un vuelo caliente satura el nodo de su líder aunque haya más pods.
- **Cambiarla en caliente:** `POST /debug/capacity` (falla `capacity` del lab) la fija en todos los nodos conectados. Un nodo que arranca la copia del vecino que lleva más tiempo prendido (durante su primer minuto); así los pods que suma el autoescalador nacen con la misma capacidad. `CAPACITY_PER_S` da el valor inicial (0).
- **Autoescalador del lab** (`Lab.Autoscaler`, fallas `autoscaler_on` y `autoscaler_off`): cada 15 s hace la cuenta del HPA con la utilización promedio de los nodos principales listos: `pods = ⌈pods actuales × utilización / objetivo⌉`. No cambia si la razón está entre 0,9 y 1,1 (tolerancia). Los pods que todavía no midieron cuentan 0 % si quiere subir y 100 % si quiere bajar. El resultado queda entre 3 y un tope (5 por defecto, por la memoria de la máquina; como mucho 6). Frena igual que nuestro `hpa.yaml`: sube de a 1 pod cada 30 s y baja de a 1 por minuto, con una ventana de 2 minutos (usa lo máximo que quiso en ese rato). Escala con la misma función que la falla `scale`, así que anda en kind y en compose. Cada cuenta es un evento `autoscaler` con su decisión y, si no cambia, por qué.

**Mutuamente excluyente con el HPA.** Los dos querrían decidir cuántos pods hay: si uno está prendido, el otro no se prende y lo dice. Mientras cualquiera esté prendido, `scale`, `disaster` y `failback` fallan con "apagá el autoescalado primero" (sección 7 y kubernetes.md 5.6).

**Por qué en el lab y no en Kubernetes:** no hay que instalar nada. Es la cuenta del HPA hecha por un proceso del lab, que después llama a `kubectl scale` (o `docker compose up --scale`). Para estudiar la cuenta, el freno y lo que tarda un pod en ayudar, alcanza.

**Alternativa descartada: el HPA con una métrica propia.** El HPA acepta métricas "custom" o "external", pero necesita un adaptador (prometheus-adapter) y algo que junte las métricas (Prometheus): dos componentes más.

**Alternativa "de verdad", no implementada: KEDA.** Es un operador que escala según métricas externas (Prometheus, el largo de una cola, etc.) y arma el HPA por debajo. Es lo que se usaría en un cluster real con esta métrica. No lo instalamos por la memoria (la máquina anda justa con kind y 5 pods) y porque suma otra pieza que configurar.

**Alternativa descartada: CPU de verdad con un límite por pod** (`limits.cpu`). Cada pod tendría su techo, pero igual compartirían los núcleos de la notebook, y la carga del lab tendría que gastar CPU de verdad para llegar.

**Sin espera activa.** `ERL_FLAGS` lleva `+sbwt none +sbwtdcpu none +sbwtdio none` (k8s y compose): un scheduler de la VM que se queda sin trabajo se duerme enseguida en vez de girar un rato esperando. Cuesta un poco de latencia al despertar; a cambio, un nodo en reposo casi no usa CPU, que acá es la de todos.

**Lo que se midió en kind (2026-11-21):** con 40 pedidos/s por nodo y 60 pedidos/s en 12 vuelos, la cuenta dio 46 % con 3 pods y no cambió. A 100 pedidos/s pasó al 66 % y pidió un cuarto pod; el pod nuevo copió la capacidad de un vecino y recibió un liderazgo del rebalanceo en segundos. Pero el hash había repartido esos 12 vuelos 7, 5 y 0 entre los tres nodos: dos quedaron al 100 % rechazando pedidos (503 `saturated`) y el promedio, entre 53 y 57 %, dentro de la tolerancia, aun a 120 pedidos/s. Es lo que el promedio esconde. Con 24 vuelos a 120 pedidos/s el reparto salió más parejo: 72 % con 4 pods, quiso 5, el pod nuevo lideró 4 vuelos a los pocos segundos y la cuenta quedó en 56 a 58 %, sin rechazos.

**Costo y límites:**
- Es una simulación: el "trabajo" es dormir. No mide memoria, red ni el costo real de Raft, y un nodo saturado no se vuelve lento para lo demás (latidos, estado para el lab).
- La cola es por nodo: los vuelos que lidera un mismo nodo comparten su capacidad. El reparto depende del hash (sección 6): con pocos vuelos puede salir desparejo.
- Se cobra en el nodo que atiende el pedido antes de pasarlo a Raft. Si en ese momento el líder es otro (un pase de liderazgo en curso), `ra` reenvía el pedido y lo cobró el nodo equivocado.
- El autoescalador mira solo el promedio: un nodo saturado por un vuelo caliente puede quedar escondido (el experimento "¿Y si un vuelo está muy pedido?").
- Es un proceso del lab: si se reinicia el lab, vuelve apagado (la capacidad sigue en los nodos).

---

## 19. Borrar vuelos

**Problema:** cada carga del laboratorio crea vuelos nuevos (`LAB-<corrida>-<n>`) y nadie los borraba. Llegamos a 54 grupos Raft, y cada pod gastaba ~0,5 CPU sin carga: cada grupo tiene sus latidos (el líder le avisa a cada miembro que sigue vivo) y Membership lo revisa cada 2 s (sección 7), aunque nadie le compre nada. En la notebook se nota.

**Decisión: `Flights.delete/1` y `DELETE /flights/:id`**, que borra el grupo en todos sus miembros, con su log y sus datos:

- **Con líder:** `ra:delete_cluster/2`. Es un comando más del log: cuando cada miembro lo aplica, se apaga y borra su carpeta. El líder se borra último, cuando todos lo recibieron. Contesta `mode: orderly`.
- **Sin líder** (el grupo perdió la mayoría, como `LAB-78045-2`, sección 14): ningún comando se confirma, tampoco el de borrarse. Se borra a la fuerza el miembro de cada nodo que lo tenga (`ra:force_delete_server/3`). Contesta `mode: forced`.
- **Al final, un barrido:** se pregunta a cada nodo si le quedó algo y se lo borra a la fuerza. Cubre al líder que espera a un miembro que no contesta (con un miembro caído, `ra` lo deja esperando para siempre) y al miembro que Membership justo arrancó en otro nodo mientras se borraba el grupo.
- **Membership no se entera** de que un grupo se borra: si estaba cambiando sus miembros, el cambio falla (`noproc`, que se anota en debug) y en la vuelta siguiente el grupo ya no está en el nodo. Un pedido que llega a un miembro que se está borrando se trata como si ese nodo no lo tuviera (`{:shutdown, :delete}`), así que el cliente recibe 404.
- No hay nada más que limpiar: las alertas (`AlertIndex`) no apuntan a vuelos, y el estado del laboratorio se lee de lo que tiene cada nodo.
- Emite un evento `flight_deleted` con el modo, para el laboratorio.

**En el laboratorio:** al arrancar una carga, una vez creados los vuelos nuevos, borra los de cargas anteriores (si no puede crearlos, no borra nada: después de un desastre borraba los vuelos que atendía contingencia y después no podía crear los nuevos en la principal caída; ahora, con la principal sin pods listos, la carga va sola a contingencia) (los `LAB-` que no son de la corrida nueva; nunca otros), salvo que se pida dejarlos (`delete_old: false`, una casilla en el panel de la carga). También hay una acción ("Borrar los vuelos de cargas anteriores") y un link en la leyenda de los usuarios. Borra de a 4 vuelos a la vez, con un `DELETE` por vuelo.

**Una compra en curso:** si su comando entró al log antes que el de borrarse, se confirma, en un vuelo que enseguida deja de existir; si llegó después, el líder ya no lo acepta y el cliente recibe 503 o 404. Borrar un vuelo es cancelarlo sin avisarle a nadie: por eso el lab solo borra vuelos a los que nadie les pide. En un sistema real habría que cerrar el vuelo antes (que no venda más) y avisar a los que compraron.

**Límites:**

- **Borrar sin mayoría no es un acuerdo.** Raft no se entera: se borran los miembros que se alcanzan. Si el grupo perdió la mayoría por una partición, del otro lado puede quedar una mayoría con el vuelo vivo; al volver la red, su líder ve que faltan copias y las repone (sección 7). El vuelo "resucita".
- **Un miembro que no se alcanzaba** al borrar (un nodo aislado, contingencia con el enlace cortado) queda huérfano: sin líder, para siempre. Se borra repitiendo el `DELETE` cuando vuelve.
- **El átomo queda:** el nombre del grupo (`:"vuelo:<id>"`) sigue en cada nodo que tuvo un miembro (sección 13). Borrar y crear vuelos no libera átomos.
- **No hay permisos:** cualquiera que llegue a la API puede borrar un vuelo. Es un cluster de prueba, como los endpoints `/debug`.

---

## 20. Fallas de red de un nodo (laboratorio)

**Problema:** con matar pods solo se ven nodos que se caen del todo. Las fallas difíciles de un sistema distribuido son las parciales: un nodo vivo al que no se lo escucha, o que se escucha a medias. Kubernetes no las ve (el proceso anda, las sondas contestan) y Raft tiene que arreglarse solo.

**Decisión:** dos fallas en el laboratorio, con `iptables` en la máquina de kind donde corre el pod (como el corte de contingencia):

- **Aislar un nodo** (`isolate_node`): se descarta todo lo que va y viene entre ese pod y los otros pods (`10.244.0.0/16`). El laboratorio le sigue llegando por el NodePort.
- **Pérdida de paquetes** (`net_loss`, de 1 a 100 %): lo mismo, pero al azar (`-m statistic`). TCP reenvía lo perdido, así que se ve como demoras y cortes que van y vienen.
- **Curar** un nodo (`heal_node`) o todos (`heal_network`). Las reglas llevan el comentario `levantar-vuelo-red:<ip>:…`, y el laboratorio las lee de las máquinas en cada vuelta: lo que muestra es lo que de verdad está puesto, aunque el laboratorio se reinicie.

**Lo que se vio en kind** (3 vuelos a 20 pedidos/s):

- **Aislando al líder de los 3 vuelos:** en ~5 s los otros nodos eligieron líderes con término 2. El aislado siguió diciendo "soy líder" con término 1: el dashboard lo marca como "con dos líderes". Al curarlo volvió, se puso al día, y el rebalanceo le devolvió los liderazgos, con términos más altos.
- **Con 90 % de pérdida:** en menos de 10 s se eligieron otros líderes. El nodo aparecía y desaparecía, y cada vez que se lo escuchaba seguía creyéndose líder con un término viejo.

**La vista del laboratorio con un nodo aislado:** el estado lo cuenta el pod que contesta, y el Service elige uno. Si le toca al aislado, ese pod solo se ve a sí mismo, y la vista saltaría según a quién le tocó. El laboratorio pregunta otra vez con conexiones nuevas cuando el que contesta ve menos nodos de los que Kubernetes da por listos, y usa la vista que más nodos alcanza. Si de paso escuchó al aislado, suma lo que él dice de sí mismo (`Lab.Cluster.best_snapshot/3`).

**Límites:**

- **No hay latencia de verdad.** El kernel de Docker Desktop (WSL2) no trae `netem` (`tc qdisc … netem delay`), que es lo que se usa en Linux para agregar demora. La pérdida de paquetes la reemplaza a medias: se parece a una red mala, no a una lenta y estable.
- **Lo que cree el aislado se ve a veces:** solo cuando una de las preguntas del laboratorio le toca a él.
- **En compose no están:** usan la red de las máquinas de kind.

---

## Límites conocidos

| Límite | Qué pasa | Por qué lo aceptamos |
|---|---|---|
| **Dos nodos principales caídos** | Con 1 de 3 votantes no se confirma ni se lee nada (503). Contingencia no ayuda: no vota. | Es la elección CP. Si la región entera se perdió, se declara el desastre. |
| **Se pierden los 3 pods principales** | Sus logs se borran con los pods (`emptyDir`). Lo único que queda es la copia de contingencia, con lo que le haya llegado. | Para eso está contingencia. Sin contingencia, haría falta un disco persistente por pod (StatefulSet). |
| **Ventas perdidas en un desastre (RPO)** | Lo que la región principal confirmó y no llegó a contingencia no existe después de promoverla. | Es el costo de que contingencia no vote: no frena las ventas. Se ve en `this_node` cuántas entradas va atrasada. |
| **Cerebro partido si se promueve sin apagar** | Dos líderes venden el mismo vuelo. | La promoción es manual y el script apaga primero la región principal. Automatizarla necesitaría un tercer sitio que desempate. |
| **Un átomo por vuelo** | Cada vuelo creado deja un átomo en los nodos donde tiene miembros, y Erlang no los libera. Borrar el vuelo tampoco (sección 19). El límite por defecto es ~1 millón de átomos por VM. | Es lo que hace RabbitMQ con sus colas. Los `GET` de vuelos inventados no crean átomos. |
| **Latidos de fondo** | Cada grupo Raft manda sus propios latidos, aunque no haya ventas, y Membership lo revisa cada 2 s. Con 54 grupos, cada pod de kind gastaba ~0,5 CPU sin carga. | Los vuelos que no se usan se borran (sección 19); el lab borra los de cargas anteriores al arrancar otra. `ra` está pensado para miles de grupos por nodo. |
| **Avisos repetidos o perdidos al cambiar de líder** | Un efecto puede ejecutarse dos veces o ninguna si el líder cambia justo (sección 4). | Los avisos ya eran best-effort. |
| **"Last-write-wins" entre nodos** | Si dos nodos escriben al mismo tiempo la misma alerta con datos distintos, gana la del nodo que lleva más tiempo prendido, no la más nueva (sección 17). | Hacen falta dos `POST /alerts` concurrentes con el mismo id en nodos distintos. Arreglarlo pide un timestamp comparable entre nodos (un reloj híbrido, HLC) dentro de DeltaCrdt. |
| **Reloj de cada nodo y fin de la oferta** | El líder calcula el cierre con su reloj. Si los relojes difieren, después de un failover el vuelo cierra antes o después. | En Kubernetes con varias máquinas, NTP deja la diferencia en milisegundos. |
| **Sin latencia entre sitios** | No se puede simular la latencia entre países en esta máquina: el kernel de Docker Desktop no trae `netem`, y Raft viaja por la distribución de Erlang, que no se puede demorar desde la app. Sí se pueden simular cortes (`contingencia.sh cortar`). | Para medir latencia hace falta una VM con Linux o máquinas reales en otras regiones. |
| **Sin límite de carga por vuelo** | Se sacó el límite de mailbox del FlightServer. `ra` agrupa los comandos, pero no medimos qué pasa con un vuelo muy demandado. | Queda para las pruebas de carga del laboratorio. |
| **Vuelo inexistente durante un corte** | Mientras Erlang no da por caído a un nodo que no contesta (~1 minuto), un `GET` de un vuelo que no existe tarda ~3 s y da 503 en vez de 404: no se puede asegurar que no lo tenía ese nodo. | Es preferible a contestar "no existe" sin saberlo. |
| **Sin altas durante un desastre** | Con la región principal perdida, contingencia sigue vendiendo los vuelos que tenía, pero no puede crear vuelos nuevos: hacen falta nodos principales para sus miembros. | Volver a la región principal (failback) lo resuelve. |
| **Nodos de diagnóstico** | Un `iex --remsh` común se vuelve un nodo más del cluster y puede recibir miembros. | Para inspeccionar, conectarse con `--hidden`. |
| **Bajar varios pods a la vez** | Al apagarse, un nodo entrega sus liderazgos pero no sus copias: esas se reponen después, en otro nodo. Si se van dos pods con copias del mismo vuelo antes de que se repongan, el vuelo queda sin mayoría (un `kubectl scale` de 5 a 3, o de 3 a 1). | Esperar a que las copias se muevan antes de irse sería un "drain" de Raft. Alcanza con bajar de a un pod y dar tiempo entre uno y otro. |
| **Apagado de golpe** | Si el pod se cae o lo matan sin SIGTERM (`kill -9`, la máquina se apaga), no hay entrega: sus vuelos esperan la elección. Tampoco si el otro miembro no tenía el log al día: `ra` no le pasa el liderazgo. | Es el caso de siempre; la entrega solo ahorra la espera en un apagado ordenado. |
| **Autoescalado con una CPU simulada** | El autoescalador del lab mira una capacidad que fijamos nosotros, no la CPU de verdad, y solo el promedio: un nodo saturado por un vuelo caliente queda escondido (sección 18). | Todos los pods comparten la CPU de la notebook: el HPA mediría la máquina. Con métricas de verdad, KEDA. |
| **Actualizar con muchos vuelos** | Un pod nuevo no se declara listo hasta que ningún vuelo espera una reparación, con un tope de 3 min (sección 14). Si una reparación no termina, pasado el tope Kubernetes sigue y algún vuelo puede quedar con 1 de 3. | Sin tope, una reparación trabada frenaría la actualización para siempre. El log y el lab avisan cuando se llega al tope. |
| **Borrar un vuelo sin mayoría** | Se borra a la fuerza nodo por nodo; Raft no se entera. Si del otro lado de una partición quedaba una mayoría, el vuelo sigue vivo allá y repone sus copias. Un miembro que no se alcanzaba queda huérfano (sección 19). | El laboratorio solo borra vuelos viejos que nadie usa. Repetir el `DELETE` borra lo que quedó. |
| **Rebalanceo sin memoria** | El rebalanceo sigue a los nodos vivos de cada momento. Si un nodo entra y sale seguido, las copias van y vienen; el freno limita cuántas por vuelta, no las evita. Tampoco limita cuántas copias están copiando a la vez, solo cuántas empiezan por vuelta. | Con nodos estables no pasa. Un sistema real espera un rato antes de dar por nuevo a un nodo (histéresis). |
---

## Pendiente para la entrega final

| Tema | Notas |
|---|---|
| Laboratorio: ver y estresar el cluster | Dashboard con los grupos Raft, generador de carga, inyección de fallas y verificador de invariantes (que nunca se venda de más ni se pierda una venta confirmada) |
| Métricas con Prometheus y Grafana | `ra` publica contadores por grupo (seshat) |
| Inbox persistente de notificaciones | Hoy los avisos son best-effort |
| Autoscaling | El rebalanceo ya está (secciones 6 y 7): los nodos nuevos reciben copias y lideran su parte, y un nodo que se apaga entrega sus liderazgos. Para estudiarlo hay un autoescalador en el lab con una capacidad simulada por nodo (sección 18), medido en kind el 2026-11-21; el HPA por CPU sigue como opción (`sh k8s/autoscale.sh on`, ver kubernetes.md 5.6). Los dos suben de a un pod cada 30 s y bajan de a uno por minuto (ver "Bajar varios pods a la vez"). Con métricas reales: KEDA |

# Plan — Checkpoint Raft

Este documento cuenta por qué pasamos de la réplica hecha a mano a Raft, cómo lo dividimos en etapas y qué se verificó en cada una. El plan del checkpoint 2 (quórum, épocas, Plug y SSE) sigue en [checkpoint-kubernetes/docs/plan.md](../../checkpoint-kubernetes/docs/plan.md).

## Índice

1. [Por qué Raft](#1-por-qué-raft)
2. [Qué modelamos: una región y un sitio de contingencia](#2-qué-modelamos-una-región-y-un-sitio-de-contingencia)
3. [Decisiones](#3-decisiones)
4. [Etapas y verificación](#4-etapas-y-verificación)
5. [Lo que quedó abierto](#5-lo-que-quedó-abierto)

---

## 1. Por qué Raft

La réplica de `checkpoint-kubernetes` ya era casi Raft: un primario por vuelo que confirma con quórum de 2 de 3, épocas que funcionan como términos y un reclamo que es la fase 1 de Paxos. La diferencia de fondo era **quién elige al primario**: lo hacía Horde, cuyo registro es AP (un CRDT). Las épocas existían para frenar al segundo primario que Horde a veces levantaba.

Varios límites conocidos venían de esa combinación:
- el vuelo huérfano;
- el nombre perdido en el registro;
- las lecturas viejas de un primario aislado.

Con Raft, el líder lo eligen los miembros con sus votos: un solo mecanismo elige y protege.

Usamos `ra`, la librería de RabbitMQ, y no un Raft propio, por tres motivos:
- **Nadie escribe su propio consenso:** es muy fácil equivocarse.
- **`ra` está probada con Jepsen.**
- **Está hecha para miles de grupos por nodo:** RabbitMQ crea uno por cada cola.

El protocolo anterior queda en `checkpoint-kubernetes` como evidencia de que entendemos qué hace Raft por dentro.

## 2. Qué modelamos: una región y un sitio de contingencia

Antes de simular "varios países" nos preguntamos cómo se despliegan los sistemas reales en varios países. Hay tres formas:

| Forma | Cómo es | Qué tan común |
|---|---|---|
| 1. Una región y un sitio de contingencia | Todo se escribe en un lugar y se copia a otro para recuperarse de un desastre | La más común (bancos, sistemas de reservas de aerolíneas) |
| 2. Cada dato tiene una región dueña | Una celda por país o ciudad, que casi no habla con las otras | Común en empresas grandes que operan en varios países (delivery, viajes en auto) |
| 3. Activo-activo global | Consenso entre regiones (Spanner) o última escritura gana (DynamoDB Global Tables) | Rara y cara |

Elegimos la **forma 1**:
- **Región principal:** 3 nodos, como 3 zonas de disponibilidad a ~1 ms entre sí. Cada vuelo tiene ahí su grupo Raft.
- **Sitio de contingencia:** en "otro país". Recibe todo como miembro que no vota, y se promueve a mano si se pierde la región.

Así funcionan, en líneas generales, los sistemas de reservas de las aerolíneas: el inventario de cada vuelo tiene una sola autoridad, en un datacenter principal con uno de contingencia.

**Por qué contingencia no vota:** con dos sitios no hay reparto de votos que sobreviva a perder cualquiera de los dos (ver [tradeoffs](tradeoffs.md), sección 9).

## 3. Decisiones

| Decisión | Detalle en tradeoffs |
|---|---|
| Un grupo Raft de `ra` por vuelo, con 3 miembros que votan | Secciones 2 y 3 |
| La máquina de estados es determinista; los avisos son efectos del líder | Sección 4 |
| El primer comando del log crea el vuelo | Sección 4 |
| El fin de la oferta es un timer del líder, que agrega un comando al log | Secciones 4 y 17 |
| Lecturas consistentes | Sección 5 |
| Rendezvous hashing solo para elegir dónde crear y a quién sumar | Sección 6 |
| `Membership`: los nuevos entran como `promotable`; se suma el reemplazo antes de sacar al caído; se sacan los fantasmas | Sección 7 |
| El log en disco, en un `emptyDir` | Sección 8 |
| Contingencia como `non_voter`, promoción manual y failback automático | Sección 9 |
| Relojes desfasados simulados en la app (`Clock`) | Sección 17 |

## 4. Etapas y verificación

### Etapa 1: la máquina de estados en un nodo

- [x] `FlightMachine` (comandos, efectos, timer, fotos del log) y `Flights` (API y ruteo). Se sacaron Horde, `ReplicaStore`, las épocas y el `FlightServer`.
- [x] **Tests de un nodo:** 84 tests verdes, entre ellos los nuevos de la máquina y de la API. Lo que cubren:
  - el cierre por fin de oferta;
  - la recuperación del log cuando se mata el proceso del vuelo;
  - que un `GET` de un vuelo inexistente no crea átomos.
- [x] **A mano:** se apagó y se volvió a arrancar el nodo; el vuelo volvió con sus compras, leídas del disco, en un término nuevo.

### Etapa 2: el cluster

- [x] **`Membership`**, con su decisión como función pura y testeada.
- [x] **Tests multi-nodo** con `:peer` (`cluster_test.exs`), 9 en total:
  - muere el líder: hay otro en un término mayor y no se pierde ninguna venta;
  - CP con un solo nodo vivo;
  - un nodo nuevo reemplaza a uno caído: copia y después vota;
  - alertas entre nodos;
  - avisos entre nodos;
  - contingencia copia como `non_voter`;
  - contingencia no cuenta para el quórum;
  - desastre: contingencia sigue vendiendo con lo que tenía;
  - failback: vuelve la región principal, recupera los vuelos y contingencia deja de votar.

### Etapa 3: contingencia en Kubernetes

- [x] **Manifiestos y scripts:**
  - `k8s/kind.yaml`: 5 máquinas, con la etiqueta `sitio`;
  - `k8s/app/6-contingencia.yaml`;
  - el volumen `emptyDir` en los dos Deployments;
  - `k8s/contingencia.sh`: `cortar`, `unir`, `reloj`, `desastre`, `promover`, `volver`.
- [x] **La imagen se arma** (`docker build`).
- [x] **Prueba con contenedores reales.** Se corrió la imagen en 4 contenedores de Docker (3 principales y contingencia), con el mismo descubrimiento por DNS:
  - el vuelo quedó con 3 votantes y contingencia al día;
  - matar al líder: el vuelo volvió a responder en ~0,5 s, con otro líder y la compra intacta;
  - reiniciar el contenedor del líder viejo: volvió con su log y su misma IP, y se puso al día como seguidor;
  - **corte real** del enlace con contingencia (`iptables` en su red, la misma lógica que `contingencia.sh cortar`): la región principal siguió vendiendo y contingencia quedó una entrada atrás;
  - **desastre:** con la región principal apagada, contingencia, promovida, siguió vendiendo. La venta hecha durante el corte no estaba: el RPO, visto en vivo (quedaron `r1` y `r3`, sin `r2`);
  - **failback** con 3 contenedores nuevos que recibieron las IPs de los viejos: terminaron con 3 votantes principales, el líder en la región principal y contingencia otra vez como `non_voter`.
- [x] **Dos lecciones de esa prueba:**
  - **`docker pause` no corta la red.** El kernel guarda los paquetes del contenedor congelado y se los entrega al descongelarlo. Para simular un corte hace falta `iptables`, como hace `contingencia.sh cortar`.
  - **Un `timeout` no quiere decir "no se aplicó".** Una reserva que dio `timeout` antes de promover contingencia quedó esperando un líder y se aplicó después.
- [x] **Tres bugs que encontró esa prueba, ya corregidos:**
  - **Los contenedores nuevos recibieron las IPs de los viejos**, o sea, los mismos nombres de nodo. Quedaban anotados como miembros sin proceso: "fantasmas". `Membership` ahora los detecta, los saca y los vuelve a sumar.
  - **`Membership` contaba a los `promotable` como votantes** para decidir a quién sacar. En el failback, contingencia se sacó a sí misma antes de que los nuevos terminaran de copiar, y el grupo quedó sin votantes. Ahora para sacar solo cuentan los que ya votan. Los dos casos tienen tests.
  - **Contingencia se conectaba a los nodos nuevos antes de que terminaran de arrancar** (los ve por DNS apenas arranca la VM). Intentaba sumarles un miembro y fallaba con `:undef`, porque `ra` todavía no estaba cargada. Ahora `Membership` solo cuenta como vivos a los nodos que ya terminaron de arrancar.
- [ ] **Levantar el cluster de kind de 5 máquinas y correr los experimentos de [kubernetes.md](kubernetes.md).** No se hizo: hacen falta ~2 GB libres en Docker y la máquina de prueba tenía otros proyectos corriendo.

### Etapa 4: documentación

- [x] [tradeoffs.md](tradeoffs.md), [kubernetes.md](kubernetes.md), el README del checkpoint y este plan.
- [x] Postman: el test de `/location` ahora mira el líder y los miembros.

## 5. Lo que quedó abierto

- **Probar en kind:** los experimentos de contingencia de [kubernetes.md](kubernetes.md), sección 6.
- **Laboratorio** para ver y estresar el cluster ([laboratorio.md](laboratorio.md)). Las fases 1 (lo que expone la app en `/debug`) y 2 (el backend, [lab/](../lab/README.md)) están hechas. Faltan:
  - dashboard;
  - verificador de invariantes (que nunca se venda de más ni se pierda una venta confirmada).
- **Latencia entre sitios:** necesita una VM con Linux (el kernel de Docker Desktop no tiene `netem`).

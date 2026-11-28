# Dashboard del laboratorio (fase 3) · Diseño

**Estado:** diseño aprobado por secciones el 2026-11-17. El paso siguiente es el plan de implementación, en `docs/superpowers/plans/`.

**Para retomar sin la conversación** alcanza con este documento y tres referencias:

| Referencia | Qué es |
|---|---|
| `lab/priv/static/glosario.html` (servido en `/glosario`) | **Fuente de verdad visual.** Símbolos, colores, estados, los seis niveles de profundidad y la estética, con dibujos. Si este documento y el glosario no coinciden en un símbolo, manda el glosario. |
| `2026-11-17-dashboard-laboratorio/maqueta-aprobada.html` | La pantalla aprobada (v3) en tres momentos: al entrar, cuando cae un nodo y con un vuelo elegido. |
| `2026-11-17-dashboard-laboratorio/maqueta-detalle-tecnico.html` | Versión anterior (v2). Vale **solo** su paso 3 (el panel "Ver detalle técnico") y la tabla final "Dónde quedó cada cosa". Los pasos 1, 2 y 4 los reemplaza la v3. |

Abreviaturas:
- **§R:** una sección del resumen de estudio (`C:\ariel\facu\iasc\repaso-arquitecturas-concurrentes.html`).
- **§T:** una sección de `docs/tradeoffs.md`.

---

## 1. Para qué es

**Objetivo:** estudiar los conceptos de la materia viéndolos en vivo sobre el TP. No es para presentar ni para medir rendimiento.

**Cómo se usa:**
- una vista viva que se explora libremente;
- experimentos guiados para repasar un tema puntual.

**Temas, por prioridad:**
1. Raft.
2. Consistencia y CAP.
3. Fallas y recuperación.
4. Tiempo y orden, como módulo secundario.

**Qué se muestra y cómo:**
- **Datos:** todo lo que aparece como dato es real.
- **Lo interno de Raft:** los votos, los latidos y la replicación entre miembros no se miden uno por uno. Se muestran como ilustración didáctica, en estilo lápiz y marcada "✎ ilustración".
- **Entorno principal:** kind. La capa de Kubernetes es parte del dibujo: máquinas → pods → nodos de Erlang, y los reemplazos.

**Supuestos:**
- Lo usa una sola persona, en Chrome o Edge, en una laptop de 1280 px de ancho o más.
- La interfaz está en castellano y solo tiene tema claro. Los colores son tokens en `:root`, así que se puede sumar un tema oscuro después.

**Criterios de éxito:**
1. Al abrir el dashboard, en unos segundos se entiende qué hay: regiones, nodos, qué vuelos atiende cada uno y cómo están.
2. Se puede matar a un líder, pausar y recorrer la elección paso a paso, con la explicación de qué pasó y por qué.
3. Raft, CAP y fallas tienen cada uno al menos un experimento guiado que lo muestra en vivo y cierra con una pregunta tipo examen.
4. Nada de lo que aparece como dato es inventado. Lo deducido se marca como deducido y lo ilustrado, como ilustración.

---

## 2. Principios de diseño

Una primera pantalla con todo a la vista se rechazó por demasiado compleja: para usarla había que saber qué buscar. Por eso:

1. **El diagrama es la pantalla.** Todo lo demás está cerrado hasta que se pide.
2. **Al entrar no hay nada elegido.** Se ven las regiones, sus nodos, los vuelos que atiende cada nodo y cómo anda cada cosa. Nunca hay foco automático en un vuelo.
3. **Un clic, un paso más.** Cada clic abre una sola cosa y `Esc` vuelve un paso.
4. **Primero palabras comunes.** "Funcionando", "copia al día". El término técnico aparece al profundizar, con su `?`.
5. **Lo que pasa se ve donde pasa.** El nodo cambia y lo cuenta él mismo en un globo, no un panel aparte.

**Lenguaje visual.** Son cinco reglas; el vocabulario completo está en el glosario.

| Regla | Significado |
|---|---|
| **Forma** = qué es | Máquina: rectángulo con luces. Nodo: tarjeta redondeada. Vuelo: ficha. Enlace: línea. Service: píldora. |
| **Borde** = si vota | Lleno: vota. Con barra: se está poniendo al día. Punteado: copia sin voto. |
| **Color** = estado | Verde: bien. Ámbar: atención. Rojo: falla. Gris: no se sabe. Violeta: sin respuesta. Azul: vuelo elegido. |
| **Movimiento** = pasa algo | Parpadeo: buscando líder. Partículas: pedidos. Borde que corre: arrancando. |
| **Tinta** = medido, **lápiz** = ilustración | Los dibujos ilustrativos usan trazo de lápiz (filtro SVG) y llevan "✎ ilustración". |

**Tokens de color**, los mismos del glosario:
```
--paper:#fbfaf7; --ink:#1f2430; --muted:#6b7280; --line:#e4e6eb;
--acc:#2b62d9; --acc-soft:#e3ebfc;
--ok:#2f9e5b; --warn:#c98500; --bad:#d64545; --unk:#9aa0a6; --unc:#a347d1;
--pencil:#7d8590
```

Con `prefers-reduced-motion` no hay parpadeos ni partículas. El estado se ve igual, por el color y el grosor de las líneas.

---

## 3. Arquitectura

**Frontend:**
- **Tecnologías:** Preact + htm, sin paso de compilación, con las librerías copiadas en `lab/priv/static/vendor/` y una versión fija. El diagrama es SVG y las animaciones son CSS, más un único bucle `requestAnimationFrame` para las partículas.
- **Cómo se sirve:** lo sirve el backend del lab (`127.0.0.1:4280`). No usa npm ni internet en tiempo de ejecución.
- **La grabación vive en el navegador.** El dashboard guarda los estados y los eventos que llegan por `/api/events`, de los últimos 10 minutos. Pausar y rebobinar es dibujar un estado grabado. El backend no guarda historia.

**Flujo de datos:**

```
app (cada nodo)                        lab (Elixir, 127.0.0.1:4280)                 navegador
/debug/cluster  ── cada 1 s (0,5 s) ─▶ Cluster ─┐
/debug/events   ── SSE ──────────────▶ Upstream ┤
                                       Load ────┼─▶ EventHub ─▶ /api/events (SSE) ─▶ stream ─▶ recorder (10 min)
                                       Chaos ───┘   (+ lab_at, lab_seq)                              │
                                                                                     instante t ─────┤ (en vivo: t = ahora)
                                                                                                     ▼
                                                                       model/view (estado en t + eventos ≤ t + selección)
                                                                                                     ▼
                                                                                  ui (Preact: diagrama, paneles, globos)
```

**Regla central:** lo que se ve es una función pura de tres cosas: el estado grabado en el instante `t`, los eventos hasta `t` y lo que eligió el usuario. En vivo, `t` es ahora. Eso es lo que permite pausar y rebobinar sin código aparte.

**Alternativas descartadas:**
- **JavaScript puro:** actualizar el DOM a mano con línea de tiempo, paneles y animaciones lleva a mucho código frágil.
- **Phoenix LiveView:** arma la vista en el servidor y pelearía contra rebobinar y animar cuadro por cuadro. Además suma Phoenix.

---

## 4. La pantalla

### 4.1 Barra superior

Está siempre visible y no ocupa más de una línea:

```
Levantar Vuelo · lab  ● kind  │ Vuelos 6 · 1 buscando líder │ ▶ Carga 40/s │ ⚡ Fallas │ 🧪 Experimentos │ ⏸ │ ?
```

- **`● kind`:** el entorno y la conexión.
  - Verde: conectado.
  - Gris parpadeando: reconectando el stream.
  - Rojo: el lab no llega al cluster (`cluster_error`).
- **Vuelos:**
  - La cantidad, más un resumen de problemas ("· 1 buscando líder", "· 2 no pueden vender").
  - Un clic abre el panel Vuelos (§4.6).
  - Con un vuelo elegido, el botón pasa a ser "Vuelo AR1 ✕".
- **Carga:** "▶ Carga" cuando está parada y "■ Carga 40/s" cuando corre. Un clic abre el panel Carga.
- **⚡ Fallas** y **🧪 Experimentos** abren su panel.
  - Mientras corre un experimento, el botón muestra "🧪 paso 2 de 4".
- **⏸:** pausa (§6).
- **`?`:** abre el glosario (`/glosario`) en una pestaña nueva.

### 4.2 El diagrama al entrar

Ver el momento 1 de la maqueta aprobada.

- **Usuarios**, arriba: el ícono de usuarios y una frase como "40 pedidos/s a los vuelos #1 a #3" o "38 pedidos/s a los vuelos #1 a #3 · 2 sin respuesta". Si en el cluster quedan vuelos de cargas anteriores, una segunda línea: "en gris, vuelos de cargas anteriores: nadie les pide · borrarlos". "borrarlos" es un link (no está en una reproducción) que corre la acción `delete_old_flights` (§8.2, punto 12).
- **Región principal**, a la izquierda y grande:
  - un recuadro con el título "REGIÓN PRINCIPAL";
  - adentro, una **tarjeta por pod**, que es un nodo de Erlang;
  - debajo, la **frase de estado** de la región.
- **Contingencia**, a la derecha:
  - un recuadro con su único nodo;
  - la frase de estado ("En espera · no atiende");
  - "Respaldo de N vuelos" con el estado de la copia ("copia al día", "atrasada 40 ventas", "sin enlace").
  - Una línea "copia" une las dos regiones. Se dibuja cortada (✕ roja) cuando el enlace está cortado.
- **Tarjeta de nodo:**
  - una por **pod** (en compose, por contenedor), unida a su nodo de Erlang cuando ya lo tiene. Así se ve el ciclo de vida entero del pod, desde que Kubernetes lo crea hasta que se va (§4.3), aunque todavía no tenga IP;
  - el nombre ("nodo 1.2") y su estado en palabras ("funcionando"). Mientras el pod no tiene IP, el nombre es el del pod abreviado ("pod …x7k2");
  - adentro, las **fichas de los vuelos que lidera**;
  - de 1 a 6 nodos principales (la acción `scale` va de 0 a 6). Con 0, la región dice "Apagada".
  - Las tarjetas principales van **siempre en una fila**. Con 4 nodos o más la región se ensancha (el diagrama pasa de 1000 de ancho y el navegador lo escala). Con dos filas, las líneas de los usuarios pasaban por detrás de las tarjetas de arriba y no se veía a qué vuelo iban.
  - Dentro de la tarjeta van primero los vuelos de la carga actual, así su línea llega justo arriba de su ficha.
- **Ficha de vuelo** (48×54):
  - el nombre corto;
  - un punto de estado;
  - los pedidos/s o la palabra de estado ("agotado", "buscando líder");
  - una barrita de asientos vendidos;
  - en gris si es de una **carga anterior**: cada carga del lab crea sus vuelos, y los de las cargas viejas siguen en el cluster sin recibir pedidos.
- **Líneas usuario → vuelo:**
  - una por vuelo, desde Usuarios hasta el borde de arriba de su tarjeta, donde termina en una **etiqueta con el nombre del vuelo** ("#1"), justo encima de su ficha. La línea no entra a la tarjeta: pasaría por el nombre del nodo y por encima de las fichas de la primera fila. Si no se puede alinear (fichas compactas o en segunda fila), las etiquetas se reparten a lo ancho y el nombre dice cuál es cuál. Un clic en la etiqueta elige el vuelo;
  - el grosor es proporcional a los pedidos/s, entre 1 y 8 px;
  - las partículas son verdes si el pedido tuvo respuesta, rojas si fue error y violetas si quedó sin respuesta.
  - Al entrar **no** se dibujan relaciones internas: ni el Service, ni el reenvío al líder, ni las copias.
- **Muchos vuelos:**
  - con más de 6 fichas en un nodo, las fichas se vuelven compactas (solo el punto y el nombre) y se agrega un "+N";
  - las líneas de esos vuelos se juntan en una por nodo, con la etiqueta "N vuelos".
- **"☐ Ver máquinas (Kubernetes)"**, en una esquina del diagrama:
  - dibuja las máquinas de kind como rectángulos con luces, con sus pods adentro;
  - con eso se ve, por ejemplo, "nodo 1.2 corre en worker 2";
  - una máquina puede estar prendida, **cerrada a pods nuevos** (vaciada con drain, hasta reabrirla) o apagada;
  - en compose no aparece, porque no hay máquinas.
- **La primera vez** sale un aviso: "Clic en una región, un nodo o un vuelo para ver más". No vuelve a salir; se guarda en `localStorage`.

**Nombres cortos:**
- **Nodo:** la parte después de `@`. Si es una IPv4, sus dos últimos octetos: `levantar@10.244.1.2` → "nodo 1.2".
- **Vuelo de la corrida de carga actual:** `LAB-<corrida>-<n>` → "#n".
- **Vuelo de una corrida anterior:** los tres últimos dígitos de la corrida y `-n`, por ejemplo "345-1".
- **Cualquier otro vuelo:** hasta 5 caracteres.
- El nombre completo aparece en el tooltip y en los paneles.

### 4.3 Estados, y de dónde sale cada uno

Todo se calcula en `js/model/view.js` a partir del estado grabado. Ver §8 para los campos nuevos.

**Nodo: el ciclo de vida del pod.** Se cruzan dos fuentes: la topología (el pod, cada 3 s) y el snapshot (el nodo de Erlang, cada 1 s). Se unen por `erlang_node`.

```
arrancando ──▶ funcionando ──▶ apagándose ──▶ se apagó (rastro gris, se va)
                    │   ▲
                    ▼   │
                no contesta
                    └──────── caído (falla, rojo) ────────┘
```

| Estado | Cuándo | Dibujo |
|---|---|---|
| arrancando | Desde que el pod existe hasta que su nodo de Erlang responde con `ready: true`. El subtexto dice el paso: "esperando máquina" (sin `machine`), "creando el contenedor en worker 2" (sin IP o `waiting: ContainerCreating`), "uniéndose al cluster" (con IP, Erlang todavía no responde o `ready: false`), "espera que se reparen N vuelos" (responde, pero el pestillo de `/ready` sigue cerrado: `readiness.open: false`, §8.1) o "reiniciando: vuelve con su log" (`restarts` subió, o `waiting: CrashLoopBackOff`). | borde que corre, "todavía sin vuelos" si no guarda ninguna copia |
| funcionando | `reachable` y `ready`, y el pod no se está borrando. | borde lleno, verde |
| no contesta | Está en el snapshot con `reachable: false`: conectado, pero no respondió a tiempo. | gris, "no contesta …" parpadeando |
| apagándose | El pod tiene `terminating: true` (Kubernetes lo está borrando a propósito) y Erlang todavía responde. El motivo sale de la última acción del lab sobre ese pod o su máquina, de los últimos 60 s: "vaciaste worker 2", "bajaste a 1 réplica", "borraste el pod". Si no hay ninguna, "Kubernetes lo está sacando". Va marcado "≈ deducido". | borde que corre al revés, ámbar. Sus vuelos siguen ahí hasta que se va. |
| se apagó | Pasó por "apagándose" y después desapareció del snapshot o de la topología. | rastro gris en lápiz durante 10 s; no es rojo |
| caído | Dejó de estar en el snapshot sin haber pasado por "apagándose": se cayó, lo mataron de golpe (`kill_leader`, `kill_pod` con `force`) o se apagó su máquina. | rojo punteado, "caído hace N s". Se va 10 s después de que su pod desaparece de la topología. |
| sin datos | El lab no pudo leer el estado del cluster (`cluster_error`): que un nodo no aparezca no dice nada de él. | gris, "sin datos", como "no contesta" pero quieto |

**Vuelo:**
- Un vuelo **vive en** los nodos que reportan un miembro de su grupo.
- Su **responsable** es el nodo que reporta `raft_state: leader`.
- Si no hay ninguno, la ficha queda en el último nodo que fue responsable según la grabación. Si nunca se vio un líder, queda en el primer miembro.

| Estado | Cuándo | Dibujo |
|---|---|---|
| vendiendo | Tiene líder y `sales.status = open`. | punto verde, pedidos/s |
| agotado / cerrado | Tiene líder y `sales.status` es `sold_out` o `expired`. | punto gris, la palabra |
| buscando líder | Ningún miembro es líder y los votantes vivos son mayoría. | ámbar parpadeando |
| no puede vender | Los votantes vivos no son mayoría. | rojo; la línea se vuelve violeta si hay pedidos sin respuesta |
| se mudó | El líder cambió de nodo hace menos de 5 s. | La ficha se desliza a su nodo nuevo (600 ms) y deja el rastro en lápiz "X se mudó". |

Si el snapshot no trae `sales` (el líder no contestó a tiempo), la ficha muestra el último valor conocido o "—".

**Votantes y mayoría:**
- **Miembros:** la lista `members` que reporta el líder (§8.1), con el tipo de cada uno. Si ahora no hay líder, se usa la última lista grabada.
- **Votantes:** los miembros de tipo `voter`.
- **Vivos:** los que están en un nodo `reachable`.
- **Mayoría:** `floor(votantes/2) + 1`.
- **Copia perdida:** un miembro de la lista cuyo nodo ya no responde o no está en el snapshot.

**Frase de la región principal**, en este orden de prioridad:

| Situación | Frase |
|---|---|
| no hay nodos principales y contingencia fue promovida | "Apagada · contingencia atiende" |
| no responde ningún nodo | "Sin respuesta" (gris) |
| hay vuelos que no pueden vender | "N vuelos no pueden vender" (rojo) |
| hay nodos caídos | "Funcionando con X de Y nodos" (más "· N vuelos buscando líder" si hay) |
| hay pods arrancando | se agrega "· Kubernetes está levantando N pods" |
| hay pods apagándose | se agrega "· Kubernetes está apagando N pods" |
| todo bien | "Funcionando · atiende todos los pedidos" |

"Y" es la cantidad de réplicas deseadas del Deployment (§8). En compose es la cantidad de nodos vistos.

**Frase de contingencia:**
- **En espera:** "En espera · no atiende".
- **Promovida:** "Atiende sola · decide N vuelos". Se sabe que fue promovida por el evento `promote` o porque sus miembros son votantes.

**Estado de la copia en contingencia**, que va en la línea "Respaldo de N vuelos · …":
- "sin enlace", si `dr_link = cortado`;
- "copia al día", si el mayor atraso (el `commit_index` del líder menos el `last_index` de la copia en contingencia) es de 10 entradas o menos;
- si no, "atrasada N ventas", con N el mayor atraso.

### 4.4 Cuando algo pasa: transiciones y globos

Ver el momento 2 de la maqueta aprobada.

**Transiciones en el diagrama:**
- Nodo caído: tarjeta roja punteada.
- Reemplazo: tarjeta nueva "arrancando".
- Vuelo buscando líder: parpadea.
- Vuelo que eligió otro líder, o al que le pasaron el liderazgo (`leader_transfer`): se muda. Un pase de liderazgo no cuenta como "buscando líder" ni como tiempo sin líder.
- Enlace cortado: ✕ en la línea "copia".

**Globos.** Aparecen al lado del elemento cuando pasa algo:
- **Aspecto:** son oscuros y se van solos a los 6 s; si el mouse está encima, esperan.
- **Cantidad:** hay como máximo 3 a la vez. Los del mismo tipo se agrupan, por ejemplo "3 vuelos eligieron líder nuevo".
- **"¿Por qué pasa esto? ▸"** abre el concepto que corresponde, con un bloque "Qué debería pasar ahora ✎" en lápiz. Ese bloque es la expectativa del diseño: si no pasa, el usuario encontró algo.
- **Lo deducido** lleva "≈ deducido". Por ejemplo, "IB2 busca otro líder" se deduce del estado; no hay un evento que lo diga.

| Evento o cambio | Globo | Concepto | Qué debería pasar ahora ✎ |
|---|---|---|---|
| `node_down` / nodo que pasa a caído | "El nodo 2.2 dejó de responder. IB2 busca otro líder; UX9 ya lo encontró." | Detección de fallas | Los vuelos que lideraba eligen otro líder en segundos. Kubernetes crea un pod nuevo. Membership le agrega copias a los vuelos que quedaron con 2. |
| `raft_state` → leader, con un líder anterior en otro nodo | "AR1 tiene líder nuevo: nodo 1.2 (término 5)." | Elección y término | Los pedidos vuelven a tener respuesta. El término no baja nunca. |
| `membership` add (`reason: "repair"`) | "AR1 suma una copia en el nodo 2.7: se está poniendo al día." | Reemplazo de copias | Cuando se ponga al día pasa a votar y recién ahí sale la copia perdida. |
| `membership` remove (`reason: "repair"`) | "AR1 sacó la copia perdida del nodo 2.2." | Reemplazo de copias | El quórum vuelve a contarse sobre 3. |
| `membership` con `reason: "rebalance"` y `leader_transfer` con `reason: "rebalance"` | Uno solo para todos los vuelos, con la cuenta: "Rebalanceo: 9 vuelos mueven una copia al nodo 2.7; 3 le pasan el liderazgo." | Escalar con estado | Cada copia nueva se pone al día sin votar; cuando vota, sale la que quedó de más. Con las copias en su lugar, el líder pasa al primero del hash. Los demás vuelos no se tocan. |
| `leader_transfer` con `reason: "shutdown"` | "El nodo 1.2 se apaga: entregó el liderazgo de 4 vuelos." (uno por nodo) | Líder | Sus vuelos tienen líder nuevo sin esperar a que los demás noten que se fue. Sus copias se reponen después, en otro nodo. |
| pod nuevo en la topología | "Kubernetes está levantando un pod nuevo." | Pod y reemplazo | Arranca vacío. Cuando se une, Membership le suma copias: las que faltan (reparación) y las que le tocan por el hash (rebalanceo). Después le pasa el liderazgo de algunos vuelos. |
| pod que pasa a apagándose | "Kubernetes está apagando el nodo 2.2 (vaciaste worker 2)." | Pod y reemplazo | Antes de irse le pasa el liderazgo de sus vuelos a otro nodo; sus copias se reponen después, en otro. Si es un drain, el PDB no deja sacar otro hasta que el reemplazo esté listo. |
| máquina cerrada a pods nuevos | "worker 2 no recibe pods nuevos: lo vaciaste." | Pod y reemplazo | Sus pods se van de a uno; los reemplazos van a otras máquinas. |
| `dr_link` → cortado | "Se cortó el enlace con contingencia." | Partición de red | Contingencia se va atrasando; la principal sigue vendiendo. |
| `promote` | "Contingencia ahora decide sola N vuelos." | Promoción forzada | Lo vendido después del último dato copiado se perdió (RPO). |
| `clock` | "El reloj del nodo 1.2 adelanta 5 min." | Desfase de reloj | Raft no se entera; el fin de la oferta se adelanta. |
| `chaos` (resultado) | "Mataste el pod del líder de AR1." / el error | (el de la acción) | (según la acción, del catálogo de `/api/chaos`) |
| `upstream` desconectado | "El lab perdió los eventos del cluster; reintenta." | — | — |

Las acciones del usuario (fallas y carga) también generan globo, en tono neutro.

### 4.5 Elegir un vuelo

Ver el momento 3 de la maqueta aprobada.

**Se elige** desde el panel Vuelos, con un clic en una ficha o desde el panel de un nodo. **Se deja de elegir** con ✕ en la barra o con `Esc` desde el panel del vuelo.

**El diagrama cambia así:**
- **Los demás vuelos** se atenúan (opacidad 0,33) y sus líneas se ocultan.
- **Las copias del vuelo elegido** aparecen en sus nodos como fichas azules, con su rol: ★ líder, copia, candidato, pre-voto, poniéndose al día o perdida (gris punteada, unida hasta que se la saca).
- **La copia de contingencia** aparece como "respaldo", con borde punteado.
- **Entre Usuarios y la región** aparece la píldora del **Service** (":4180" en kind).
- **Viaje de los pedidos**, con datos reales: Usuarios → Service → el nodo por el que entró el pedido (evento `http`) → el líder (evento `command`, de `member` a `leader`). El último tramo va por un carril debajo de las fichas, en verde.
  - Se dibujan como máximo 10 partículas por segundo, tomadas como muestra de los eventos.
- **Copias del líder a los miembros:** partículas azules del líder a cada miembro, cada vez que el `last_index` de ese miembro avanza entre dos snapshots. Es un dato real agregado, no mensaje por mensaje.

**Panel lateral, resumen en palabras comunes:**
```
Vuelo AR1                                    ✕
● Vendiendo con normalidad
Asientos vendidos: 87 de 100  ▓▓▓▓▓▓▓▓░░
9 pedidos por segundo. Entran por cualquier nodo y viajan
al nodo 1.2, el líder, que decide el orden de las ventas.
El líder copia cada venta a los otros 2 nodos y a contingencia,
que está al día.
  ● pedido que viaja al líder   ● copia del líder a cada miembro
Ver detalle técnico ▸
? ¿Cómo se guarda un vuelo en varios nodos?
Probar:  ⚡ Matar al líder
```

### 4.6 Paneles

Hay **un solo panel lateral**, a la derecha, de unos 360 px. Cuando se abre, el diagrama se achica y no queda tapado.

- **Navegación:** funciona como una pila. Cada clic apila un panel nuevo con "‹ volver", `Esc` saca uno y ✕ cierra todos.
- **Excepción:** el historial y la línea de tiempo van abajo (§6).

| Panel | Se abre con | Contenido |
|---|---|---|
| **Región** | clic en el título o en la frase de una región | La frase expandida; deseados contra listos; la lista de nodos. En contingencia: el atraso por vuelo y el estado del enlace. Acciones: cortar o unir el enlace, declarar el desastre, volver (failback) y, en "avanzado", promover. |
| **Nodo** | clic en una tarjeta | Estado, hace cuánto, "corre en worker 2" y reinicios. Los vuelos que lidera (cada uno se puede elegir) y la cantidad de copias que guarda. Pedidos/s que entran por él. Su reloj (desfase). Detalle: memoria, procesos, cola de ejecución, nodos conectados y sus últimos eventos. Acciones: matar el pod, reiniciarlo, desfasar el reloj, apagar o prender la máquina, vaciar la máquina. |
| **Vuelo (resumen)** | elegir un vuelo | §4.5 |
| **Detalle técnico** | "Ver detalle técnico ▸" | Ver la maqueta de detalle técnico, paso 3. Grupo Raft: líder (nodo, hace cuánto), término y quórum ("3 de 3 votantes vivos · hacen falta 2"). Log de cada miembro: barras con `last_index`, la línea de commit y el atraso de contingencia ("890 · −3"). Últimos eventos del vuelo. "{ } Ver los datos crudos". Cada término lleva su `?`. |
| **Concepto** | cualquier `?`, "¿Por qué pasa esto?", "Relacionados" | §5 |
| **Vuelos** | botón Vuelos | Una lista simple con nombre completo, estado y nodo responsable, primero los que tienen problemas. "ver como tabla" abre la matriz de vuelos por nodos: el rol con los mismos símbolos, el término, el quórum y el atraso de contingencia. Un clic en una fila elige el vuelo. |
| **Carga** | botón Carga | Los parámetros de `POST /api/load` con sus valores por defecto (`rate`, `flights`, `capacity`, `hot`, `mix`, `duration_s`, `target`) y una línea de ayuda cada uno. Arrancar y parar. Una mini serie de pedidos/s y p99 de los últimos 60 s. |
| **Fallas** | botón Fallas | El catálogo de `GET /api/chaos`, agrupado, con la hipótesis de cada falla. Los parámetros se eligen en listas armadas con la topología (pods, máquinas, vuelos). Solo aparecen las acciones del entorno actual, porque el catálogo ya viene filtrado. |
| **Experimento** | panel Experimentos | §7 |

**Confirmación de acciones destructivas.** El desastre, el escalado a 0 o 1 y promover piden confirmación dentro del panel, con un botón rojo explícito ("Sí, declarar el desastre"). Nunca se usa un diálogo del navegador.

### 4.7 Profundidad: seis niveles

| Nivel | Cómo se llega | Qué muestra |
|---|---|---|
| 1. Al entrar | — | El diagrama (§4.2). |
| 2. Pasar el mouse | hover | Un tooltip de una línea, por ejemplo "AR1 · vendiendo · 9 pedidos/s · líder en nodo 1.2". |
| 3. Clic | clic | El resumen en palabras comunes. Si es un vuelo, también sus copias y el viaje de los pedidos en el diagrama. |
| 4. Detalle técnico | "Ver detalle técnico ▸" | Término, quórum, log, commit y eventos, cada uno con `?`. |
| 5. Concepto | `?` | El concepto por capas (§5). |
| 6. Datos crudos | `{ }` | El JSON tal como llegó, con la hora del lab y la del nodo. |

### 4.8 Teclado

| Tecla | Acción |
|---|---|
| `Esc` | Vuelve un paso: cierra el panel de arriba de la pila. Si ese panel era el resumen del vuelo, también lo deselecciona. |
| `Espacio` | Pausa o reanuda. |
| `←` / `→` | Pausado: evento anterior o siguiente. |
| `?` | Glosario. |

**Parámetros de la URL** (se agregaron al programar, para enlazar un momento y para revisar la interfaz sin clics): `replay=<sesión>` y `speed`, `vuelo=<id>`, `panel=<tipo>:<id>` y `pausa=<s>`.

---

## 5. Conceptos

Lo que abre cada `?`. Un concepto se abre desde:
- los `?` del detalle técnico;
- el "¿Por qué pasa esto?" de los globos;
- las preguntas del resumen de un vuelo;
- los "Relacionados" de otro concepto.

**Capas de cada concepto:**
1. **Una frase.**
2. **Ahora:** una línea con datos reales, por ejemplo "Ahora en AR1: 3 votantes vivos de 3 · mayoría 2". Es una función en `concepts.js` que recibe la vista.
3. **Cómo funciona.**
4. **En el TP:** por qué se hizo así.
5. **Pregunta de examen**, con la respuesta desplegable. Salen de §R17, "Preguntas tipo examen".
6. **Relacionados.**
7. **Links:**
   - al resumen: `/resumen#rN`, que abre §R N;
   - a los docs: `/doc.html?f=tradeoffs.md#sN`, que abre §T N.

**Catálogo.** Este documento fija la lista, la frase y las fuentes de cada concepto. El texto completo se escribe al programar, a partir de esas fuentes.

| Tema | Concepto (id) | En una frase | Fuentes |
|---|---|---|---|
| **Raft** | Vuelo = grupo Raft (`grupo-raft`) | Cada vuelo es un grupo chico de copias que se ponen de acuerdo solas | §R16 · §T3 |
| | Líder (`lider`) | Una copia decide el orden de las ventas; las demás la siguen | §R16 · §T2 |
| | Elección y término (`eleccion-y-termino`) | Si el líder calla, otra copia se postula; el término numera cada elección | §R16 · §T2 |
| | Pre-voto (`pre-voto`) | Antes de postularse, pregunta si ganaría | §R16 · §T2 |
| | Log y commit (`log-y-commit`) | Las ventas se anotan en orden; confirmada = la guardó una mayoría | §R16 · §T4, §T8 |
| | Quórum (`quorum`) | Para decidir hace falta mayoría de votantes | §R16, §R12 · §T2 |
| | Copias que votan y que no (`votantes`) | Votante, poniéndose al día, sin voto | §R12 · §T7, §T9 |
| | Reemplazo de copias (`reemplazo-de-copias`) | Primero se agrega la nueva; después se saca la perdida | §R12 · §T7 |
| | Máquina de estados (`maquina-de-estados`) | Todas aplican lo mismo y llegan al mismo resultado; los efectos, solo en el líder | §R16 · §T4 |
| **CAP** | CAP en el TP (`cap`) | Los vuelos eligen consistencia; las alertas, disponibilidad | §R11 · §T2, §T10 |
| | No puede vender (`no-puede-vender`) | Sin mayoría prefiere no contestar a contestar mal | §R11 |
| | Lectura consistente (`lectura-consistente`) | Se le pregunta al líder confirmado, no a cualquier copia | §R11 · §T5 |
| | Pedido sin respuesta (`sin-respuesta`) | Un timeout no dice si la venta se hizo; por eso reintentar tiene que ser seguro | §R7 · §T12 |
| | Partición de red (`particion`) | Dos grupos que no se ven; cada uno cree que el otro cayó | §R8, §R14 |
| | Split brain (`split-brain`) | Dos líderes a la vez: Raft lo impide; promover a mano lo puede causar | §R12 · §T9 |
| **Fallas** | Detección de fallas (`deteccion-de-fallas`) | Erlang da por caído a un nodo cuando dejan de llegar sus latidos (hasta ~1 min); Raft tiene su propio detector, más rápido | §R14 |
| | Pod y reemplazo (`pod-y-reemplazo`) | Kubernetes no revive: crea otro, con otra IP | §R9 · §T14 |
| | Vivo vs listo (`vivo-vs-listo`) | Vivo: no lo reinicies; listo: mandale pedidos | §R14 · §T14 |
| | Contingencia (`contingencia`) | Una región con copias sin voto, lista para tomar el control | §R12 · §T9 |
| | RPO y RTO (`rpo-rto`) | Cuánto perdés y cuánto tardás en volver | §T9 |
| | Promoción forzada (`promocion`) | Declarar el desastre: contingencia pasa a decidir sola | §T9 |
| | Volver (`failback`) | La principal recupera las copias y contingencia vuelve a respaldo | §T9 |
| **Cluster** | Dos cosas llamadas "nodo" (`dos-nodos`) | Nodo de Kubernetes = máquina; nodo de Erlang = pod | §R8, §R9 |
| | Service (`service`) | Reparte pedidos entre los nodos listos | §R9 |
| | Dónde vive cada vuelo (`rendezvous`) | Cada vuelo elige sus nodos con una cuenta, sin coordinador (rendezvous) | §R10 · §T6 |
| | Escalar con estado (`escalar-con-estado`) | Sumar nodos reparte los vuelos (rebalanceo), pero no divide uno muy pedido: cada vuelo tiene un único líder que ordena (el eje Z de AKF divide por vuelo, no dentro de un vuelo). Un nodo nuevo ayuda recién cuando recibe vuelos | §R9, §R10 · §T6, §T7, §T18 |
| | Capacidad simulada (`capacidad-simulada`) | Cada nodo atiende hasta N pedidos por segundo: una CPU de mentira, fijada por nosotros. Agregado el 2026-11-21 | §R7, §R9 · §T18 |
| | Autoescalador (`autoescalador`) | Suma o saca pods según la utilización promedio, con freno para no reaccionar dos veces al mismo pico. Agregado el 2026-11-21 | §R9 · §T18 |
| **Tiempo** (secundario) | Reloj vs orden (`reloj-vs-orden`) | La hora de cada nodo miente; el orden se garantiza de otra forma | §R15 · §T17 |
| | Desfase de reloj (`desfase`) | Afecta lo que depende de la hora (fin de la oferta), no a Raft | §R15 · §T17 |
| | Alertas como CRDT (`crdt`) | Cada nodo acepta cambios solo y después convergen | §R13 · §T10 |
| | Avisos sin garantía (`avisos`) | A los usuarios se les avisa sin garantía de entrega | §R15 · §T11 |

**Ilustraciones en lápiz.** Son solo tres y se abren con "▶ ver cómo funciona ✎" dentro de un concepto:
1. **Elección** (en `eleccion-y-termino` y `pre-voto`): pre-voto, pedido de votos y victoria por mayoría.
2. **Copia y commit** (en `log-y-commit` y `quorum`): el líder manda, la mayoría confirma y el commit avanza.
3. **Desastre y RPO** (en `rpo-rto` y `promocion`): qué alcanzó a copiarse a contingencia y qué se perdió al promoverla.

Son animaciones SVG de unos 8 s, con botón de repetir, y van marcadas "✎ ilustración". Usan los nombres de los nodos reales del vuelo elegido, si hay uno.

---

## 6. Pausa, línea de tiempo y grabación

**En vivo** no hay línea de tiempo en pantalla, solo el botón ⏸. El navegador graba de fondo:
- **Qué:**
  - cada `state`, que llega cada 1 s, o cada 0,5 s durante un experimento;
  - cada evento, tanto los del cluster como los del lab: fallas, carga y relojes.
- **Cuánto:** los últimos 10 minutos, en memoria. Lo más viejo se descarta.
- **Reloj:** el **del lab**. Cada evento trae `lab_at`, puesto al recibirlo, y la grabación se ordena por `lab_at` y `lab_seq`. La hora de cada nodo (`at`) puede estar desfasada a propósito, así que no sirve para ordenar. Las dos horas se ven en los datos crudos.
- **Eventos repetidos:** al reconectarse, el lab reenvía los últimos 300 eventos. Se descartan los que tienen un `lab_seq` ya visto.
- **Pedidos (`http`, `command`):**
  - Llegan de a decenas por segundo. Se guardan agregados por segundo (vuelo, nodo de entrada, líder y resultado), más una muestra de hasta 20 por segundo para dibujar partículas.
  - Si se superan los 100.000 eventos guardados, se descartan los más viejos aunque no tengan 10 minutos.

**Al pausar** (⏸ o `Espacio`), el diagrama se congela en ese instante y sube la línea de tiempo:

```
┌─ diagrama: el estado de las 12:04:31.2 ──────────────────────────────┐
│  (los globos de ese momento vuelven a aparecer)                      │
├──────────────────────────────────────────────────────────────────────┤
│ ⏸ PAUSADO 12:04:31.2 (hace 42 s)   ⏮ ⏭   ▶ 0.25× ▾   [Volver a EN VIVO] │
│ lo que hiciste:  ▼carga           ▼reloj +5 min       ▼matar líder   │
│ ═════════════════════════════════════════════════●════════════════   │
│ lo que pasó:     ·      ·           ·             ┃┃┃·              │
│ hace 10 min               hace 5 min                       ahora     │
│                                                       📜 Historial  │
└──────────────────────────────────────────────────────────────────────┘
```

- **Marcas:**
  - Arriba van las acciones del usuario. Abajo, lo que pasó: cambios de líder, nodos caídos, copias agregadas o sacadas, promociones.
  - Cada marca lleva el color de su estado. Con el mouse encima dice qué fue y con un clic salta a ese momento.
- **Arrastrar:** el diagrama se arma con el estado grabado más cercano anterior a `t`, más los eventos hasta `t`.
- **⏮ ⏭ (o ← →):** van de evento en evento. Así se recorre una elección paso a paso: el nodo cae, alguien pasa a candidato, después a líder y el vuelo se muda.
- **▶ en cámara lenta (0.25×, 0.5× o 1×):** reproduce desde `t`. Una elección de 600 ms dura 2,4 s.
- **📜 Historial:** es un cajón con la lista de eventos hasta `t`, filtrable por vuelo, nodo o tipo. Un clic en una fila salta a ese momento.
- **Volver a EN VIVO:** retoma desde ahora. Lo que pasó durante la pausa quedó grabado.
- **Partículas:** se reconstruyen con las tasas grabadas de cada segundo, no pedido por pedido.

**Límites, a propósito:**
- Recargar la página pierde la grabación.
- No se puede exportar.

---

## 7. Experimentos guiados

"🧪 Experimentos" abre en el panel lateral una lista de preguntas agrupadas por tema. Al elegir una:

```
🧪 ¿Qué pasa si muere el líder?                         ✕
Raft · ~2 min
Hipótesis: en menos de 2 s el vuelo tiene líder nuevo y
no se pierde ninguna venta confirmada.
Antes de empezar:  ✓ carga encendida   ✓ AR1 vendiendo   [arreglar]
───────────────────────────────────────────────
1 ✓ Elegí un vuelo ............................ AR1
2 ▶ [⚡ Matar al líder de AR1]
     Mirá: la ficha parpadea y se muda de nodo.
3 ○ Recorré la elección paso a paso   [Ir a ese momento ⏸]
4 ○ Resultado
───────────────────────────────────────────────
Medido: 0,6 s sin líder · 3 pedidos sin respuesta · término 4 → 5
¿Se cumplió la hipótesis?  ✓
Pregunta de examen ▸     Concepto: Elección y término ▸
[Dejar todo como estaba]
```

**Antes de empezar:**
- Los chequeos se evalúan sobre la vista en vivo.
- "[arreglar]" ejecuta lo que falta, por ejemplo arrancar una carga con valores por defecto.

**Cada paso** tiene:
- una instrucción en palabras comunes;
- un botón que llama a `/api/chaos` o a `/api/load`;
- un "Mirá:" que resalta en el diagrama el elemento indicado: un halo azul, más un globo con el texto.

**Cómo se completa un paso:**
- Se marca solo cuando aparece en los eventos o en el estado lo que se esperaba.
- Si no aparece dentro de su plazo, avisa: "No pasó lo esperado: encontraste algo", y deja seguir.

**Lo medido** sale de los eventos, la carga (`by_flight`), el historial (`/api/history`) y los snapshots. Nada se inventa.

**Mientras corre un experimento:**
- El dashboard pide `POST /api/poll {"ms": 500}` y lo vuelve a 1000 al terminar.
- No se puede arrancar otro experimento.
- Si el usuario pausa, el experimento sigue: los pasos se evalúan sobre la grabación.

**"Dejar todo como estaba"** ejecuta la lista `deshacer` del experimento, en orden, y muestra el resultado de cada acción.

**El resultado** es donde se va a colgar la fase 4, el verificador de invariantes (no vender de más y no perder ventas confirmadas). En la fase 3 muestra lo que ya se puede medir.

**En una reproducción** se puede recorrer un experimento: los pasos que esperan un evento se completan con lo grabado, y las acciones quedan deshabilitadas.

**Cuando el usuario actúa desde el diagrama** (apagar o vaciar una máquina, desfasar un reloj), el paso guarda con `espera.guardar` qué máquina o nodo tocó, para que "Dejar todo como estaba" pueda deshacerlo.

**Los experimentos son datos** (`js/content/experiments.js`). Agregar uno es escribir una entrada:

```js
{
  id: "muere-el-lider",
  tema: "Raft",                       // Raft | CAP | Fallas | Escalar | Tiempo
  pregunta: "¿Qué pasa si muere el líder?",
  duracion: "~2 min",
  avanzado: false,                    // true: aviso "no verificado"
  hipotesis: "En menos de 2 s el vuelo tiene líder nuevo y no se pierde ninguna venta confirmada.",
  antes: [
    { chequeo: "carga_encendida", arreglar: { load: { rate: 20, flights: 3 } } },
    { chequeo: "vuelo_vendiendo" },
  ],
  pasos: [
    { texto: "Elegí un vuelo", elegir: "vuelo" },
    { texto: "Matá al líder de {vuelo}",
      accion: { chaos: "kill_leader", params: { flight: "{vuelo}" } },
      mira: { resaltar: "vuelo:{vuelo}", texto: "La ficha parpadea y se muda de nodo." },
      espera: { evento: "raft_state", donde: { flight: "{vuelo}", state: "leader" }, plazo_s: 10 } },
    { texto: "Recorré la elección paso a paso", ir_a: { evento: "chaos", accion: "kill_leader" } },
    { texto: "Resultado", medir: ["sin_lider_s", "sin_respuesta", "termino"] },
  ],
  cumple: { medida: "sin_lider_s", menor_que: 2 },
  examen: { pregunta: "¿Por qué el líder nuevo tiene todas las ventas confirmadas?", respuesta: "…" },
  concepto: "eleccion-y-termino",
  deshacer: [{ load: "stop" }],
}
```

`measure.js` implementa cada medida a partir de la grabación y de una ventana de tiempo:

| Medida | Qué mide |
|---|---|
| `sin_lider_s` | Desde que el vuelo pierde el líder hasta el `raft_state → leader` siguiente. |
| `sin_respuesta` | La suma de `no_answer` del vuelo en la ventana. |
| `termino` | El término antes y después. |
| `atraso_contingencia` | El mayor atraso de contingencia, en entradas. |
| `ventas_perdidas` | Las compras confirmadas en `/api/history` contra los asientos vendidos en contingencia después de promoverla. |
| `reemplazo_pod_s` | Desde que el pod se borra hasta que su reemplazo está listo. |
| `deteccion_erlang_s` | Desde la acción hasta el `node_down`. |
| `deteccion_raft_s` | Desde la acción hasta el líder nuevo (un pase de liderazgo, `leader_transfer`, no cuenta). |
| `deteccion_k8s_s` | Desde la acción hasta que la máquina figura no lista y el pod se reemplaza. |
| `pedidos_por_nodo` | Los pedidos/s por nodo, antes y después. |
| `sin_quorum` | Los vuelos que no pueden vender. |
| `pedidos_por_lider` | Los pedidos/s que ordena el líder de cada nodo (eventos `command`), antes y después. |
| `rebalanceo` | Las copias y los líderes que movió el rebalanceo, los liderazgos entregados al apagarse y las copias repuestas. |
| `escalado_s` | Desde que arranca la carga hasta que hay un pod principal más que al principio; hasta cuántos llegó y cuándo volvió. |
| `autoescalador` | El autoescalador del lab: con cuántos pods y qué utilización decidió subir la primera vez (y cuánto después de cambiar la carga), hasta cuántos pods llegó y la última cuenta. El valor es el máximo de pods. |
| `utilizacion_por_nodo` | La utilización simulada de cada nodo principal cuando el autoescalador decidió subir y al final. |
| `rechazados` | Los pedidos rechazados por la capacidad simulada (`503:saturated`), y el vuelo con más. |
| `nodo_caliente` | La utilización y los rechazos del nodo que lidera el vuelo con más pedidos, contra el promedio de los demás. |

**Catálogo:**

| # | Tema | Pregunta | Qué se hace | Hipótesis | Pregunta de examen |
|---|---|---|---|---|---|
| 1 | Raft | ¿Qué pasa si muere el líder? | Con carga encendida, matar al líder de un vuelo | Líder nuevo en menos de 2 s; ninguna venta confirmada perdida | ¿Por qué el líder nuevo tiene todas las ventas confirmadas? |
| 2 | Raft | ¿Cómo se reemplaza una copia? | Matar un pod que no es líder | Sigue vendiendo con 2/3; el pod nuevo entra "poniéndose al día", vota, y recién ahí sale la copia perdida | ¿Por qué primero agregar y después sacar? |
| 3 | CAP | ¿Qué elige un vuelo sin mayoría? | Escalar de 3 a 1 | Los vuelos no venden ni leen (no contestan mal); las alertas siguen andando | ¿Por qué deja de vender si un nodo todavía tiene los datos? |
| 4 | Fallas | ¿Cuánto se pierde en un desastre? | Con carga, cortar el enlace con contingencia, ver crecer el atraso y declarar el desastre | Contingencia atiende sola; se pierde lo vendido después del corte (RPO medido) | ¿Por qué contingencia no vota, si así no se perdería nada? |
| 5 | Fallas | ¿Cómo se vuelve? | Volver, después del 4 | La principal se rearma, recibe lo vendido en contingencia, y contingencia vuelve a ser respaldo | ¿Por qué volver no es solo prender la región principal? |
| 6 | Fallas | ¿Qué pasa si se apaga una máquina? | Apagar un worker de kind | Los vuelos eligen líder nuevo en segundos (Raft tiene su propio detector). Erlang marca el nodo caído en hasta ~1 min (`net_ticktime`). Kubernetes reemplaza el pod después de ~1 min y medio: tarda ~40 s en marcar la máquina no lista y espera 30 s de tolerancia (`4-deployment.yaml`) | ¿Por qué los vuelos se enteraron antes que Kubernetes? |
| 7 | Fallas | ¿Qué protege el PDB? | Vaciar una máquina (drain), enseguida vaciar otra, y después saltar de 3 a 1 réplicas | El segundo drain espera a que el reemplazo del primero esté listo: el PDB saca de a un pod. Y el reemplazo recién está listo (`/ready`) cuando se unió al cluster y ningún vuelo espera una reparación (el pestillo, §8.1): **medir** que ningún vuelo queda sin mayoría en ese hueco. El salto de 3 a 1 saca dos pods de golpe y deja vuelos sin mayoría | ¿Qué protege el PDB y qué no? ¿Por qué no frena un `kubectl scale`? |
| 8 | Escalar | ¿Escalar ayuda? | Carga con un vuelo caliente (`hot: 0.8`) y escalar de 3 a 5 | Con el rebalanceo, los nodos nuevos reciben copias en segundos y lideran algunos vuelos; el vuelo caliente no mejora: sus ventas pasan por un único líder. (Antes del rebalanceo la hipótesis era "los nodos nuevos quedan vacíos", y así se midió el 2026-11-19.) | ¿Por qué sumar nodos no acelera un vuelo muy pedido? |
| 9 | Tiempo | ¿Qué pasa si un reloj miente? | Adelantar 5 min el reloj del líder de un vuelo | Raft ni se entera; el fin de la oferta se adelanta y los eventos de ese nodo aparecen "en el futuro" | ¿Por qué Raft no usa la hora para ordenar? |
| 10 | Fallas · avanzado | ¿Y si promovés sin desastre? | Cortar el enlace y promover contingencia con la región principal viva | **No verificado:** dos regiones venden el mismo vuelo (split brain). Se descubre corriéndolo | ¿Qué protección faltaría para impedirlo? |
| 11 | Escalar | ¿El autoescalado ayuda? | Reescrito el 2026-11-21: capacidad simulada de 40 pedidos/s por nodo, carga de 60 pedidos/s a 24 vuelos, autoescalador del lab (objetivo 60 %, hasta 5), y la carga sube a 120 pedidos/s con los mismos vuelos (`ritmo`) | A 60/s los nodos quedan cerca del 50 % y no cambia; a 120/s pide ⌈3 × 100 / 60⌉ = 5 y los suma de a uno; cada pod nuevo recibe vuelos por el rebalanceo y la utilización baja hacia el 60 %. Mide `autoescalador`, `utilizacion_por_nodo`, `rechazados`, `rebalanceo` y `sin_quorum`; se cumple si llega a más de 3 pods | ¿Por qué el autoescalador mira la utilización y no los pedidos que entran por cada pod? ¿Y por qué un pod nuevo no ayuda enseguida? |
| 12 | Escalar | ¿Y si un vuelo está muy pedido? | Agregado el 2026-11-21: capacidad de 40/s, autoescalador prendido y 150 pedidos/s con un vuelo caliente (`hot: 0.4`) | El nodo del vuelo caliente queda al 100 % y rechaza; el autoescalador ve el promedio y suma pods, pero el nodo caliente sigue al 100 %. Mide `nodo_caliente` (se cumple si queda arriba del 89 %), `rechazados`, `utilizacion_por_nodo` y `autoescalador` | ¿Por qué sumar pods no alivia a un vuelo muy pedido? ¿Qué se podría hacer? |

**Deshacer por experimento**, usando siempre acciones que ya existen o se agregan en §8:

| Experimento | Deshacer |
|---|---|
| 1, 2, 8 | `scale 3`; parar la carga |
| 3 | `scale 3` |
| 4 | `heal_dr`; si se declaró el desastre, `failback` |
| 5 | (nada) |
| 6 | `start_machine` |
| 7 | `uncordon_machine` de cada máquina vaciada; `scale 3` |
| 9 | `clock` con `skew_ms: 0` |
| 10 | `heal_dr`; `failback` |
| 11, 12 | `autoscaler_off`; parar la carga; `capacity` con `per_s: 0`; `scale 3`, en ese orden (con el autoescalador prendido, `scale` falla) |

Las fallas del deshacer se esperan (`?wait=true`): van en orden y un error se ve en la lista. Un `scale` que baja más de un pod (por ejemplo, de 5 a 3 después del 8) se hace de a uno, con 30 s entre uno y otro: con el rebalanceo, los pods nuevos tienen copias, y sacar dos de golpe puede llevarse 2 de las 3 de un vuelo.

**Escalado.** Por defecto se hace **a mano**, con `scale` y "vaciar máquina", y se explica con los experimentos 7, 8 y 11. Hay un **HPA opcional**, apagado por defecto y solo en kind: `k8s/extras/hpa.yaml`, que se prende con `sh k8s/autoscale.sh on` o con la falla `autoscale_on` (instala metrics-server, que kind no trae). Es el HPA seguro que se había pensado:
- `minReplicas: 3` y `maxReplicas: 6` (el mismo tope que `scale`);
- objetivo: 60 % de la CPU pedida (`requests.cpu: 100m`), bajo para tener margen mientras arrancan los pods nuevos;
- `behavior.scaleUp` de a un pod cada 30 s;
- `behavior.scaleDown` de a un pod por minuto con 2 minutos de ventana, para que Membership alcance a reponer las copias. El PDB no frena estas bajas: no son desalojos.

Los pods nuevos reciben copias y el liderazgo de algunos vuelos por el rebalanceo (`docs/tradeoffs.md` §6 y §7), y un pod que se apaga entrega sus liderazgos antes de irse. Para que reciban pedidos, el cliente de carga renueva sus conexiones: uno de cada 50 pedidos va con `Connection: close`.

Con el HPA prendido, él es el dueño de la cantidad de pods: `scale`, `disaster` y `failback` fallan con "apagá el autoescalado primero" (se eligió fallar y no apagarlo sin avisar, para que el conflicto se vea). Los experimentos 3, 4, 5, 7 y 8 lo piden apagado en "Antes de empezar". El panel de la región principal muestra la línea "Autoescalado: CPU 72 % (objetivo 60 %) · quiere 5 pods" (`topology.autoscale`, leído con la topología cada 3 s) y el botón para prenderlo o apagarlo.

**Autoescalador del lab y capacidad simulada (agregado el 2026-11-21).** Todos los pods corren en la notebook y comparten su CPU: el HPA mide la máquina, no cada pod. Para estudiar el autoescalado, la app tiene una **capacidad simulada** por nodo (`LevantarVuelo.Capacidad`, apagada por defecto) y el lab un **autoescalador** propio (`Lab.Autoscaler`) que hace la cuenta del HPA con esa utilización (`docs/tradeoffs.md` §18):
- La capacidad se fija con la falla `capacity {per_s}` (0 = sin límite). Cada pedido de un usuario ocupa al nodo de su vuelo 1/N s, durmiendo; con más de 0,5 s de cola contesta 503 `saturated`. Cada nodo la informa en `capacity` del snapshot.
- El autoescalador se prende con `autoscaler_on {target, max}` (60 % y 5 pods por defecto) y se apaga con `autoscaler_off`. Cada 15 s: `pods = ⌈pods × utilización / objetivo⌉`, tolerancia del 10 %, pods sin medir como 0 % al subir y 100 % al bajar, entre 3 y `max`; sube de a 1 cada 30 s y baja de a 1 por minuto con 2 min de ventana. Evento `autoscaler` por cuenta (con `decision` y `why`) y `autoscaler_scale` por cambio. Va en el estado como `autoscaler`.
- Es mutuamente excluyente con el HPA, y bloquea `scale`, `disaster` y `failback` igual que él. Los experimentos que escalan a mano lo piden apagado (chequeo `sin_autoescalador`).
- En el dashboard: cada tarjeta con la capacidad prendida muestra una barrita con su utilización (verde, amarilla desde el 70 %, roja desde el 90 % o si rechaza), y la frase de la región dice "el nodo X está saturado: rechaza pedidos". El panel de la región principal muestra la capacidad ("Capacidad simulada: 40 pedidos/s por nodo · utilización promedio 52 %"), la cuenta del autoescalador ("Autoescalador: 85 % con 3 pods (objetivo 60 %) → quiere 5; sube a 4 (de a 1 pod cada 30 s)"), el campo de la capacidad y los botones para prenderlo o apagarlo. Globo cuando escala y cuando un nodo nuevo copia la capacidad de un vecino.
- La carga puede cambiar de ritmo sin cortar (`PATCH /api/load {rate}`, evento `load` con `status: "ritmo"`; en un experimento, `accion: {ritmo: 120}`), así se ve reaccionar al autoescalador con los mismos vuelos.
- Las grabaciones de antes no traen `capacity` ni `autoscaler`: no se dibujan.

---

## 8. Cambios en el backend

### 8.1 En la app (`checkpoint-raft/lib`)

**Asientos, estado de venta y miembros en el snapshot.** Cambia `LevantarVuelo.Lab.Snapshot.local_flights/0`:
- Para cada vuelo cuyo miembro local es líder, agrega `sales` y `members`.
- `sales` sale de `:ra.local_query({name, node()}, {LevantarVuelo.FlightMachine, :query_sales, []}, 100)`.
- `members` sale de `:ra.members_info({name, node()}, 100)`, como en `Membership`: cada miembro con su tipo (`voter`, `promotable` o `non_voter`). Sin esta lista no se puede saber qué copia se perdió ni contar el quórum, porque cada nodo solo reporta su propia copia.
- **Función nueva** `FlightMachine.query_sales/1`:
  ```elixir
  # %{sold: 87, capacity: 100, status: "open" | "sold_out" | "expired"}
  # sold = suma(capacity) - suma(available); status de Flight.status
  ```
- **Presupuesto:** el `:erpc.multicall` del snapshot espera 1,5 s. Las consultas de `sales` y `members` de un nodo tienen un presupuesto total de 500 ms. Si se pasa o una consulta falla, a los vuelos restantes no se les agregan esos campos.
- **Por qué no se agregan siempre:** es la única parte del snapshot que habla con procesos de Raft. Las demás leen contadores locales.

Campos nuevos en `nodes[].flights[]` de `GET /debug/cluster`:
```json
{"id": "LAB-12345-1", "raft_state": "leader", "membership": "voter", "term": 5,
 "commit_index": 893, "last_applied": 893, "last_index": 893, "leader": "levantar@10.244.1.2",
 "sales": {"sold": 87, "capacity": 100, "status": "open"},
 "members": [{"node": "levantar@10.244.1.2", "membership": "voter"},
             {"node": "levantar@10.244.2.2", "membership": "voter"},
             {"node": "levantar@10.244.3.2", "membership": "voter"},
             {"node": "contingencia@10.244.4.2", "membership": "non_voter"}]}
```

**Capacidad simulada (agregado el 2026-11-21).** `LevantarVuelo.Capacidad`, un proceso por nodo, apagado por defecto (`CAPACITY_PER_S`, 0). Lo cobra `Flights.local/2` antes de pasarle a Raft un pedido de un usuario (reservar, comprar, consultar), y rechaza con `{:error, :saturated}` (503) si la cola pasa de 0,5 s. `POST /debug/capacity {"per_s": 40}` la fija en todos los nodos conectados; un nodo que arranca la copia del vecino más viejo. Cada nodo del snapshot suma:
```json
"capacity": {"per_s": 40, "utilization": 62, "served": 248, "rejected": 0, "queue_ms": 20, "window_s": 10}
```
Y un evento `capacity` (`{per_s, source: "set" | "inherited", from}`) cuando cambia. Además, `ERL_FLAGS` lleva `+sbwt none +sbwtdcpu none +sbwtdio none`: sin espera activa, un nodo en reposo casi no usa CPU.

**El pestillo de `/ready` (agregado el 2026-11-21).** Un rollout con 54 vuelos dejó a `LAB-78045-2` con 1 de 3 votantes: Kubernetes borró el siguiente pod viejo antes de que Membership repusiera las copias del anterior. Ahora un pod que arranca no se declara listo hasta la primera vez que está unido y ningún vuelo con líder espera una reparación (`Membership.repair_pending?/4`, que reusa `next_change/4`; ver `docs/tradeoffs.md`, sección 14), con un tope de 3 min. Cada nodo informa su pestillo en `/debug/cluster`, sin volver a preguntar:
```json
"readiness": {"open": false, "reason": "repairs", "pending": 7, "waiting_ms": 9000}
```
`{"open": true}` cuando ya se abrió; `null` si nadie llamó a `/ready` (compose). Y un evento `readiness`: `{status: "waiting", reason, pending}` cuando empieza a esperar, `{status: "ready", waited_ms}` al abrirse, `{status: "timeout", waited_ms, pending}` si llega al tope.

**Borrar vuelos (agregado el 2026-11-21).** `DELETE /flights/:id` (`Flights.delete/1`): con líder, `ra:delete_cluster`; sin mayoría, `ra:force_delete_server` en cada nodo; al final, un barrido de lo que haya quedado (ver `docs/tradeoffs.md`, sección 19). Evento `flight_deleted` (`{flight, mode: "orderly" | "forced", members}`).

### 8.2 En el lab (`checkpoint-raft/lab`)

1. **Hora y orden del lab en cada evento.**
   - `EventHub.publish/1` agrega `lab_at` (`System.os_time(:millisecond)`) y `lab_seq` (un contador que solo crece) a todo evento, incluidos los del upstream y cada `state`.
   - El dashboard ordena y deduplica con esos dos campos.
2. **Consulta del estado más frecuente:**
   - `POST /api/poll {"ms": 500}` → `200 {"ms": 500, "until": <hora del lab + 10 min>}`.
   - Acepta de 250 a 2000; fuera de rango devuelve `400`.
   - A los 10 minutos vuelve sola a 1000.
   - El estado actual va en `/api/state` como `poll_ms`.
   - La topología se sigue pidiendo cada 3 s, sin importar el intervalo: deja de contarse en ticks.
3. **Más datos de Kubernetes en la topología:**
   - **Deseados contra listos** (`topology.main`):
     - kind: `{"desired": 3, "ready": 2}`, de `spec.replicas` y `status.readyReplicas` del Deployment;
     - compose: `null`.
   - **Máquina cerrada a pods nuevos:** `schedulable` en cada máquina, que es `false` si tiene `spec.unschedulable` (después de un drain).
   - **Por qué espera un pod:** `waiting` en cada pod, con el motivo de `containerStatuses[0].state.waiting.reason` (`ContainerCreating`, `CrashLoopBackOff`…) o `null`.
   - En compose no hay máquinas, y `waiting` es `null`.
4. **Carga por vuelo.** El evento `load_stats` agrega `by_flight`, con datos del último segundo:
   ```json
   "by_flight": {"LAB-12345-1": {"rps": 9, "ok": 7, "rejected": 1, "unavailable": 0,
                                 "no_answer": 1, "error": 0, "p99_ms": 41}}
   ```
   - `rejected`: 409, 410 y 422.
   - `unavailable`: 503.
   - `no_answer`: timeout o error de conexión. Solo el cliente sabe que un pedido quedó sin respuesta.
   - `error`: cualquier otro código HTTP, o la tarea del pedido se cayó.
5. **Vaciar máquina**, solo en kind:
   - **Acciones de chaos nuevas:** `drain_machine {machine}` y `uncordon_machine {machine}`.
   - **Callbacks nuevos de `Lab.Infra`:** `drain_machine/1` y `uncordon_machine/1`.
   - **En kind:**
     - `kubectl drain <m> --ignore-daemonsets --delete-emptydir-data --timeout=150s` y `kubectl uncordon <m>`;
     - el nombre se valida contra la topología, como las demás acciones;
     - siempre corren async y el resultado llega como evento `chaos`.
   - **En compose:** devuelven `{:error, "no disponible en compose"}`. Como `stop_machine`, llevan `only: "kind"`, así que el catálogo de compose ni las ofrece.
   - **Catálogo:** se agregan con su hipótesis.
6. **Resumen de estudio:** `GET /resumen` sirve el resumen.
   - **Ruta:** sale de `LAB_RESUMEN`, por defecto `../../../repaso-arquitecturas-concurrentes.html` relativo al directorio del lab.
   - **Anclas:** el archivo no tiene, así que al servirlo el lab agrega `id="rN"` a cada `<h2>`, en orden: r1 = "El mapa" … r16 = Consenso, r17 = Preguntas tipo examen, r18 = Experimentos. El archivo en disco no se toca.
   - **Si no existe:** una página 404 que explica cómo configurar `LAB_RESUMEN`.
7. **Documentos del TP:**
   - `GET /docs/:name` sirve como `text/markdown` los archivos de `../docs`, solo los de una lista permitida: `tradeoffs.md`, `kubernetes.md`, `laboratorio.md` y `plan.md`.
   - `doc.html?f=<name>` los muestra con `marked`, copiado en `vendor/`.
   - A cada `##` que empieza con un número le da `id="sN"`, por ejemplo `## 7. Reemplazar…` → `s7`, y salta a `location.hash` después de mostrarlo.
8. **Sesiones grabadas, para programar sin cluster:**
   - `mix lab.record <segundos> [nombre]` se conecta al `/api/events` del lab que está corriendo y guarda `lab/test/fixtures/sesiones/<nombre>.json`:
     ```json
     {"recorded_at": 1795000000000, "infra": "kind",
      "frames": [{"kind": "state", "lab_at": 1795000000123, "data": {}},
                 {"kind": "event", "lab_at": 1795000000150, "data": {}}]}
     ```
   - `GET /fixtures/:name` las sirve; el nombre tiene que cumplir `^[a-z0-9-]+\.json$`.
   - `index.html?replay=<name>` reproduce una sesión en lugar de conectarse. El dashboard queda igual, con una marca "REPRODUCCIÓN".
9. **Las dos regiones.** Agregado al probar en kind. El lab le pide `/debug/cluster` a la principal y a contingencia a la vez, y usa lo que contingencia dice de sí misma (`merge_sites/2`). Con el enlace cortado, la principal la ve como "no contesta", aunque sigue andando. Sin esto no se ve el split brain (exp. 10) ni el atraso con el enlace cortado.
10. **Rutas de las páginas:**
   - `/` pasa a ser el dashboard;
   - la consola provisoria pasa a `/consola`;
   - `Plug.Static` sirve también `vendor/`, `js/` y `doc.html`.
11. **Autoescalador del lab y capacidad (2026-11-21):** fallas `capacity {per_s}` (a las dos regiones), `autoscaler_on {target, max}` y `autoscaler_off`; `Lab.Autoscaler` (ver §7, "Escalado"); `PATCH /api/load {rate}`; el estado suma `autoscaler`; `by_flight` suma `saturated` (parte de `unavailable`), y una compra rechazada por `503:saturated` no queda incierta.
12. **Vuelos de cargas anteriores y el pestillo (2026-11-21):**
   - `POST /api/load` acepta `delete_old` (por defecto `true`): antes de crear sus vuelos, la carga borra los `LAB-` que no son de la corrida nueva, con `DELETE /flights/:id`, de a 4 (evento `load` con `status: "borrando"`). Nunca toca vuelos que no empiecen con `LAB-`. El panel de la carga tiene una casilla para dejarlos y explica por qué conviene: cada vuelo es un grupo Raft que gasta CPU aunque nadie le pida.
   - Acción nueva `delete_old_flights` (sin parámetros): borra los de cargas anteriores a la actual. La usa el link de la leyenda de los usuarios.
   - El dashboard saca un vuelo borrado sin pasar por "buscando líder": `derive.js` no deduce `leader_lost` si el vuelo desapareció de todos los nodos que siguen contestando, o si llegó su `flight_deleted`; el recorder marca `deleted` en un cambio de líder deducido antes del evento, y `view.js` ignora 10 s los restos de un vuelo borrado. Las grabaciones viejas no tienen borrados y se ven igual.
   - La tarjeta de un pod con el pestillo cerrado queda "arrancando · espera que se reparen N vuelos" (`readinessStep`), con globo al empezar a esperar, al abrirse (si esperó) y en rojo si llegó al tope. Concepto nuevo `listo-espera-reparacion`; y `borrar-un-vuelo`.

---

## 9. Archivos y módulos

Todo en `lab/priv/static`, sin paso de compilación:

```
index.html        el dashboard
app.css           estilos (tokens del glosario)
glosario.html     ya existe
doc.html          visor de docs del TP
consola.html      la consola provisoria (antes index.html)
vendor/           preact + htm (un archivo standalone, versión fija) · marked
js/main.js        arranque: elige stream o replay, monta <App>
js/api.js         llamadas a /api/chaos, /api/load, /api/poll, /api/history
js/data/
  stream.js       SSE con reconexión (1 s → 5 s), entrega frames {kind, lab_at, data}
  replay.js       la misma interfaz que stream.js, leyendo /fixtures/<name>
  recorder.js     ventana de 10 min; dedup por lab_seq; agregado de http/command;
                  stateAt(t), eventsUntil(t), eventsBetween(a, b), marks()
js/model/         (sin DOM: se prueba con node --test)
  derive.js       deriveEvents(estadoAnterior, estadoNuevo) → eventos deducidos (pod nuevo, apagándose, se fue,
                  máquina cerrada, enlace cortado): el recorder los guarda como cualquier evento, con derived: true
  view.js         buildView(recording, t, selection) → { regions, nodes, flights, users, phrases, problems }
  names.js        nombres cortos de nodos y vuelos
  ui-state.js     reducer de la interfaz: vuelo elegido, pila de paneles, pausa/en vivo, instante t
  playback.js     reproducción pausada: siguiente/anterior evento, cámara lenta
  layout.js       layout(view, {width, height, showMachines}) → posiciones (1–6 nodos, 0–30 vuelos, fichas compactas)
  bubbles.js      bubblesFor(events, view) → globos (texto, ancla, concepto, deducido)
  measure.js      las medidas de §7
  experiment.js   máquina de estados de un experimento: chequeos, pasos, plazos, cumple
js/ui/            (Preact: solo dibuja la vista; no calcula estados)
  App.js  TopBar.js  Diagram.js  Region.js  NodeCard.js  FlightChip.js  UsersLines.js
  Particles.js  Machines.js  Bubble.js  Panel.js (pila)  RegionPanel.js  NodePanel.js
  FlightSummary.js  FlightDetail.js  FlightsPanel.js  LoadPanel.js  ChaosPanel.js
  ConceptCard.js  ExperimentPanel.js  Timeline.js  History.js  Illustrations.js  RawData.js
js/content/
  concepts.js     el catálogo de §5 (texto, ahora(view), examen, relacionados, fuentes)
  experiments.js  el catálogo de §7
```

**Reglas:**
- `js/model` y `js/content` no tocan la página. `js/ui` solo dibuja lo que le da el modelo.
- Ningún archivo de `js/ui` pasa de unas 250 líneas. El diagrama se parte por elemento.
- Los nombres de campos que vienen del backend se leen en un solo lugar (`view.js`).

**Del lado Elixir:**
- **Cambian:**
  - `lab/lib/lab/event_hub.ex`: `lab_at`, `lab_seq`.
  - `lab/lib/lab/cluster.ex`: intervalo configurable y topología por tiempo.
  - `lab/lib/lab/load.ex`: `by_flight`.
  - `lab/lib/lab/infra.ex`, `infra/kind.ex`, `infra/compose.ex`: drain, uncordon y `main`.
  - `lab/lib/lab/chaos.ex`: dos acciones.
  - `lab/lib/lab/web/router.ex`: rutas nuevas.
  - En la app: `lib/levantar_vuelo/lab/snapshot.ex` y `lib/levantar_vuelo/flight_machine.ex`.
- **Nuevos:**
  - `lab/lib/lab/docs.ex`: resumen con anclas y lista permitida.
  - `lab/lib/mix/tasks/lab.record.ex`.

---

## 10. Pruebas

**Elixir (ExUnit):**
- Un test por cada cambio de §8.2: `lab_at` y `lab_seq`, `/api/poll` (rango y vuelta a 1000), `by_flight`, `topology.main` y los campos `schedulable` y `waiting` (sobre JSON de `kubectl` de ejemplo, llamando a `Lab.Infra.Kind.machine/2` y `pod/1`, que ya son públicas con `@doc false` para esto).
- `drain_machine` y `uncordon_machine` con el doble de shell que ya existe (`Lab.FakeShell`), más el rechazo de nombres que no están en la topología.
- `/resumen` con anclas `rN`, sobre un HTML de prueba; `/docs` con la lista permitida; `/fixtures` y su validación de nombre; `/consola`.
- `mix lab.record`, contra un `EventHub` de prueba.
- En la app: `query_sales/1` es una función pura, con test unitario. La presencia de `sales` y `members` en el snapshot va en el test de cluster.

**JavaScript (`node --test`, sin dependencias)** sobre `js/model`, `js/data/recorder.js` y `js/content`:
- **Fixtures:** sesiones reales grabadas con `mix lab.record` en kind: normal, muere el líder, desastre y escalar a 1.
- **`view.js`:**
  - estados de nodo, de vuelo y de región para cada fixture;
  - el ciclo de vida del pod: cada paso de "arrancando", "apagándose" con y sin motivo conocido, "se apagó" contra "caído", y "no contesta";
  - una tabla de casos chicos armados a mano (sin líder, sin mayoría, se mudó, contingencia atrasada o promovida).
- **`layout.js`:** de 1 a 6 nodos y de 0 a 30 vuelos, sin superposiciones y con el "+N" a partir de 7 fichas.
- **`recorder.js`:**
  - `stateAt(t)` en bordes;
  - descarte a los 10 min y a los 100.000 eventos;
  - deduplicación al reconectar.
- **`bubbles.js`:** un globo por tipo de evento de §4.4 y el agrupado.
- **`measure.js`:** cada medida sobre fixtures con el valor esperado.
- **`experiment.js`:** completa un paso con el evento esperado, avisa por plazo vencido y arma la lista de deshacer.
- **Contenido:**
  - cada experimento usa acciones de chaos o carga que existen, medidas que existen y conceptos que existen;
  - cada concepto tiene frase, fuentes y pregunta;
  - los `rN` y `sN` citados existen.

**A mano, en kind:** las hipótesis de los 11 experimentos son la lista de verificación. Se corre cada una, se anota si se cumplió y lo que haya salido distinto va a `lab/README.md` ("Lo que se vio probándolo").

---

## 11. Límites y fuera de alcance

**Del dashboard:**
- La grabación se pierde al recargar y no se exporta.
- Sin línea de tiempo en vivo: aparece al pausar.
- Solo Chrome o Edge en una laptop. No es responsive para teléfono.
- Las líneas usuario → vuelo cuentan solo los pedidos de la carga del lab. Los de afuera (Postman) aparecen solo en el viaje de pedidos de un vuelo elegido, por los eventos `http`.
- Las copias del líder se dibujan cuando avanza el `last_index` entre snapshots, no mensaje por mensaje.
- Un pod "matado de golpe" (`kubectl delete --force`) sigue vivo un par de segundos. El dashboard lo muestra caído desde la acción, pero el cluster puede volver a verlo como líder un instante.
- En compose no hay máquinas, ni "vaciar máquina", ni deseados contra listos.
- La topología se lee cada 3 s, así que las fases de Kubernetes (arrancando, apagándose, máquina cerrada) se ven con hasta 3 s de atraso. Que un nodo de Erlang aparezca o se caiga llega al instante, por eventos.

**Del sistema, que los experimentos muestran y quedan documentados:**
- **Rebalanceo con freno y sin memoria:** al sumar un nodo, Membership le mueve copias y algunos liderazgos, de a 5 cambios por vuelta en cada nodo (`REBALANCE_PER_ROUND`). Si un nodo entra y sale seguido, las copias van y vienen (ver `docs/tradeoffs.md`, "Límites conocidos").
- **HPA opcional, apagado por defecto:** el escalado es a mano salvo que se prenda (§7, "Escalado"). Solo en kind. La línea del dashboard se actualiza con la topología (cada 3 s) y la CPU, con la medición de metrics-server (~15 s de atraso). Con más de 3 pods alguna máquina tiene 2: si se cae, un vuelo puede perder 2 de sus 3 copias.
- **Vuelo caliente:** un vuelo tiene un único líder y no se divide.
- **Autoescalado con una CPU simulada:** el autoescalador del lab mira una capacidad que fijamos nosotros y solo el promedio; un nodo saturado puede quedar escondido. Es un proceso del lab: si se reinicia, vuelve apagado. Con pocos vuelos el hash puede repartirlos desparejo (en kind, 12 vuelos quedaron 7, 5 y 0).
- **`/ready` y Raft:** un pod que arranca no se declara listo hasta que ningún vuelo con líder espera una reparación (el pestillo, §8.1), una sola vez y con un tope de 3 min. El PDB y el rolling update siguen contando pods listos, no quórum: no frenan lo que pase después (otra caída, un `scale` que baja dos de golpe). Los grupos sin líder y el rebalanceo no cuentan.
- **Borrar sin mayoría** es a la fuerza: Raft no se entera, y un miembro que no se alcanzaba queda huérfano hasta repetir el borrado (`docs/tradeoffs.md`, sección 19).

**Fuera de alcance de esta fase:**
- El verificador de invariantes (fase 4). Se cuelga del paso "Resultado".
- Un tema oscuro.
- Exportar sesiones.

---

## 12. Antes de programar y orden del plan

**Antes de empezar:**
1. Liberar disco: correr `C:\ariel\dfv\compact-docker-vhdx.ps1`. El aviso de inicio marcó poco espacio libre en C:.
2. Liberar ~2 GB de RAM y levantar kind (`sh k8s/up.sh`).
3. **Verificar el lab contra kind por primera vez.** Hasta ahora solo se probó contra docker compose.
4. Grabar las primeras sesiones de fixture (`mix lab.record`) apenas estén los cambios de §8.2, puntos 1 y 8.

**Orden propuesto para el plan.** Cada paso deja algo que se puede ver o probar:
1. Cambios del backend (§8).
2. Grabación y modelo (`recorder`, `view`, `names`, `layout`) con sus pruebas sobre sesiones grabadas.
3. Diagrama al entrar (§4.2–4.4, sin paneles), en vivo y en reproducción.
4. Paneles (§4.5–4.6) y profundidad (§4.7).
5. Pausa, línea de tiempo e historial (§6).
6. Conceptos (§5), con links a `/resumen` y `/doc.html`.
7. Experimentos (§7).
8. Ilustraciones en lápiz (§5).

---

## 13. Decisiones tomadas en el diseño

| Decisión | Elegido | Descartado y por qué |
|---|---|---|
| Tecnología | Preact + htm sin build | JS puro (frágil al rebobinar); LiveView (pelea con animar y rebobinar) |
| Dónde vive la historia | En el navegador, 10 min | En el backend: no hace falta para estudiar solo |
| Primera pantalla | El diagrama solo; todo lo demás se abre | Pantalla con todo a la vista (v1): había que saber qué buscar |
| Qué se ve al entrar | Los vuelos que lidera cada nodo, con estado y pedidos | Solo nodos (v2): no se veía cómo andaban los vuelos |
| Matriz de vuelos | Dentro de Vuelos ▸ "ver como tabla" | Siempre visible |
| Eventos | Globos donde pasa algo; historial al pausar | Registro siempre visible |
| Escalado | A mano, con experimentos; HPA opcional y apagado por defecto | HPA siempre prendido: se pelearía con los experimentos que fijan la cantidad de pods |
| Autoescalado para estudiar (2026-11-21) | Capacidad simulada por nodo y un autoescalador en el lab que hace la cuenta del HPA | El HPA por CPU: todos los pods comparten la CPU de la notebook. KEDA con métricas propias: más memoria y otra pieza que instalar |
| Links al resumen | Anclas `rN` que agrega el lab al servirlo | Fragmentos de texto: los títulos se repiten en el índice del resumen y el link caería ahí |

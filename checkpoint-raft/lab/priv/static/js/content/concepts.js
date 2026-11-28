// Los conceptos que abre cada "?" (spec §5). Cada uno tiene capas: una frase,
// "Ahora" con datos reales, cómo funciona, por qué el TP lo hace así, una
// pregunta de examen (de §R17, adaptada a este checkpoint) y relacionados.
// fuentes.r: secciones del resumen (/resumen#rN); fuentes.t: de tradeoffs.md (/doc.html?f=tradeoffs.md#sN).

/** La tarjeta principal más ocupada, con la capacidad simulada prendida (o null). */
function busiest(view) {
  return view.cards.filter((c) => c.site === "principal" && !c.ghost && c.capacity)
    .sort((a, b) => b.capacity.util - a.capacity.util)[0] ?? null;
}

import { nodeShort } from "../model/names.js";

/** El vuelo del que habla "Ahora": el elegido, o el primero con problemas, o el primero. */
function focus(view, sel) {
  const f = (sel && view.flights[sel]) || view.flightIds.map((id) => view.flights[id]).find((x) => x.state !== "vendiendo")
    || view.flights[view.flightIds[0]];
  return f ?? null;
}
const fl = (fn) => (view, sel) => {
  const f = focus(view, sel);
  return f ? fn(f, view) : null;
};
const count = (f, role) => f.members.filter((m) => m.role === role).length;

export const CONCEPTS = [
  // --- Raft -----------------------------------------------------------------
  {
    id: "grupo-raft", tema: "Raft", titulo: "Vuelo = grupo Raft",
    frase: "Cada vuelo es un grupo chico de copias que se ponen de acuerdo solas.",
    ahora: fl((f) => `Ahora ${f.short} tiene ${f.members.length} copias: ${f.voters} votan y ${count(f, "respaldo")} es respaldo sin voto.`),
    como: "Cada copia guarda el mismo log de ventas. Una copia es líder: recibe las ventas, las anota en orden y se las manda a las demás. Una venta queda confirmada cuando la guardó una mayoría. Si el líder se cae, las otras eligen a otro sin que nadie las coordine.",
    enElTp: "Un grupo por vuelo (ra, el Raft de RabbitMQ): tres copias que votan en la región principal y una sin voto en contingencia. Los vuelos no compiten entre sí, así que cada uno decide solo; un vuelo con problemas no frena a los demás.",
    examen: { pregunta: "Un grupo usa Raft con 2 nodos \"para tener redundancia\". ¿Qué pasa cuando se cae uno? ¿Cuántos nodos recomendarías?",
              respuesta: "La mayoría de 2 es 2: al caerse uno no se puede confirmar nada. Tolera 0 caídas, peor que un nodo solo. Conviene 3 (tolera 1) o 5 (tolera 2): siempre impar, 2f + 1." },
    relacionados: ["lider", "quorum", "log-y-commit", "rendezvous"], fuentes: { r: [16], t: [3] },
  },
  {
    id: "lider", tema: "Raft", titulo: "Líder",
    frase: "Una copia decide el orden de las ventas; las demás la siguen.",
    ahora: fl((f) => (f.leader ? `Ahora el líder de ${f.short} es el nodo ${nodeShort(f.leader)} (término ${f.term}).` : `Ahora ${f.short} no tiene líder.`)),
    como: "Todas las escrituras pasan por el líder: él asigna el lugar de cada venta en el log y la replica. Manda latidos para que las demás sepan que sigue vivo. Hay a lo sumo un líder por término; si dos creen serlo, el de término menor ya no puede confirmar nada.",
    enElTp: "Un pedido puede entrar por cualquier nodo (el Service los reparte) y viaja al líder del vuelo. Los efectos (avisos a los usuarios, el timer del fin de la oferta) los ejecuta solo el líder, para que no se repitan. El líder puede pasarle el lugar a otro (ra:transfer_leadership): lo hace Membership al rebalancear y un nodo que se apaga; el otro se postula enseguida, sin esperar un timeout.",
    examen: { pregunta: "Un cliente compra el último asiento y recibe 200. Un segundo después, otro hace GET y lo ve libre. ¿Qué modelo se violó? ¿Puede pasar acá?",
              respuesta: "Linearizabilidad. Acá no: las lecturas se le piden al líder confirmado (consistent_query), que primero verifica con una mayoría que sigue siéndolo. Un líder aislado no puede confirmar esa lectura." },
    relacionados: ["eleccion-y-termino", "lectura-consistente", "maquina-de-estados"], fuentes: { r: [16], t: [2] },
  },
  {
    id: "eleccion-y-termino", tema: "Raft", titulo: "Elección y término",
    frase: "Si el líder calla, otra copia se postula; el término numera cada elección.",
    ilustracion: "eleccion",
    ahora: fl((f) => `Ahora ${f.short} va por el término ${f.term}.`),
    como: "Si una copia no recibe latidos durante un rato al azar, sube el término y pide votos. Cada copia vota una vez por término, y solo a un candidato que tenga el log al menos tan al día como el suyo. Con mayoría, gana. El término funciona como un reloj lógico: el que ve uno mayor, lo adopta y deja de mandar.",
    enElTp: "Matar al líder de un vuelo dispara una elección: en el lab se ve la ficha parpadear y mudarse, y el término subir. Que el voto exija un log al día es lo que garantiza que el líder nuevo tiene todas las ventas confirmadas.",
    examen: { pregunta: "¿Por qué el líder nuevo tiene todas las ventas confirmadas?",
              respuesta: "Una venta confirmada está en una mayoría. Para ganar, el candidato necesita los votos de una mayoría, y nadie vota a un log más viejo que el suyo. Dos mayorías siempre se cruzan: alguien que tiene la venta tuvo que votarlo, así que su log la incluye." },
    relacionados: ["pre-voto", "quorum", "reloj-vs-orden"], fuentes: { r: [16], t: [2] },
  },
  {
    id: "pre-voto", tema: "Raft", titulo: "Pre-voto",
    frase: "Antes de postularse, pregunta si ganaría.",
    ilustracion: "eleccion",
    ahora: null,
    como: "Una copia aislada que deja de oír al líder subiría el término una y otra vez. Al volver, ese término alto obligaría al líder sano a renunciar. Con pre-voto, primero pregunta \"¿me votarías?\" sin subir el término; solo si una mayoría dice que sí, hace la elección de verdad.",
    enElTp: "ra lo trae activado. En el lab, al cortar y reconectar un nodo, el término del vuelo no salta: el nodo que vuelve no tumba al líder.",
    examen: { pregunta: "Un nodo queda aislado unos minutos y vuelve. Sin pre-voto, ¿qué pasaría?",
              respuesta: "Habría subido su término muchas veces. Al reconectarse, el líder ve un término mayor, renuncia y hay una elección innecesaria (y pedidos sin respuesta mientras tanto). Con pre-voto, el aislado nunca juntó la mayoría para el pre-voto, así que no subió el término." },
    relacionados: ["eleccion-y-termino", "particion"], fuentes: { r: [16], t: [2] },
  },
  {
    id: "log-y-commit", tema: "Raft", titulo: "Log y commit",
    frase: "Las ventas se anotan en orden; confirmada = la guardó una mayoría.",
    ilustracion: "copia-commit",
    ahora: fl((f) => {
      const l = f.members.find((m) => m.role === "lider");
      return l ? `Ahora el commit de ${f.short} va por la entrada ${l.commitIndex}.` : null;
    }),
    como: "El log es la lista ordenada de comandos (reservar, comprar). El líder agrega al final y replica. Cuando una mayoría tiene una entrada, avanza el índice de commit: todo lo que está a su izquierda ya no se pierde, aunque se caiga cualquier copia. Recién ahí se aplica y se le contesta al cliente.",
    enElTp: "ra guarda el log en disco (un WAL compartido y archivos por grupo). En Kubernetes va en un emptyDir: sobrevive a reiniciar el contenedor y se borra con el pod. Por eso reiniciar no es lo mismo que borrar: el que vuelve con su log recuerda lo que votó.",
    examen: { pregunta: "¿Por qué Raft es un total order broadcast? ¿Qué cumple el rol de reloj lógico y qué el de secuenciador?",
              respuesta: "Cada entrada comprometida se aplica en todas las copias en el mismo orden. El término es el reloj lógico (se adopta el mayor) y el líder es el secuenciador (asigna el índice). Si cae, la elección garantiza que el nuevo tiene todo lo comprometido." },
    relacionados: ["quorum", "maquina-de-estados", "votantes"], fuentes: { r: [16], t: [4, 8] },
  },
  {
    id: "quorum", tema: "Raft", titulo: "Quórum",
    frase: "Para decidir hace falta mayoría de votantes.",
    ilustracion: "copia-commit",
    ahora: fl((f) => `Ahora en ${f.short}: ${f.votersAlive} votantes vivos de ${f.voters} · mayoría ${f.majority}.`),
    como: "Con N votantes, la mayoría es N/2 + 1 (redondeando para abajo la mitad). Dos mayorías siempre comparten al menos una copia: eso impide que dos grupos decidan cosas distintas. Con 3 votantes se tolera 1 caída; con 5, 2.",
    enElTp: "Tres votantes por vuelo en la región principal: se puede perder uno y seguir vendiendo. Contingencia no vota, así que no cuenta para la mayoría (ni la frena si el enlace se corta).",
    examen: { pregunta: "¿Por qué los asientos usan quórum y las alertas un CRDT? ¿Qué pasaría al revés?",
              respuesta: "Los asientos tienen un invariante global (no vender de más): con un CRDT dos nodos podrían vender el último a la vez. Las alertas no tienen invariante que romper y un aviso tarde es barato. Al revés, el quórum rechazaría alertas sin necesidad durante una partición y el CRDT permitiría doble venta." },
    relacionados: ["no-puede-vender", "cap", "votantes"], fuentes: { r: [16, 12], t: [2] },
  },
  {
    id: "votantes", tema: "Raft", titulo: "Copias que votan y que no",
    frase: "Votante, poniéndose al día, sin voto.",
    ahora: fl((f) => `Ahora en ${f.short}: ${f.voters} votan, ${count(f, "poniendose-al-dia")} se ponen al día y ${count(f, "respaldo")} es respaldo.`),
    como: "Un votante cuenta para la mayoría y puede ser líder. Una copia nueva entra como \"promotable\": recibe el log pero no vota hasta alcanzar al líder, así no frena las confirmaciones mientras copia. Una copia \"non_voter\" recibe todo pero nunca vota.",
    enElTp: "Las copias nuevas entran como promotable y ra las promueve solas al ponerse al día. La de contingencia es non_voter: está lejos y su latencia no debe frenar las ventas de la región principal.",
    examen: { pregunta: "¿Por qué una copia nueva no vota desde el primer momento?",
              respuesta: "Llega vacía. Si votara, contaría para la mayoría sin tener el log: en un grupo de 4 la mayoría pasa a 3, y con una copia lenta o vacía cada confirmación esperaría a que se ponga al día. También podría ayudar a elegir a un candidato sin todas las ventas." },
    relacionados: ["reemplazo-de-copias", "contingencia", "quorum"], fuentes: { r: [12], t: [7, 9] },
  },
  {
    id: "reemplazo-de-copias", tema: "Raft", titulo: "Reemplazo de copias",
    frase: "Primero se agrega la nueva; después se saca la perdida.",
    ahora: (view) => {
      const lost = view.flightIds.filter((id) => view.flights[id].members.some((m) => m.lost)).length;
      return `Ahora ${lost} ${lost === 1 ? "vuelo tiene" : "vuelos tienen"} alguna copia perdida.`;
    },
    como: "Cuando un nodo se va para siempre, el grupo queda con una copia perdida que todavía cuenta como votante. Para volver a tener 3 copias sanas, se agrega una nueva (que se pone al día sin votar) y, cuando ya vota, se saca la perdida. Cada cambio de miembros es una entrada más del log, confirmada por mayoría.",
    enElTp: "Lo hace Membership, cada 2 s y cuando entra o sale un nodo: agrega si faltan copias para llegar al factor, saca muertos solo si ya hay suficientes. Con el grupo sano también rebalancea, en el mismo orden: si entró un nodo que el hash prefiere, le suma una copia y, cuando vota, saca la que quedó de más.",
    examen: { pregunta: "¿Por qué primero agregar y después sacar, y no al revés?",
              respuesta: "Si se saca primero, el grupo queda con 2 votantes: la mayoría sigue siendo 2 y una caída más lo deja sin quórum. Agregando primero (sin voto), nunca baja la tolerancia: la perdida se saca recién cuando la nueva ya vota." },
    relacionados: ["votantes", "pod-y-reemplazo", "escalar-con-estado", "listo-espera-reparacion"], fuentes: { r: [12], t: [7] },
  },
  {
    id: "borrar-un-vuelo", tema: "Raft", titulo: "Borrar un vuelo",
    frase: "Cada vuelo es un grupo Raft que gasta aunque nadie le pida; borrarlo también es un acuerdo.",
    ahora: (view) => {
      const old = view.flightIds.filter((id) => view.flights[id].otherLoad).length;
      return `Ahora hay ${view.flightIds.length} ${view.flightIds.length === 1 ? "vuelo" : "vuelos"}${old ? `, ${old} de cargas anteriores (en gris)` : ""}.`;
    },
    como: "Un grupo Raft con líder se borra con un comando más del log: cuando cada miembro lo aplica, se apaga y borra sus datos; el líder se borra último. Sin mayoría no se confirma nada, tampoco el borrado: hay que borrar cada miembro a la fuerza, y Raft no se entera. Mientras tanto, cada grupo vivo gasta: el líder manda latidos y alguien revisa sus miembros.",
    enElTp: "DELETE /flights/:id (Flights.delete) usa ra:delete_cluster si hay líder y ra:force_delete_server en cada nodo si no, y al final barre los nodos por si quedó algo. El lab borra los vuelos de cargas anteriores al arrancar una carga (salvo que pidas dejarlos): con 54 grupos, cada pod gastaba ~0,5 CPU sin carga. Una compra en curso puede quedar confirmada en un vuelo que enseguida deja de existir.",
    examen: { pregunta: "¿Por qué no alcanza con borrar la carpeta de datos del vuelo en cada nodo? ¿Y qué pasa si se borra a la fuerza durante una partición?",
              respuesta: "Los miembros siguen corriendo con su estado en memoria y el líder les sigue mandando el log; Membership, al ver copias de menos, las repondría. Hay que parar el grupo de forma que todos se enteren: un comando del log que cada uno aplica. A la fuerza solo se borran los miembros que se alcanzan: si del otro lado quedaba una mayoría, el vuelo sigue vivo allá y, al volver la red, repone sus copias." },
    relacionados: ["grupo-raft", "log-y-commit", "no-puede-vender"], fuentes: { r: [16], t: [19] },
  },
  {
    id: "maquina-de-estados", tema: "Raft", titulo: "Máquina de estados",
    frase: "Todas aplican lo mismo y llegan al mismo resultado; los efectos, solo en el líder.",
    ahora: null,
    como: "Raft acuerda el orden de los comandos; cada copia los aplica a su máquina de estados. Si la función es determinista (sin leer la hora, sin azar, sin I/O), todas llegan al mismo estado. Lo que no es determinista se saca afuera: la hora la pone el líder en la entrada, y los efectos se ejecutan una sola vez.",
    enElTp: "FlightMachine.apply/3 es una función pura: reservar y comprar asientos \"todo o nada\" dentro de un vuelo. Los avisos y el timer del fin de la oferta son efectos que ra ejecuta solo en el líder.",
    examen: { pregunta: "Alguien cambia la compra de asientos para que use DateTime.utc_now() dentro de apply. ¿Qué se rompe?",
              respuesta: "Cada copia leería su propia hora: con relojes distintos, una podría cerrar el vuelo y otra no, y las copias divergen. La hora tiene que venir en el comando (la del líder al anotarlo) para que todas apliquen lo mismo." },
    relacionados: ["log-y-commit", "desfase", "lider"], fuentes: { r: [16], t: [4] },
  },
  // --- CAP ------------------------------------------------------------------
  {
    id: "cap", tema: "CAP", titulo: "CAP en el TP",
    frase: "Los vuelos eligen consistencia; las alertas, disponibilidad.",
    ahora: (view) => `Ahora ${view.problems.cannotSell} ${view.problems.cannotSell === 1 ? "vuelo no puede" : "vuelos no pueden"} vender por falta de mayoría.`,
    como: "Ante una partición, un sistema elige: seguir contestando aunque cada lado diverja (AP) o dejar de contestar en el lado que no puede garantizar el dato (CP). No es todo el sistema a la vez: cada dato puede elegir distinto.",
    enElTp: "Los vuelos son CP: sin mayoría, prefieren 503 a vender de más. Las alertas son AP (DeltaCrdt): cada nodo acepta cambios solo y después convergen, porque una alerta tarde no rompe nada.",
    examen: { pregunta: "V o F: \"Un sistema CP deja de responder durante una partición\".",
              respuesta: "Falso. Deja de responder el lado que no puede garantizar consistencia, típicamente la minoría. Acá, el lado con 2 de 3 votantes sigue vendiendo; el aislado contesta 503." },
    relacionados: ["no-puede-vender", "crdt", "particion"], fuentes: { r: [11], t: [2, 10] },
  },
  {
    id: "no-puede-vender", tema: "CAP", titulo: "No puede vender",
    frase: "Sin mayoría prefiere no contestar a contestar mal.",
    ahora: (view) => `Ahora ${view.problems.cannotSell} ${view.problems.cannotSell === 1 ? "vuelo" : "vuelos"} sin mayoría.`,
    como: "Sin mayoría no se puede confirmar nada: ni ventas ni lecturas consistentes. El grupo podría contestar con lo que tiene una copia, pero no sabría si es lo último confirmado. Contestar \"no sé\" (503) es seguro; contestar mal no.",
    enElTp: "Con 2 de 3 nodos caídos, el que queda tiene los datos pero no puede vender ni leer: contesta 503. Las alertas siguen andando, porque son AP. /ready no mira el quórum, así que el nodo sigue recibiendo pedidos y contestando 503.",
    examen: { pregunta: "¿Por qué deja de vender si un nodo todavía tiene los datos?",
              respuesta: "Porque no sabe si lo que tiene es lo último: pudo haber ventas confirmadas por la mayoría que ya no ve. Si vendiera, podría vender un asiento ya vendido. Preferir 503 es elegir consistencia (CP)." },
    relacionados: ["quorum", "cap", "lectura-consistente"], fuentes: { r: [11] },
  },
  {
    id: "lectura-consistente", tema: "CAP", titulo: "Lectura consistente",
    frase: "Se le pregunta al líder confirmado, no a cualquier copia.",
    ahora: null,
    como: "Una copia cualquiera puede estar atrasada, y un líder viejo aislado puede creer que todavía lo es. Para leer lo último confirmado, el líder primero verifica con una mayoría que sigue siendo líder (ReadIndex) y recién ahí contesta. Cuesta una vuelta de red más que leer local.",
    enElTp: "GET /flights/:id usa ra:consistent_query. En el lab, después de cortar el enlace, un GET a contingencia termina en 503: no tiene a quién preguntarle.",
    examen: { pregunta: "¿Qué ganarías y qué perderías leyendo de cualquier copia local?",
              respuesta: "Ganás latencia y disponibilidad (contesta aunque no haya mayoría). Perdés linearizabilidad: podrías ver un asiento libre que ya se vendió, o leer de un líder aislado que ya no lo es." },
    relacionados: ["lider", "cap"], fuentes: { r: [11], t: [5] },
  },
  {
    id: "sin-respuesta", tema: "CAP", titulo: "Pedido sin respuesta",
    frase: "Un timeout no dice si la venta se hizo; por eso reintentar tiene que ser seguro.",
    ahora: (view) => `Ahora ${view.users.noAnswer} pedidos/s quedan sin respuesta.`,
    como: "Si un pedido no vuelve, el cliente no sabe si se perdió a la ida, si se aplicó y se perdió la respuesta, o si sigue en curso. Reintentar puede duplicarlo. La salida es que el pedido sea idempotente: el mismo id aplicado dos veces da el mismo resultado.",
    enElTp: "Cada reserva lleva un reservation_id que elige el cliente: reintentar con el mismo id no reserva dos veces. El lab anota como \"inciertas\" las compras que dieron timeout o 503, para verificarlas después (fase 4).",
    examen: { pregunta: "Un cliente recibió 503 al reservar, y después la reserva aparece. ¿Es un bug?",
              respuesta: "No necesariamente: 503 significa \"no sé\". La entrada pudo llegar al log y confirmarse después de que el cliente dejó de esperar. Lo hace inofensivo la idempotencia: el cliente reintenta con el mismo reservation_id y no se duplica nada." },
    relacionados: ["particion", "lider"], fuentes: { r: [7], t: [12] },
  },
  {
    id: "particion", tema: "CAP", titulo: "Partición de red",
    frase: "Dos grupos que no se ven; cada uno cree que el otro cayó.",
    ahora: (view) => (view.drLink === "cortado" ? "Ahora el enlace con contingencia está cortado." : "Ahora el enlace con contingencia está conectado."),
    como: "Desde un nodo, \"no contesta\" puede ser que el otro murió o que la red entre los dos se cortó: no hay forma de distinguirlo. Por eso los algoritmos que deciden por mayoría son seguros: del lado de la minoría no se decide nada.",
    enElTp: "El lab corta con iptables el enlace entre contingencia y la región principal. La principal sigue vendiendo (tiene la mayoría); contingencia se va atrasando y, si se la promueve en ese momento, pierde lo que no le llegó.",
    examen: { pregunta: "Un nodo se congela sin morir. ¿Cuánto tarda el cluster en darse cuenta? ¿Qué ven los clientes mientras tanto?",
              respuesta: "Si el TCP sigue abierto, solo lo detecta el latido de Erlang: entre 45 y 75 s con net_ticktime = 60. Raft se entera antes con su propio detector y elige otro líder. Los pedidos que llegan a ese nodo dan timeout hasta que se lo saca." },
    relacionados: ["deteccion-de-fallas", "split-brain", "cap"], fuentes: { r: [8, 14] },
  },
  {
    id: "split-brain", tema: "CAP", titulo: "Split brain",
    frase: "Dos líderes a la vez: Raft lo impide; promover a mano lo puede causar.",
    ahora: (view) => (view.problems.splitBrain ? `Ahora ${view.problems.splitBrain} vuelos tienen dos líderes.` : "Ahora ningún vuelo tiene dos líderes."),
    como: "Raft no puede tener dos líderes que confirmen en el mismo término: cada uno necesita una mayoría, y dos mayorías se cruzan. Pero si alguien cambia los miembros a mano (\"ahora el único votante es este\"), arma un grupo nuevo que no se cruza con el viejo.",
    enElTp: "Promover contingencia la deja como única votante de cada vuelo. Con la región principal viva y el enlace cortado, quedan dos grupos vendiendo el mismo vuelo. El TP lo evita por procedimiento: se promueve solo después de apagar la principal (eso hace \"declarar el desastre\").",
    examen: { pregunta: "¿Qué protección faltaría para impedir el split brain al promover?",
              respuesta: "Un cerco (fencing): que la región principal no pueda seguir confirmando una vez promovida contingencia. Por ejemplo, apagarla antes (como hace el desastre), o un testigo externo que decida qué región manda, con un número de época que las réplicas verifiquen." },
    relacionados: ["promocion", "particion", "quorum"], fuentes: { r: [12], t: [9] },
  },
  // --- Fallas ---------------------------------------------------------------
  {
    id: "deteccion-de-fallas", tema: "Fallas", titulo: "Detección de fallas",
    frase: "Erlang da por caído a un nodo cuando dejan de llegar sus latidos (hasta ~1 min); Raft tiene su propio detector, más rápido.",
    ahora: (view) => {
      const n = view.cards.filter((c) => c.state === "caido" || c.state === "no-contesta").length;
      return `Ahora ${n} ${n === 1 ? "nodo caído o que no contesta" : "nodos caídos o que no contestan"}.`;
    },
    como: "Un detector de fallas adivina: si no llega un latido en un tiempo, sospecha. Muy corto, da falsos positivos; muy largo, tarda en reaccionar. Erlang usa net_ticktime (60 s: detecta entre 45 y 75 s). ra usa aten, un detector adaptativo que reacciona en segundos.",
    enElTp: "Cuando cae un nodo, los vuelos eligen otro líder en segundos (Raft), Erlang lo saca del cluster en hasta un minuto (y emite node_down) y Kubernetes lo reemplaza más tarde, según cómo cayó.",
    examen: { pregunta: "¿Por qué los vuelos se enteraron antes que Kubernetes de que se apagó una máquina?",
              respuesta: "Raft mide latidos entre copias cada pocos cientos de ms. Kubernetes espera ~40 s para marcar la máquina como no lista y después la tolerancia del pod (30 s en este Deployment) antes de crear otro. Son detectores distintos, con compromisos distintos." },
    relacionados: ["particion", "pod-y-reemplazo", "vivo-vs-listo"], fuentes: { r: [14] },
  },
  {
    id: "pod-y-reemplazo", tema: "Fallas", titulo: "Pod y reemplazo",
    frase: "Kubernetes no revive: crea otro, con otra IP.",
    ahora: (view) => (view.regions.principal.desired != null ? `Ahora el Deployment pide ${view.regions.principal.desired} pods y hay ${view.regions.principal.ready} listos.` : null),
    como: "Un Deployment mantiene una cantidad de pods. Si uno desaparece, crea otro: con nombre e IP nuevos. Reiniciar el contenedor (mismo pod) es otra cosa: misma IP, mismo disco. Un PDB limita cuántos pods se pueden sacar a la vez en mantenimientos (drain), pero no frena un kubectl scale.",
    enElTp: "Como el nodo de Erlang se llama por su IP, un pod nuevo es un nodo nuevo: entra vacío y Membership le agrega copias. Un pod reiniciado vuelve con su log y su voto. El PDB (maxUnavailable 1) y el rolling update cuentan pods listos, no quórum. Por eso un pod que arranca recién se declara listo cuando se unió al cluster y ningún vuelo espera una reparación.",
    examen: { pregunta: "¿Qué tienen en común un supervisor de OTP y un Deployment? ¿En qué se diferencian para detectar que un hijo está mal?",
              respuesta: "Los dos mantienen una cantidad deseada de hijos y los reemplazan cuando fallan. El supervisor se entera por un link, al instante. Kubernetes tiene que preguntar (probes), porque un contenedor puede estar vivo pero roto." },
    relacionados: ["vivo-vs-listo", "reemplazo-de-copias", "escalar-con-estado"], fuentes: { r: [9], t: [14] },
  },
  {
    id: "vivo-vs-listo", tema: "Fallas", titulo: "Vivo vs listo",
    frase: "Vivo: no lo reinicies; listo: mandale pedidos.",
    ahora: null,
    como: "Liveness pregunta \"¿hay que reiniciarlo?\"; si falla, Kubernetes mata el contenedor. Readiness pregunta \"¿le mando tráfico?\"; si falla, lo saca del Service pero no lo toca. Las dependencias (bases, quórum) van en readiness, nunca en liveness.",
    enElTp: "/health contesta si la VM responde. /ready, si el nodo se unió al cluster al menos una vez; un pod que arranca, además, espera que ningún vuelo necesite una reparación (el pestillo, una sola vez). Ninguno mira el quórum: con 2 nodos caídos, el que queda tiene que seguir contestando (alertas, y 503 en compras).",
    examen: { pregunta: "Un liveness probe chequea la conexión a la base de datos. ¿Qué pasa el día que se cae la base?",
              respuesta: "Fallan todos a la vez y Kubernetes los reinicia a todos: una cascada que no arregla nada (la base sigue caída) y tira el servicio entero. Eso va en readiness: los pods salen del balanceo y vuelven solos." },
    relacionados: ["pod-y-reemplazo", "deteccion-de-fallas", "listo-espera-reparacion"], fuentes: { r: [14], t: [14] },
  },
  {
    id: "listo-espera-reparacion", tema: "Fallas", titulo: "Listo, con los vuelos reparados",
    frase: "Un pod que arranca no se declara listo mientras algún vuelo espera su copia.",
    ahora: (view) => {
      const waiting = view.cards.filter((c) => c.waitingRepairs != null);
      if (!waiting.length) return null;
      return `Ahora ${waiting.map((c) => `el nodo ${c.short} espera que se reparen ${c.waitingRepairs} ${c.waitingRepairs === 1 ? "vuelo" : "vuelos"}`).join("; ")}.`;
    },
    como: "En una actualización (rolling update), Kubernetes crea un pod nuevo y, cuando está listo y pasó minReadySeconds, borra uno viejo y crea el siguiente. No sabe nada de Raft: si borra el pod viejo mientras un vuelo todavía repone la copia que tenía en el anterior, ese vuelo queda con 1 de 3, sin mayoría. Que el pod nuevo espere el \"estado verde\" del sistema antes de declararse listo frena la actualización justo lo necesario.",
    enElTp: "/ready tiene un pestillo: hasta la primera vez que el nodo está unido y ningún vuelo con líder espera una reparación (un votante caído o que se va, menos votantes de los que tocan, un reemplazo que todavía copia), contesta 503 con el motivo. Desde ahí vuelve a ser \"unido\". No cuentan el rebalanceo ni los vuelos sin líder, y tiene un tope de 3 min. Nos pasó desplegando con 54 vuelos: uno quedó con 1 de sus 3 votantes.",
    examen: { pregunta: "¿Por qué el pestillo de /ready se abre una sola vez, en vez de mirar las reparaciones siempre?",
              respuesta: "Si las mirara siempre, una falla en cualquier nodo pondría no-listos a todos los pods a la vez: el Service se quedaría sin pods y todo daría error de conexión, justo cuando los vuelos todavía venden con 2 de 3. Solo hace falta frenar al pod que arranca, que es lo que deja seguir a la actualización." },
    relacionados: ["vivo-vs-listo", "pod-y-reemplazo", "reemplazo-de-copias"], fuentes: { r: [14], t: [14] },
  },
  {
    id: "contingencia", tema: "Fallas", titulo: "Contingencia",
    frase: "Una región con copias sin voto, lista para tomar el control.",
    ahora: (view) => `Ahora contingencia: ${view.regions.contingencia.phrase}${view.regions.contingencia.backup?.text ? ` · ${view.regions.contingencia.backup.text}` : ""}.`,
    como: "Una región lejana recibe una copia de todo, pero no vota: así su latencia no frena las ventas. Si la región principal se pierde entera, se la promueve: pasa a decidir sola, con lo que tenía.",
    enElTp: "Un nodo en otra \"región\" (una máquina aparte en kind) con una copia non_voter de cada vuelo. El lab corta su enlace para ver crecer el atraso, y declara el desastre para promoverla.",
    examen: { pregunta: "¿Por qué contingencia no vota, si así no se perdería nada en un desastre?",
              respuesta: "Si votara, cada venta esperaría su confirmación (o la mayoría tendría que incluirla): la latencia entre regiones frenaría todo, y un corte del enlace podría dejar a los vuelos sin mayoría. Sin voto, se acepta perder lo último (RPO) a cambio de velocidad y disponibilidad." },
    relacionados: ["rpo-rto", "promocion", "votantes"], fuentes: { r: [12], t: [9] },
  },
  {
    id: "rpo-rto", tema: "Fallas", titulo: "RPO y RTO",
    frase: "Cuánto perdés y cuánto tardás en volver.",
    ilustracion: "desastre",
    ahora: (view) => {
      const lags = view.flightIds.map((id) => view.flights[id].drLag).filter((x) => x != null);
      return lags.length ? `Ahora, si hubiera un desastre, se perderían hasta ${Math.max(...lags)} entradas del vuelo más atrasado.` : null;
    },
    como: "RPO (Recovery Point Objective): cuántos datos se pueden perder, medido en tiempo o en operaciones. RTO (Recovery Time Objective): cuánto se tarda en volver a atender. Una réplica asincrónica baja el RTO pero tiene RPO mayor que cero.",
    enElTp: "El RPO de contingencia es su atraso al momento del desastre: con el enlace cortado, todo lo vendido después del corte. El lab lo mide comparando las compras confirmadas por el cliente con lo que tenía contingencia.",
    examen: { pregunta: "Un desastre con el enlace cortado hace 20 s. ¿Qué se pierde y cómo lo medirías?",
              respuesta: "Las ventas confirmadas en la región principal en esos 20 s: contingencia nunca las recibió. Se mide comparando las compras que el cliente tiene como confirmadas con las que aparecen en contingencia después de promoverla." },
    relacionados: ["contingencia", "promocion", "failback"], fuentes: { t: [9] },
  },
  {
    id: "promocion", tema: "Fallas", titulo: "Promoción forzada",
    frase: "Declarar el desastre: contingencia pasa a decidir sola.",
    ilustracion: "desastre",
    ahora: (view) => (view.regions.contingencia.promoted ? "Ahora contingencia está promovida." : "Ahora contingencia está en espera."),
    como: "Raft no puede cambiar de miembros sin mayoría. Si la mayoría se perdió para siempre, hay que forzar: decirle a la copia que queda \"sos la única votante\". Es una decisión humana, porque Raft no puede saber si la mayoría murió o solo está aislada.",
    enElTp: "\"Declarar el desastre\" borra la región principal (con sus logs) y después fuerza en contingencia un grupo de un solo votante por vuelo. Promover sin borrar es el experimento avanzado: abre la puerta al split brain.",
    examen: { pregunta: "¿Por qué Raft no promueve contingencia solo, cuando la región principal no contesta?",
              respuesta: "Porque \"no contesta\" puede ser una partición: si contingencia se promoviera sola, quedarían dos grupos vendiendo. Promover es aceptar el riesgo; lo decide alguien que sabe que la principal está muerta (o la apaga antes)." },
    relacionados: ["split-brain", "rpo-rto", "failback"], fuentes: { t: [9] },
  },
  {
    id: "failback", tema: "Fallas", titulo: "Volver (failback)",
    frase: "La principal recupera las copias y contingencia vuelve a respaldo.",
    ahora: null,
    como: "Volver no es prender la región principal: sus nodos nuevos llegan vacíos y lo que se vendió durante el desastre está solo en contingencia. Hay que copiarles todo, pasar el liderazgo y devolver a contingencia su papel de respaldo sin voto.",
    enElTp: "Failback levanta 3 pods principales. Membership los suma como copias que se ponen al día; cuando votan, contingencia sale de la mayoría y vuelve a ser non_voter. Los vuelos conservan lo vendido en contingencia durante el desastre.",
    examen: { pregunta: "¿Por qué volver no es solo prender la región principal?",
              respuesta: "Los pods nuevos no tienen nada: lo confirmado durante el desastre está en contingencia. Si se los pusiera a votar directamente, podrían elegir un líder vacío y perder esas ventas. Tienen que entrar sin voto, copiar todo y recién ahí votar." },
    relacionados: ["promocion", "reemplazo-de-copias", "votantes"], fuentes: { t: [9] },
  },
  // --- Cluster ----------------------------------------------------------------
  {
    id: "dos-nodos", tema: "Cluster", titulo: "Dos cosas llamadas \"nodo\"",
    frase: "Nodo de Kubernetes = máquina; nodo de Erlang = pod.",
    ahora: (view) => `Ahora hay ${view.machines.length} máquinas y ${view.cards.filter((c) => c.erlang && !c.ghost).length} nodos de Erlang.`,
    como: "Kubernetes llama nodo a una máquina (en kind, un contenedor de Docker). Erlang llama nodo a una VM de BEAM con nombre (nombre@host). En el TP, cada pod corre una VM: un nodo de Erlang por pod, varios pods por máquina.",
    enElTp: "En el dashboard, las tarjetas son nodos de Erlang (pods) y \"Ver máquinas\" muestra los nodos de Kubernetes que los contienen. Apagar una máquina tumba todos sus pods a la vez.",
    examen: { pregunta: "Si se apaga una máquina con dos pods de la región principal, ¿qué les pasa a los vuelos?",
              respuesta: "Pierden dos de tres votantes a la vez: los que tenían esas dos copias quedan sin mayoría hasta que vuelvan los pods. Por eso el Deployment prefiere repartir los pods en máquinas distintas (anti-afinidad)." },
    relacionados: ["pod-y-reemplazo", "service"], fuentes: { r: [8, 9] },
  },
  {
    id: "service", tema: "Cluster", titulo: "Service",
    frase: "Reparte pedidos entre los nodos listos.",
    ahora: (view) => (view.users.rps ? `Ahora entran ${view.users.rps} pedidos/s de la carga del lab.` : null),
    como: "Un Service de Kubernetes es una dirección estable delante de un conjunto de pods: reparte las conexiones entre los que están listos. No sabe nada de vuelos ni de líderes.",
    enElTp: "El pedido cae en cualquier nodo, y ese nodo lo reenvía al líder del vuelo (lo busca en la tabla de ra). En el dashboard, al elegir un vuelo se ven las dos partes: el reparto del Service y el viaje al líder.",
    examen: { pregunta: "Ubicá en el cubo AKF los pods detrás del Service y un grupo Raft por vuelo.",
              respuesta: "Los pods detrás del Service: eje X (clonación, cualquiera atiende). Un grupo por vuelo repartido entre nodos: eje Z (partición por vuelo)." },
    relacionados: ["rendezvous", "escalar-con-estado"], fuentes: { r: [9] },
  },
  {
    id: "rendezvous", tema: "Cluster", titulo: "Dónde vive cada vuelo",
    frase: "Cada vuelo elige sus nodos con una cuenta, sin coordinador (rendezvous).",
    ahora: fl((f) => `Ahora ${f.short} vive en ${f.members.map((m) => `nodo ${nodeShort(m.node)}`).join(", ")}.`),
    como: "Rendezvous hashing: para cada par (vuelo, nodo) se calcula un puntaje; el vuelo va a los nodos con mayor puntaje. Todos hacen la misma cuenta, así que no hace falta un coordinador. Al entrar un nodo, solo se mueven los vuelos en los que el nodo nuevo entra al podio (~1/N).",
    enElTp: "Se usa para elegir dónde crear un vuelo nuevo (y su líder: el primero del hash), dónde agregar una copia que falta y, al rebalancear, adónde mover copias y líderes. Al sumar un nodo, ~3/N de los vuelos mueven una copia y ~1/N cambian de líder; el resto no se toca.",
    examen: { pregunta: "¿Por qué hash mod N es mala idea en un sistema que escala? ¿Qué hace distinto rendezvous?",
              respuesta: "Al cambiar N se reasigna casi todo: de 3 a 4 nodos se muda el 75 % de las claves. Con rendezvous cada par tiene un puntaje fijo: al entrar un nodo, solo se mueven las claves donde el nuevo entra al top, alrededor de 1/N." },
    relacionados: ["escalar-con-estado", "grupo-raft"], fuentes: { r: [10], t: [6] },
  },
  {
    id: "escalar-con-estado", tema: "Cluster", titulo: "Escalar con estado",
    frase: "Sumar nodos reparte los vuelos (rebalanceo), pero no divide uno muy pedido: cada vuelo tiene un único líder que ordena.",
    ahora: (view) => {
      const empty = view.cards.filter((c) => c.site === "principal" && !c.ghost && c.state === "funcionando" && !c.leads.length).length;
      const top = busiest(view);
      return `Ahora ${empty} ${empty === 1 ? "nodo principal no lidera" : "nodos principales no lideran"} ningún vuelo`
        + (top ? `; el más ocupado (nodo ${top.short}) está al ${top.capacity.util} %.` : ".");
    },
    como: "Escalar un servicio sin estado es sumar copias (eje X). Con estado hay que repartir los datos (eje Z, por vuelo), y un dato no se divide: todas las ventas de un vuelo pasan por su líder. Un vuelo muy pedido (caliente) es un cuello de botella que más nodos no arreglan. Y un nodo nuevo no ayuda apenas arranca: primero tiene que recibir datos.",
    enElTp: "Al escalar de 3 a 5 pods, Membership rebalancea: les mueve copias a los nodos nuevos y les pasa el liderazgo de algunos vuelos, de a 5 cambios por vuelta en cada nodo. Con la capacidad simulada se ve el costo: un pod nuevo arranca al 0 % y se ocupa recién cuando lidera vuelos. Un vuelo caliente no mejora: sigue con un solo líder y su nodo sigue saturado. El lab arranca con el autoescalador del lab prendido (con la utilización simulada); el HPA (con la CPU) es opcional, y los dos suben de a un pod cada 30 s y bajan de a uno por minuto: bajar de golpe dejaría vuelos sin mayoría.",
    examen: { pregunta: "Hay que contar votos en vivo con un único actor con todos los contadores. ¿Qué le dirías? ¿Y si un candidato concentra el 90 %?",
              respuesta: "Un único actor serializa todo, aunque votos a candidatos distintos no compiten: conviene uno por candidato. El del 90 % es un shard caliente; como la suma conmuta, se puede partir su contador en sub-actores y sumar al leer. Un vuelo no se puede partir así: sus ventas tienen un invariante." },
    relacionados: ["rendezvous", "reemplazo-de-copias", "autoescalador", "capacidad-simulada"], fuentes: { r: [9, 10], t: [6, 7, 18] },
  },
  {
    id: "capacidad-simulada", tema: "Cluster", titulo: "Capacidad simulada",
    frase: "Cada nodo atiende hasta N pedidos por segundo: una CPU de mentira, fijada por nosotros.",
    ahora: (view) => {
      const cap = view.regions.principal.capacity;
      if (!cap) return null;
      if (!cap.perS) return "Ahora está apagada: los nodos atienden sin límite.";
      const top = busiest(view);
      return `Ahora cada nodo atiende hasta ${cap.perS} pedidos/s${cap.avg != null ? `; en promedio están ocupados el ${cap.avg} %` : ""}`
        + (top ? ` y el más cargado (nodo ${top.short}) el ${top.capacity.util} %${top.capacity.rejected ? `: rechazó ${top.capacity.rejected} pedidos en 10 s` : ""}.` : ".");
    },
    como: "Un servidor con una cola: con capacidad N, cada pedido lo ocupa 1/N segundos. Si llega con el servidor ocupado, espera su turno; si la espera pasara de un máximo, se rechaza enseguida (backpressure: mejor un \"no\" rápido que un timeout). La utilización es la parte del tiempo que estuvo ocupado. El techo es el 100 %, y cerca del techo la cola, y con ella la latencia, crece rápido.",
    enElTp: "Todos los pods corren en la misma notebook y comparten su CPU: medir la CPU de cada pod es medir la notebook. Por eso cada nodo tiene una capacidad que fijamos nosotros (LevantarVuelo.Capacidad, apagada por defecto, falla capacity): el pedido duerme su turno sin gastar CPU y, con más de 0,5 s de cola, contesta 503 \"saturated\" (seguro que no se aplicó). Se cobra en el nodo que atiende el vuelo, el de su líder, no en el que recibe el pedido: un pod nuevo suma capacidad recién cuando el rebalanceo le pasa vuelos.",
    examen: { pregunta: "Un nodo está al 95 % de utilización y otro al 20 %. ¿Por qué no se reparte solo? ¿Qué latencia esperás en el primero?",
              respuesta: "La carga sigue a los vuelos: el nodo del líder ordena todas las ventas de su vuelo, y el Service reparte conexiones, no vuelos. Cerca del 100 % la cola crece mucho: con llegadas al azar, la espera media crece como u / (1 − u), así que al 95 % cada pedido espera unas 19 veces su tiempo de servicio, y con la cola llena se rechaza." },
    relacionados: ["autoescalador", "escalar-con-estado", "service"], fuentes: { r: [7, 9], t: [18] },
  },
  {
    id: "autoescalador", tema: "Cluster", titulo: "Autoescalador",
    frase: "Suma o saca pods según la utilización promedio, con freno para no reaccionar dos veces al mismo pico.",
    ahora: (view) => view.regions.principal.autoscaler?.text ?? view.regions.principal.autoscale?.text ?? null,
    como: "La cuenta del HPA de Kubernetes: pods = ⌈pods actuales × utilización / objetivo⌉. Con 3 pods al 90 % y objetivo 60 %: ⌈3 × 90 / 60⌉ = 5. Si la razón utilización / objetivo está entre 0,9 y 1,1 no cambia (tolerancia). Frena: sube de a 1 pod cada 30 s; baja de a 1 por minuto y solo si en los últimos 2 minutos no quiso más (ventana de estabilización). Un pod que todavía arranca cuenta como 0 % si quiere subir y como 100 % si quiere bajar.",
    enElTp: "El autoescalador del lab (Lab.Autoscaler, falla autoscaler_on) hace esa cuenta cada 15 s con la utilización de la capacidad simulada, entre 3 y 5 pods (hasta 6), y escala el Deployment igual que la falla scale. Escalar con estado tiene un retraso: el pod nuevo arranca vacío y ayuda recién cuando el rebalanceo le pasa vuelos. El HPA de verdad (k8s/extras/hpa.yaml) sigue como opción, pero mide la CPU que todos los pods comparten. La alternativa real sería KEDA, que escala con métricas propias (por ejemplo, de Prometheus); no la instalamos por la memoria de la máquina.",
    examen: { pregunta: "El autoescalador pide 5 pods con 3 al 85 %. ¿Por qué no los crea todos juntos? ¿Y por qué tarda tanto en bajar?",
              respuesta: "Los pods nuevos tardan en ayudar (arrancan, se unen y reciben vuelos): si mientras tanto siguiera mirando el mismo pico, pediría más y más. Subir de a uno y contar como 0 % al pod que arranca evita ese rebote. Para bajar espera 2 minutos y saca de a uno por minuto: cada pod que se va se lleva una copia de algunos vuelos, y Membership tiene que reponerla antes de la baja siguiente, o un vuelo puede quedar sin mayoría." },
    relacionados: ["capacidad-simulada", "escalar-con-estado", "pod-y-reemplazo"], fuentes: { r: [9], t: [18] },
  },
  // --- Tiempo (secundario) ----------------------------------------------------
  {
    id: "reloj-vs-orden", tema: "Tiempo", titulo: "Reloj vs orden",
    frase: "La hora de cada nodo miente; el orden se garantiza de otra forma.",
    ahora: null,
    como: "Dos relojes nunca están exactamente iguales, y NTP los puede hacer saltar. Ordenar eventos de nodos distintos por su hora puede dar un orden imposible. Los relojes lógicos (Lamport, vectores) y los secuenciadores (un líder que numera) ordenan sin depender de la hora.",
    enElTp: "Raft ordena con el log del líder (término e índice), no con la hora. El dashboard ordena su grabación con la hora del lab (lab_at) y un contador (lab_seq), no con la hora de cada nodo, que el lab puede desfasar a propósito.",
    examen: { pregunta: "V o F: \"Si el timestamp de Lamport de a es menor que el de b, entonces a pasó antes que b\".",
              respuesta: "Falso. Lamport garantiza que si a → b, entonces L(a) < L(b), pero no la vuelta: dos eventos concurrentes pueden tener cualquier orden de timestamps. Para decidirlo hacen falta relojes vectoriales." },
    relacionados: ["desfase", "log-y-commit", "eleccion-y-termino"], fuentes: { r: [15], t: [17] },
  },
  {
    id: "desfase", tema: "Tiempo", titulo: "Desfase de reloj",
    frase: "Afecta lo que depende de la hora (fin de la oferta), no a Raft.",
    ahora: (view) => {
      const skewed = view.cards.filter((c) => c.skewMs);
      return skewed.length ? `Ahora ${skewed.map((c) => `el nodo ${c.short}`).join(", ")} ${skewed.length === 1 ? "tiene" : "tienen"} el reloj corrido.` : "Ahora ningún nodo tiene el reloj corrido.";
    },
    como: "Un reloj adelantado hace que el código que lee la hora crea que ya es más tarde: vence lo que no debería. A un algoritmo que ordena sin la hora no le cambia nada. Por eso conviene que la hora entre al sistema en un solo lugar y quede anotada.",
    enElTp: "El lab desfasa el reloj de un nodo (Clock): las ventas siguen igual, pero si es el líder, el fin de la oferta se adelanta (lo programa el líder con su hora), y sus eventos aparecen \"en el futuro\".",
    examen: { pregunta: "¿Por qué Raft no usa la hora para ordenar?",
              respuesta: "Porque los relojes de los nodos no coinciden y pueden saltar: ordenar por hora podría aplicar dos ventas en órdenes distintos en cada copia. El líder numera las entradas (índice) dentro de un término: ese orden es el mismo para todos." },
    relacionados: ["reloj-vs-orden", "maquina-de-estados"], fuentes: { r: [15], t: [17] },
  },
  {
    id: "crdt", tema: "Tiempo", titulo: "Alertas como CRDT",
    frase: "Cada nodo acepta cambios solo y después convergen.",
    ahora: null,
    como: "Un CRDT es un dato con una operación de merge conmutativa, asociativa e idempotente: no importa el orden ni cuántas veces llegue un cambio, las copias terminan iguales. Sirve cuando no hay un invariante global que proteger.",
    enElTp: "Las alertas de \"avisame si se publica un vuelo así\" están en un DeltaCrdt: cualquier nodo acepta altas y bajas, aun en partición, y se sincronizan después. Si se pierde o llega tarde un aviso, no se rompe nada.",
    examen: { pregunta: "Proponen guardar el saldo de una billetera en un CRDT \"para que sea AP\". ¿Qué le dirías?",
              respuesta: "Los créditos son monótonos: un contador CRDT alcanza. Los débitos con \"saldo ≥ 0\" no son confluentes: dos réplicas aprueban por separado un débito que alcanzaba para uno solo, y el merge queda negativo. Necesitan coordinación (CP) o una compensación explícita." },
    relacionados: ["cap", "avisos"], fuentes: { r: [13], t: [10] },
  },
  {
    id: "avisos", tema: "Tiempo", titulo: "Avisos sin garantía",
    frase: "A los usuarios se les avisa sin garantía de entrega.",
    ahora: null,
    como: "Un aviso por SSE es \"best effort\": si la conexión se corta o el nodo cae, se pierde. Garantizar entrega exige guardar el aviso y reintentar, con acuses de recibo. Para un aviso que el usuario puede consultar después, no vale la pena.",
    enElTp: "Los avisos (vuelo agotado, oferta vencida) los manda el líder como efecto; llegan a las conexiones SSE por :pg, en cualquier nodo. Si el usuario no estaba conectado, se entera consultando el vuelo.",
    examen: { pregunta: "Un usuario recibe \"AR1 cerrado: agotado\" antes que \"AR1 publicado\". ¿Puede pasar? ¿Qué garantía faltaría?",
              respuesta: "Puede: los dos avisos salen de emisores distintos y Erlang solo garantiza FIFO entre un par de procesos. Falta broadcast causal. Sin relojes vectoriales: que todos los avisos de un vuelo los mande su líder (un solo emisor) y numerarlos para descartar los viejos tras un cambio de líder." },
    relacionados: ["crdt", "reloj-vs-orden"], fuentes: { r: [15], t: [11] },
  },
];

export const CONCEPT_BY_ID = Object.fromEntries(CONCEPTS.map((c) => [c.id, c]));

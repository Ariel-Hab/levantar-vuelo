// Los globos: cuando pasa algo, una frase junto al elemento (spec §4.4). Duran
// 6 s, se agrupan los del mismo tipo y hay como mucho 3 a la vez. Como todo
// el modelo, es una función del instante t: al pausar, vuelven los de ese momento.
//
// Bubble = { id, text, anchor: {card} | {flight} | {region}, concept, expected,
//            deduced, tone: "event" | "neutral" | "bad", at }
//
// El rebalanceo mueve copias y líderes de muchos vuelos a la vez (al sumar un
// nodo, ~3/N de los vuelos): todos esos eventos van a un solo globo con la
// cuenta, "Rebalanceo: 9 vuelos mueven una copia al nodo 2.7; 3 le pasan el liderazgo."

import { machineShort, nodeShort } from "./names.js";

export const BUBBLE_MS = 6_000;
export const MAX_BUBBLES = 3;

const plural = (n, one, many) => (n === 1 ? one : many);
const shortOf = (view, id) => view.flights[id]?.short ?? id;
const cardOf = (view, erlang) => view.cards.find((c) => c.erlang === erlang);
const list = (names) => (names.length <= 2 ? names.join(" y ") : `${names.slice(0, -1).join(", ")} y ${names.at(-1)}`);

/** Lo que el usuario hizo, en palabras (para globos, marcas e historial). */
export function actionText(action, params = {}, view = null) {

  const flight = (id) => (view ? shortOf(view, id) : id);
  switch (action) {
    case "kill_pod": return `Borraste ${params.force === false ? "(ordenado) " : ""}el pod ${params.pod ?? ""}`.trim();
    case "kill_leader": return `Mataste al líder de ${flight(params.flight)}`;
    case "restart_pod": return `Reiniciaste el contenedor del pod ${params.pod ?? ""}`.trim();
    case "scale": return `Pediste ${params.replicas} ${plural(params.replicas, "pod principal", "pods principales")}`;
    case "stop_machine": return `Apagaste ${machineShort(params.machine)}`;
    case "start_machine": return `Prendiste ${machineShort(params.machine)}`;
    case "drain_machine": return `Vaciaste ${machineShort(params.machine)}`;
    case "uncordon_machine": return `Reabriste ${machineShort(params.machine)}`;
    case "isolate_node": return `Aislaste el pod ${params.pod ?? ""}: sigue vivo, sin red con los otros nodos`;
    case "net_loss": return `El pod ${params.pod ?? ""} pierde el ${params.loss_pct} % de los paquetes con los otros nodos`;
    case "heal_node": return `Curaste la red del pod ${params.pod ?? ""}`;
    case "reset": return "Reiniciaste el sistema: sin carga, sin fallas, 3 pods principales";
    case "cut_dr": return "Cortaste el enlace con contingencia";
    case "heal_dr": return "Reconectaste contingencia";
    case "clock": return `Desfasaste el reloj del nodo ${nodeShort(params.node)} (${fmtSkew(params.skew_ms)})`;
    case "promote": return "Promoviste contingencia (sin desastre)";
    case "disaster": return "Declaraste el desastre";
    case "failback": return "Pediste volver a la región principal";
    case "autoscale_on": return "Prendiste el autoescalado";
    case "autoscale_off": return "Apagaste el autoescalado";
    case "capacity": return params.per_s ? `Fijaste la capacidad simulada en ${params.per_s} pedidos/s por nodo` : "Apagaste la capacidad simulada (sin límite)";
    case "autoscaler_on": return `Prendiste el autoescalador del lab (objetivo ${params.target ?? 60} %, hasta ${params.max ?? 5} pods)`;
    case "autoscaler_off": return "Apagaste el autoescalador del lab";
    case "delete_old_flights": return "Pediste borrar los vuelos de cargas anteriores";
    default: return `Ejecutaste ${action}`;
  }
}

/** Un vuelo borrado (Flights.delete): con líder, con un comando de Raft; sin mayoría, a la fuerza. */
export function deletedLine(d, short = (id) => id) {
  return d.mode === "forced"
    ? `Se borró ${short(d.flight)} a la fuerza: no tenía mayoría, se borró el miembro de cada nodo`
    : `Se borró ${short(d.flight)}: cada miembro aplicó el comando de borrarse`;
}

/** El pestillo de /ready de un pod que arranca (LevantarVuelo.Health). */
export function readinessLine(e, d) {
  const who = `El nodo ${nodeShort(e.node)}`;
  const s = (ms) => Math.round((ms ?? 0) / 1000);
  const vuelos = (n) => `${n} ${n === 1 ? "vuelo" : "vuelos"}`;
  if (d.status === "ready") return `${who} se declaró listo: no quedan vuelos por reparar${d.waited_ms > 1000 ? ` (esperó ${s(d.waited_ms)} s)` : ""}`;
  if (d.status === "timeout") return `${who} se declaró listo sin esperar más (${s(d.waited_ms)} s): quedaban ${d.pending == null ? "vuelos" : vuelos(d.pending)} por reparar`;
  if (d.reason === "repairs") return `${who} arrancó, pero no se declara listo: espera que se reparen ${vuelos(d.pending ?? 0)}`;
  if (d.reason === "no_answer") return `${who} no se declara listo: ${(d.nodes ?? []).map(nodeShort).join(" y ")} no contestaron si quedan reparaciones`;
  return `${who} espera unirse al cluster`;
}

export function fmtSkew(ms = 0) {
  if (!ms) return "en hora";
  const s = Math.round(Math.abs(ms) / 1000);
  const txt = s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`;
  return `${ms > 0 ? "+" : "−"}${txt}`;
}

/**
 * Un evento como globo (o null si no amerita). `key` agrupa: dos eventos con
 * la misma key en la ventana dan un solo globo con la cuenta (`many`), o con lo
 * que arme `summary` a partir de las `part` de cada uno. `line` es la frase de
 * ese evento solo, para el historial (si no está, se usa `text` o `one`).
 */
export function describe(e, view) {
  const d = e.data ?? {};
  switch (e.type) {
    case "node_left": {
      const card = cardOf(view, d.node);
      if (!card || card.state === "se-apago" || card.state === "apagandose") return null; // ya lo contó "apagándose"
      const seeking = view.flightIds.filter((id) => view.flights[id].home === card.key && view.flights[id].state === "buscando-lider");
      const moved = view.flightIds.filter((id) => view.flights[id].movedFrom === card.key);
      let text = `El nodo ${card.short} dejó de responder.`;
      if (seeking.length) text += ` ${list(seeking.map((id) => shortOf(view, id)))} ${plural(seeking.length, "busca", "buscan")} otro líder${moved.length ? ";" : "."}`;
      if (moved.length) text += ` ${list(moved.map((id) => shortOf(view, id)))} ya lo ${plural(moved.length, "encontró", "encontraron")}.`;
      return {
        key: "node_left:" + d.node, text, anchor: { card: card.key }, concept: "deteccion-de-fallas", deduced: seeking.length > 0,
        expected: "Los vuelos que lideraba eligen otro líder en segundos. Kubernetes crea un pod nuevo. Membership les agrega una copia a los vuelos que quedaron con 2.",
      };
    }
    case "node_unreachable": {
      const card = cardOf(view, d.node);
      return card && {
        key: "unreach:" + d.node, text: `El nodo ${card.short} no contesta a tiempo.`, anchor: { card: card.key }, concept: "deteccion-de-fallas",
        expected: "Si es un corte o una sobrecarga pasajera, vuelve. Si no, Erlang lo da por caído en hasta ~1 min.",
      };
    }
    case "leader_moved":
    case "leader_found": {
      if (d.transfer) return null; // un pase de liderazgo: lo cuenta su leader_transfer
      const card = cardOf(view, d.to);
      return {
        key: "leader", one: `${shortOf(view, d.flight)} tiene líder nuevo: nodo ${nodeShort(d.to)} (término ${d.term}).`,
        many: (n) => `${n} vuelos eligieron líder nuevo.`, anchor: card ? { card: card.key } : { region: "principal" },
        concept: "eleccion-y-termino", expected: "Los pedidos vuelven a tener respuesta. El término no baja nunca.",
      };
    }
    case "split_brain": {
      const who = (d.leaders ?? []).map((l) => `nodo ${nodeShort(l.node)} (término ${l.term})`);
      return {
        key: "split_brain", one: `⚠ ${shortOf(view, d.flight)} tiene dos líderes: ${list(who)}. Las dos regiones venden por separado.`,
        many: (n) => `⚠ ${n} vuelos tienen dos líderes: las dos regiones venden por separado.`,
        anchor: { region: "contingencia" }, concept: "split-brain", tone: "bad",
        expected: "Cuando vuelva el enlace, una de las dos historias va a pisar a la otra: se pierden ventas que ya estaban confirmadas. En kind se perdieron 282 y 312 de las que el cliente tenía confirmadas.",
      };
    }
    case "split_healed":
      return { key: "split_healed", one: `${shortOf(view, d.flight)} volvió a tener un solo líder.`, many: (n) => `${n} vuelos volvieron a tener un solo líder.`,
               anchor: { region: "principal" }, concept: "split-brain",
               expected: "Una de las dos historias ganó (la de término más alto): comparar lo vendido con lo que el cliente tenía confirmado." };
    case "membership": {
      const peer = nodeShort(d.peer);
      if (d.reason === "rebalance") {
        return d.action === "add"
          ? rebalancePart(view, { kind: "copia", flight: d.flight, node: d.peer }, `${shortOf(view, d.flight)} suma una copia en el nodo ${peer} (rebalanceo).`)
          : rebalancePart(view, { kind: "sobra", flight: d.flight, node: d.peer }, `${shortOf(view, d.flight)} sacó la copia que sobraba del nodo ${peer} (rebalanceo).`);
      }
      // Una reparación (reason: "repair", o sin reason en grabaciones viejas)
      const card = cardOf(view, d.peer);
      const add = d.action === "add";
      return {
        key: `membership:${d.action}:${d.peer}`,
        one: add ? `${shortOf(view, d.flight)} suma una copia en el nodo ${peer}: se está poniendo al día.` : `${shortOf(view, d.flight)} sacó la copia perdida del nodo ${peer}.`,
        many: (n) => (add ? `${n} vuelos suman una copia en el nodo ${peer}: se están poniendo al día.` : `${n} vuelos sacaron la copia perdida del nodo ${peer}.`),
        anchor: card ? { card: card.key } : { region: "principal" }, concept: "reemplazo-de-copias",
        expected: add ? "Cuando se ponga al día pasa a votar, y recién ahí sale la copia perdida." : "El quórum vuelve a contarse sobre 3.",
      };
    }
    case "leader_transfer": {
      const from = nodeShort(d.from);
      const to = nodeShort(d.to);
      const f = shortOf(view, d.flight);
      if (d.reason !== "shutdown") {
        return rebalancePart(view, { kind: "lider", flight: d.flight, node: d.to }, `${f}: el líder pasó de ${from} a ${to} (rebalanceo).`);
      }
      const card = cardOf(view, d.from);
      return {
        key: "handoff:" + d.from, line: `${f}: el líder pasó de ${from} a ${to} (se apaga ${from}).`,
        one: `El nodo ${from} se apaga: le pasó el liderazgo de ${f} al nodo ${to}.`,
        many: (n) => `El nodo ${from} se apaga: entregó el liderazgo de ${n} vuelos.`,
        anchor: card ? { card: card.key } : { region: "principal" }, concept: "lider",
        expected: "Sus vuelos tienen líder nuevo sin esperar a que los demás noten que se fue. Sus copias se reponen después, en otro nodo.",
      };
    }
    case "pod_new": {
      if (d.site !== "principal") return null;
      return {
        key: "pod_new", one: "Kubernetes está levantando un pod nuevo.", many: (n) => `Kubernetes está levantando ${n} pods nuevos.`,
        anchor: view.cardsByKey[d.pod] ? { card: d.pod } : { region: "principal" }, concept: "pod-y-reemplazo",
        expected: "Arranca vacío. Cuando se une, Membership le suma copias: las que faltan (reparación) y las que le tocan por el hash (rebalanceo). Después le pasa el liderazgo de algunos vuelos.",
      };
    }
    case "pod_terminating": {
      const card = view.cardsByKey[d.pod];
      return card && {
        key: "pod_term:" + d.pod, text: `Kubernetes está apagando el nodo ${card.short}${card.reason ? ` (${card.reason})` : ""}.`,
        anchor: { card: card.key }, concept: "pod-y-reemplazo", deduced: true,
        expected: "Antes de irse le pasa el liderazgo de sus vuelos a otro nodo; sus copias se reponen después, en otro. Si es un drain, el PDB no deja sacar otro pod hasta que el reemplazo esté listo.",
      };
    }
    case "machine_cordoned":
      return { key: "cordon:" + d.machine, text: `${capital(machineShort(d.machine))} no recibe pods nuevos: lo vaciaste.`, anchor: { region: "principal" },
               concept: "pod-y-reemplazo", expected: "Sus pods se van de a uno; los reemplazos van a otras máquinas." };
    case "machine_stopped":
      return { key: "stop:" + d.machine, text: `Se apagó ${machineShort(d.machine)}.`, anchor: { region: "principal" }, concept: "deteccion-de-fallas",
               expected: "Los vuelos eligen otro líder en segundos. Erlang da el nodo por caído en hasta ~1 min. Kubernetes recién reemplaza el pod después de ~1 min y medio." };
    case "dr_cut":
      return { key: "dr_cut", text: "Se cortó el enlace con contingencia.", anchor: { region: "contingencia" }, concept: "particion",
               expected: "Contingencia se va atrasando; la región principal sigue vendiendo." };
    case "dr_healed":
      return { key: "dr_healed", text: "Contingencia volvió a recibir copias.", anchor: { region: "contingencia" }, concept: "contingencia",
               expected: "Contingencia se pone al día sola." };
    case "promote":
      return { key: "promote", text: `Contingencia ahora decide sola ${d.flights ?? "los"} vuelos.`, anchor: { region: "contingencia" }, concept: "promocion",
               expected: "Lo vendido después del último dato que alcanzó a copiarse se perdió (RPO)." };
    case "clock": {
      const card = cardOf(view, e.node);
      return { key: "clock:" + e.node, text: `El reloj del nodo ${nodeShort(e.node)} quedó ${fmtSkew(d.skew_ms)}.`,
               anchor: card ? { card: card.key } : { region: "principal" }, concept: "desfase",
               expected: "Raft no se entera; el fin de la oferta se adelanta y los eventos de ese nodo salen con su hora corrida." };
    }
    case "autoscaler_scale": {
      const up = d.to > d.from;
      const text = `Autoescalador: utilización ${d.avg} % (objetivo ${d.target} %) → quiere ${d.desired} pods; ${up ? "sube" : "baja"} de ${d.from} a ${d.to}.`;
      return {
        key: "autoscaler_scale:" + (e.lab_seq ?? e.lab_at), text, line: text, anchor: { region: "principal" }, concept: "autoescalador",
        expected: up
          ? "Kubernetes levanta el pod. Cuando se une, el rebalanceo le pasa copias y liderazgos, y recién ahí suma capacidad: la utilización baja."
          : "El pod que sale entrega sus liderazgos antes de irse, y Membership repone sus copias en otro nodo antes de la baja siguiente (un minuto).",
      };
    }
    case "capacity": {
      // Solo el nodo que la copió de un vecino al arrancar: cuando la fija el lab, ya lo cuenta su acción
      if (d.source !== "inherited") return null;
      const card = cardOf(view, e.node);
      const text = `El nodo ${nodeShort(e.node)} copió la capacidad del nodo ${nodeShort(d.from)}: ${d.per_s} pedidos/s.`;
      return {
        key: "capacity_inherited", one: text, line: text, many: (n) => `${n} nodos nuevos copiaron la capacidad de sus vecinos.`,
        anchor: card ? { card: card.key } : { region: "principal" }, concept: "capacidad-simulada",
        expected: "Arranca vacío: su utilización sube recién cuando el rebalanceo le pasa vuelos.",
      };
    }
    case "flight_deleted":
      return {
        key: "flight_deleted", part: { forced: d.mode === "forced" }, line: deletedLine(d, (id) => shortOf(view, id)),
        summary: deletedSummary, anchor: { users: true }, concept: "borrar-un-vuelo",
        expected: "Cada vuelo era un grupo Raft que gastaba CPU aunque nadie le pidiera (latidos del líder, la revisión de Membership cada 2 s): con menos grupos, los pods en reposo gastan menos.",
      };
    case "readiness": {
      const card = cardOf(view, e.node);
      const anchor = card ? { card: card.key } : { region: "principal" };
      const line = readinessLine(e, d);
      if (d.status === "waiting" && d.reason === "repairs") {
        return {
          key: "readiness:" + e.node, text: line + ".", line, anchor, concept: "listo-espera-reparacion",
          expected: "Membership le suma copias a los vuelos que quedaron con una de menos. Cuando ninguno espera, se declara listo, y recién ahí Kubernetes sigue con el próximo pod viejo.",
        };
      }
      if (d.status === "timeout") {
        return {
          key: "readiness:" + e.node, text: line + ".", line, anchor, concept: "listo-espera-reparacion", tone: "bad",
          expected: "Es el tope de la espera (3 min), para no trabar la actualización. Si Kubernetes borra otro pod con algún vuelo todavía sin reparar, ese vuelo puede quedar sin mayoría.",
        };
      }
      if (d.status === "ready" && d.waited_ms > 1000) {
        return {
          key: "readiness:" + e.node, text: line + ".", line, anchor, concept: "listo-espera-reparacion",
          expected: "Cada vuelo tiene sus 3 copias: perder otro pod lo deja con 2 de 3, con mayoría. Pasados 10 s (minReadySeconds), Kubernetes borra el próximo pod viejo.",
        };
      }
      return null;
    }
    case "chaos":
      if (d.status === "empezó") {
        return { key: "chaos:" + e.lab_seq, text: actionText(d.action, d.params, view) + ".", anchor: actionAnchor(d, view), tone: "neutral", concept: null };
      }
      if (d.status === "error") {
        return { key: "chaos-err:" + e.lab_seq, text: `No se pudo (${d.action}): ${d.message}`, anchor: { region: "principal" }, tone: "bad", concept: null };
      }
      // El resultado de reiniciar y de volver: qué se hizo (si no, parece que no pasó nada)
      if (d.status === "ok" && ["reset", "failback"].includes(d.action) && d.message) {
        const what = d.action === "reset" ? "Reinicio listo" : "Vuelta pedida";
        return { key: "chaos-ok:" + e.lab_seq, text: `${what}: ${d.message}.`, anchor: { region: "principal" }, tone: "neutral", concept: null };
      }
      return null;
    case "load":
      if (d.status === "corriendo") return { key: "load:" + e.lab_seq, text: "Arrancó la carga del lab.", anchor: { users: true }, tone: "neutral" };
      if (d.status === "detenida" || d.status === "terminada") return { key: "load:" + e.lab_seq, text: "Se paró la carga del lab.", anchor: { users: true }, tone: "neutral" };
      if (d.status === "ritmo") return { key: "load:" + e.lab_seq, text: `La carga pasa a ${d.rate} pedidos/s.`, anchor: { users: true }, tone: "neutral" };
      if (d.status === "borrando") {
        return { key: "load:" + e.lab_seq, text: `Antes de arrancar, la carga borra ${d.flights} ${plural(d.flights, "vuelo", "vuelos")} de cargas anteriores.`,
                 anchor: { users: true }, tone: "neutral", concept: "borrar-un-vuelo" };
      }
      if (d.status === "error") return { key: "load:" + e.lab_seq, text: `La carga no pudo arrancar: ${d.error}`, anchor: { users: true }, tone: "bad" };
      return null;
    case "upstream":
      return d.status === "desconectado"
        ? { key: "upstream", text: "El lab perdió los eventos del cluster; reintenta solo.", anchor: { region: "principal" }, tone: "bad" }
        : null;
    default:
      return null;
  }
}

const capital = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/**
 * Una parte del globo del rebalanceo: una copia que se suma (copia), una que
 * sobraba y sale (sobra) o un líder que se pasa (lider). `line` es la frase del
 * evento solo, para el historial.
 */
function rebalancePart(view, part, line) {
  return {
    key: "rebalance", part, line, summary: rebalanceSummary, anchor: { region: "principal" }, concept: "escalar-con-estado",
    expected: "Cada copia nueva se pone al día sin votar; cuando vota, sale la que quedó de más (la mayoría nunca baja de 3). Con las copias en su lugar, el líder pasa al primero del hash. Los demás vuelos no se tocan.",
  };
}

/** El texto del globo del rebalanceo, con la cuenta de cada parte, y dónde va. */
function rebalanceSummary(parts, view) {
  const of = (kind) => parts.filter((p) => p.kind === kind);
  const flights = (ps) => new Set(ps.map((p) => p.flight)).size;
  const nodes = (ps) => [...new Set(ps.map((p) => p.node))];
  const to = (ns) => (ns.length === 1 ? `al nodo ${nodeShort(ns[0])}` : `a los nodos ${list(ns.map(nodeShort))}`);
  const copies = of("copia");
  const leaders = of("lider");
  const extra = of("sobra");
  const out = [];
  if (copies.length) {
    const n = flights(copies);
    out.push(`${n} ${plural(n, "vuelo mueve", "vuelos mueven")} una copia ${to(nodes(copies))}`);
  }
  if (leaders.length) {
    const n = flights(leaders);
    const same = nodes(copies).length === 1 && nodes(leaders).length === 1 && nodes(copies)[0] === nodes(leaders)[0];
    out.push(same ? `${n} le ${plural(n, "pasa", "pasan")} el liderazgo` : `${n} ${plural(n, "vuelo pasa", "vuelos pasan")} el liderazgo ${to(nodes(leaders))}`);
  }
  if (extra.length) {
    const n = flights(extra);
    out.push(out.length ? `${n} ya ${plural(n, "sacó", "sacaron")} la que sobraba` : `${n} ${plural(n, "vuelo sacó", "vuelos sacaron")} la copia que sobraba`);
  }
  const main = nodes(copies)[0] ?? nodes(leaders)[0];
  const card = main && cardOf(view, main);
  return { text: `Rebalanceo: ${out.join("; ")}.`, anchor: card ? { card: card.key } : { region: "principal" } };
}

/** El globo de los vuelos borrados: uno solo con la cuenta, y cuántos sin mayoría. */
function deletedSummary(parts) {
  const n = parts.length;
  const forced = parts.filter((p) => p.forced).length;
  const how = forced ? ` (${forced === n && n > 1 ? "todos" : forced} sin mayoría: a la fuerza, nodo por nodo)` : "";
  return {
    text: `${n === 1 ? "Se borró un vuelo" : `Se borraron ${n} vuelos`}${how}: ${plural(n, "su grupo Raft ya no existe", "sus grupos Raft ya no existen")} en ningún nodo.`,
    anchor: { users: true },
  };
}

function actionAnchor(d, view) {
  const p = d.params ?? {};
  if (p.flight && view.flights[p.flight]) return { flight: p.flight };
  if (p.pod && view.cardsByKey[p.pod]) return { card: p.pod };
  if (p.node && cardOf(view, p.node)) return { card: cardOf(view, p.node).key };
  if (["cut_dr", "heal_dr", "promote"].includes(d.action)) return { region: "contingencia" };
  return { region: "principal" };
}

/** Los globos activos en t: los últimos 3 grupos de los 6 s anteriores. */
export function bubblesAt(rec, t, view) {
  const groups = new Map();
  for (const e of rec.eventsBetween(t - BUBBLE_MS, t)) {
    const b = describe(e, view);
    if (!b) continue;
    const g = groups.get(b.key);
    if (g) {
      g.count += 1;
      g.at = e.lab_at;
      g.deduced ||= !!b.deduced;
      if (b.part) g.parts.push(b.part);
    } else {
      groups.set(b.key, { ...b, count: 1, at: e.lab_at, first: e.lab_seq ?? e.lab_at, deduced: !!(b.deduced || e.derived && b.deduced),
                          parts: b.part ? [b.part] : [] });
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_BUBBLES)
    .map((g) => finish(g, view));
}

function finish(g, view) {
  const sum = g.summary?.(g.parts, view);
  return {
    id: `${g.key}@${g.first}`,
    text: sum?.text ?? g.text ?? (g.count > 1 && g.many ? g.many(g.count) : g.one),
    anchor: sum?.anchor ?? g.anchor, concept: g.concept ?? null, expected: g.expected ?? null,
    deduced: !!g.deduced, tone: g.tone ?? "event", at: g.at, since: g.since ?? g.at, count: g.count,
  };
}

/**
 * La lista de eventos del panel de la izquierda (ui/EventFeed.js): lo mismo
 * que los globos, agrupado igual (los del mismo tipo seguidos, a menos de
 * BUBBLE_MS uno de otro, son uno), pero de los últimos `windowMs`. El más
 * nuevo primero.
 */
export function feedAt(rec, t, view, { windowMs = 15 * 60_000, limit = 150 } = {}) {
  const open = new Map(); // key → el grupo abierto de ese tipo
  const all = [];
  for (const e of rec.eventsBetween(t - windowMs, t)) {
    const b = describe(e, view);
    if (!b) continue;
    const g = open.get(b.key);
    if (g && e.lab_at - g.at <= BUBBLE_MS) {
      g.count += 1;
      g.at = e.lab_at;
      g.deduced ||= !!b.deduced;
      if (b.part) g.parts.push(b.part);
    } else {
      const ng = { ...b, count: 1, at: e.lab_at, since: e.lab_at, first: e.lab_seq ?? e.lab_at, deduced: !!b.deduced, parts: b.part ? [b.part] : [] };
      open.set(b.key, ng);
      all.push(ng);
    }
  }
  return all.sort((a, b) => b.at - a.at).slice(0, limit).map((g) => finish(g, view));
}

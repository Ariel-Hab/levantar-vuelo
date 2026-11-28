// Cada evento en una línea de texto, para el detalle de un vuelo o de un
// nodo, el historial y las marcas de la línea de tiempo. Reusa las frases de
// los globos; para el resto, una frase por tipo.
//
// eventLine(e, view) → { text, side: "usuario" | "sistema" | "otro", tone, derived } | null
// (null: no se muestra, como las estadísticas de carga de cada segundo)

import { describe, actionText, deletedLine, readinessLine } from "./bubbles.js";
import { nodeShort, machineShort } from "./names.js";
import { autoscalerView } from "./view.js";

const RAFT = { leader: "líder", follower: "seguidor", candidate: "candidato", pre_vote: "pre-voto",
               await_condition: "esperando", recover: "recuperándose", recovered: "recuperado", terminating_leader: "dejando de ser líder" };

/** Lo que pasó en el sistema y vale una marca en la línea de tiempo. */
export const SYSTEM_TYPES = new Set([
  "node_left", "node_joined", "node_unreachable", "leader_moved", "leader_found", "leader_lost", "membership", "leader_transfer",
  "pod_new", "pod_terminating", "pod_gone", "promote", "dr_cut", "dr_healed",
  "machine_cordoned", "machine_uncordoned", "machine_stopped", "machine_started", "split_brain", "split_healed",
  // Cuando el autoescalador del lab cambia la cantidad de pods (no cada cuenta)
  "autoscaler_scale",
  // Un pod que arranca empieza a esperar reparaciones, o se declara listo
  "readiness",
]);

/** Lo que hizo el usuario: una falla que empezó, la carga que arrancó, cambió de ritmo o paró. */
export function isUserAction(e) {
  return (e.type === "chaos" && e.data?.status === "empezó") || (e.type === "load" && ["corriendo", "ritmo", "detenida"].includes(e.data?.status));
}

export function eventLine(e, view) {
  const d = e.data ?? {};
  const short = (id) => view?.flights?.[id]?.short ?? id;
  const side = isUserAction(e) ? "usuario" : SYSTEM_TYPES.has(e.type) ? "sistema" : "otro";
  const out = (text, tone = "event") => ({ text, side, tone, derived: !!e.derived });

  if (e.type === "load_stats" || e.type === "http" || e.type === "command") return null;
  // Un vuelo que se estaba borrando: no "se quedó sin líder", ya lo cuenta su flight_deleted
  if (d.deleted) return null;
  const b = view ? describe(e, view) : null;
  if (b) return out(b.line ?? b.text ?? b.one, b.tone ?? "event");

  // Un cambio de líder que explica un pase (leader_transfer): no es una caída
  const pase = d.transfer === "shutdown" ? "porque el líder anterior se apaga" : "por el rebalanceo";
  if (d.transfer && e.type === "leader_lost") return out(`${short(d.flight)}: un instante sin líder mientras pasa el liderazgo (${pase})`);
  if (d.transfer) return out(`${short(d.flight)}: el líder se mudó al nodo ${nodeShort(d.to)} (término ${d.term}), ${pase}`);

  switch (e.type) {
    case "raft_state": return out(`${short(d.flight)}: el nodo ${nodeShort(e.node)} pasó a ${RAFT[d.state] ?? d.state}`);
    case "flight_created": return out(`Se creó ${short(d.flight)}`);
    case "flight_deleted": return out(deletedLine(d, short));
    case "readiness": return out(readinessLine(e, d), d.status === "timeout" ? "bad" : "event");
    case "node_down": return out(`El nodo ${nodeShort(e.node)} dejó de ver al ${nodeShort(d.peer)}`);
    case "node_up": return out(`El nodo ${nodeShort(e.node)} ve al ${nodeShort(d.peer)}`);
    case "node_left": return out(`El nodo ${nodeShort(d.node)} salió del cluster`);
    case "node_unreachable": return out(`El nodo ${nodeShort(d.node)} no contesta a tiempo`, "warn");
    case "node_joined": return out(`El nodo ${nodeShort(d.node)} se unió al cluster`);
    case "leader_lost": return out(`${short(d.flight)} se quedó sin líder`, "warn");
    case "leader_moved": return out(`${short(d.flight)}: líder nuevo en el nodo ${nodeShort(d.to)} (término ${d.term})`);
    case "leader_found": return out(`${short(d.flight)}: líder en el nodo ${nodeShort(d.to)} (término ${d.term})`);
    case "pod_new": return out(`Apareció el pod ${d.pod}`);
    case "pod_terminating": return out(`Kubernetes empezó a borrar el pod ${d.pod}`);
    case "pod_gone": return out(`Se fue el pod ${d.pod}${d.after_terminating ? "" : " (de golpe)"}`, d.after_terminating ? "event" : "bad");
    case "machine_uncordoned": return out(`${machineShort(d.machine)} vuelve a recibir pods`);
    case "machine_started": return out(`Se prendió ${machineShort(d.machine)}`);
    case "chaos":
      if (d.status === "ok") return out(`${actionText(d.action, d.params, view)}: listo${d.ms != null ? ` (${(d.ms / 1000).toFixed(1)} s)` : ""}`);
      return out(`${actionText(d.action, d.params, view)}: ${d.status}`);
    case "load":
      if (d.status === "ritmo") return out(`Carga: ${d.rate} pedidos/s${d.before ? ` (antes ${d.before})` : ""}`);
      if (d.status === "borrando") return out(`Carga: antes de arrancar, borra ${d.flights} ${d.flights === 1 ? "vuelo" : "vuelos"} de cargas anteriores`);
      return out(`Carga: ${d.status}`);
    // Cada cuenta del autoescalador del lab, cambie o no la cantidad de pods
    case "autoscaler": return out(autoscalerView({ on: true, target: d.target, last: d }).text, d.decision === "error" ? "bad" : "event");
    case "capacity": return out(`El nodo ${nodeShort(e.node)} atiende ${d.per_s ? `hasta ${d.per_s} pedidos/s` : "sin límite"} (capacidad simulada)`);
    case "alert": return out(`Alerta ${d.action === "add" ? "creada" : "borrada"} en el nodo ${nodeShort(e.node)}`);
    case "notify": return out(`Aviso a ${d.users} usuarios (${d.event})`);
    case "upstream": return out(`El lab ${d.status === "conectado" ? "recibe" : "perdió"} los eventos del cluster`, d.status === "conectado" ? "event" : "bad");
    default: return out(e.type);
  }
}

/** ¿El evento tiene que ver con este vuelo? */
export const aboutFlight = (e, id) => e.data?.flight === id;

/** ¿El evento tiene que ver con esta tarjeta (pod o nodo de Erlang)? */
export function aboutCard(e, card) {
  const d = e.data ?? {};
  const erl = card.erlang;
  return (erl && (e.node === erl || d.peer === erl || d.node === erl || d.to === erl || d.from === erl || d.erlang_node === erl))
    || (card.pod && (d.pod === card.pod || d.params?.pod === card.pod))
    || (card.machine && (d.machine === card.machine || d.params?.machine === card.machine));
}

// Eventos deducidos de comparar dos estados seguidos. Hay cosas que ningún
// evento cuenta (Kubernetes no avisa que un pod se empieza a borrar) o que lo
// cuentan muchos nodos a la vez (cada nodo emite su node_down). Comparar
// snapshots da un solo evento por cambio. El recorder los guarda como a los
// demás, con `derived: true`, y el dashboard los marca "≈ deducido".
//
// Tipos: pod_new, pod_terminating, pod_gone {after_terminating},
// machine_cordoned/uncordoned, machine_stopped/started, dr_cut/dr_healed,
// leader_moved/lost/found, split_brain/split_healed, node_left/joined/unreachable.
//
// Un cambio de líder que pidió Membership (rebalanceo, o un nodo que se apaga
// y entrega sus liderazgos) llega también como evento `leader_transfer` de la
// app. No es una caída: el leader_moved/lost/found que lo refleja lleva
// `transfer: "rebalance" | "shutdown"`, y el dashboard no lo cuenta como "sin líder".
//
// Un vuelo que se borra (Flights.delete, evento `flight_deleted`) desaparece de
// todos los nodos: tampoco es un leader_lost (ver wasDeleted).

/**
 * Si un cambio de líder lo explica un pase de liderazgo (`transfers`: eventos
 * leader_transfer), su motivo ("rebalance" o "shutdown"); si no, null.
 */
export function transferReason(type, data, transfers = []) {
  for (let i = transfers.length - 1; i >= 0; i--) {
    const t = transfers[i].data ?? {};
    if (t.flight !== data.flight) continue;
    if (type === "leader_lost" ? t.from === data.from : t.to === data.to) return t.reason ?? "rebalance";
  }
  return null;
}

/** El líder de cada vuelo según un snapshot: { [flight]: {node, term} }. */
export function leadersOf(clusterSnapshot) {
  const out = {};
  for (const n of clusterSnapshot?.nodes ?? []) {
    if (!n.reachable) continue;
    for (const f of n.flights ?? []) {
      if (f.raft_state !== "leader") continue;
      const prev = out[f.id];
      if (!prev || f.term > prev.term) out[f.id] = { node: n.node, term: f.term };
    }
  }
  return out;
}

/** Todos los que se dicen líderes de cada vuelo: { [flight]: [{node, term}] }. */
export function allLeadersOf(clusterSnapshot) {
  const out = {};
  for (const n of clusterSnapshot?.nodes ?? []) {
    if (!n.reachable) continue;
    for (const f of n.flights ?? []) if (f.raft_state === "leader") (out[f.id] ??= []).push({ node: n.node, term: f.term });
  }
  return out;
}

/** Los vuelos que aparecen en un snapshot (en cualquier nodo). */
function flightIds(clusterSnapshot) {
  const ids = new Set();
  for (const n of clusterSnapshot?.nodes ?? []) for (const f of n.flights ?? []) ids.add(f.id);
  return ids;
}

const byName = (list) => new Map((list ?? []).map((x) => [x.name, x]));

/**
 * ¿El vuelo se borró entre prev y next? No lo tiene ningún nodo de next, y
 * alguno que lo tenía en prev sigue contestando: no es que se cayeron sus nodos.
 * También si llegó su evento flight_deleted (`deleted`).
 */
export function wasDeleted(id, prev, next, deleted = []) {
  if (deleted.some((e) => e.data?.flight === id)) return true;
  const holders = (prev?.nodes ?? []).filter((n) => n.reachable && (n.flights ?? []).some((f) => f.id === id)).map((n) => n.node);
  const after = new Map((next?.nodes ?? []).map((n) => [n.node, n]));
  if (flightIds(next).has(id)) return false;
  return holders.some((h) => after.get(h)?.reachable);
}

/**
 * `transfers`: los leader_transfer recientes, para marcar los cambios de líder que explican.
 * `deleted`: los flight_deleted recientes. Un vuelo borrado no "se queda sin líder": deja de existir.
 */
export function deriveEvents(prev, next, { transfers = [], deleted = [] } = {}) {
  if (!prev || !next) return [];
  const out = [];
  const add = (type, data) =>
    out.push({ type, data, derived: true, source: "derivado", lab_at: next.lab_at, lab_seq: next.lab_seq });
  const leader = (type, data) => {
    const reason = transferReason(type, data, transfers);
    add(type, reason ? { ...data, transfer: reason } : data);
  };

  // --- Kubernetes: pods y máquinas (solo si las dos topologías se leyeron) ---
  if (prev.topology && next.topology) {
    const before = byName(prev.topology.pods);
    const after = byName(next.topology.pods);
    for (const [name, p] of after) {
      const b = before.get(name);
      if (!b) add("pod_new", { pod: name, site: p.site, machine: p.machine });
      else if (p.terminating && !b.terminating) add("pod_terminating", { pod: name, erlang_node: p.erlang_node, machine: p.machine });
    }
    for (const [name, b] of before) {
      if (!after.has(name)) add("pod_gone", { pod: name, erlang_node: b.erlang_node, machine: b.machine, after_terminating: !!b.terminating });
    }

    const mBefore = byName(prev.topology.machines);
    for (const m of next.topology.machines ?? []) {
      const b = mBefore.get(m.name);
      if (!b) continue;
      if (b.schedulable !== false && m.schedulable === false) add("machine_cordoned", { machine: m.name });
      if (b.schedulable === false && m.schedulable !== false) add("machine_uncordoned", { machine: m.name });
      if (b.running !== false && m.running === false) add("machine_stopped", { machine: m.name });
      if (b.running === false && m.running !== false) add("machine_started", { machine: m.name });
    }
  }

  // --- El enlace con contingencia ---
  if (prev.dr_link === "conectado" && next.dr_link === "cortado") add("dr_cut", {});
  if (prev.dr_link === "cortado" && next.dr_link === "conectado") add("dr_healed", {});

  // --- Erlang y Raft (solo si los dos snapshots del cluster se leyeron) ---
  if (prev.cluster && next.cluster) {
    const nb = new Map(prev.cluster.nodes.map((n) => [n.node, n]));
    const na = new Map(next.cluster.nodes.map((n) => [n.node, n]));
    for (const [name, n] of na) {
      const b = nb.get(name);
      if (!b) add("node_joined", { node: name, site: n.site });
      else if (b.reachable && !n.reachable) add("node_unreachable", { node: name, site: n.site });
    }
    for (const [name, b] of nb) if (!na.has(name)) add("node_left", { node: name, site: b.site });

    const lb = leadersOf(prev.cluster);
    const la = leadersOf(next.cluster);
    const known = flightIds(prev.cluster);
    for (const id of new Set([...Object.keys(lb), ...Object.keys(la)])) {
      const b = lb[id];
      const a = la[id];
      if (b && a && b.node !== a.node) leader("leader_moved", { flight: id, from: b.node, to: a.node, term: a.term });
      else if (b && !a && !wasDeleted(id, prev.cluster, next.cluster, deleted)) leader("leader_lost", { flight: id, from: b.node });
      else if (!b && a && known.has(id)) leader("leader_found", { flight: id, to: a.node, term: a.term });
    }

    // Dos líderes a la vez (split brain): solo puede pasar si alguien cambió los miembros a mano
    const ab = allLeadersOf(prev.cluster);
    const aa = allLeadersOf(next.cluster);
    for (const id of new Set([...Object.keys(ab), ...Object.keys(aa)])) {
      const before = new Set((ab[id] ?? []).map((l) => l.node)).size;
      const after = new Set((aa[id] ?? []).map((l) => l.node)).size;
      if (before < 2 && after >= 2) add("split_brain", { flight: id, leaders: aa[id] });
      if (before >= 2 && after < 2) add("split_healed", { flight: id, leader: aa[id]?.[0] ?? null });
    }
  }

  return out;
}

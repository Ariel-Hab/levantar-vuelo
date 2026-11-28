// La vista: lo que el dashboard dibuja en el instante t, calculado de la
// grabación (spec §4.3). Es una función pura de (grabación, t, selección):
// por eso pausar y rebobinar no necesitan código aparte. No toca la página.
//
// View = {
//   t, live, infra, run,
//   cards: [Card], cardsByKey: { [key]: Card },
//   regions: { principal: {phrase, tone, cards, desired, ready, autoscale: Autoscale | null,
//                          autoscaler: Autoscaler | null, capacity: CapacitySummary | null},
//              contingencia: {phrase, tone, cards, promoted, backup: {flights, copy, lag, text}} },
//   machines: [{ name, short, site, state: prendida|cerrada|apagada, cards }],
//   flights: { [id]: Flight }, flightIds: [id],
//   users: { rps, noAnswer, lines: [{ flight, rps, ok, error, noAnswer }] },
//   problems: { seekingLeader, cannotSell, splitBrain },
//   drLink, clusterError, topologyError, raw
// }
// Card = { key, pod, erlang, short, site, machine, machineShort,
//          state: arrancando|funcionando|no-contesta|apagandose|se-apago|caido|sin-datos,
//          step, reason, deduced, since, ghost, leads: [id], copies, rpsIn, skewMs, capacity: Capacity | null,
//          waitingRepairs: vuelos que espera ver reparados antes de declararse listo (null si no espera; ver readinessStep),
//          raw: {pod, node} }
// Flight = { id, short, state: vendiendo|agotado|cerrado|buscando-lider|no-puede-vender
//            (en medio de un pase de liderazgo, leader_transfer, no está "buscando-lider": se muda),
//            home (key de tarjeta), leader (nodo), leaderSince, term, sales, salesStale, members: [Member],
//            voters, votersAlive, majority, splitBrain, movedFrom, movedAt, drLag, rps,
//            otherLoad: es de una carga anterior del lab y la de ahora no le manda pedidos }
// Member = { node, card, membership, role: lider|copia|candidato|pre-voto|poniendose-al-dia|respaldo|perdida,
//            lost, lastIndex, commitIndex }
// Autoscale = { on, cpu, target, current, desired, min, max, text } (el HPA; null en compose o si no se pudo leer)
// Autoscaler = { on, target, min, max, decision, at, avg, current, desired, text } (el autoescalador del lab;
//              null en las grabaciones de antes de que existiera)
// Capacity = { perS, util, served, rejected, queueMs, windowS, saturated, level: ok|warn|bad }
//            (la capacidad simulada del nodo; null si está apagada o el nodo no la informa)
// CapacitySummary = { perS, avg, mixed, text } (la de la región principal)

import { nodeShort, podShort, flightShort, machineShort } from "./names.js";

export const LOOKBACK_MS = 60_000; // cuánto atrás se mira para "antes"
export const GHOST_MS = 10_000;    // cuánto queda una tarjeta que se fue
export const MOVED_MS = 5_000;     // cuánto dura el "se mudó"
export const ELECTION_MS = 7_000;  // cuánto dura la ilustración de una elección (ui/Election.js)
export const DR_IN_SYNC = 10;      // entradas de atraso que todavía son "al día"
export const DELETED_MS = 10_000;  // cuánto se ignoran los restos de un vuelo que se borró

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export function buildView(rec, t = null, sel = {}) {
  const range = rec.range();
  if (t == null) t = range.to;
  const st = t == null ? null : rec.stateAt(t);
  if (!st) return emptyView(t);

  const hist = rec.statesBetween(t - LOOKBACK_MS, t);
  const evs = rec.eventsBetween(t - LOOKBACK_MS, t);
  const nodes = st.cluster?.nodes ?? [];
  const reachable = new Set(nodes.filter((n) => n.reachable).map((n) => n.node));

  const users = buildUsers(evs, t);
  const run = st.load?.run ?? users.run ?? null;

  const cards = buildCards(rec, st, hist, evs, t);
  const cardsByKey = Object.fromEntries(cards.map((c) => [c.key, c]));
  const keyOf = new Map(cards.filter((c) => c.erlang).map((c) => [c.erlang, c.key]));

  const flights = buildFlights(rec, st, hist, evs, t, reachable, keyOf, run, users);
  const flightIds = Object.keys(flights).sort();

  // Qué vuelos atiende cada tarjeta (primero los que reciben la carga de ahora,
  // así su línea llega justo arriba de su ficha), cuántas copias guarda, pedidos que entran
  const sec = Math.floor(t / 1000) - 1;
  const req = rec.requestsAt(sec);
  for (const c of cards) {
    c.leads = flightIds.filter((id) => flights[id].home === c.key)
      .sort((a, b) => Number(flights[a].otherLoad) - Number(flights[b].otherLoad));
    const n = c.raw.node;
    c.copies = n?.flights?.length ?? 0;
    c.rpsIn = Object.values(req.http).reduce((s, byNode) => s + (byNode[c.erlang] ?? 0), 0);
  }

  const fl = Object.values(flights);
  const problems = {
    seekingLeader: fl.filter((f) => f.state === "buscando-lider").length,
    cannotSell: fl.filter((f) => f.state === "no-puede-vender").length,
    splitBrain: fl.filter((f) => f.splitBrain).length,
  };

  return {
    t, live: t === range.to, infra: st.infra, run,
    cards, cardsByKey,
    regions: buildRegions(st, cards, flights, problems),
    machines: buildMachines(st, cards),
    flights, flightIds, users, problems,
    drLink: st.dr_link, clusterError: st.cluster_error, topologyError: st.topology_error,
    raw: st,
  };
}

function emptyView(t) {
  return {
    t, live: true, infra: null, run: null, cards: [], cardsByKey: {},
    regions: {
      principal: { phrase: "Esperando datos del laboratorio…", tone: "unk", cards: [], desired: null, ready: null, autoscale: null },
      contingencia: { phrase: "", tone: "unk", cards: [], promoted: false, backup: null },
    },
    machines: [], flights: {}, flightIds: [], users: { rps: 0, noAnswer: 0, lines: [] },
    problems: { seekingLeader: 0, cannotSell: 0, splitBrain: 0 },
    drLink: null, clusterError: null, topologyError: null, raw: null,
  };
}

// --- Tarjetas: el ciclo de vida de cada pod --------------------------------

function buildCards(rec, st, hist, evs, t) {
  const pods = st.topology?.pods ?? [];
  const nodes = st.cluster?.nodes ?? [];
  const nodeByName = new Map(nodes.map((n) => [n.node, n]));
  const cards = [];
  const covered = new Set(); // nodos de Erlang que ya tienen tarjeta

  // Con un autoescalado prendido, un pod que se borra sin que el lab lo pida es él que baja
  const why = st.autoscaler?.on ? "el autoescalador lo saca"
    : st.topology?.autoscale?.on ? "el autoescalado lo saca" : "Kubernetes lo está sacando";
  for (const p of pods) {
    const n = p.erlang_node ? nodeByName.get(p.erlang_node) : undefined;
    if (p.erlang_node) covered.add(p.erlang_node);
    // Si el lab no pudo leer el cluster, que un nodo no aparezca no dice nada
    if (!st.cluster && !p.terminating) cards.push({ ...baseCard(p, n), state: "sin-datos" });
    else cards.push(liveCard(rec, p, n, hist, evs, t, why));
  }
  // Un nodo que responde pero cuyo pod todavía no está en la topología
  // (la topología se lee cada 3 s), o un entorno sin pods
  const orphans = nodes.filter((n) => !covered.has(n.node));
  for (const n of orphans) cards.push(liveCard(rec, null, n, hist, evs, t, why));
  // Si la topología todavía muestra pods sin IP y ya hay nodos sin pod en el mismo sitio,
  // son los mismos pods vistos dos veces: quedan los nodos
  for (const site of ["principal", "contingencia"]) {
    let extra = orphans.filter((n) => n.site === site).length;
    for (let i = cards.length - 1; i >= 0 && extra > 0; i--) {
      const c = cards[i];
      if (c.site === site && c.pod && !c.raw.pod?.ip && !c.raw.pod?.terminating) {
        cards.splice(i, 1);
        extra--;
      }
    }
  }

  // Los que ya no están: quedan 10 s como "se apagó" o "caído"
  const present = new Set(cards.map((c) => c.key));
  for (const g of ghosts(hist, st, t, present, covered, nodeByName, evs)) cards.push(g);

  // Las fallas de red puestas por el lab (iptables en su máquina), por IP del pod
  for (const c of cards) c.net = netOf(st.network, c.raw.pod?.ip);
  return cards.sort(cardOrder);
}

/**
 * La falla de red de un pod, para su tarjeta: { kind: "aislado"|"perdida",
 * pct, text } o null. Grabaciones de antes no traen `network`.
 */
export function netOf(network, ip) {
  const f = ip ? network?.[ip] : null;
  if (!f) return null;
  if (f.isolated) return { kind: "aislado", pct: 100, text: "✂ aislado", long: "aislado: no tiene red con los otros nodos (sigue vivo)" };
  if (f.loss_pct) return { kind: "perdida", pct: f.loss_pct, text: `📉 pierde ${f.loss_pct} %`, long: `pierde el ${f.loss_pct} % de los paquetes con los otros nodos` };
  return null;
}

function cardOrder(a, b) {
  if (a.site !== b.site) return a.site === "principal" ? -1 : 1;
  const ma = a.machine ?? "~";
  const mb = b.machine ?? "~";
  if (ma !== mb) return ma < mb ? -1 : 1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function baseCard(p, n) {
  const erlang = p?.erlang_node ?? n?.node ?? null;
  const machine = p?.machine ?? null;
  return {
    key: p ? p.name : erlang,
    pod: p?.name ?? null,
    erlang,
    short: erlang ? nodeShort(erlang) : podShort(p.name),
    site: p?.site ?? n?.site ?? "principal",
    machine, machineShort: machineShort(machine),
    state: null, step: null, reason: null, deduced: false, since: null, ghost: false, waitingRepairs: null,
    leads: [], copies: 0, rpsIn: 0,
    skewMs: n?.clock?.skew_ms ?? null,
    capacity: n?.reachable === false ? null : capacityOf(n),
    raw: { pod: p ?? null, node: n ?? null },
  };
}

function liveCard(rec, p, n, hist, evs, t, why = "Kubernetes lo está sacando") {
  const c = baseCard(p, n);

  // Por qué se estaría yendo: una acción del lab que lo explica (vaciar, escalar, borrar ordenado)
  const reason = p ? shutdownReason(p, evs) : null;
  if (p?.terminating && killedHard(p.name, evs)) {
    // Se está borrando, pero porque el lab lo mató de golpe: es una caída, no un apagado ordenado
    c.state = "caido";
    c.since = killedHard(p.name, evs);
  } else if (p?.terminating && (n?.reachable || reason || startedAlive(hist, p.name, c.erlang))) {
    // Apagado ordenado. Con un drain, el nodo suele irse antes de que la topología
    // (que se lee cada 3 s) muestre el pod borrándose: la acción lo explica igual.
    // Sin acción del lab (el autoescalado que baja), alcanza con que haya empezado
    // a borrarse con el nodo vivo, aunque el nodo ya se haya ido
    c.state = "apagandose";
    c.reason = reason ?? why;
    c.deduced = true;
    c.since = firstTime(hist, (s) => podIn(s, p.name)?.terminating);
  } else if (p?.terminating) {
    // Ya estaba muerto cuando Kubernetes lo empezó a sacar (por ejemplo, su máquina se apagó)
    c.state = "caido";
    c.since = lastTime(hist, (s) => nodeIn(s, c.erlang)?.reachable);
  } else if (n && n.reachable === false && (rec.nodeFirstSeen(n.node) ?? Infinity) > t) {
    // Nunca respondió: recién se está uniendo, no es que dejó de contestar
    c.state = "arrancando";
    c.step = "uniéndose al cluster";
  } else if (n && n.reachable === false) {
    c.state = "no-contesta";
  } else if (n && n.ready && n.readiness?.open === false) {
    // Ya contesta, pero /ready todavía no: el pestillo espera que se reparen los
    // vuelos (Kubernetes no le manda tráfico ni sigue con el próximo pod)
    c.state = "arrancando";
    c.step = readinessStep(n.readiness);
    c.waitingRepairs = n.readiness.reason === "repairs" ? n.readiness.pending ?? 0 : null;
  } else if (n && n.ready) {
    c.state = "funcionando";
  } else if (n) {
    c.state = "arrancando";
    c.step = "uniéndose al cluster";
  } else {
    // Hay pod pero su nodo de Erlang no está en el snapshot
    const seen = c.erlang && (rec.nodeFirstSeen(c.erlang) ?? Infinity) <= t;
    if (restarted(p, hist) || p.waiting === "CrashLoopBackOff") {
      c.state = "arrancando";
      c.step = "reiniciando: vuelve con su log";
    } else if (seen && reason) {
      c.state = "apagandose";
      c.reason = reason;
      c.deduced = true;
    } else if (seen) {
      c.state = "caido";
      c.since = lastTime(hist, (s) => nodeIn(s, c.erlang)?.reachable);
    } else {
      c.state = "arrancando";
      c.step = !p.machine ? "esperando máquina"
        : !p.ip || p.waiting === "ContainerCreating" ? `creando el contenedor en ${machineShort(p.machine)}`
        : "uniéndose al cluster";
    }
  }
  return c;
}

/**
 * Qué espera /ready de un pod que arranca (el pestillo de LevantarVuelo.Health),
 * en pocas palabras: "espera que se reparen 7 vuelos".
 */
export function readinessStep(r) {
  if (r?.reason === "repairs") return r.pending ? `espera que se reparen ${plural(r.pending, "vuelo", "vuelos")}` : "espera las reparaciones";
  if (r?.reason === "no_answer") {
    const ns = (r.nodes ?? []).map(nodeShort);
    return ns.length === 1 ? `espera que conteste el nodo ${ns[0]}` : `espera que contesten ${ns.length ? `los nodos ${ns.join(" y ")}` : "otros nodos"}`;
  }
  return "uniéndose al cluster";
}

/**
 * Si el lab mató este pod de golpe (kill_pod con force, o kill_leader, cuyo
 * resultado nombra el pod), la hora de la acción; si no, null.
 */
function killedHard(podName, evs) {
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i];
    if (e.type !== "chaos" || e.source !== "lab") continue;
    const { action, params = {}, message = "" } = e.data ?? {};
    if (action === "kill_pod" && params.pod === podName && params.force !== false) return e.lab_at;
    if (action === "kill_leader" && String(message).includes(podName)) return e.lab_at;
  }
  return null;
}

/** Por qué Kubernetes está sacando el pod: la última acción del lab que lo explica. */
function shutdownReason(p, evs) {
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i];
    if (e.type !== "chaos" || e.source !== "lab") continue;
    const { action, params = {} } = e.data ?? {};
    if (action === "drain_machine" && params.machine === p.machine) return `vaciaste ${machineShort(p.machine)}`;
    if (action === "scale" && p.site === "principal") return `bajaste a ${plural(params.replicas, "réplica", "réplicas")}`;
    if (action === "kill_pod" && params.pod === p.name && params.force === false) return "borraste el pod";
    if (action === "disaster" && p.site === "principal") return "declaraste el desastre";
  }
  return null;
}

/** ¿El pod empezó a borrarse con su nodo vivo? Es un apagado ordenado (SIGTERM), no una máquina que se cayó. */
function startedAlive(hist, podName, erlang) {
  const s = hist.find((x) => podIn(x.data, podName)?.terminating);
  return !!s && !!nodeIn(s.data, erlang)?.reachable;
}

function restarted(p, hist) {
  const first = hist.length ? podIn(hist[0].data, p.name) : null;
  return first ? p.restarts > first.restarts : false;
}

function ghosts(hist, st, t, present, covered, nodeByName, evs) {
  const out = [];
  if (!st.topology) return out;
  const nowPods = new Set(st.topology.pods.map((p) => p.name));
  const seen = new Map(); // pod → { pod, at, node }
  for (const s of hist) {
    for (const p of s.data.topology?.pods ?? []) seen.set(p.name, { pod: p, at: s.lab_at, node: nodeIn(s.data, p.erlang_node) });
  }
  for (const [name, last] of seen) {
    if (nowPods.has(name) || present.has(name)) continue;
    // Se fue en el primer estado (con topología) posterior a la última vez que estuvo
    const goneAt = firstTime(hist, (s) => s.lab_at > last.at && s.topology && !podIn(s, name));
    if (goneAt == null || t - goneAt > GHOST_MS) continue;
    if (last.pod.erlang_node && (covered.has(last.pod.erlang_node) || nodeByName.has(last.pod.erlang_node))) continue;
    const c = baseCard(last.pod, last.node);
    c.ghost = true;
    const orderly = !killedHard(name, evs) && (shutdownReason(last.pod, evs)
      || (last.pod.terminating && (last.node?.reachable || startedAlive(hist, name, last.pod.erlang_node))));
    if (orderly) {
      c.state = "se-apago";
      c.since = goneAt;
    } else {
      c.state = "caido";
      c.since = lastTime(hist, (s) => nodeIn(s, last.pod.erlang_node)?.reachable) ?? goneAt;
    }
    out.push(c);
  }
  return out;
}

const podIn = (s, name) => (s.topology?.pods ?? []).find((p) => p.name === name);
const nodeIn = (s, name) => (name ? (s.cluster?.nodes ?? []).find((n) => n.node === name) : undefined);

/** lab_at del primer estado de hist donde pred(data) es verdadero. */
function firstTime(hist, pred) {
  for (const s of hist) if (pred({ ...s.data, lab_at: s.lab_at })) return s.lab_at;
  return null;
}

/** lab_at del último estado de hist donde pred(data) es verdadero. */
function lastTime(hist, pred) {
  for (let i = hist.length - 1; i >= 0; i--) if (pred(hist[i].data)) return hist[i].lab_at;
  return null;
}

// --- Vuelos -------------------------------------------------------------------

function entriesOf(snapshot) {
  const byFlight = new Map();
  for (const n of snapshot?.nodes ?? []) {
    if (!n.reachable) continue;
    for (const f of n.flights ?? []) {
      if (!byFlight.has(f.id)) byFlight.set(f.id, []);
      byFlight.get(f.id).push({ ...f, node: n.node, site: n.site });
    }
  }
  return byFlight;
}

/** Lo último que dijo el líder de un vuelo en hist (sus members, sales o su nodo). */
function lastFromLeader(hist, id, field) {
  for (let i = hist.length - 1; i >= 0; i--) {
    for (const n of hist[i].data.cluster?.nodes ?? []) {
      if (!n.reachable) continue;
      const f = (n.flights ?? []).find((x) => x.id === id && x.raft_state === "leader");
      if (f && (field === "node" || f[field] != null)) return field === "node" ? n.node : f[field];
    }
  }
  return null;
}

/**
 * Los vuelos que se acaban de borrar (evento flight_deleted de los últimos
 * DELETED_MS, sin un alta posterior). Mientras se borra, el estado todavía
 * puede mostrar algún miembro sin líder: no es un vuelo "buscando líder".
 */
function recentlyDeleted(evs, t) {
  const out = new Set();
  for (const e of evs) {
    if (e.type === "flight_deleted" && e.lab_at > t - DELETED_MS) out.add(e.data?.flight);
    if (e.type === "flight_created") out.delete(e.data?.flight);
  }
  return out;
}

function buildFlights(rec, st, hist, evs, t, reachable, keyOf, run, users) {
  const out = {};
  const rpsOf = Object.fromEntries(users.lines.map((l) => [l.flight, l.rps]));
  const deleted = recentlyDeleted(evs, t);

  for (const [id, entries] of entriesOf(st.cluster)) {
    if (deleted.has(id)) continue;
    const leaders = entries.filter((e) => e.raft_state === "leader").sort((a, b) => b.term - a.term);
    const leaderE = leaders[0] ?? null;
    const known = rec.leaderAt(id, t);
    const members = leaderE?.members ?? known?.members ?? lastFromLeader(hist, id, "members")
      ?? entries.map((e) => ({ node: e.node, membership: e.membership }));
    const voters = members.filter((m) => m.membership === "voter");
    const votersAlive = voters.filter((m) => reachable.has(m.node)).length;
    const majority = Math.floor(voters.length / 2) + 1;

    let sales = leaderE?.sales ?? null;
    let salesStale = false;
    if (!sales) {
      sales = lastFromLeader(hist, id, "sales");
      salesStale = !!sales;
    }

    let state;
    const noMajority = voters.length > 0 && votersAlive < majority;
    // Un pase de liderazgo (rebalanceo, o un nodo que se apaga) puede dejar al vuelo
    // un instante sin líder mientras el otro gana la elección: no es una caída, se muda
    const passing = !leaderE && evs.filter((e) => e.type === "leader_transfer" && e.data?.flight === id && e.lab_at > t - MOVED_MS).pop();
    // Un líder que perdió la mayoría sigue diciéndose líder un rato, pero ya no puede confirmar nada
    if (noMajority) state = "no-puede-vender";
    else if (leaderE || passing) state = sales?.status === "sold_out" ? "agotado" : sales?.status === "expired" ? "cerrado" : "vendiendo";
    else state = "buscando-lider";

    // Dónde se dibuja la ficha: el líder (o al que se le está pasando); si no hay, el último líder; si no, un miembro
    const homeNode = [leaderE?.node, passing?.data?.to, known?.node, lastFromLeader(hist, id, "node"), ...members.map((m) => m.node), ...entries.map((e) => e.node)]
      .find((n) => n && keyOf.has(n));
    const moved = evs.filter((e) => e.type === "leader_moved" && e.data?.flight === id && e.lab_at > t - MOVED_MS).pop() ?? passing;
    // Desde cuándo lidera el líder actual (null: desde antes de lo que se mira)
    const since = leaderE && evs.filter((e) => (e.type === "leader_moved" || e.type === "leader_found")
                                            && e.data?.flight === id && e.data?.to === leaderE.node).pop();
    const dr = entries.find((e) => e.site === "contingencia");
    const byNode = new Map(entries.map((e) => [e.node, e]));
    // La última caída del líder (no un pase de liderazgo), para ilustrar la
    // elección: cuándo la vio el lab, quién era y quién ganó (si ya hay)
    const fail = evs.filter((e) => (e.type === "leader_lost" || e.type === "leader_moved") && e.data?.flight === id
                                   && !e.data?.transfer && e.lab_at > t - ELECTION_MS && e.lab_at <= t).pop();
    const election = fail ? {
      at: fail.lab_at, from: fail.data.from,
      winner: leaderE && leaderE.node !== fail.data.from ? leaderE.node : null,
      term: leaderE && leaderE.node !== fail.data.from ? leaderE.term : null,
    } : null;

    out[id] = {
      id, short: flightShort(id, run), state,
      home: homeNode ? keyOf.get(homeNode) : null,
      leader: leaderE?.node ?? null,
      leaderSince: since ? since.lab_at : null,
      term: Math.max(...entries.map((e) => e.term ?? 0)),
      sales, salesStale,
      members: members.map((m) => memberView(m, byNode.get(m.node), reachable, keyOf)),
      voters: voters.length, votersAlive, majority,
      splitBrain: new Set(leaders.map((l) => l.node)).size > 1,
      movedFrom: moved ? keyOf.get(moved.data.from) ?? null : null,
      movedAt: moved ? moved.lab_at : null,
      election,
      drLag: leaderE && dr && leaderE.site !== "contingencia" ? Math.max(0, leaderE.commit_index - dr.last_index) : null,
      rps: rpsOf[id] ?? 0,
      // Cada carga del lab crea sus vuelos (LAB-<corrida>-<n>); los de cargas
      // anteriores siguen en el cluster, pero nadie les manda pedidos
      otherLoad: !!run && !id.startsWith(run + "-") && !(id in rpsOf),
    };
  }
  return out;
}

function memberView(m, entry, reachable, keyOf) {
  const lost = !reachable.has(m.node);
  let role;
  if (lost) role = "perdida";
  else if (m.membership === "non_voter") role = "respaldo";
  else if (m.membership === "promotable") role = "poniendose-al-dia";
  else if (entry?.raft_state === "leader") role = "lider";
  else if (entry?.raft_state === "candidate") role = "candidato";
  else if (entry?.raft_state === "pre_vote") role = "pre-voto";
  else role = "copia";
  return {
    node: m.node, card: keyOf.get(m.node) ?? null, membership: m.membership, role, lost,
    lastIndex: entry?.last_index ?? null, commitIndex: entry?.commit_index ?? null,
  };
}

// --- Usuarios: las líneas salen de la carga del lab ---------------------------

function buildUsers(evs, t) {
  let stats = null;
  for (let i = evs.length - 1; i >= 0; i--) {
    if (evs[i].type === "load_stats" && evs[i].lab_at > t - 3000) {
      stats = evs[i];
      break;
    }
  }
  const by = stats?.data?.by_flight ?? {};
  const lines = Object.entries(by)
    .map(([flight, s]) => ({ flight, rps: s.rps, ok: s.ok + s.rejected, error: s.error + s.unavailable, noAnswer: s.no_answer }))
    .sort((a, b) => (a.flight < b.flight ? -1 : 1));
  return {
    rps: lines.reduce((s, l) => s + l.rps, 0),
    noAnswer: lines.reduce((s, l) => s + l.noAnswer, 0),
    lines,
    run: stats?.data?.run ?? null,
  };
}

// --- Regiones -------------------------------------------------------------------

function buildRegions(st, cards, flights, problems) {
  const main = cards.filter((c) => c.site === "principal");
  const cont = cards.filter((c) => c.site === "contingencia");
  const fl = Object.values(flights);
  const contNodes = new Set(cont.map((c) => c.erlang).filter(Boolean));
  const promoted = fl.some((f) => contNodes.has(f.leader))
    || cont.some((c) => (c.raw.node?.flights ?? []).some((f) => f.membership === "voter"));

  return {
    principal: { ...principalPhrase(st, main, problems, promoted), cards: main.map((c) => c.key),
                 desired: st.topology?.main?.desired ?? null, ready: st.topology?.main?.ready ?? null,
                 autoscale: autoscaleView(st.topology?.autoscale),
                 autoscaler: autoscalerView(st.autoscaler), capacity: capacitySummary(main),
                 scaling: scalingView(main, st.topology?.main?.desired ?? null, st.autoscaler) },
    contingencia: contingencyPhrase(st, cont, fl, promoted, contNodes),
  };
}

/**
 * El autoescalado (HPA) en una línea: "Autoescalado: CPU 72 % (objetivo 60 %) · quiere 5 pods".
 * La CPU es % de lo que pide cada pod (requests), no de la máquina. null en
 * compose o si el lab no lo pudo leer.
 */
export function autoscaleView(a) {
  if (!a) return null;
  if (!a.on) return { on: false, text: "Autoescalado: apagado" };
  const cpu = a.cpu == null ? "CPU sin medir todavía" : `CPU ${a.cpu} %`;
  const target = a.target == null ? "" : ` (objetivo ${a.target} %)`;
  // Recién prendido (o con el Deployment en 0) todavía no decidió nada
  let pods = "";
  if (a.desired && a.desired !== a.current) pods = ` · quiere ${plural(a.desired, "pod", "pods")}`;
  else if (a.current) pods = ` · ${plural(a.current, "pod", "pods")} (de ${a.min} a ${a.max})`;
  return {
    on: true, cpu: a.cpu ?? null, target: a.target ?? null, current: a.current ?? null, desired: a.desired ?? null,
    min: a.min, max: a.max, text: `Autoescalado: ${cpu}${target}${pods}`,
  };
}

/**
 * La capacidad simulada de un nodo (LevantarVuelo.Capacidad), o null si está
 * apagada (0) o el nodo no la informa (grabaciones viejas). `saturated`: en la
 * ventana rechazó pedidos (la cola estaba llena).
 */
export function capacityOf(n) {
  const c = n?.capacity;
  if (!c || !c.per_s) return null;
  const util = c.utilization ?? 0;
  const rejected = c.rejected ?? 0;
  return {
    perS: c.per_s, util, served: c.served ?? 0, rejected, queueMs: c.queue_ms ?? 0, windowS: c.window_s ?? 10,
    saturated: rejected > 0,
    level: rejected > 0 || util >= 90 ? "bad" : util >= 70 ? "warn" : "ok",
  };
}

/**
 * Si la región principal está cambiando de tamaño, para el indicador del
 * diagrama y de la barra de arriba: { dir: "up"|"down", short, text } o null.
 * Primero lo que ya pasa (Kubernetes levanta o apaga pods); si no, lo que viene
 * (el autoescalador quiere otra cantidad y espera su turno: 30 s para subir,
 * 1 min para bajar).
 */
export function scalingView(main, desired, autoscaler) {
  const live = main.filter((c) => !c.ghost);
  const staying = live.filter((c) => c.state !== "apagandose" && c.state !== "caido" && c.state !== "se-apago");
  // Los pods que Kubernetes ya decidió crear pero todavía no tienen tarjeta
  // (recién pedidos, sin IP) también cuentan como "creando"; y los que sobran
  // y todavía no empezaron a apagarse, como "apagando"
  const missing = desired != null ? Math.max(0, desired - staying.length) : 0;
  const extra = desired != null ? Math.max(0, staying.length - desired) : 0;
  const starting = live.filter((c) => c.state === "arrancando").length + missing;
  const stopping = Math.max(live.filter((c) => c.state === "apagandose").length, extra);
  const goal = desired != null ? ` · objetivo ${plural(desired, "pod", "pods")}` : "";
  if (starting || stopping) {
    const parts = [starting && `▲ creando ${plural(starting, "pod", "pods")}`, stopping && `▼ apagando ${plural(stopping, "pod", "pods")}`];
    return {
      dir: starting ? "up" : "down",
      short: starting ? `▲ creando ${starting === 1 ? "pod" : starting + " pods"}` : `▼ apagando ${stopping === 1 ? "pod" : stopping + " pods"}`,
      text: parts.filter(Boolean).join(" · ") + goal,
    };
  }
  const l = autoscaler?.on ? autoscaler.last : null;
  // Prendido pero sin poder medir (lo típico: la capacidad simulada en 0):
  // por más carga que haya, no va a escalar, y eso tiene que verse
  if (l?.decision === "sin-datos") {
    return { dir: "warn", short: "⚠ no puede medir", text: `⚠ el autoescalador no puede escalar: ${l.why}` };
  }
  if (!l || l.desired == null || l.current == null) return null;
  // Lo que quiere, dentro de sus topes (la cuenta puede pedir más que el máximo)
  const want = Math.max(autoscaler.min ?? 0, Math.min(autoscaler.max ?? Infinity, l.desired));
  if (want === l.current) return null;
  const up = want > l.current;
  return {
    dir: up ? "up" : "down",
    short: up ? `▲ por subir a ${want}` : `▼ por bajar a ${want}`,
    text: up ? `▲ el autoescalador va a subir a ${plural(want, "pod", "pods")} (de a 1 cada 30 s)`
             : `▼ el autoescalador va a bajar a ${plural(want, "pod", "pods")} (de a 1 por minuto)`,
  };
}

/** La capacidad de la región principal: la de sus nodos y la utilización promedio. */
function capacitySummary(main) {
  const live = main.filter((c) => !c.ghost && c.raw.node?.reachable);
  // Ningún nodo la informa: una grabación de antes de la capacidad simulada
  if (!live.some((c) => c.raw.node?.capacity)) return null;
  const on = live.filter((c) => c.capacity);
  if (!on.length) return { perS: 0, avg: null, mixed: false, text: "Capacidad simulada: apagada (sin límite)" };
  const counts = {};
  for (const c of on) counts[c.capacity.perS] = (counts[c.capacity.perS] ?? 0) + 1;
  const perS = Number(Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]);
  const ready = on.filter((c) => c.state === "funcionando");
  const avg = ready.length ? Math.round(ready.reduce((s, c) => s + c.capacity.util, 0) / ready.length) : null;
  // Un nodo que todavía no copió la de sus vecinos, por ejemplo
  const mixed = Object.keys(counts).length > 1 || on.length < live.length;
  return {
    perS, avg, mixed,
    text: `Capacidad simulada: ${perS} pedidos/s por nodo${avg == null ? "" : ` · utilización promedio ${avg} %`}${mixed ? " (no todos los nodos tienen la misma)" : ""}`,
  };
}

/**
 * El autoescalador del lab (Lab.Autoscaler) en una línea, con su última
 * cuenta: "Autoescalador: 85 % con 3 pods (objetivo 60 %) → quiere 5; sube a 4
 * (de a 1 cada 30 s)". null si el estado no lo trae (grabaciones viejas).
 */
export function autoscalerView(a) {
  if (!a) return null;
  if (!a.on) return { on: false, text: "Autoescalador del lab: apagado" };
  const l = a.last;
  const base = { on: true, target: a.target, min: a.min, max: a.max, decision: l?.decision ?? null, at: l?.at ?? null,
                 avg: l?.avg ?? null, current: l?.current ?? null, desired: l?.desired ?? null };
  if (!l) return { ...base, text: `Autoescalador: prendido (objetivo ${a.target} %, de ${a.min} a ${a.max} pods) · en un momento hace la primera cuenta` };
  if (l.decision === "sin-datos") return { ...base, text: `Autoescalador: sin mediciones · ${l.why}` };
  const pods = l.pods ?? l.current;
  const missing = l.missing ? `, ${l.missing} sin medir todavía` : "";
  const account = `${l.avg} % con ${plural(pods, "pod", "pods")}${missing} (objetivo ${l.target} %) → quiere ${l.desired}`;
  const tail = l.decision === "sube" ? `; sube a ${l.to} (de a 1 pod cada 30 s)`
    : l.decision === "baja" ? `; baja a ${l.to} (de a 1 pod por minuto)`
    : l.decision === "error" ? ` · ${l.why}`
    : `; se queda en ${l.current}: ${l.why}`;
  return { ...base, text: `Autoescalador: ${account}${tail}` };
}

function principalPhrase(st, main, problems, promoted) {
  const { phrase, tone } = basePhrase(st, main, problems, promoted);
  // Un nodo que rechaza pedidos por su capacidad simulada: la región atiende, pero no todo
  const saturated = main.filter((c) => !c.ghost && c.capacity?.saturated);
  if (!saturated.length) return { phrase, tone };
  const who = saturated.length === 1 ? `el nodo ${saturated[0].short} está saturado` : `${saturated.length} nodos están saturados`;
  return { phrase: `${phrase.replace(" · atiende todos los pedidos", "")} · ${who}: rechaza pedidos`, tone: tone === "ok" ? "warn" : tone };
}

function basePhrase(st, main, problems, promoted) {
  const live = main.filter((c) => !c.ghost);
  const count = (s) => main.filter((c) => c.state === s).length;
  const up = count("funcionando");
  const starting = count("arrancando");
  const stopping = count("apagandose");

  if (live.length === 0 && promoted) return { phrase: "Apagada · contingencia atiende", tone: "unk" };
  if (!st.cluster || live.length === 0) return { phrase: "Sin respuesta", tone: "unk" };
  if (up === 0 && starting > 0) return { phrase: `Arrancando · Kubernetes está levantando ${plural(starting, "pod", "pods")}`, tone: "warn" };
  if (up === 0) return { phrase: "Sin respuesta", tone: "unk" };
  if (problems.cannotSell > 0) {
    const n = problems.cannotSell;
    return { phrase: n === 1 ? "1 vuelo no puede vender" : `${n} vuelos no pueden vender`, tone: "bad" };
  }

  const desired = st.topology?.main?.desired ?? live.filter((c) => c.state !== "apagandose").length;
  const down = main.filter((c) => c.state === "caido" || c.state === "no-contesta").length;
  let phrase;
  let tone;
  // Lo que importa es cuántos atienden contra cuántos pide Kubernetes; una tarjeta
  // "caído" que queda unos segundos después de reemplazado el pod no cuenta
  if (up < desired || (down > 0 && st.topology?.main == null)) {
    phrase = `Funcionando con ${up} de ${desired} nodos`;
    tone = "warn";
    if (problems.seekingLeader) phrase += ` · ${plural(problems.seekingLeader, "vuelo", "vuelos")} buscando líder`;
  } else {
    phrase = "Funcionando · atiende todos los pedidos";
    tone = "ok";
  }
  if (problems.splitBrain) {
    phrase += ` · ⚠ ${plural(problems.splitBrain, "vuelo", "vuelos")} con dos líderes`;
    tone = "bad";
  }
  if (starting && stopping) phrase += ` · Kubernetes está levantando ${starting} y apagando ${stopping} pods`;
  else if (starting) phrase += ` · Kubernetes está levantando ${plural(starting, "pod", "pods")}`;
  else if (stopping) phrase += ` · Kubernetes está apagando ${plural(stopping, "pod", "pods")}`;
  return { phrase, tone };
}

function contingencyPhrase(st, cont, fl, promoted, contNodes) {
  const cards = cont.map((c) => c.key);
  if (cont.filter((c) => !c.ghost).length === 0) return { phrase: "Sin contingencia", tone: "unk", cards, promoted: false, backup: null };

  const backed = fl.filter((f) => f.members.some((m) => contNodes.has(m.node)));
  let copy;
  let lag = null;
  if (st.dr_link === "cortado") copy = "sin-enlace";
  else {
    const lags = fl.map((f) => f.drLag).filter((x) => x != null);
    lag = lags.length ? Math.max(...lags) : 0;
    copy = lag <= DR_IN_SYNC ? "al-dia" : "atrasada";
  }
  const copyText = copy === "sin-enlace" ? "sin enlace" : copy === "al-dia" ? "copia al día" : `atrasada ${lag} ventas`;

  if (promoted) {
    const led = fl.filter((f) => contNodes.has(f.leader)).length;
    return { phrase: `Atiende sola · decide ${plural(led, "vuelo", "vuelos")}`, tone: "warn", cards, promoted: true,
             backup: { flights: backed.length, copy, lag, text: null } };
  }
  return {
    phrase: "En espera · no atiende", tone: "muted", cards, promoted: false,
    backup: { flights: backed.length, copy, lag, text: `Respaldo de ${plural(backed.length, "vuelo", "vuelos")} · ${copyText}` },
  };
}

// --- Máquinas -------------------------------------------------------------------

function buildMachines(st, cards) {
  return (st.topology?.machines ?? [])
    .filter((m) => !m.control_plane)
    .map((m) => ({
      name: m.name, short: machineShort(m.name), site: m.site,
      state: m.running === false ? "apagada" : m.schedulable === false ? "cerrada" : "prendida",
      cards: cards.filter((c) => c.machine === m.name).map((c) => c.key),
    }));
}

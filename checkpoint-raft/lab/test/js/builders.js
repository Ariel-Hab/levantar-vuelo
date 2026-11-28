// Arman frames con la forma real de lo que manda el lab por /api/events
// (ver lab/README.md y la spec §8). Los usan las pruebas y make-demo.js.

let seq = 0;
export function resetSeq() {
  seq = 0;
}

export const MAIN_APP = "levantar-vuelo";

/** El nombre del nodo de Erlang de un pod: short "1.2" → "levantar@10.244.1.2". */
export function erl(short, site = "principal") {
  return `${site === "contingencia" ? "contingencia" : "levantar"}@10.244.${short}`;
}

/** Un miembro de un grupo Raft, como lo reporta su nodo en /debug/cluster. */
export function member({ id, raft_state = "follower", membership = "voter", term = 1, commit = 10, last = commit,
                         leader = null, sales, members } = {}) {
  const m = { id, raft_state, membership, term, commit_index: commit, last_applied: commit, last_index: last, leader };
  if (sales !== undefined) m.sales = sales;
  if (members !== undefined) m.members = members;
  return m;
}

/**
 * Un nodo de Erlang en el snapshot. `capacity`, la capacidad simulada como la
 * manda Lab.Snapshot (sin ella, como un nodo de antes de que existiera).
 * `readiness`, el pestillo de /ready (Health.gate/0; sin él, como antes de que existiera).
 */
export function node({ short, site = "principal", reachable = true, ready = true, flights = [], skew = 0, capacity, readiness } = {}) {
  const name = erl(short, site);
  if (!reachable) return { node: name, site, reachable: false };
  return {
    node: name, site, reachable: true, ready, uptime_ms: 60_000,
    clock: { now_ms: 0, skew_ms: skew, os_ms: 0 },
    connected: [], memory_mb: 80, processes: 500, run_queue: 0, alerts: 0, flights,
    ...(capacity === undefined ? {} : { capacity }),
    ...(readiness === undefined ? {} : { readiness }),
  };
}

/** La capacidad simulada de un nodo: 40/s por defecto, con la utilización dada. */
export function cap(utilization, { per_s = 40, rejected = 0, served = Math.round((per_s * 10 * utilization) / 100) } = {}) {
  return { per_s, utilization: per_s ? utilization : null, served, rejected, queue_ms: 0, window_s: 10 };
}

/** Un pod de la topología. Sin `short`, todavía no tiene IP. */
export function pod({ name, short = null, machine = "levantar-vuelo-raft-worker", site = "principal", ready = true,
                      terminating = false, waiting = null, restarts = 0, phase = "Running" } = {}) {
  const ip = short ? `10.244.${short}` : null;
  return {
    name: name ?? `${site === "contingencia" ? MAIN_APP + "-contingencia" : MAIN_APP}-${short ?? "nuevo"}`,
    machine, ip, erlang_node: short ? erl(short, site) : null, site, phase, ready, restarts, terminating, waiting,
  };
}

export function machine({ name, site = "principal", running = true, schedulable = true, ready = true } = {}) {
  return { name, site, control_plane: false, ready, running, schedulable, pod_cidr: null };
}

/**
 * Un frame `state`. `autoscale`, el HPA como lo manda Lab.Infra.Kind (sin él, como compose);
 * `autoscaler`, el autoescalador del lab (sin él, como una grabación de antes de que existiera).
 */
export function state({ lab_at, nodes = [], pods = [], machines = [], main, dr_link = "conectado", infra = "kind",
                        load = null, cluster = true, topology = true, autoscale, autoscaler } = {}) {
  const data = {
    infra, target: "http://localhost:4180", dr_target: "http://localhost:4181",
    cluster: cluster ? { observed_by: nodes[0]?.node ?? null, at: lab_at, nodes } : null,
    cluster_from: "principal", cluster_error: cluster ? null : "sin respuesta", cluster_at: lab_at,
    topology: topology ? { machines, pods, main: main === undefined ? { desired: pods.filter((p) => p.site === "principal").length, ready: pods.filter((p) => p.site === "principal" && p.ready).length } : main,
                           ...(autoscale === undefined ? {} : { autoscale }) } : null,
    topology_error: null, dr_link, poll_ms: 1000, load,
    ...(autoscaler === undefined ? {} : { autoscaler }),
    lab_at, lab_seq: ++seq,
  };
  return { kind: "state", lab_at, lab_seq: data.lab_seq, data };
}

/** Un frame `event` del cluster (`source: "cluster"`) o del lab. */
export function event(type, data = {}, { lab_at, node = null, source = "cluster" } = {}) {
  const ev = { source, type, data, lab_at, lab_seq: ++seq };
  if (node) ev.node = node;
  if (source === "cluster") ev.at = lab_at;
  return { kind: "event", lab_at, lab_seq: ev.lab_seq, data: ev };
}

export function chaos(action, params, lab_at, status = "empezó") {
  return event("chaos", { action, params, status }, { lab_at, source: "lab" });
}

/** Las estadísticas de carga de un segundo, con `by_flight` como en Lab.Load. */
export function loadStats(by_flight, lab_at, run = "LAB-12345") {
  const f = (o) => ({ rps: 0, ok: 0, rejected: 0, unavailable: 0, no_answer: 0, error: 0, p99_ms: 20, ...o });
  const by = Object.fromEntries(Object.entries(by_flight).map(([k, v]) => [k, f(v)]));
  const all = Object.values(by);
  const completed = all.reduce((a, x) => a + x.rps, 0);
  const p99 = Math.max(0, ...all.map((x) => x.p99_ms));
  return event("load_stats", { run, completed, skipped: 0, by_flight: by, latency_ms: { p50: Math.round(p99 / 3), p95: p99, p99, max: p99 } },
               { lab_at, source: "lab" });
}

/**
 * Un cluster típico: 3 nodos principales (1.2, 2.2, 3.2), contingencia (4.2)
 * y vuelos repartidos como en la maqueta. `leaders` dice qué nodo lidera cada
 * vuelo; todos tienen copia en los tres principales y en contingencia.
 * `overrides` pisa nodos (por ejemplo, uno caído) y `drop` saca nodos.
 */
export function cluster({ lab_at, leaders = { "LAB-12345-1": "1.2", "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" },
                          term = 1, sales = {}, down = [], unreachable = [], dropPods = [], extraPods = [],
                          podOverrides = {}, nodeReady = {}, drLag = 0, dr_link = "conectado", main, machinesOver = {},
                          cluster: clusterRead = true, autoscale, autoscaler, capacity = {}, load = null, readiness = {} } = {}) {
  const mains = ["1.2", "2.2", "3.2"];
  const machineOf = { "1.2": "levantar-vuelo-raft-worker", "2.2": "levantar-vuelo-raft-worker2",
                      "3.2": "levantar-vuelo-raft-worker3", "4.2": "levantar-vuelo-raft-worker4" };
  const flights = Object.keys(leaders);
  const membersOf = () => [...mains.map((s) => ({ node: erl(s), membership: "voter" })),
                           { node: erl("4.2", "contingencia"), membership: "non_voter" }];
  const flightsOn = (short, site) =>
    flights.map((id) => {
      const isLeader = leaders[id] === short;
      const leaderNode = leaders[id] && !down.includes(leaders[id]) ? erl(leaders[id]) : null;
      return member({
        id, term,
        raft_state: isLeader ? "leader" : site === "contingencia" ? "follower" : "follower",
        membership: site === "contingencia" ? "non_voter" : "voter",
        commit: 100, last: site === "contingencia" ? 100 - drLag : 100,
        leader: leaderNode,
        ...(isLeader ? { sales: sales[id] ?? { sold: 40, capacity: 100, status: "open" }, members: membersOf() } : {}),
      });
    });
  const nodes = [];
  for (const s of mains) {
    if (down.includes(s)) continue;
    if (unreachable.includes(s)) nodes.push(node({ short: s, reachable: false }));
    else nodes.push(node({ short: s, ready: nodeReady[s] ?? true, flights: flightsOn(s, "principal"), capacity: capacity[s], readiness: readiness[s] }));
  }
  if (!down.includes("4.2")) nodes.push(node({ short: "4.2", site: "contingencia", flights: flightsOn("4.2", "contingencia") }));

  const pods = [...mains, "4.2"]
    .filter((s) => !dropPods.includes(s))
    .map((s) => pod({ short: s, site: s === "4.2" ? "contingencia" : "principal", machine: machineOf[s], ...(podOverrides[s] ?? {}) }))
    .concat(extraPods);
  const machines = Object.entries(machineOf).map(([s, name]) =>
    machine({ name, site: s === "4.2" ? "contingencia" : "principal", ...(machinesOver[name] ?? {}) }));
  return state({ lab_at, nodes, pods, machines, main, dr_link, cluster: clusterRead, autoscale, autoscaler, load });
}

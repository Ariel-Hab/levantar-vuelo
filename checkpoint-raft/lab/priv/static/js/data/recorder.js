// La grabación del dashboard: los últimos 10 minutos de lo que llegó por
// /api/events, en memoria. Pausar y rebobinar es pedirle el estado en un
// instante t (spec §6). No toca la página: se prueba con node --test.
//
// Frame = { kind: "state" | "event", lab_at, lab_seq, data }
//   lab_at: la hora del lab (ordena la grabación; la de cada nodo puede mentir)
//   lab_seq: crece siempre; lo que llega con uno ya visto es un reenvío
//
// Los pedidos (`http`, `command`) llegan de a decenas por segundo: no se
// guardan sueltos sino contados por segundo, más una muestra para dibujar.

import { deriveEvents, transferReason } from "../model/derive.js";

const REQUEST_TYPES = new Set(["http", "command"]);
const SAMPLES_PER_SECOND = 20;
// Un leader_transfer explica los cambios de líder de su vuelo en los segundos
// de alrededor: el evento puede llegar antes o después del estado que muestra al líder nuevo
const TRANSFER_MS = 5_000;
const LEADER_TYPES = new Set(["leader_moved", "leader_lost", "leader_found"]);

/** Primer índice i en [lo, arr.length) con key(arr[i]) > t (búsqueda binaria). */
function upperBound(arr, lo, t, key) {
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(arr[mid]) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const at = (x) => x.lab_at;

export function createRecorder({ windowMs = 600_000, maxEvents = 100_000, derive = true } = {}) {
  let states = [];   // { lab_at, lab_seq, data }
  let events = [];   // el evento tal como llegó, con lab_at y lab_seq (y derived)
  let s0 = 0;        // primer estado vigente
  let e0 = 0;        // primer evento vigente
  let maxSeq = -Infinity;
  let latest = -Infinity;
  const requests = new Map(); // segundo → { http, command, samples }
  const firstSeen = new Map(); // nodo de Erlang → lab_at de la primera vez que respondió
  // Por vuelo, lo que reportó su líder cada vez que cambió: [{ lab_at, node, term, members }].
  // Un vuelo sin mayoría puede quedar minutos sin líder; la vista necesita saber quiénes eran sus miembros
  const leaderLog = new Map();

  function trim() {
    const limit = latest - windowMs;
    while (s0 < states.length && states[s0].lab_at < limit) s0++;
    while (e0 < events.length && events[e0].lab_at < limit) e0++;
    if (events.length - e0 > maxEvents) e0 = events.length - maxEvents;
    for (const sec of requests.keys()) if (sec * 1000 + 999 < limit) requests.delete(sec);
    // Compactar de vez en cuando, no en cada push
    if (s0 > 1000 && s0 > states.length / 2) { states = states.slice(s0); s0 = 0; }
    if (e0 > 10_000 && e0 > events.length / 2) { events = events.slice(e0); e0 = 0; }
  }

  function countRequest(ev) {
    const sec = Math.floor(ev.lab_at / 1000);
    let r = requests.get(sec);
    if (!r) requests.set(sec, (r = { http: {}, command: {}, samples: [] }));
    const flight = ev.data?.flight ?? "?";
    const key = ev.type === "http" ? ev.node ?? "?" : `${ev.data?.member ?? "?"}>${ev.data?.leader ?? "?"}`;
    const bucket = (r[ev.type][flight] ??= {});
    bucket[key] = (bucket[key] ?? 0) + 1;
    if (r.samples.length < SAMPLES_PER_SECOND) r.samples.push(ev);
  }

  function pushState(frame) {
    const prev = states.length > s0 ? states[states.length - 1] : null;
    const st = { lab_at: frame.lab_at, lab_seq: frame.lab_seq, data: frame.data };
    states.push(st);
    for (const n of frame.data?.cluster?.nodes ?? []) {
      if (n.reachable && !firstSeen.has(n.node)) firstSeen.set(n.node, frame.lab_at);
      if (!n.reachable) continue;
      for (const f of n.flights ?? []) {
        if (f.raft_state !== "leader" || !f.members) continue;
        const log = leaderLog.get(f.id) ?? [];
        const last = log.at(-1);
        const members = JSON.stringify(f.members);
        if (!last || last.node !== n.node || last.term !== f.term || last.membersJson !== members) {
          log.push({ lab_at: frame.lab_at, node: n.node, term: f.term, members: f.members, membersJson: members });
          leaderLog.set(f.id, log);
        }
      }
    }
    if (derive && prev) {
      const transfers = recent(frame.lab_at, (e) => e.type === "leader_transfer");
      const deleted = recent(frame.lab_at, (e) => e.type === "flight_deleted");
      for (const ev of deriveEvents({ ...prev.data, lab_at: prev.lab_at, lab_seq: prev.lab_seq },
                                    { ...frame.data, lab_at: frame.lab_at, lab_seq: frame.lab_seq }, { transfers, deleted })) {
        events.push(ev);
      }
    }
  }

  /** Los eventos de los últimos TRANSFER_MS antes de t que cumplen pred. */
  function recent(t, pred) {
    const out = [];
    for (let i = events.length - 1; i >= e0 && events[i].lab_at >= t - TRANSFER_MS; i--) if (pred(events[i])) out.unshift(events[i]);
    return out;
  }

  /** Un leader_transfer que llegó después del estado que ya mostraba al líder nuevo: marca ese cambio. */
  function markTransfer(tr) {
    for (const e of recent(tr.lab_at, (x) => x.derived && LEADER_TYPES.has(x.type) && !x.data.transfer)) {
      if (transferReason(e.type, e.data, [tr])) e.data = { ...e.data, transfer: tr.data.reason ?? "rebalance" };
    }
  }

  /**
   * Un flight_deleted que llegó después del estado que ya mostraba al vuelo sin
   * líder (se estaba borrando): ese cambio no fue una caída, se marca `deleted`.
   */
  function markDeleted(del) {
    for (const e of recent(del.lab_at, (x) => x.derived && LEADER_TYPES.has(x.type) && x.data.flight === del.data?.flight)) {
      e.data = { ...e.data, deleted: true };
    }
  }

  return {
    /** Agrega un frame. Devuelve false si se descartó (repetido o sin forma). */
    push(frame) {
      if (!frame || (frame.kind !== "state" && frame.kind !== "event") || typeof frame.lab_at !== "number") return false;
      if (typeof frame.lab_seq === "number") {
        if (frame.lab_seq <= maxSeq) return false;
        maxSeq = frame.lab_seq;
      }
      latest = Math.max(latest, frame.lab_at);

      if (frame.kind === "state") pushState(frame);
      else {
        const ev = { ...frame.data, lab_at: frame.lab_at, lab_seq: frame.lab_seq };
        if (REQUEST_TYPES.has(ev.type)) countRequest(ev);
        else {
          if (derive && ev.type === "leader_transfer") markTransfer(ev);
          if (derive && ev.type === "flight_deleted") markDeleted(ev);
          events.push(ev);
        }
      }
      trim();
      return true;
    },

    /** El estado (data) vigente en t: el último con lab_at <= t, o null. */
    stateAt(t) {
      const i = upperBound(states, s0, t, at) - 1;
      return i >= s0 ? { ...states[i].data, lab_at: states[i].lab_at, lab_seq: states[i].lab_seq } : null;
    },

    /** Estados con a <= lab_at <= b: [{ lab_at, lab_seq, data }]. */
    statesBetween(a, b) {
      const from = upperBound(states, s0, a - 1e-9, at);
      return states.slice(from, upperBound(states, s0, b, at));
    },

    /** Eventos con a < lab_at <= b, en el orden en que llegaron. */
    eventsBetween(a, b) {
      return events.slice(upperBound(events, e0, a, at), upperBound(events, e0, b, at));
    },

    /** Pedidos del segundo `sec` (lab_at / 1000): conteos y muestra. */
    requestsAt(sec) {
      return requests.get(sec) ?? { http: {}, command: {}, samples: [] };
    },

    /** Lo último que reportó el líder del vuelo hasta t: { lab_at, node, term, members } o null. */
    leaderAt(flight, t) {
      const log = leaderLog.get(flight);
      if (!log) return null;
      const i = upperBound(log, 0, t, at) - 1;
      return i >= 0 ? log[i] : null;
    },

    /** La primera vez que un nodo de Erlang respondió (o undefined). */
    nodeFirstSeen(erlangNode) {
      return firstSeen.get(erlangNode);
    },

    range() {
      const first = [states[s0]?.lab_at, events[e0]?.lab_at].filter((x) => x !== undefined);
      return { from: first.length ? Math.min(...first) : null, to: latest === -Infinity ? null : latest };
    },
  };
}

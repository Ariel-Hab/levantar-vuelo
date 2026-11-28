// Genera test/fixtures/sesiones/demo.json: una sesión sintética de 90 s para
// mirar el dashboard sin cluster (/?replay=demo) y para las pruebas del modelo.
// Tiene la forma de lo que graba `mix lab.record`, pero los datos son
// inventados: las sesiones reales (Fase K del plan) la complementan.
//
//   node test/js/make-demo.js
//
// Guion (segundos desde el inicio):
//   0-19  3 nodos principales (1.2, 2.2, 3.2) y contingencia (4.2); 6 vuelos con carga
//   19.5  el lab mata al líder de #2 (nodo 2.2)
//   20    2.2 cae: #5 ya tiene líder nuevo (3.2); #2 busca líder hasta el 23 (sin respuesta)
//   25    Kubernetes crea un pod nuevo (sin IP) → 27 IP 2.7 → 29 se une → 31 listo
//   32-34 2.7 entra a los grupos poniéndose al día, vota, y sale la copia perdida de 2.2
//   36    #4 se agota
//   49.5  el lab vacía worker 3: 3.2 se apaga (50-55) y se va (56); sus vuelos se mudan
//   51    pod de reemplazo, sin máquina → 52 worker 2 → 53 IP 2.9 → 55 se une → 57 listo
//   69.5  el lab corta el enlace con contingencia → 70 cortado; el atraso crece
//   75    el lab reabre worker 3

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { state, node, member, pod, machine, event, chaos, loadStats, erl, resetSeq } from "./builders.js";

const T0 = 1_795_000_000_000;
const SECONDS = 90;
const RUN = "LAB-12345";
const F = (n) => `${RUN}-${n}`;
const FLIGHTS = [1, 2, 3, 4, 5, 6].map(F);
const RPS = { [F(1)]: 9, [F(2)]: 5, [F(3)]: 8, [F(4)]: 12, [F(5)]: 6, [F(6)]: 4 };
const CAP = { [F(4)]: 150 };
const W = (n) => (n === 1 ? "levantar-vuelo-raft-worker" : `levantar-vuelo-raft-worker${n}`);
const at = (s) => T0 + Math.round(s * 1000);

// --- El estado en el segundo s ------------------------------------------------

function leadersAt(s) {
  const l = { [F(1)]: "1.2", [F(2)]: "2.2", [F(3)]: "3.2", [F(4)]: "1.2", [F(5)]: "2.2", [F(6)]: "3.2" };
  const term = Object.fromEntries(FLIGHTS.map((f) => [f, 1]));
  if (s >= 20) { l[F(5)] = "3.2"; term[F(5)] = 2; l[F(2)] = null; }
  if (s >= 23) { l[F(2)] = "1.2"; term[F(2)] = 2; }
  if (s >= 56) { l[F(3)] = "1.2"; l[F(6)] = "2.7"; l[F(5)] = "1.2"; term[F(3)] = 2; term[F(6)] = 2; term[F(5)] = 3; }
  return { l, term };
}

/** Los miembros de cada vuelo según el líder: [short, membership]. */
function membersAt(s) {
  let m = [["1.2", "voter"], ["2.2", "voter"], ["3.2", "voter"]];
  if (s >= 32) m.push(["2.7", "promotable"]);
  if (s >= 34) m = [["1.2", "voter"], ["2.7", "voter"], ["3.2", "voter"]];
  if (s >= 56) m = [["1.2", "voter"], ["2.7", "voter"], ["3.2", "voter"]];
  if (s >= 58) m = [["1.2", "voter"], ["2.7", "voter"], ["2.9", "promotable"]];
  if (s >= 60) m = [["1.2", "voter"], ["2.7", "voter"], ["2.9", "voter"]];
  return [...m, ["4.2", "non_voter"]];
}

const alive = (s) => [
  "1.2",
  ...(s < 20 ? ["2.2"] : []),
  ...(s >= 29 ? ["2.7"] : []),
  ...(s < 56 ? ["3.2"] : []),
  ...(s >= 55 ? ["2.9"] : []),
];
const ready = (short, s) => !((short === "2.7" && s < 31) || (short === "2.9" && s < 57));

function frameAt(s) {
  const { l, term } = leadersAt(s);
  const members = membersAt(s);
  const commit = (f) => 100 + Math.floor(s * RPS[f] * 0.8);
  const drFrozen = (f) => 100 + Math.floor(Math.min(s, 70) * RPS[f] * 0.8);
  const cap = (f) => CAP[f] ?? 300;
  const sold = (f) => Math.min(cap(f), 20 + Math.floor(s * RPS[f] * 0.3));
  const sales = (f) => ({ sold: sold(f), capacity: cap(f), status: sold(f) >= cap(f) ? "sold_out" : "open" });

  const nodes = alive(s).map((short) => node({
    short, ready: ready(short, s),
    flights: !ready(short, s) && short !== "2.7" ? [] : FLIGHTS
      .filter((f) => members.some(([m]) => m === short))
      .map((f) => member({
        id: f, term: term[f], commit: commit(f),
        raft_state: l[f] === short ? "leader" : "follower",
        membership: members.find(([m]) => m === short)[1],
        leader: l[f] ? erl(l[f]) : null,
        ...(l[f] === short ? { sales: sales(f), members: members.map(([m, t]) => ({ node: erl(m, m === "4.2" ? "contingencia" : "principal"), membership: t })) } : {}),
      })),
  }));
  nodes.push(node({
    short: "4.2", site: "contingencia",
    flights: FLIGHTS.map((f) => member({ id: f, term: term[f], membership: "non_voter", commit: drFrozen(f), last: drFrozen(f), leader: l[f] ? erl(l[f]) : null })),
  }));

  const pods = [pod({ short: "1.2", machine: W(1) })];
  if (s < 20) pods.push(pod({ short: "2.2", machine: W(2) }));
  if (s >= 25) pods.push(s < 27
    ? pod({ name: "levantar-vuelo-7f2k", machine: W(2), ready: false, waiting: "ContainerCreating", phase: "Pending" })
    : pod({ name: "levantar-vuelo-7f2k", short: "2.7", machine: W(2), ready: s >= 31 }));
  if (s < 56) pods.push(pod({ short: "3.2", machine: W(3), terminating: s >= 50 }));
  if (s >= 51) pods.push(s < 52 ? pod({ name: "levantar-vuelo-9x3c", machine: null, ready: false, phase: "Pending" })
    : s < 53 ? pod({ name: "levantar-vuelo-9x3c", machine: W(2), ready: false, waiting: "ContainerCreating", phase: "Pending" })
    : pod({ name: "levantar-vuelo-9x3c", short: "2.9", machine: W(2), ready: s >= 57 }));
  pods.push(pod({ short: "4.2", site: "contingencia", machine: W(4) }));

  const machines = [1, 2, 3].map((n) => machine({ name: W(n), schedulable: !(n === 3 && s >= 50 && s < 75) }))
    .concat(machine({ name: W(4), site: "contingencia" }));
  const mainPods = pods.filter((p) => p.site === "principal" && !p.terminating);
  return state({
    lab_at: at(s), nodes, pods, machines, dr_link: s >= 70 ? "cortado" : "conectado",
    main: { desired: 3, ready: mainPods.filter((p) => p.ready).length },
    load: { status: "running", run: RUN, flights: FLIGHTS },
  });
}

// --- Eventos -------------------------------------------------------------------

function loadAt(s) {
  const by = {};
  for (const f of FLIGHTS) {
    const r = RPS[f];
    const soldOut = f === F(4) && s >= 36;
    const noAnswer = (f === F(2) && s >= 20 && s < 23) ? r : ([F(3), F(5), F(6)].includes(f) && s === 56 ? 1 : 0);
    by[f] = { rps: r, ok: soldOut ? 0 : r - noAnswer, rejected: soldOut ? r : 0, no_answer: noAnswer };
  }
  return loadStats(by, at(s + 0.9), RUN);
}

function requestsAt(s) {
  const { l } = leadersAt(s);
  const entries = alive(s).filter((x) => ready(x, s));
  const out = [];
  FLIGHTS.forEach((f, i) => {
    for (let k = 0; k < 2; k++) {
      const entry = entries[(i + k + s) % entries.length];
      const t = at(s + 0.1 + 0.4 * k + i * 0.05);
      const leader = l[f];
      out.push(event("http", { method: "POST", path: `/flights/${f}/reservations`, status: leader ? 201 : 503, ms: 12, flight: f },
                     { lab_at: t, node: erl(entry) }));
      if (leader) {
        out.push(event("command", { flight: f, op: "reserve", member: erl(entry), leader: erl(leader), result: "ok", ms: 8 },
                       { lab_at: t + 1, node: erl(entry) }));
      }
    }
  });
  return out;
}

const scripted = {
  0: () => [event("load", { status: "corriendo", run: RUN, flights: FLIGHTS }, { lab_at: at(0.2), source: "lab" })],
  19: () => [chaos("kill_leader", { flight: F(2) }, at(19.5))],
  20: () => [
    chaos("kill_leader", { flight: F(2) }, at(20.1), "ok"),
    event("node_down", { peer: erl("2.2") }, { lab_at: at(20.2), node: erl("1.2") }),
    event("raft_state", { flight: F(5), state: "leader" }, { lab_at: at(20.3), node: erl("3.2") }),
  ],
  23: () => [event("raft_state", { flight: F(2), state: "leader" }, { lab_at: at(23.1), node: erl("1.2") })],
  29: () => [event("node_up", { peer: erl("2.7") }, { lab_at: at(29.1), node: erl("1.2") })],
  32: () => FLIGHTS.map((f, i) => event("membership", { flight: f, action: "add", peer: erl("2.7"), membership: "promotable", reason: "repair" }, { lab_at: at(32.1 + i * 0.01), node: erl("1.2") })),
  34: () => FLIGHTS.map((f, i) => event("membership", { flight: f, action: "remove", peer: erl("2.2"), reason: "repair" }, { lab_at: at(34.1 + i * 0.01), node: erl("1.2") })),
  49: () => [chaos("drain_machine", { machine: W(3) }, at(49.5))],
  56: () => [
    event("node_down", { peer: erl("3.2") }, { lab_at: at(56.1), node: erl("1.2") }),
    event("raft_state", { flight: F(3), state: "leader" }, { lab_at: at(56.2), node: erl("1.2") }),
    event("raft_state", { flight: F(5), state: "leader" }, { lab_at: at(56.2), node: erl("1.2") }),
    event("raft_state", { flight: F(6), state: "leader" }, { lab_at: at(56.2), node: erl("2.7") }),
    chaos("drain_machine", { machine: W(3) }, at(56.5), "ok"),
  ],
  69: () => [chaos("cut_dr", {}, at(69.5))],
  70: () => [chaos("cut_dr", {}, at(70.1), "ok")],
  75: () => [chaos("uncordon_machine", { machine: W(3) }, at(75.1)), chaos("uncordon_machine", { machine: W(3) }, at(75.4), "ok")],
};

// --- Armar y escribir ---------------------------------------------------------------

resetSeq();
const frames = [];
for (let s = 0; s < SECONDS; s++) {
  // Las etapas en orden de tiempo: lab_seq tiene que crecer con lab_at
  const batch = [frameAt(s), ...(scripted[s]?.() ?? []), ...requestsAt(s), loadAt(s)];
  frames.push(...batch);
}
frames.sort((a, b) => a.lab_at - b.lab_at);
let seq = 0;
for (const f of frames) f.lab_seq = f.data.lab_seq = ++seq;

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "sesiones", "demo.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ recorded_at: T0, infra: "kind", seconds: SECONDS, synthetic: true, frames }));
console.log(`${frames.length} frames en ${out}`);

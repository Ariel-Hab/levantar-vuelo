import { test } from "node:test";
import assert from "node:assert/strict";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { buildView } from "../../priv/static/js/model/view.js";
import { eventLine, isUserAction, aboutCard, aboutFlight } from "../../priv/static/js/model/eventText.js";
import { cluster, erl, resetSeq } from "./builders.js";

resetSeq();
const r = createRecorder();
r.push(cluster({ lab_at: 1000 }));
const v = buildView(r, 1000);
const line = (type, data, extra = {}) => eventLine({ type, data, lab_at: 1, lab_seq: 1, ...extra }, v);

test("las acciones del usuario y lo que pasó en el sistema se distinguen", () => {
  assert.equal(line("chaos", { action: "cut_dr", status: "empezó" }).side, "usuario");
  assert.equal(line("dr_cut", {}).side, "sistema");
  assert.equal(line("raft_state", { flight: "LAB-12345-1", state: "candidate" }, { node: erl("1.2") }).side, "otro");
  assert.ok(isUserAction({ type: "load", data: { status: "corriendo" } }));
  assert.ok(!isUserAction({ type: "chaos", data: { status: "ok" } }));
});

test("capacidad, autoescalador y ritmo de la carga", () => {
  assert.equal(line("autoscaler", { decision: "queda", avg: 50, pods: 3, current: 3, desired: 3, target: 60, why: "ya tiene los pods que quiere" }).text,
               "Autoescalador: 50 % con 3 pods (objetivo 60 %) → quiere 3; se queda en 3: ya tiene los pods que quiere");
  assert.equal(line("autoscaler", { decision: "error", avg: 90, pods: 3, current: 3, desired: 5, target: 60, why: "no pudo escalar: x" }).tone, "bad");
  assert.equal(line("autoscaler_scale", { from: 3, to: 4, avg: 85, desired: 5, target: 60 }).side, "sistema");
  assert.equal(line("capacity", { per_s: 40, source: "set" }, { node: erl("1.2") }).text, "El nodo 1.2 atiende hasta 40 pedidos/s (capacidad simulada)");
  assert.equal(line("capacity", { per_s: 0, source: "set" }, { node: erl("1.2") }).text, "El nodo 1.2 atiende sin límite (capacidad simulada)");
  // Con la vista, la frase del globo; sin ella, la del historial
  assert.equal(line("load", { status: "ritmo", rate: 120, before: 60 }).text, "La carga pasa a 120 pedidos/s.");
  assert.equal(eventLine({ type: "load", data: { status: "ritmo", rate: 120, before: 60 }, lab_at: 1 }, null).text, "Carga: 120 pedidos/s (antes 60)");
  assert.ok(isUserAction({ type: "load", data: { status: "ritmo" } }));
});

test("frases por tipo", () => {
  assert.equal(line("raft_state", { flight: "LAB-12345-1", state: "candidate" }, { node: erl("1.2") }).text,
               "345-1: el nodo 1.2 pasó a candidato");
  assert.equal(line("chaos", { action: "scale", params: { replicas: 3 }, status: "ok", ms: 1200 }).text,
               "Pediste 3 pods principales: listo (1.2 s)");
  assert.equal(line("pod_gone", { pod: "p", after_terminating: false }).tone, "bad");
  assert.equal(line("load_stats", {}), null);
  assert.match(line("leader_lost", { flight: "LAB-12345-2" }).text, /se quedó sin líder/);
});

test("qué eventos son de un vuelo o de una tarjeta", () => {
  const card = v.cards.find((c) => c.short === "2.2");
  assert.ok(aboutCard({ type: "node_down", node: erl("1.2"), data: { peer: erl("2.2") } }, card));
  assert.ok(aboutCard({ type: "chaos", data: { params: { machine: card.machine } } }, card));
  assert.ok(!aboutCard({ type: "node_down", node: erl("1.2"), data: { peer: erl("3.2") } }, card));
  assert.ok(aboutFlight({ data: { flight: "F" } }, "F"));
});

test("pases de liderazgo y rebalanceo: se leen distinto de una caída o una reparación", () => {
  const t = (from, to, reason) => line("leader_transfer", { flight: "LAB-12345-1", from: erl(from), to: erl(to), reason }, { node: erl(from) });
  assert.equal(t("1.2", "2.2", "rebalance").text, "345-1: el líder pasó de 1.2 a 2.2 (rebalanceo).");
  assert.equal(t("1.2", "2.2", "shutdown").text, "345-1: el líder pasó de 1.2 a 2.2 (se apaga 1.2).");
  assert.equal(t("1.2", "2.2", "rebalance").side, "sistema");
  assert.match(line("membership", { flight: "LAB-12345-1", action: "add", peer: erl("2.2"), reason: "rebalance" }).text, /\(rebalanceo\)/);
  assert.doesNotMatch(line("membership", { flight: "LAB-12345-1", action: "add", peer: erl("2.2"), reason: "repair" }).text, /rebalanceo/);
  // El cambio de líder deducido de un pase no se lee como una caída
  const lost = line("leader_lost", { flight: "LAB-12345-1", from: erl("1.2"), transfer: "rebalance" });
  assert.equal(lost.tone, "event");
  assert.doesNotMatch(lost.text, /se quedó sin líder/);
  assert.match(line("leader_moved", { flight: "LAB-12345-1", to: erl("2.2"), term: 3, transfer: "shutdown" }).text,
               /el líder se mudó al nodo 2\.2 \(término 3\), porque el líder anterior se apaga/);
});

test("vuelos borrados y el pestillo de /ready", () => {
  assert.equal(line("flight_deleted", { flight: "LAB-12345-1", mode: "orderly" }).text, "Se borró 345-1: cada miembro aplicó el comando de borrarse");
  assert.match(line("flight_deleted", { flight: "LAB-12345-1", mode: "forced" }).text, /a la fuerza: no tenía mayoría/);
  // Un cambio de líder deducido mientras se borraba el vuelo no se muestra
  assert.equal(line("leader_lost", { flight: "LAB-12345-1", from: erl("1.2"), deleted: true }), null);

  const ready = (data) => line("readiness", data, { node: erl("2.2") });
  assert.equal(ready({ status: "waiting", reason: "repairs", pending: 7 }).text,
               "El nodo 2.2 arrancó, pero no se declara listo: espera que se reparen 7 vuelos");
  assert.equal(ready({ status: "waiting", reason: "repairs", pending: 7 }).side, "sistema");
  assert.equal(ready({ status: "ready", waited_ms: 23_400 }).text, "El nodo 2.2 se declaró listo: no quedan vuelos por reparar (esperó 23 s)");
  assert.equal(ready({ status: "timeout", waited_ms: 180_000, pending: 2 }).tone, "bad");
  assert.match(ready({ status: "timeout", waited_ms: 180_000, pending: 2 }).text, /sin esperar más \(180 s\): quedaban 2 vuelos por reparar/);
  // Sin la vista (o sin globo), la frase del historial
  assert.equal(eventLine({ type: "readiness", node: erl("2.2"), data: { status: "ready", waited_ms: 0 } }, null).text,
               "El nodo 2.2 se declaró listo: no quedan vuelos por reparar");
  assert.equal(line("load", { status: "borrando", flights: 12 }).text, "Antes de arrancar, la carga borra 12 vuelos de cargas anteriores.");
  assert.equal(line("chaos", { action: "delete_old_flights", params: {}, status: "empezó" }).text, "Pediste borrar los vuelos de cargas anteriores.");
});

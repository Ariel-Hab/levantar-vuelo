import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveEvents } from "../../priv/static/js/model/derive.js";
import { cluster, pod, erl, state, node, member } from "./builders.js";

const types = (evs) => evs.map((e) => e.type).sort();

test("estados iguales: nada", () => {
  const a = cluster({ lab_at: 1000 }).data;
  const b = cluster({ lab_at: 2000 }).data;
  assert.deepEqual(deriveEvents(a, b), []);
});

test("un pod nuevo, uno que se empieza a borrar y uno que ya no está", () => {
  const a = cluster({ lab_at: 1000 }).data;
  const b = cluster({ lab_at: 2000, extraPods: [pod({ name: "levantar-vuelo-nuevo" })],
                      podOverrides: { "2.2": { terminating: true } } }).data;
  const evs = deriveEvents(a, b);
  assert.deepEqual(types(evs), ["pod_new", "pod_terminating"]);
  assert.equal(evs.find((e) => e.type === "pod_new").data.pod, "levantar-vuelo-nuevo");
  assert.equal(evs.find((e) => e.type === "pod_terminating").data.erlang_node, erl("2.2"));

  const c = cluster({ lab_at: 3000, extraPods: [pod({ name: "levantar-vuelo-nuevo" })], dropPods: ["2.2"], down: ["2.2"] }).data;
  const gone = deriveEvents(b, c).find((e) => e.type === "pod_gone");
  assert.equal(gone.data.after_terminating, true);

  // Sin pasar por "se está borrando": se fue de golpe
  const d = cluster({ lab_at: 2000, dropPods: ["3.2"], down: ["3.2"] }).data;
  assert.equal(deriveEvents(a, d).find((e) => e.type === "pod_gone").data.after_terminating, false);
});

test("todos llevan derived, source y la hora del estado nuevo", () => {
  const a = cluster({ lab_at: 1000 }).data;
  const b = cluster({ lab_at: 2000, extraPods: [pod({ name: "x" })] }).data;
  const [e] = deriveEvents(a, b);
  assert.equal(e.derived, true);
  assert.equal(e.source, "derivado");
  assert.equal(e.lab_at, 2000);
  assert.equal(e.lab_seq, b.lab_seq);
});

test("máquinas: cerrada, reabierta, apagada, prendida", () => {
  const w2 = "levantar-vuelo-raft-worker2";
  const a = cluster({ lab_at: 1000 }).data;
  const b = cluster({ lab_at: 2000, machinesOver: { [w2]: { schedulable: false } } }).data;
  assert.deepEqual(types(deriveEvents(a, b)), ["machine_cordoned"]);
  assert.deepEqual(types(deriveEvents(b, a)), ["machine_uncordoned"]);
  const c = cluster({ lab_at: 2000, machinesOver: { [w2]: { running: false } } }).data;
  assert.deepEqual(types(deriveEvents(a, c)), ["machine_stopped"]);
  assert.deepEqual(types(deriveEvents(c, a)), ["machine_started"]);
});

test("el enlace con contingencia", () => {
  const a = cluster({ lab_at: 1000 }).data;
  const b = cluster({ lab_at: 2000, dr_link: "cortado" }).data;
  assert.deepEqual(types(deriveEvents(a, b)), ["dr_cut"]);
  assert.deepEqual(types(deriveEvents(b, a)), ["dr_healed"]);
});

test("líderes: se mudó, se perdió, se encontró", () => {
  const a = cluster({ lab_at: 1000 }).data;
  const moved = cluster({ lab_at: 2000, term: 2, leaders: { "LAB-12345-1": "3.2", "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }).data;
  const [m] = deriveEvents(a, moved);
  assert.equal(m.type, "leader_moved");
  assert.deepEqual(m.data, { flight: "LAB-12345-1", from: erl("1.2"), to: erl("3.2"), term: 2 });

  const lost = cluster({ lab_at: 2000, leaders: { "LAB-12345-1": null, "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }).data;
  assert.deepEqual(deriveEvents(a, lost).map((e) => [e.type, e.data.flight]), [["leader_lost", "LAB-12345-1"]]);
  assert.deepEqual(deriveEvents(lost, a).map((e) => [e.type, e.data.flight]), [["leader_found", "LAB-12345-1"]]);
});

test("nodos de Erlang que se van, vuelven o dejan de contestar", () => {
  const a = cluster({ lab_at: 1000 }).data;
  const b = cluster({ lab_at: 2000, down: ["2.2"], leaders: { "LAB-12345-1": "1.2", "LAB-12345-2": null, "LAB-12345-3": "3.2" } }).data;
  assert.ok(types(deriveEvents(a, b)).includes("node_left"));
  assert.ok(types(deriveEvents(b, a)).includes("node_joined"));
  const c = cluster({ lab_at: 2000, unreachable: ["3.2"], leaders: { "LAB-12345-1": "1.2", "LAB-12345-2": "2.2", "LAB-12345-3": null } }).data;
  assert.ok(types(deriveEvents(a, c)).includes("node_unreachable"));
});

test("sin topología o sin cluster en uno de los dos, no se inventan cambios", () => {
  const a = cluster({ lab_at: 1000 }).data;
  const b = { ...cluster({ lab_at: 2000 }).data, topology: null, cluster: null };
  assert.deepEqual(deriveEvents(a, b), []);
  assert.deepEqual(deriveEvents(b, a), []);
});

test("dos líderes a la vez: split_brain al aparecer, split_healed al volver a uno", () => {
  const one = state({ lab_at: 1000, nodes: [
    node({ short: "1.2", flights: [member({ id: "F", raft_state: "leader", term: 1 })] }),
    node({ short: "4.2", site: "contingencia", flights: [member({ id: "F", membership: "non_voter", term: 1 })] }),
  ] }).data;
  const two = state({ lab_at: 2000, nodes: [
    node({ short: "1.2", flights: [member({ id: "F", raft_state: "leader", term: 1 })] }),
    node({ short: "4.2", site: "contingencia", flights: [member({ id: "F", raft_state: "leader", term: 2 })] }),
  ] }).data;
  const [e] = deriveEvents(one, two).filter((x) => x.type === "split_brain");
  assert.deepEqual(e.data.leaders.map((l) => l.term), [1, 2]);
  assert.ok(deriveEvents(two, one).some((x) => x.type === "split_healed"));
});

test("un cambio de líder que explica un leader_transfer lleva su motivo: no es una caída", () => {
  const a = cluster({ lab_at: 1000 }).data;
  const moved = cluster({ lab_at: 2000, term: 2, leaders: { "LAB-12345-1": "3.2", "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }).data;
  const pase = (reason, to = "3.2") => [{ type: "leader_transfer", data: { flight: "LAB-12345-1", from: erl("1.2"), to: erl(to), reason } }];
  assert.equal(deriveEvents(a, moved, { transfers: pase("rebalance") })[0].data.transfer, "rebalance");
  assert.equal(deriveEvents(a, moved, { transfers: pase("shutdown") })[0].data.transfer, "shutdown");
  assert.equal(deriveEvents(a, moved)[0].data.transfer, undefined, "sin pase, es una elección");
  assert.equal(deriveEvents(a, moved, { transfers: pase("rebalance", "2.2") })[0].data.transfer, undefined, "un pase a otro nodo no lo explica");
  // A mitad del pase, un instante sin líder
  const lost = cluster({ lab_at: 2000, leaders: { "LAB-12345-1": null, "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }).data;
  assert.deepEqual(deriveEvents(a, lost, { transfers: pase("rebalance") }).map((e) => [e.type, e.data.transfer]), [["leader_lost", "rebalance"]]);
});

test("un vuelo borrado no se queda sin líder: deja de existir", () => {
  const a = cluster({ lab_at: 1000 }).data;
  // Ningún nodo lo tiene y los que lo tenían siguen contestando: se borró
  const b = cluster({ lab_at: 2000, leaders: { "LAB-12345-1": "1.2", "LAB-12345-3": "3.2" } }).data;
  assert.deepEqual(deriveEvents(a, b).filter((e) => e.type === "leader_lost"), []);

  // Con su evento flight_deleted, tampoco cuando todavía queda algún resto
  const c = cluster({ lab_at: 2000, leaders: { "LAB-12345-1": "1.2", "LAB-12345-2": null, "LAB-12345-3": "3.2" } }).data;
  assert.equal(deriveEvents(a, c).filter((e) => e.type === "leader_lost").length, 1);
  const deleted = [{ type: "flight_deleted", data: { flight: "LAB-12345-2" } }];
  assert.deepEqual(deriveEvents(a, c, { deleted }).filter((e) => e.type === "leader_lost"), []);

  // Si desaparece porque no contestan sus nodos, sí es perder el líder
  const d = cluster({ lab_at: 2000, unreachable: ["1.2", "2.2", "3.2"], down: ["4.2"] }).data;
  assert.equal(deriveEvents(a, d).filter((e) => e.type === "leader_lost").length, 3);
});

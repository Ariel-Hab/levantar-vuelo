import { test } from "node:test";
import assert from "node:assert/strict";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { cluster, event, pod, erl, resetSeq } from "./builders.js";

test("stateAt: el último estado con lab_at <= t", () => {
  resetSeq();
  const rec = createRecorder();
  assert.equal(rec.stateAt(5000), null);
  rec.push(cluster({ lab_at: 1000 }));
  rec.push(cluster({ lab_at: 2000 }));
  assert.equal(rec.stateAt(999), null);
  assert.equal(rec.stateAt(1000).lab_at, 1000);
  assert.equal(rec.stateAt(1999).lab_at, 1000);
  assert.equal(rec.stateAt(2500).lab_at, 2000);
  assert.deepEqual(rec.range(), { from: 1000, to: 2000 });
});

test("al reconectar, lo que ya se vio (lab_seq menor o igual) se descarta", () => {
  resetSeq();
  const rec = createRecorder();
  const a = event("node_down", { peer: "x" }, { lab_at: 1000 });
  const b = event("node_up", { peer: "x" }, { lab_at: 1100 });
  assert.equal(rec.push(a), true);
  assert.equal(rec.push(b), true);
  assert.equal(rec.push(a), false);
  assert.equal(rec.eventsBetween(0, 5000).length, 2);
});

test("eventsBetween(a, b): a < lab_at <= b, en orden", () => {
  resetSeq();
  const rec = createRecorder();
  for (const at of [1000, 1500, 1500, 2000]) rec.push(event("x", {}, { lab_at: at }));
  assert.deepEqual(rec.eventsBetween(1000, 2000).map((e) => e.lab_at), [1500, 1500, 2000]);
  assert.deepEqual(rec.eventsBetween(0, 1499).map((e) => e.lab_at), [1000]);
});

test("la ventana: se descarta lo que tiene más de windowMs respecto de lo último", () => {
  resetSeq();
  const rec = createRecorder({ windowMs: 1000 });
  rec.push(cluster({ lab_at: 1000 }));
  rec.push(event("x", {}, { lab_at: 1200 }));
  rec.push(cluster({ lab_at: 2000 }));
  rec.push(event("y", {}, { lab_at: 2500 }));
  assert.equal(rec.stateAt(1999), null, "el estado de 1000 quedó afuera");
  assert.deepEqual(rec.eventsBetween(0, 3000).map((e) => e.type), ["y"]);
  assert.equal(rec.range().from, 2000);
});

test("maxEvents: se descartan los más viejos", () => {
  resetSeq();
  const rec = createRecorder({ maxEvents: 3 });
  for (let i = 1; i <= 5; i++) rec.push(event("e" + i, {}, { lab_at: i * 100 }));
  assert.deepEqual(rec.eventsBetween(0, 1000).map((e) => e.type), ["e3", "e4", "e5"]);
});

test("los pedidos (http, command) se agregan por segundo, con una muestra de hasta 20", () => {
  resetSeq();
  const rec = createRecorder();
  for (let i = 0; i < 30; i++) {
    rec.push(event("http", { method: "POST", path: "/x", status: 200, ms: 3, flight: "F1" }, { lab_at: 5000 + i, node: "levantar@10.244.1.2" }));
    rec.push(event("command", { flight: "F1", op: "reserve", member: "levantar@10.244.1.2", leader: "levantar@10.244.2.2", result: "ok", ms: 2 },
                   { lab_at: 5000 + i, node: "levantar@10.244.1.2" }));
  }
  rec.push(event("http", { status: 503, flight: "F2" }, { lab_at: 5500, node: "levantar@10.244.3.2" }));
  const r = rec.requestsAt(5);
  assert.deepEqual(r.http, { F1: { "levantar@10.244.1.2": 30 }, F2: { "levantar@10.244.3.2": 1 } });
  assert.deepEqual(r.command, { F1: { "levantar@10.244.1.2>levantar@10.244.2.2": 30 } });
  assert.equal(r.samples.length, 20);
  assert.equal(rec.eventsBetween(0, 10_000).length, 0, "no se guardan como eventos sueltos");
  assert.deepEqual(rec.requestsAt(6), { http: {}, command: {}, samples: [] });
});

test("cada estado nuevo se compara con el anterior y se guardan los eventos deducidos", () => {
  resetSeq();
  const rec = createRecorder();
  rec.push(cluster({ lab_at: 1000 }));
  rec.push(cluster({ lab_at: 2000, extraPods: [pod({ name: "nuevo" })] }));
  const [e] = rec.eventsBetween(0, 3000);
  assert.equal(e.type, "pod_new");
  assert.equal(e.derived, true);
});

test("statesBetween y la primera vez que se vio un nodo de Erlang", () => {
  resetSeq();
  const rec = createRecorder();
  rec.push(cluster({ lab_at: 1000, down: ["3.2"], leaders: { F: "1.2" } }));
  rec.push(cluster({ lab_at: 2000, leaders: { F: "1.2" } }));
  assert.deepEqual(rec.statesBetween(1000, 2000).map((s) => s.lab_at), [1000, 2000]);
  assert.equal(rec.nodeFirstSeen("levantar@10.244.1.2"), 1000);
  assert.equal(rec.nodeFirstSeen("levantar@10.244.3.2"), 2000);
  assert.equal(rec.nodeFirstSeen("levantar@10.244.9.9"), undefined);
});

test("ignora frames sin forma conocida", () => {
  const rec = createRecorder();
  assert.equal(rec.push(null), false);
  assert.equal(rec.push({ kind: "otro", lab_at: 1 }), false);
});

test("un leader_transfer marca el cambio de líder, llegue antes o después del estado que lo muestra", () => {
  const moved = { "LAB-12345-1": "3.2", "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" };
  const pase = (lab_at) => event("leader_transfer", { flight: "LAB-12345-1", from: erl("1.2"), to: erl("3.2"), reason: "rebalance" },
                                 { lab_at, node: erl("1.2") });
  const transferOf = (rec) => rec.eventsBetween(0, 5000).find((e) => e.type === "leader_moved").data.transfer;

  resetSeq();
  const antes = createRecorder();
  antes.push(cluster({ lab_at: 1000 }));
  antes.push(pase(1500));
  antes.push(cluster({ lab_at: 2000, term: 2, leaders: moved }));
  assert.equal(transferOf(antes), "rebalance");

  resetSeq();
  const despues = createRecorder();
  despues.push(cluster({ lab_at: 1000 }));
  despues.push(cluster({ lab_at: 2000, term: 2, leaders: moved }));
  despues.push(pase(2100));
  assert.equal(transferOf(despues), "rebalance");

  // Sin pase (o con uno de hace más de 5 s), es una elección
  resetSeq();
  const viejo = createRecorder();
  viejo.push(pase(100));
  viejo.push(cluster({ lab_at: 6000 }));
  viejo.push(cluster({ lab_at: 7000, term: 2, leaders: moved }));
  assert.equal(viejo.eventsBetween(0, 8000).find((e) => e.type === "leader_moved").data.transfer, undefined);
});

test("un flight_deleted que llega después marca el cambio de líder de ese vuelo: no fue una caída", () => {
  resetSeq();
  const rec = createRecorder();
  rec.push(cluster({ lab_at: 1000 }));
  // El líder ya no está (se está borrando), pero queda una copia en el estado
  rec.push(cluster({ lab_at: 2000, leaders: { "LAB-12345-1": "1.2", "LAB-12345-2": null, "LAB-12345-3": "3.2" } }));
  const lost = rec.eventsBetween(1000, 2000).find((e) => e.type === "leader_lost");
  assert.equal(lost.data.flight, "LAB-12345-2");
  rec.push(event("flight_deleted", { flight: "LAB-12345-2", mode: "orderly" }, { lab_at: 2300, node: erl("1.2") }));
  assert.equal(lost.data.deleted, true);
  // Y si el evento llega antes del estado, el cambio ni se deduce
  rec.push(event("flight_deleted", { flight: "LAB-12345-3", mode: "orderly" }, { lab_at: 2400, node: erl("1.2") }));
  rec.push(cluster({ lab_at: 3000, leaders: { "LAB-12345-1": "1.2", "LAB-12345-3": null } }));
  assert.equal(rec.eventsBetween(2400, 3000).filter((e) => e.type === "leader_lost").length, 0);
});

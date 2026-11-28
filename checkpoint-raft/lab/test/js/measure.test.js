import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { measure, MEASURE_NAMES } from "../../priv/static/js/model/measure.js";
import { cluster, event, chaos, pod, erl, resetSeq, cap, loadStats } from "./builders.js";

const demo = JSON.parse(readFileSync(new URL("../fixtures/sesiones/demo.json", import.meta.url), "utf8"));
const rec = createRecorder();
for (const f of demo.frames) rec.push(f);
const T = (s) => demo.recorded_at + s * 1000;
const m = (name, from, to, extra = {}) => measure(name, rec, { from: T(from), to: T(to), ...extra });

test("están las 18 medidas de la spec", () => {
  assert.deepEqual(MEASURE_NAMES.sort(), ["atraso_contingencia", "autoescalador", "deteccion_erlang_s", "deteccion_k8s_s", "deteccion_raft_s",
    "escalado_s", "nodo_caliente", "pedidos_por_lider", "pedidos_por_nodo", "rebalanceo", "rechazados", "reemplazo_pod_s",
    "sin_lider_s", "sin_quorum", "sin_respuesta", "termino", "utilizacion_por_nodo", "ventas_perdidas"]);
});

test("autoescalador del lab: cuándo y con cuánto subió, hasta cuántos pods, y la utilización de cada nodo", () => {
  resetSeq();
  const r = createRecorder();
  const caps = (a, b, c) => ({ "1.2": cap(a), "2.2": cap(b), "3.2": cap(c) });
  const check = (lab_at, data) => event("autoscaler", { target: 60, ...data }, { lab_at, source: "lab" });
  r.push(cluster({ lab_at: 1000, capacity: caps(50, 50, 50) }));
  r.push(check(2000, { decision: "queda", avg: 50, current: 3, desired: 3 }));
  r.push(event("load", { status: "ritmo", rate: 120, before: 60 }, { lab_at: 10_000, source: "lab" }));
  r.push(cluster({ lab_at: 20_000, capacity: caps(100, 95, 90) }));
  r.push(check(20_500, { decision: "sube", avg: 95, current: 3, desired: 5, to: 4 }));
  r.push(event("autoscaler_scale", { from: 3, to: 4, avg: 95, desired: 5, target: 60 }, { lab_at: 20_600, source: "lab" }));
  r.push(event("autoscaler_scale", { from: 4, to: 5, avg: 75, desired: 5, target: 60 }, { lab_at: 50_600, source: "lab" }));
  r.push(cluster({ lab_at: 90_000, capacity: caps(60, 55, 65) }));
  r.push(check(90_500, { decision: "queda", avg: 60, current: 5, desired: 5, why: "dentro de la tolerancia (±10 % del objetivo)" }));

  const a = measure("autoescalador", r, { from: 1000, to: 95_000 });
  assert.equal(a.valor, 5);
  assert.equal(a.texto, "con 3 pods al 95 % quiso 5 a los 10,6 s de cambiar la carga; subió de a uno hasta 5 pods; la última cuenta dio 60 % con 5 pods (objetivo 60 %)");
  const u = measure("utilizacion_por_nodo", r, { from: 1000, to: 95_000 });
  assert.equal(u.texto, "al decidir subir 1.2: 100 % · 2.2: 95 % · 3.2: 90 %; al final 1.2: 60 % · 2.2: 55 % · 3.2: 65 %");
  assert.equal(measure("autoescalador", createRecorder(), { from: 0, to: 1 }).valor, null);
});

test("rechazos por saturación y el nodo del vuelo caliente", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000, capacity: { "1.2": cap(100, { rejected: 300 }), "2.2": cap(30), "3.2": cap(20) } }));
  const stats = (lab_at) => {
    const e = loadStats({ "LAB-12345-1": { rps: 75, ok: 40, unavailable: 35, saturated: 35 }, "LAB-12345-2": { rps: 15, ok: 15 } }, lab_at);
    e.data.data.by_category = { ok: 55, "503:saturated": 35 };
    return e;
  };
  r.push(stats(2000));
  r.push(stats(3000));
  assert.equal(measure("rechazados", r, { from: 1000, to: 3500 }).texto, "70 de 180 pedidos rechazados por saturación; el que más, #1 con 70");
  const hot = measure("nodo_caliente", r, { from: 1000, to: 3500 });
  assert.equal(hot.valor, 100);
  assert.equal(hot.texto, "el vuelo caliente (#1) lo atiende el nodo 1.2: ocupado 100 %, rechazó 300 pedidos en los últimos 10 s; los otros 2 nodos, 25 % en promedio");
});

test("muere el líder de #2: tiempo sin líder, pedidos sin respuesta y término", () => {
  const f = { flight: "LAB-12345-2" };
  const sinLider = m("sin_lider_s", 18, 30, f);
  assert.ok(sinLider.valor >= 3 && sinLider.valor <= 4.5, sinLider.texto);
  assert.equal(m("sin_respuesta", 18, 30, f).valor, 15, "3 s × 5 pedidos/s");
  assert.deepEqual(m("termino", 18, 30, f), { valor: 1, texto: "término 1 → 2" });
});

test("detección: Raft en el acto; Erlang casi igual; Kubernetes crea el reemplazo después", () => {
  assert.ok(m("deteccion_raft_s", 18, 30).valor < 1.5);
  assert.ok(m("deteccion_erlang_s", 18, 30).valor < 1.5);
  const k8s = m("deteccion_k8s_s", 18, 30);
  assert.ok(k8s.valor > 5, k8s.texto);
});

test("reemplazo del pod, atraso de contingencia y vuelos sin mayoría", () => {
  const r = m("reemplazo_pod_s", 18, 40);
  assert.ok(r.valor > 9 && r.valor < 13, r.texto);
  // Con el enlace cortado (desde el segundo 70) el lab no ve contingencia: la medida lo avisa
  const lag = m("atraso_contingencia", 65, 89);
  assert.match(lag.texto, /enlace cortado/);
  assert.equal(m("sin_quorum", 0, 89).valor, 0);
});

test("ventas perdidas: confirmadas por el cliente contra lo que tiene el líder", () => {
  const history = { "LAB-12345-1": { purchases: 1, seats: { window: 500 }, uncertain: 0 } };
  const r = m("ventas_perdidas", 80, 89, { history });
  assert.ok(r.valor > 0 && /#1/.test(r.texto), r.texto);
  assert.equal(m("ventas_perdidas", 80, 89, { history: {} }).valor, 0);
  assert.equal(m("ventas_perdidas", 80, 89).valor, null);
});

test("lo que no se puede medir lo dice", () => {
  assert.equal(m("sin_lider_s", 0, 10).valor, null);
  assert.match(m("sin_lider_s", 0, 10, { flight: "LAB-12345-1" }).texto, /no se pudo medir/);
  assert.match(measure("inventada", rec, {}).texto, /no existe/);
  assert.ok(m("pedidos_por_nodo", 0, 18).texto.includes("1.2"));
});

test("pedidos que ordena cada líder (eventos command)", () => {
  const x = m("pedidos_por_lider", 0, 18);
  assert.match(x.texto, /^ordena cada líder: al principio 1\.2: 4\/s · 2\.2: 4\/s · 3\.2: 4\/s/);
  assert.equal(Math.round(x.valor.antes["1.2"]), 4);
});

test("rebalanceo: copias y líderes movidos, liderazgos entregados al apagarse y copias repuestas", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000 }));
  const ev = (type, data, lab_at) => r.push(event(type, data, { lab_at }));
  ev("membership", { flight: "F1", action: "add", peer: erl("5.1"), membership: "promotable", reason: "rebalance" }, 2000);
  ev("membership", { flight: "F2", action: "add", peer: erl("5.1"), membership: "promotable", reason: "rebalance" }, 2100);
  ev("membership", { flight: "F1", action: "remove", peer: erl("3.2"), reason: "rebalance" }, 4000);
  ev("leader_transfer", { flight: "F1", from: erl("1.2"), to: erl("5.1"), reason: "rebalance" }, 6000);
  ev("leader_transfer", { flight: "F2", from: erl("5.1"), to: erl("1.2"), reason: "shutdown" }, 9000);
  ev("membership", { flight: "F2", action: "add", peer: erl("2.2"), membership: "promotable", reason: "repair" }, 9500);
  ev("membership", { flight: "F3", action: "add", peer: erl("4.2", "contingencia"), membership: "non_voter", reason: "repair" }, 9600);
  const x = measure("rebalanceo", r, { from: 1000, to: 10_000 });
  assert.deepEqual(x.valor, { copias: 2, lideres: 1, entregas: 1, reparadas: 1 });
  assert.equal(x.texto, "el rebalanceo movió 2 copias y 1 líder; al apagarse, los nodos entregaron 1 liderazgo; Membership repuso 1 copia");
  // En la demo, el pod de reemplazo recibe las copias por reparación: no hay rebalanceo
  assert.equal(m("rebalanceo", 0, 89).texto, "el rebalanceo no movió nada; Membership repuso 6 copias");
});

test("autoescalado: desde la carga hasta el primer pod nuevo, hasta cuántos llegó y cuándo volvió", () => {
  resetSeq();
  const r = createRecorder();
  const extra = (n) => Array.from({ length: n }, (_, i) => pod({ short: `5.${i + 1}`, machine: "levantar-vuelo-raft-worker2" }));
  r.push(cluster({ lab_at: 1000 }));
  r.push(event("load", { status: "corriendo" }, { lab_at: 2000, source: "lab" }));
  r.push(cluster({ lab_at: 3000 }));
  r.push(cluster({ lab_at: 50_000, extraPods: extra(1) }));
  r.push(cluster({ lab_at: 80_000, extraPods: extra(2) }));
  r.push(event("load", { status: "detenida" }, { lab_at: 90_000, source: "lab" }));
  r.push(cluster({ lab_at: 210_000, extraPods: extra(1) }));
  const sigue = measure("escalado_s", r, { from: 1000, to: 220_000 });
  assert.equal(sigue.valor, 48);
  assert.equal(sigue.texto, "48,0 s desde que arrancó la carga hasta el primer pod nuevo; llegó a 5 pods principales; a 2 min 10 s de parar la carga, todavía no volvió a 3");
  r.push(cluster({ lab_at: 270_000 }));
  assert.match(measure("escalado_s", r, { from: 1000, to: 280_000 }).texto, /y volvió a 3 a los 3 min 0 s de parar la carga$/);
  assert.equal(m("escalado_s", 0, 89).valor, null, "en la demo no hay carga que arranque");
});

test("un pase de liderazgo no cuenta como tiempo sin líder ni como detección de Raft", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000 }));
  r.push(chaos("cut_dr", {}, 1200));
  r.push(event("leader_transfer", { flight: "LAB-12345-1", from: erl("1.2"), to: erl("2.2"), reason: "rebalance" }, { lab_at: 1500, node: erl("1.2") }));
  r.push(cluster({ lab_at: 2000, leaders: { "LAB-12345-1": null, "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }));
  r.push(cluster({ lab_at: 3000, term: 2, leaders: { "LAB-12345-1": "2.2", "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }));
  assert.equal(measure("sin_lider_s", r, { from: 1000, to: 4000, flight: "LAB-12345-1" }).valor, null);
  assert.equal(measure("deteccion_raft_s", r, { from: 1000, to: 4000 }).valor, null);
});

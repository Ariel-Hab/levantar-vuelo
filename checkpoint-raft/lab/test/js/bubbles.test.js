import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { buildView } from "../../priv/static/js/model/view.js";
import { bubblesAt, feedAt, describe, actionText, fmtSkew } from "../../priv/static/js/model/bubbles.js";
import { cluster, event, chaos, erl, resetSeq } from "./builders.js";

function setup(...frames) {
  resetSeq();
  const r = createRecorder();
  for (const f of frames) r.push(f);
  return r;
}
const at = (r, t) => bubblesAt(r, t, buildView(r, t));

test("un nodo que cae: quién busca líder y quién ya lo encontró (deducido)", () => {
  const r = setup(
    cluster({ lab_at: 1000 }),
    cluster({ lab_at: 2000, down: ["2.2"], dropPods: ["2.2"], term: 2,
              leaders: { "LAB-12345-1": "1.2", "LAB-12345-2": null, "LAB-12345-3": "3.2" } }),
  );
  const [b] = at(r, 2000).filter((x) => x.concept === "deteccion-de-fallas");
  assert.match(b.text, /El nodo 2\.2 dejó de responder\. 345-2 busca otro líder\./);
  assert.equal(b.deduced, true);
  assert.match(b.expected, /Kubernetes crea un pod nuevo/);
  assert.deepEqual(b.anchor, { card: "levantar-vuelo-2.2" });
});

test("varios líderes nuevos en la misma ventana se agrupan", () => {
  const r = setup(
    cluster({ lab_at: 1000 }),
    cluster({ lab_at: 2000, term: 2, leaders: { "LAB-12345-1": "3.2", "LAB-12345-2": "3.2", "LAB-12345-3": "3.2" } }),
  );
  const b = at(r, 2000).find((x) => x.concept === "eleccion-y-termino");
  assert.equal(b.text, "2 vuelos eligieron líder nuevo.");
});

test("uno solo dice cuál y en qué término", () => {
  const r = setup(cluster({ lab_at: 1000 }), cluster({ lab_at: 2000, term: 4, leaders: { "LAB-12345-1": "2.2", "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }));
  assert.equal(at(r, 2000).find((x) => x.concept === "eleccion-y-termino").text, "345-1 tiene líder nuevo: nodo 2.2 (término 4).");
});

test("duran 6 s y hay como mucho 3, los más nuevos", () => {
  const r = setup(
    cluster({ lab_at: 1000 }),
    chaos("cut_dr", {}, 1100),
    chaos("scale", { replicas: 1 }, 1200),
    chaos("heal_dr", {}, 1300),
    chaos("clock", { node: erl("1.2"), skew_ms: 300_000 }, 1400),
  );
  const now = at(r, 2000);
  assert.equal(now.length, 3);
  assert.deepEqual(now.map((b) => b.text), [
    "Desfasaste el reloj del nodo 1.2 (+5 min).", "Reconectaste contingencia.", "Pediste 1 pod principal.",
  ]);
  assert.ok(now.every((b) => b.tone === "neutral"));
  assert.equal(at(r, 7500).length, 0);
});

test("las acciones del usuario, en palabras", () => {
  assert.equal(actionText("drain_machine", { machine: "levantar-vuelo-raft-worker3" }), "Vaciaste worker 3");
  assert.equal(actionText("kill_pod", { pod: "p1", force: false }), "Borraste (ordenado) el pod p1");
  assert.equal(actionText("autoscale_on"), "Prendiste el autoescalado");
  assert.equal(actionText("autoscale_off"), "Apagaste el autoescalado");
  assert.equal(fmtSkew(300_000), "+5 min");
  assert.equal(fmtSkew(-30_000), "−30 s");
});

test("membresía, enlace, promoción y errores", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000 }));
  const v = buildView(r, 1000);
  const d = (type, data, extra = {}) => describe({ type, data, lab_seq: 1, ...extra }, v);
  assert.match(d("membership", { action: "add", flight: "LAB-12345-1", peer: erl("2.2") }).one, /suma una copia en el nodo 2\.2/);
  assert.match(d("membership", { action: "remove", flight: "LAB-12345-1", peer: erl("2.2") }).many(3), /3 vuelos sacaron la copia perdida/);
  assert.equal(d("dr_cut", {}).anchor.region, "contingencia");
  assert.match(d("promote", { flights: 6 }).text, /decide sola 6 vuelos/);
  assert.equal(d("chaos", { action: "disaster", status: "error", message: "nope" }).tone, "bad");
  assert.equal(d("chaos", { action: "disaster", status: "ok" }), null);
  // Reiniciar deja qué hizo en la lista (si no, parece que no pasó nada)
  assert.match(d("chaos", { action: "reset", status: "ok", message: "no había nada que cambiar" }).text, /Reinicio listo: no había nada que cambiar/);
  assert.equal(d("load_stats", {}), null);
});

test("en la sesión demo, a los 21 s está el globo de la caída", () => {
  const demo = JSON.parse(readFileSync(new URL("../fixtures/sesiones/demo.json", import.meta.url), "utf8"));
  const r = createRecorder();
  for (const f of demo.frames) r.push(f);
  const t = demo.recorded_at + 21_000;
  const texts = bubblesAt(r, t, buildView(r, t)).map((b) => b.text);
  assert.ok(texts.some((x) => /El nodo 2\.2 dejó de responder\. #2 busca otro líder/.test(x)), texts.join(" | "));
});

test("rebalanceo: un solo globo para todos los vuelos, con la cuenta de copias y líderes", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000 }));
  const flights = ["LAB-12345-1", "LAB-12345-2", "LAB-12345-3", "OTRA-1", "OTRA-2"];
  flights.forEach((f, i) => r.push(event("membership", { flight: f, action: "add", peer: erl("3.2"), membership: "promotable", reason: "rebalance" },
                                         { lab_at: 1100 + i, node: erl("1.2") })));
  r.push(event("leader_transfer", { flight: "LAB-12345-1", from: erl("1.2"), to: erl("3.2"), reason: "rebalance" }, { lab_at: 3000, node: erl("1.2") }));
  r.push(event("leader_transfer", { flight: "OTRA-1", from: erl("2.2"), to: erl("3.2"), reason: "rebalance" }, { lab_at: 3100, node: erl("2.2") }));
  const v = buildView(r, 3500);
  const bs = bubblesAt(r, 3500, v);
  assert.equal(bs.length, 1, bs.map((b) => b.text).join(" | "));
  assert.equal(bs[0].text, "Rebalanceo: 5 vuelos mueven una copia al nodo 3.2; 2 le pasan el liderazgo.");
  assert.deepEqual(bs[0].anchor, { card: "levantar-vuelo-3.2" });
  assert.equal(bs[0].concept, "escalar-con-estado");
  // Cuando ya salieron las copias que sobraban
  r.push(event("membership", { flight: "LAB-12345-2", action: "remove", peer: erl("1.2"), reason: "rebalance" }, { lab_at: 10_000, node: erl("2.2") }));
  assert.equal(at(r, 10_000).find((b) => b.concept === "escalar-con-estado").text, "Rebalanceo: 1 vuelo sacó la copia que sobraba.");
});

test("un rebalanceo no dice \"sacó la copia perdida\"; una reparación sí", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000 }));
  const v = buildView(r, 1000);
  const d = (data) => describe({ type: "membership", data: { flight: "LAB-12345-1", peer: erl("2.2"), ...data }, lab_seq: 1 }, v);
  assert.doesNotMatch(d({ action: "remove", reason: "rebalance" }).line, /perdida/);
  assert.match(d({ action: "remove", reason: "rebalance" }).line, /sacó la copia que sobraba del nodo 2\.2 \(rebalanceo\)/);
  assert.match(d({ action: "remove", reason: "repair" }).one, /sacó la copia perdida del nodo 2\.2/);
});

test("un nodo que se apaga entrega sus liderazgos: un globo por nodo, con la cuenta", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000 }));
  for (const [i, f] of ["LAB-12345-1", "LAB-12345-2"].entries()) {
    r.push(event("leader_transfer", { flight: f, from: erl("1.2"), to: erl("2.2"), reason: "shutdown" }, { lab_at: 1500 + i, node: erl("1.2") }));
  }
  const b = at(r, 2000).find((x) => x.concept === "lider");
  assert.equal(b.text, "El nodo 1.2 se apaga: entregó el liderazgo de 2 vuelos.");
  assert.deepEqual(b.anchor, { card: "levantar-vuelo-1.2" });
});

test("un líder nuevo por un pase no dice \"eligieron líder nuevo\"", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000 }));
  r.push(event("leader_transfer", { flight: "LAB-12345-1", from: erl("1.2"), to: erl("3.2"), reason: "rebalance" }, { lab_at: 1500, node: erl("1.2") }));
  r.push(cluster({ lab_at: 2000, term: 2, leaders: { "LAB-12345-1": "3.2", "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }));
  const bs = at(r, 2000);
  assert.ok(!bs.some((b) => b.concept === "eleccion-y-termino"), bs.map((b) => b.text).join(" | "));
  assert.match(bs.find((b) => b.concept === "escalar-con-estado").text, /1 vuelo pasa el liderazgo al nodo 3\.2/);
});

test("capacidad y autoescalador: las acciones, el globo cuando escala y el de un nodo que copia la capacidad", () => {
  assert.equal(actionText("capacity", { per_s: 40 }), "Fijaste la capacidad simulada en 40 pedidos/s por nodo");
  assert.equal(actionText("capacity", { per_s: 0 }), "Apagaste la capacidad simulada (sin límite)");
  assert.equal(actionText("autoscaler_on", { target: 70, max: 4 }), "Prendiste el autoescalador del lab (objetivo 70 %, hasta 4 pods)");
  assert.equal(actionText("autoscaler_off", {}), "Apagaste el autoescalador del lab");

  const r = setup(
    cluster({ lab_at: 1000 }),
    event("autoscaler", { decision: "queda", avg: 50, current: 3, desired: 3, target: 60 }, { lab_at: 1100, source: "lab" }),
    event("autoscaler_scale", { from: 3, to: 4, avg: 85, desired: 5, target: 60 }, { lab_at: 1200, source: "lab" }),
    event("capacity", { per_s: 40, source: "inherited", from: erl("1.2") }, { lab_at: 1300, node: erl("3.2") }),
    event("capacity", { per_s: 40, source: "set" }, { lab_at: 1400, node: erl("2.2") }),
  );
  const bs = at(r, 1500);
  const scale = bs.find((b) => b.concept === "autoescalador");
  assert.equal(scale.text, "Autoescalador: utilización 85 % (objetivo 60 %) → quiere 5 pods; sube de 3 a 4.");
  assert.match(scale.expected, /rebalanceo le pasa copias y liderazgos/);
  const inherited = bs.find((b) => b.concept === "capacidad-simulada");
  assert.equal(inherited.text, "El nodo 3.2 copió la capacidad del nodo 1.2: 40 pedidos/s.");
  // Cada cuenta sin cambios y la capacidad fijada desde el lab no hacen globo
  assert.equal(bs.length, 2);
});

test("pod nuevo y pod que se apaga: lo que se espera con el rebalanceo y la entrega", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000 }));
  const v = buildView(r, 1000);
  const nuevo = describe({ type: "pod_new", data: { pod: "x", site: "principal" }, lab_seq: 1 }, v);
  assert.doesNotMatch(nuevo.expected, /no lidera/);
  assert.match(nuevo.expected, /rebalanceo/);
  const yendo = describe({ type: "pod_terminating", data: { pod: "levantar-vuelo-2.2" }, lab_seq: 1 }, v);
  assert.match(yendo.expected, /Antes de irse le pasa el liderazgo/);
});

test("borrar vuelos: un solo globo con la cuenta, y cuántos sin mayoría", () => {
  const del = (flight, mode, lab_at) => event("flight_deleted", { flight, mode }, { lab_at, node: erl("1.2") });
  const r = setup(cluster({ lab_at: 1000 }), del("LAB-1-1", "orderly", 1100), del("LAB-1-2", "forced", 1200), del("LAB-1-3", "orderly", 1300));
  const [b] = at(r, 1300).filter((x) => x.concept === "borrar-un-vuelo");
  assert.equal(b.text, "Se borraron 3 vuelos (1 sin mayoría: a la fuerza, nodo por nodo): sus grupos Raft ya no existen en ningún nodo.");
  assert.deepEqual(b.anchor, { users: true });
  assert.match(b.expected, /CPU/);
});

test("el pestillo: el pod que arranca espera las reparaciones; si llega al tope, en rojo", () => {
  const ready = (data, lab_at) => event("readiness", data, { lab_at, node: erl("3.2") });
  const r = setup(cluster({ lab_at: 1000 }), ready({ status: "waiting", reason: "repairs", pending: 7 }, 1100));
  const [b] = at(r, 1100).filter((x) => x.concept === "listo-espera-reparacion");
  assert.equal(b.text, "El nodo 3.2 arrancó, pero no se declara listo: espera que se reparen 7 vuelos.");
  assert.deepEqual(b.anchor, { card: "levantar-vuelo-3.2" });
  assert.match(b.expected, /Kubernetes sigue con el próximo pod/);

  const t = setup(cluster({ lab_at: 1000 }), ready({ status: "timeout", waited_ms: 180_000, pending: 2 }, 1100));
  assert.equal(at(t, 1100).find((x) => x.concept === "listo-espera-reparacion").tone, "bad");
  // Uniéndose al cluster, o listo sin haber esperado: sin globo
  const n = setup(cluster({ lab_at: 1000 }), ready({ status: "waiting", reason: "not_joined" }, 1100), ready({ status: "ready", waited_ms: 0 }, 1200));
  assert.equal(at(n, 1200).filter((x) => x.concept === "listo-espera-reparacion").length, 0);
});

test("la lista de eventos (feedAt): de toda la sesión, el más nuevo primero", () => {
  const demo = JSON.parse(readFileSync(new URL("../fixtures/sesiones/demo.json", import.meta.url), "utf8"));
  const r = createRecorder();
  for (const f of demo.frames) r.push(f);
  const t = demo.recorded_at + 60_000;
  const view = buildView(r, t);
  const feed = feedAt(r, t, view);
  assert.ok(feed.length >= 2);
  for (let i = 1; i < feed.length; i++) assert.ok(feed[i - 1].at >= feed[i].at);
  // Ids únicos (son la clave de cada fila)
  assert.equal(new Set(feed.map((b) => b.id)).size, feed.length);
});

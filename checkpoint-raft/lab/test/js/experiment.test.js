import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { buildView } from "../../priv/static/js/model/view.js";
import { start, choose, began, done, tick, checks, fill, step, finished, undoActions, matches } from "../../priv/static/js/model/experiment.js";
import { EXPERIMENT_BY_ID } from "../../priv/static/js/content/experiments.js";
import { cluster, resetSeq } from "./builders.js";

const demo = JSON.parse(readFileSync(new URL("../fixtures/sesiones/demo.json", import.meta.url), "utf8"));
const rec = createRecorder();
for (const f of demo.frames) rec.push(f);
const T = (s) => demo.recorded_at + s * 1000;

test("fill reemplaza las variables en textos y parámetros", () => {
  assert.deepEqual(fill({ a: "Matá a {vuelo}", b: [{ flight: "{vuelo}" }], c: 3 }, { vuelo: "F1" }),
                   { a: "Matá a F1", b: [{ flight: "F1" }], c: 3 });
  assert.equal(fill("{nada}", {}), "{nada}");
});

test("\"muere el líder\" sobre la sesión demo: elegir, matar, esperar, recorrer y medir", () => {
  const def = EXPERIMENT_BY_ID["muere-el-lider"];
  let run = start(def, { now: T(15) });
  // carga, vuelo vendiendo y autoescalador apagado (en la demo no hay autoescalador)
  assert.deepEqual(checks(run, buildView(rec, T(15))).map((c) => c.ok), [true, true, true]);

  run = choose(run, "LAB-12345-2");
  assert.equal(run.vars.vuelo, "LAB-12345-2");
  assert.equal(step(run).texto, "Matá al líder de LAB-12345-2");
  assert.deepEqual(step(run).accion, { chaos: "kill_leader", params: { flight: "LAB-12345-2" } });

  run = began(run, T(19.4));
  assert.equal(run.steps[1].status, "corriendo");
  run = tick(run, rec, T(21));
  assert.equal(run.current, 1, "todavía busca líder");
  run = tick(run, rec, T(24));
  assert.equal(run.steps[1].status, "listo");
  assert.equal(run.current, 2);

  run = done(run, T(25));
  run = tick(run, rec, T(30));
  assert.ok(finished(run));
  assert.deepEqual(run.measures.map((m) => m.nombre), ["sin_lider_s", "sin_respuesta", "termino"]);
  assert.equal(run.cumple, false, "en la demo tardó ~3,6 s, más que los 2 s de la hipótesis");
  // Al final, el autoescalador vuelve a quedar prendido (el lab arranca así)
  assert.deepEqual(undoActions(run), [{ chaos: "scale", params: { replicas: 3 } }, { load: "stop" }, { chaos: "autoscaler_on", params: { per_s: 40 } }]);
});

test("si no aparece lo esperado a tiempo, avisa y deja seguir", () => {
  const def = { pasos: [{ texto: "x", accion: { chaos: "cut_dr" }, espera: { evento: "nunca", plazo_s: 1 } }, { texto: "y" }] };
  let run = began(start(def, { now: T(1) }), T(1));
  run = tick(run, rec, T(3));
  assert.equal(run.steps[0].status, "no-paso");
  assert.match(run.steps[0].note, /encontraste algo/);
  assert.equal(run.current, 1);
});

test("un paso que espera algo que se hace desde el diagrama arranca solo y guarda datos del evento", () => {
  const def = { pasos: [
    { texto: "vaciá una", espera: { evento: "machine_cordoned", plazo_s: 300, guardar: { maquina: "machine" } } },
    { texto: "listo" },
  ], deshacer: [{ chaos: "uncordon_machine", params: { machine: "{maquina}" } }, { chaos: "x", params: { node: "{nodo}" } }] };
  let run = start(def, { now: T(45) });
  run = tick(run, rec, T(52));
  assert.equal(run.steps[0].status, "listo");
  assert.equal(run.vars.maquina, "levantar-vuelo-raft-worker3");
  assert.deepEqual(undoActions(run), [{ chaos: "uncordon_machine", params: { machine: "levantar-vuelo-raft-worker3" } }],
                   "la que tiene {nodo} sin completar se saltea");
});

test("matches: tipo (o lista de tipos) y los campos de donde", () => {
  const e = { type: "leader_moved", data: { flight: "F", to: "n" } };
  assert.ok(matches(e, { evento: ["leader_found", "leader_moved"], donde: { flight: "F" } }));
  assert.ok(!matches(e, { evento: "leader_moved", donde: { flight: "G" } }));
});

test("los experimentos que escalan o declaran el desastre piden el autoescalado apagado, y lo apagan con arreglar", () => {
  const view = (autoscale) => {
    resetSeq();
    const r = createRecorder();
    r.push(cluster({ lab_at: 1000, autoscale }));
    return buildView(r);
  };
  const pre = (id, v) => checks({ def: EXPERIMENT_BY_ID[id], vars: {} }, v).find((c) => c.chequeo === "sin_autoescalado");
  for (const id of ["sin-mayoria", "desastre", "failback", "pdb", "escalar"]) {
    assert.equal(pre(id, view({ on: true })).ok, false, id);
    assert.deepEqual(pre(id, view({ on: true })).arreglar, { chaos: "autoscale_off" });
    // Apagado, o en compose (sin autoescalado): listo
    assert.equal(pre(id, view({ on: false })).ok, true, id);
    assert.equal(pre(id, view(undefined)).ok, true, id);
  }
});

test("\"reemplazo de copia\" espera reparaciones: un movimiento del rebalanceo no cumple el paso", () => {
  const def = EXPERIMENT_BY_ID["reemplazo-de-copia"];
  const esperas = def.pasos.filter((p) => p.espera?.evento === "membership").map((p) => p.espera);
  assert.equal(esperas.length, 2);
  const ev = (action, reason) => ({ type: "membership", data: { flight: "F", action, peer: "n", reason } });
  assert.ok(matches(ev("add", "repair"), esperas[0]));
  assert.ok(!matches(ev("add", "rebalance"), esperas[0]));
  assert.ok(matches(ev("remove", "repair"), esperas[1]));
  assert.ok(!matches(ev("remove", "rebalance"), esperas[1]));
});

test("\"¿El autoescalado ayuda?\" usa la capacidad simulada y el autoescalador del lab; deshace en orden", () => {
  const def = EXPERIMENT_BY_ID.autoescalado;
  assert.equal(def.tema, "Escalar");
  const view = ({ autoscale, autoscaler, load }) => {
    resetSeq();
    const r = createRecorder();
    r.push(cluster({ lab_at: 1000, autoscale, autoscaler, load }));
    return buildView(r);
  };
  const pre = (v) => Object.fromEntries(checks({ def, vars: {} }, v).map((c) => [c.chequeo, c]));
  // Anda en kind y en compose: no pide máquinas
  assert.ok(!def.antes.some((a) => a.chequeo === "en_kind"));
  const busy = pre(view({ autoscale: { on: true, min: 3, max: 6 }, load: { status: "running" } }));
  assert.deepEqual([busy.sin_autoescalado.ok, busy.sin_autoescalado.arreglar], [false, { chaos: "autoscale_off" }]);
  assert.deepEqual([busy.sin_carga.ok, busy.sin_carga.arreglar], [false, { load: "stop" }]);
  const ready = pre(view({ autoscale: { on: false }, autoscaler: { on: false }, load: { status: "idle" } }));
  assert.ok(Object.values(ready).every((c) => c.ok));
  // Los pasos: capacidad, carga, autoescalador, más carga (con el ritmo, mismos vuelos)
  assert.deepEqual(def.pasos.slice(0, 4).map((p) => p.accion), [
    { chaos: "capacity", params: { per_s: 40 } }, { load: { rate: 60, flights: 24, capacity: 5000 } },
    { chaos: "autoscaler_on", params: { target: 60, max: 5 } }, { ritmo: 120 }]);
  assert.ok(matches({ type: "autoscaler_scale", data: { from: 4, to: 5 } }, def.pasos[5].espera));
  // Apagar el autoescalador antes de escalar (con él prendido, scale falla) y
  // al final prenderlo de nuevo, con la capacidad de por defecto (como arranca el lab)
  assert.deepEqual(undoActions(start(def, { now: 0 })), [{ chaos: "autoscaler_off" }, { load: "stop" },
                                                         { chaos: "scale", params: { replicas: 3 } }, { chaos: "autoscaler_on", params: { per_s: 40 } }]);
  assert.deepEqual(def.cumple, { medida: "autoescalador", mayor_que: 3 });
});

test("\"¿Y si un vuelo está muy pedido?\": el nodo del vuelo caliente sigue saturado aunque escale", () => {
  const def = EXPERIMENT_BY_ID["vuelo-caliente"];
  assert.equal(def.concepto, "escalar-con-estado");
  assert.ok(def.pasos.some((p) => p.accion?.load?.hot > 0));
  assert.deepEqual(def.cumple, { medida: "nodo_caliente", mayor_que: 89 });
  assert.equal(undoActions(start(def, { now: 0 }))[0].chaos, "autoscaler_off");
});

test("los experimentos que escalan a mano piden apagados los dos autoescalados", () => {
  for (const id of ["sin-mayoria", "desastre", "failback", "pdb", "escalar"]) {
    const antes = EXPERIMENT_BY_ID[id].antes.map((a) => a.chequeo);
    assert.ok(antes.includes("sin_autoescalado") && antes.includes("sin_autoescalador"), id);
  }
});

test("\"¿Escalar ayuda?\" espera el rebalanceo y mide qué ordena cada líder", () => {
  const def = EXPERIMENT_BY_ID.escalar;
  const espera = def.pasos.find((p) => Array.isArray(p.espera?.evento)).espera;
  assert.ok(matches({ type: "leader_transfer", data: { reason: "rebalance" } }, espera));
  assert.ok(matches({ type: "membership", data: { action: "add", reason: "rebalance" } }, espera));
  assert.ok(!matches({ type: "membership", data: { action: "add", reason: "repair" } }, espera));
  assert.ok(def.pasos.at(-1).medir.includes("pedidos_por_lider"));
  assert.doesNotMatch(def.examen.respuesta, /no hay rebalanceo/);
});

test("apagar el autoescalado se arregla solo al empezar (auto) y tiene su botón; la carga no", () => {
  const run = { def: { antes: [{ chequeo: "sin_autoescalador", arreglar: { chaos: "autoscaler_off" } },
                               { chequeo: "sin_carga", arreglar: { load: "stop" } }] }, vars: {} };
  const [auto, carga] = checks(run, buildView(rec, T(15)));
  assert.equal(auto.auto, true);
  assert.equal(auto.boton, "Apagar el autoescalador");
  assert.equal(carga.auto, false);
  assert.equal(carga.boton, "Parar la carga");
});

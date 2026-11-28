// El contenido es datos: estas pruebas cuidan que sea coherente con el resto.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { CONCEPTS, CONCEPT_BY_ID } from "../../priv/static/js/content/concepts.js";
import { EXPERIMENTS } from "../../priv/static/js/content/experiments.js";
import { MEASURE_NAMES } from "../../priv/static/js/model/measure.js";
import { CHECKS } from "../../priv/static/js/model/experiment.js";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { buildView } from "../../priv/static/js/model/view.js";

// Las acciones de Lab.Chaos (lab/lib/lab/chaos.ex). Si se agrega una allá, sumarla acá.
const CHAOS = ["kill_pod", "kill_leader", "restart_pod", "scale", "stop_machine", "start_machine", "drain_machine",
               "uncordon_machine", "cut_dr", "heal_dr", "clock", "promote", "disaster", "failback", "autoscale_on", "autoscale_off",
               "capacity", "autoscaler_on", "autoscaler_off", "delete_old_flights",
               "isolate_node", "net_loss", "heal_node", "heal_network", "reset"];

const IDS = ["grupo-raft", "lider", "eleccion-y-termino", "pre-voto", "log-y-commit", "quorum", "votantes", "reemplazo-de-copias",
             "maquina-de-estados", "cap", "no-puede-vender", "lectura-consistente", "sin-respuesta", "particion", "split-brain",
             "deteccion-de-fallas", "pod-y-reemplazo", "vivo-vs-listo", "listo-espera-reparacion", "contingencia", "rpo-rto", "promocion", "failback",
             "dos-nodos", "service", "rendezvous", "escalar-con-estado", "capacidad-simulada", "autoescalador",
             "reloj-vs-orden", "desfase", "crdt", "avisos", "borrar-un-vuelo"];

test("los 34 conceptos de la spec, completos", () => {
  assert.deepEqual(CONCEPTS.map((c) => c.id).sort(), [...IDS].sort());
  for (const c of CONCEPTS) {
    for (const k of ["frase", "como", "enElTp"]) assert.ok(c[k]?.length > 20, `${c.id}: falta ${k}`);
    assert.ok(c.titulo && c.tema, `${c.id}: falta título o tema`);
    assert.ok(c.examen?.pregunta && c.examen?.respuesta, `${c.id}: falta la pregunta de examen`);
    assert.ok((c.fuentes.r ?? []).every((n) => n >= 1 && n <= 18), `${c.id}: §R fuera de rango`);
    assert.ok((c.fuentes.t ?? []).every((n) => n >= 1 && n <= 19), `${c.id}: §T fuera de rango`);
    assert.ok((c.fuentes.r ?? []).length + (c.fuentes.t ?? []).length > 0, `${c.id}: sin fuentes`);
    for (const r of c.relacionados) assert.ok(CONCEPT_BY_ID[r], `${c.id}: relacionado ${r} no existe`);
    if (c.ilustracion) assert.ok(["eleccion", "copia-commit", "desastre"].includes(c.ilustracion));
  }
});

test("\"Ahora\" funciona con una vista real y con una vacía", () => {
  const demo = JSON.parse(readFileSync(new URL("../fixtures/sesiones/demo.json", import.meta.url), "utf8"));
  const rec = createRecorder();
  for (const f of demo.frames) rec.push(f);
  const views = [buildView(rec, demo.recorded_at + 21_000), buildView(createRecorder())];
  for (const v of views) for (const c of CONCEPTS) {
    const now = c.ahora?.(v, null);
    assert.ok(now == null || typeof now === "string", c.id);
  }
  // A los 21 s de la demo cayó 2.2: #1 tiene una copia perdida
  assert.match(CONCEPT_BY_ID.quorum.ahora(views[0], "LAB-12345-1"), /2 votantes vivos de 3 · mayoría 2/);
});

test("los 14 experimentos usan acciones, medidas, chequeos y conceptos que existen", () => {
  assert.equal(EXPERIMENTS.length, 14);
  for (const e of EXPERIMENTS) {
    assert.ok(CONCEPT_BY_ID[e.concepto], `${e.id}: concepto ${e.concepto}`);
    assert.ok(e.examen?.pregunta && e.examen?.respuesta, `${e.id}: examen`);
    for (const a of e.antes ?? []) assert.ok(CHECKS[a.chequeo], `${e.id}: chequeo ${a.chequeo}`);
    const actions = [...e.pasos.map((p) => p.accion), ...(e.deshacer ?? []), ...(e.antes ?? []).map((a) => a.arreglar)].filter(Boolean);
    for (const a of actions) if (a.chaos) assert.ok(CHAOS.includes(a.chaos), `${e.id}: acción ${a.chaos}`);
    for (const a of actions) if (a.ritmo) assert.ok(Number.isInteger(a.ritmo) && a.ritmo > 0, `${e.id}: ritmo ${a.ritmo}`);
    // Con el autoescalador prendido, scale falla: el deshacer lo apaga antes
    const undo = (e.deshacer ?? []).map((a) => a.chaos);
    if (e.pasos.some((p) => p.accion?.chaos === "autoscaler_on")) {
      assert.ok(undo.indexOf("autoscaler_off") >= 0 && undo.indexOf("autoscaler_off") < undo.indexOf("scale"), `${e.id}: deshacer`);
      assert.equal((e.deshacer ?? []).at(-1)?.chaos, "autoscaler_on", `${e.id}: deshacer deja el autoescalador prendido`);
    }
    for (const p of e.pasos) for (const m of p.medir ?? []) assert.ok(MEASURE_NAMES.includes(typeof m === "string" ? m : m.medida), `${e.id}: medida ${m}`);
    if (e.cumple) assert.ok(MEASURE_NAMES.includes(e.cumple.medida));
  }
  for (const tema of ["Raft", "CAP", "Fallas"]) assert.ok(EXPERIMENTS.some((e) => e.tema.startsWith(tema)), tema);
  assert.equal(EXPERIMENTS.find((e) => e.id === "promover-sin-desastre").avanzado, true);
  // Escalar a mano, el desastre y la vuelta: apagan el autoescalador antes y lo prenden al deshacer
  for (const e of EXPERIMENTS) {
    const acts = [...e.pasos.map((p) => p.accion), ...(e.deshacer ?? [])].filter(Boolean);
    if (!acts.some((a) => ["scale", "disaster", "failback"].includes(a.chaos))) continue;
    if (e.pasos.some((p) => p.accion?.chaos === "autoscaler_on")) continue; // los de autoescalado: arriba
    assert.ok(e.antes.some((a) => a.chequeo === "sin_autoescalador") || e.pasos.some((p) => p.accion?.chaos === "autoscaler_off"), `${e.id}: apaga el autoescalador`);
    assert.equal(e.deshacer.at(-1).chaos, "autoscaler_on", `${e.id}: lo vuelve a prender`);
  }
});

test("cada \"?\" y cada concepto de un globo apuntan a un concepto que existe", () => {
  const dir = new URL("../../priv/static/js/", import.meta.url);
  const files = [...readdirSync(new URL("ui/", dir)).map((f) => new URL("ui/" + f, dir)), new URL("model/bubbles.js", dir)];
  const ids = new Set();
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/<\$\{Q\} id="([^"]+)"/g)) ids.add(m[1]);
    for (const m of src.matchAll(/concept: "([^"]+)"/g)) ids.add(m[1]);
    for (const m of src.matchAll(/kind: "concept", id: "([^"]+)"/g)) ids.add(m[1]);
  }
  assert.ok(ids.size > 15);
  for (const id of ids) assert.ok(CONCEPT_BY_ID[id], `no existe el concepto ${id}`);
});

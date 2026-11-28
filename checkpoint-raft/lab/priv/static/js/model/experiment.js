// Un experimento en curso (spec §7), como funciones puras sobre un objeto run.
// La definición (js/content/experiments.js) dice los pasos; esto lleva la
// cuenta: qué paso va, cuándo empezó, si apareció lo esperado o venció el plazo.
//
// run = { def, vars, startedAt, current, steps: [{status, startedAt, doneAt, note}], measures, cumple }
//   status ∈ pendiente | corriendo | listo | no-paso

import { measure } from "./measure.js";

/** Reemplaza {vuelo} (y otras variables) en textos y parámetros. */
export function fill(x, vars) {
  if (typeof x === "string") return x.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m));
  if (Array.isArray(x)) return x.map((y) => fill(y, vars));
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, fill(v, vars)]));
  return x;
}

export function start(def, { now, flight = null } = {}) {
  return {
    def, vars: { vuelo: flight }, startedAt: now, current: 0,
    steps: def.pasos.map(() => ({ status: "pendiente", startedAt: null, doneAt: null, note: null })),
    measures: null, cumple: null,
  };
}

/** Los chequeos de "Antes de empezar", sobre la vista en vivo. */
export const CHECKS = {
  carga_encendida: { texto: "carga encendida", boton: "Arrancar la carga", ok: (v) => v.users.rps > 0 },
  vuelo_vendiendo: { texto: "un vuelo vendiendo", ok: (v, vars) => (vars.vuelo ? v.flights[vars.vuelo]?.state === "vendiendo" : v.flightIds.some((id) => v.flights[id].state === "vendiendo")) },
  tres_nodos: { texto: "3 nodos principales funcionando", ok: (v) => v.cards.filter((c) => c.site === "principal" && c.state === "funcionando").length >= 3 },
  enlace_conectado: { texto: "enlace con contingencia conectado", ok: (v) => v.drLink !== "cortado" },
  contingencia_al_dia: { texto: "contingencia al día", ok: (v) => v.regions.contingencia.backup?.copy === "al-dia" },
  contingencia_promovida: { texto: "contingencia promovida (después del desastre)", ok: (v) => v.regions.contingencia.promoted },
  en_kind: { texto: "corriendo en kind (hay máquinas)", ok: (v) => v.machines.length > 0 },
  // Con el HPA prendido, scale, disaster y failback fallan (él decide cuántos pods hay)
  // auto: se arregla solo al apretar Empezar (apagarlo no rompe nada y el
  // experimento no anda sin eso)
  sin_autoescalado: { texto: "autoescalado (HPA) apagado", boton: "Apagar el HPA", auto: true, ok: (v) => !v.regions.principal.autoscale?.on },
  // Lo mismo con el autoescalador del lab (Lab.Autoscaler)
  sin_autoescalador: { texto: "autoescalador del lab apagado", boton: "Apagar el autoescalador", auto: true, ok: (v) => !v.regions.principal.autoscaler?.on },
  con_autoescalado: { texto: "autoescalado prendido", ok: (v) => !!v.regions.principal.autoscale?.on },
  // La carga del experimento no puede arrancar si ya hay otra corriendo
  sin_carga: { texto: "sin otra carga corriendo", boton: "Parar la carga", ok: (v) => !["running", "preparing"].includes(v.raw?.load?.status) },
};

export function checks(run, view) {
  return (run.def.antes ?? []).map((a) => {
    const c = CHECKS[a.chequeo];
    return { ...a, texto: c?.texto ?? a.chequeo, boton: c?.boton ?? "Arreglar", auto: !!c?.auto, ok: c ? !!c.ok(view, run.vars) : false };
  });
}

const update = (run, i, patch) => ({ ...run, steps: run.steps.map((s, k) => (k === i ? { ...s, ...patch } : s)) });
const advance = (run) => ({ ...run, current: Math.min(run.current + 1, run.def.pasos.length) });
export const step = (run) => (run.current < run.def.pasos.length ? fill(run.def.pasos[run.current], run.vars) : null);
export const finished = (run) => run.current >= run.def.pasos.length;

/** El paso de elegir algo (por ahora, un vuelo). */
export function choose(run, value) {
  const s = run.def.pasos[run.current];
  if (!s?.elegir) return run;
  return advance(update({ ...run, vars: { ...run.vars, [s.elegir]: value } }, run.current, { status: "listo", doneAt: null }));
}

/** El usuario apretó el botón del paso (la acción ya se mandó). */
export function began(run, now) {
  const s = run.def.pasos[run.current];
  if (!s) return run;
  const r = update(run, run.current, { status: "corriendo", startedAt: now });
  return s.espera ? r : advance(update(r, run.current, { status: "listo", doneAt: now }));
}

/** Pasos sin acción ni espera ("Recorré la elección…"): se marcan a mano. */
export function done(run, now) {
  return advance(update(run, run.current, { status: "listo", doneAt: now }));
}

/** ¿Este evento es el que espera el paso? */
export function matches(e, espera) {
  const types = Array.isArray(espera.evento) ? espera.evento : [espera.evento];
  if (!types.includes(e.type)) return false;
  return Object.entries(espera.donde ?? {}).every(([k, v]) => e.data?.[k] === v);
}

/**
 * Avanza lo que se resuelve solo: un paso que espera un evento se completa
 * cuando aparece (o queda "no-paso" si vence el plazo), y el paso de medir
 * calcula las medidas y si se cumplió la hipótesis.
 */
export function tick(run, rec, now, { history = null } = {}) {
  let r = run;
  for (let guard = 0; guard < 8 && !finished(r); guard++) {
    const i = r.current;
    const s = fill(r.def.pasos[i], r.vars);
    let st = r.steps[i];
    // Un paso que espera algo que el usuario hace desde el diagrama arranca solo
    if (s.espera && !s.accion && st.status === "pendiente") {
      const prev = i > 0 ? r.steps[i - 1].doneAt : null;
      r = update(r, i, { status: "corriendo", startedAt: prev ?? r.startedAt ?? now });
      st = r.steps[i];
    }
    if (s.espera && st.status === "corriendo") {
      const hit = rec.eventsBetween(st.startedAt - 1, now).find((e) => matches(e, s.espera) && !usedBefore(r, i, e));
      if (hit) r = advance(update(remember(r, s.espera, hit), i, { status: "listo", doneAt: hit.lab_at, hit: hit.lab_seq ?? hit.lab_at }));
      else if (now - st.startedAt > (s.espera.plazo_s ?? 30) * 1000) {
        r = advance(update(r, i, { status: "no-paso", doneAt: now, note: "No pasó lo esperado: encontraste algo." }));
      } else break;
    } else if (s.medir) {
      const measures = s.medir.map((m) => {
        const spec = typeof m === "string" ? { medida: m } : m;
        return { nombre: spec.medida, ...measure(spec.medida, rec, { from: r.startedAt, to: now, flight: spec.flight ?? r.vars.vuelo, history }) };
      });
      const c = r.def.cumple;
      const val = c && measures.find((x) => x.nombre === c.medida)?.valor;
      const cumple = !c || val == null ? null
        : c.menor_que != null ? val < c.menor_que : c.mayor_que != null ? val > c.mayor_que : c.igual != null ? val === c.igual : null;
      r = advance(update({ ...r, measures, cumple }, i, { status: "listo", doneAt: now }));
    } else break;
  }
  return r;
}

/** Un evento que ya completó un paso anterior no completa otro (dos drains, dos máquinas). */
const usedBefore = (r, i, e) => r.steps.slice(0, i).some((st) => st.hit != null && st.hit === (e.lab_seq ?? e.lab_at));

/**
 * espera.guardar anota datos del evento que completó el paso, para usarlos
 * después (por ejemplo, qué máquina apagó el usuario, para volver a prenderla):
 * { maquina: "machine" } lee e.data.machine; { nodo: "@node" } lee e.node.
 */
function remember(r, espera, e) {
  if (!espera.guardar) return r;
  const vars = { ...r.vars };
  for (const [k, path] of Object.entries(espera.guardar)) vars[k] = path === "@node" ? e.node : e.data?.[path];
  return { ...r, vars };
}

/** Las acciones para dejar todo como estaba; se saltean las que tienen variables sin completar. */
export const undoActions = (run) => fill(run.def.deshacer ?? [], run.vars).filter((a) => !/\{\w+\}/.test(JSON.stringify(a)));

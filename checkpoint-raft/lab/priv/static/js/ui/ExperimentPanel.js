// Los experimentos guiados (spec §7). La lista, por tema; y el experimento:
// hipótesis, "antes de empezar", los pasos (con su botón y su "Mirá:"), lo
// medido, si se cumplió, la pregunta de examen y "dejar todo como estaba".
// El estado del experimento en curso lo lleva App (exp, setExp).
import { html, useState } from "/vendor/preact-htm.js";
import { EXPERIMENTS, EXPERIMENT_BY_ID } from "../content/experiments.js";
import { checks, step, finished, began, done, choose, undoActions, fill } from "../model/experiment.js";
import { conceptTitle } from "./ConceptCard.js";
import { Action } from "./bits.js";

export const experimentTitle = (id) => `🧪 ${EXPERIMENT_BY_ID[id]?.pregunta ?? "Experimento"}`;

export function ExperimentsPanel({ dispatch, exp }) {
  const temas = [...new Set(EXPERIMENTS.map((e) => e.tema))];
  const open = (id) => dispatch({ type: "push", panel: { kind: "experiment", id } });
  return html`<div class="summary">
    ${exp ? html`<p class="now">En curso: <button class="link" onClick=${() => open(exp.def.id)}>${exp.def.pregunta}</button></p>` : null}
    <p class="muted small">Cada uno tiene una hipótesis, pasos con un botón y lo que hay que mirar, y cierra con lo medido y una pregunta de examen.</p>
    ${temas.map((t) => html`<h3 key=${t}>${t}</h3><ul class="list exp-list">${EXPERIMENTS.filter((e) => e.tema === t).map((e) => html`<li key=${e.id}>
      <button class="link" onClick=${() => open(e.id)}>${e.pregunta}</button>
      <span class="muted small"> · ${e.duracion}${e.avanzado ? " · avanzado" : ""}</span></li>`)}</ul>`)}
  </div>`;
}

const ICON = { listo: "✓", corriendo: "▶", pendiente: "○", "no-paso": "✗" };
// Al deshacer un escalado, cuánto se espera entre un pod menos y el siguiente
// (Membership repone las copias en segundos; el HPA espera un minuto)
const STEP_DOWN_MS = 30_000;

/** Ejecuta una acción de un paso: una falla, la carga o su ritmo. */
async function runAction(a, act, api) {
  if (a.chaos) return act(a.chaos, a.params ?? {}, `🧪 ${a.chaos}`);
  if (a.ritmo) return api.loadRate(a.ritmo);
  if (a.load === "stop") return api.loadStop();
  if (a.load) return api.loadStart(a.load);
  return null;
}

function Current({ exp, setExp, view, ui, dispatch, act, api, readonly, rec }) {
  const s = step(exp);
  const i = exp.current;
  const [pick, setPick] = useState(ui.selected ?? view.flightIds[0] ?? "");
  if (!s) return null;
  const st = exp.steps[i];
  const now = () => view.t;
  // Para mostrar, el nombre corto del vuelo (los parámetros llevan el id completo)
  const label = fill(exp.def.pasos[i].texto, { ...exp.vars, vuelo: view.flights[exp.vars.vuelo]?.short ?? exp.vars.vuelo });
  const goTo = () => {
    const evs = rec.eventsBetween(exp.startedAt - 1, view.t);
    const target = evs.find((e) => e.type === s.ir_a.evento) ?? evs[0];
    if (target) dispatch({ type: "seek", t: target.lab_at });
  };

  return html`<div class="exp-current">
    <p><b>${i + 1}. ${label}</b></p>
    ${s.mira ? html`<p class="mira">Mirá: ${s.mira.texto}</p>` : null}
    ${s.elegir ? html`<div><select value=${pick} onChange=${(e) => setPick(e.target.value)}>
        ${view.flightIds.map((id) => html`<option value=${id}>${view.flights[id].short} · ${view.flights[id].state.replace(/-/g, " ")}</option>`)}</select>
      <button class="act" disabled=${!pick} onClick=${() => { setExp(choose(exp, pick)); dispatch({ type: "select", flight: pick, push: true }); }}>Elegir</button></div>` : null}
    ${s.accion && st.status === "pendiente" ? html`<${Action} label=${"⚡ " + label} disabled=${readonly}
        confirm=${s.peligro ? { text: "Esto puede dejar vuelos sin mayoría o perder datos, a propósito.", yes: "Sí, hacerlo" } : null}
        onRun=${async () => { await runAction(s.accion, act, api); setExp((x) => began(x, now())); }} />` : null}
    ${s.espera && st.status === "corriendo" ? html`<p class="muted small">Esperando lo que tiene que pasar (hasta ${s.espera.plazo_s ?? 30} s)…</p>` : null}
    ${s.ir_a ? html`<button class="act" onClick=${goTo}>Ir a ese momento ⏸</button>` : null}
    ${!s.accion && !s.espera && !s.elegir && !s.medir ? html`<button class="act" onClick=${() => setExp(done(exp, now()))}>Listo ✓</button>` : null}
  </div>`;
}

function Result({ exp, dispatch }) {
  return html`<div class="exp-result">
    <h3>Medido</h3>
    <ul class="list">${(exp.measures ?? []).map((m) => html`<li key=${m.nombre}>${m.texto}</li>`)}</ul>
    <p>¿Se cumplió la hipótesis? <b class=${exp.cumple === false ? "bad" : exp.cumple ? "ok" : ""}>${exp.cumple == null ? "mirá lo medido" : exp.cumple ? "✓ sí" : "✗ no: encontraste algo"}</b></p>
    <details class="exam"><summary>Pregunta de examen ▸</summary><p><b>${exp.def.examen.pregunta}</b></p><p>${exp.def.examen.respuesta}</p></details>
    <p>Concepto: <button class="link" onClick=${() => dispatch({ type: "push", panel: { kind: "concept", id: exp.def.concepto } })}>${conceptTitle(exp.def.concepto)} ▸</button></p>
  </div>`;
}

export function ExperimentPanel(props) {
  const { id, exp, setExp, startExp, stopExp, view, dispatch, readonly, act, api } = props;
  const def = EXPERIMENT_BY_ID[id];
  const [undoLog, setUndoLog] = useState(null);
  const [starting, setStarting] = useState(null);
  if (!def) return html`<p class="muted">No existe ese experimento.</p>`;
  const mine = exp?.def.id === id;
  const other = exp && !mine;
  const pre = checks(mine ? exp : { def, vars: { vuelo: props.ui.selected } }, view);
  // Lo que Empezar arregla solo (apagar el autoescalado): sin eso, escalar a
  // mano, el desastre y la vuelta fallan a mitad del experimento
  const autoFix = readonly ? [] : pre.filter((c) => !c.ok && c.auto && c.arreglar?.chaos);
  const begin = async () => {
    if (autoFix.length) {
      setStarting(`${autoFix.map((c) => c.boton).join(" y ")}…`);
      try {
        for (const c of autoFix) await api.chaos(c.arreglar.chaos, c.arreglar.params ?? {}, { wait: true });
      } catch (e) {
        setStarting(`✗ No se pudo: ${e.message}. Probá con el botón de arriba.`);
        return;
      }
      setStarting(null);
    }
    startExp(def);
  };
  const reOn = autoFix.some((c) => c.chequeo === "sin_autoescalador");

  // Las fallas se esperan (?wait=true): así van en orden (apagar el autoescalado antes
  // de escalar, que con el HPA prendido falla) y un error se ve en la lista
  const undo = async () => {
    const log = [];
    const show = () => setUndoLog([...log]);
    const desired = view.regions.principal.desired;
    for (const a of undoActions(exp ?? { def, vars: {} })) {
      try {
        // Bajar de a un pod: con el rebalanceo, los pods nuevos tienen copias, y sacar
        // dos de golpe puede llevarse 2 de las 3 de un vuelo (queda sin mayoría)
        if (a.chaos === "scale" && desired != null && desired > a.params.replicas + 1) {
          for (let n = desired - 1; n > a.params.replicas; n--) {
            await api.chaos("scale", { replicas: n }, { wait: true });
            log.push(`✓ scale a ${n}; esperando ${STEP_DOWN_MS / 1000} s a que Membership reponga las copias…`);
            show();
            await new Promise((ok) => setTimeout(ok, STEP_DOWN_MS));
          }
        }
        if (a.chaos) await api.chaos(a.chaos, a.params ?? {}, { wait: true });
        else await runAction(a, act, api);
        log.push(`✓ ${a.chaos ?? "carga"} ${a.chaos ? JSON.stringify(a.params ?? {}) : a.load === "stop" ? "parada" : ""}`);
      } catch (e) {
        log.push(`✗ ${a.chaos ?? "carga"}: ${e.message}`);
      }
      show();
    }
    if (!log.length) setUndoLog(["No había nada que deshacer."]);
  };

  // Volver a la lista, con o sin experimento en curso (el que corre sigue: se retoma
  // desde la barra de arriba o desde la lista). Si la lista ya está abajo en la pila, alcanza con volver
  const back = props.ui.panels.at(-2)?.kind === "experiments"
    ? () => dispatch({ type: "pop" })
    : () => dispatch({ type: "open", panel: { kind: "experiments" } });
  return html`<div class="summary experiment">
    <button class="link exp-back" onClick=${back}>‹ Todos los experimentos</button>${mine && !finished(exp) ? html`<span class="muted small"> (este sigue en curso)</span>` : null}
    <p class="muted small">${def.tema} · ${def.duracion}${def.avanzado ? " · avanzado" : ""}</p>
    ${def.avanzado ? html`<p class="warn small">Avanzado: deja vuelos con dos líderes y pierde ventas confirmadas a propósito. Después, "Dejar todo como estaba".</p>` : null}
    <p><b>Hipótesis:</b> ${def.hipotesis}</p>
    ${!mine ? html`<div class="checks">Antes de empezar: ${pre.map((c) => html`<span key=${c.chequeo} class=${c.ok ? "ok" : "bad"}>${c.ok ? "✓" : "✗"} ${c.texto}
      ${!c.ok && c.arreglar && !readonly ? html` <button class="act" onClick=${() => runAction(c.arreglar, act, api)}>${c.boton}</button>` : null}</span>`)}</div>` : null}

    ${!mine ? html`<p>${other ? html`<span class="muted">Hay otro experimento en curso: terminalo antes.</span>`
        : html`<button class="act" disabled=${starting && !starting.startsWith("✗")} onClick=${begin}>${autoFix.length ? `${autoFix.map((c) => c.boton).join(" y ")} y empezar` : "Empezar"}</button>
            ${starting ? html`<span class=${"small " + (starting.startsWith("✗") ? "bad" : "muted")}> ${starting}</span>`
              : autoFix.length ? html`<span class="muted small"> Este experimento escala a mano: con el autoescalado prendido, eso falla.${reOn ? ' "Dejar todo como estaba" lo vuelve a prender.' : ""}</span>` : null}
            ${readonly ? html`<span class="muted small"> En una reproducción se recorren los pasos, pero las acciones quedan deshabilitadas.</span>` : null}`}</p>` : null}

    ${mine ? html`<ol class="steps">${def.pasos.map((p, k) => html`<li key=${k} class=${exp.steps[k].status}>
        <span class="icon">${ICON[exp.steps[k].status]}</span> ${p.texto.replace("{vuelo}", view.flights[exp.vars.vuelo]?.short ?? "el vuelo")}
        ${exp.steps[k].note ? html`<br /><span class="warn small">${exp.steps[k].note}</span>` : null}</li>`)}</ol>
      ${finished(exp) ? html`<${Result} exp=${exp} dispatch=${dispatch} />` : html`<${Current} ...${props} />`}
      <div class="actions">
        <button class="act" disabled=${readonly} onClick=${undo}>Dejar todo como estaba</button>
        <button class="link" onClick=${stopExp}>Terminar el experimento</button>
        ${undoLog ? html`<ul class="list small">${undoLog.map((l, k) => html`<li key=${k}>${l}</li>`)}</ul>` : null}
      </div>` : null}
  </div>`;
}

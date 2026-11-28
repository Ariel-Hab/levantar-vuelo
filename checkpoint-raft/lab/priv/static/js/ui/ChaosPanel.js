// Las fallas (spec §4.6): el catálogo de GET /api/chaos con la hipótesis de
// cada una. Los parámetros se eligen de listas armadas con lo que hay ahora.
import { html, useEffect, useState } from "/vendor/preact-htm.js";
import { api } from "../api.js";
import { Action } from "./bits.js";

const DANGER = {
  disaster: { text: "Borra la región principal (con sus logs) y promueve contingencia.", yes: "Sí, declarar el desastre" },
  promote: { text: "Con la región principal viva puede haber dos líderes vendiendo lo mismo.", yes: "Sí, promover" },
};

/** Las opciones de un parámetro según su nombre. */
function options(name, view) {
  if (name === "pod") return view.cards.filter((c) => c.pod && !c.ghost).map((c) => [c.pod, `${c.short} · ${c.pod}`]);
  if (name === "machine") return view.machines.map((m) => [m.name, `${m.short} (${m.state})`]);
  if (name === "flight") return view.flightIds.map((id) => [id, `${view.flights[id].short} · ${id}`]);
  if (name === "node") return view.cards.filter((c) => c.erlang && c.raw.node?.reachable).map((c) => [c.erlang, `nodo ${c.short}`]);
  return null;
}

const DEFAULTS = { replicas: 3, skew_ms: 300_000, force: true, per_s: 40, target: 60, max: 5, loss_pct: 30 };
// Cómo se llama cada parámetro numérico en el formulario
const LABELS = { skew_ms: "desfase (ms)", per_s: "pedidos/s por nodo (0 = sin límite)", target: "objetivo (%)", max: "tope de pods" };

function ActionForm({ a, view, act, readonly }) {
  const [params, setParams] = useState(() => {
    const p = {};
    for (const [k, type] of Object.entries(a.params ?? {})) p[k] = DEFAULTS[k] ?? options(k, view)?.[0]?.[0] ?? (type === "integer" ? 0 : "");
    return p;
  });
  const set = (k, v) => setParams({ ...params, [k]: v });
  // Si el panel se abrió antes de que hubiera datos, cada lista toma su primera opción
  const effective = { ...params };
  for (const k of Object.keys(a.params ?? {})) {
    const opts = options(k, view);
    if (opts?.length && !opts.some(([v]) => v === params[k])) effective[k] = opts[0][0];
  }
  const danger = DANGER[a.id] ?? (a.id === "scale" && effective.replicas < 2
    ? { text: "Con menos de 2 pods principales no hay mayoría: los vuelos dejan de vender.", yes: `Sí, escalar a ${effective.replicas}` } : null);

  return html`<li class="chaos">
    <b>${a.title}</b>
    <p class="small">${a.description}</p>
    ${a.hypothesis ? html`<p class="small hyp">Hipótesis: ${a.hypothesis}</p>` : null}
    ${Object.entries(a.params ?? {}).map(([k, type]) => {
      const opts = options(k, view);
      if (type === "boolean") return html`<label class="inline small" key=${k}><input type="checkbox" checked=${params[k]} onChange=${(e) => set(k, e.target.checked)} /> ${k === "force" ? "de golpe" : k}</label>`;
      if (opts) return html`<label class="inline small" key=${k}>${k} <select value=${effective[k]} onChange=${(e) => set(k, e.target.value)}>
        ${opts.map(([v, label]) => html`<option value=${v}>${label}</option>`)}</select></label>`;
      return html`<label class="inline small" key=${k}>${LABELS[k] ?? k}
        <input type="number" value=${params[k]} onInput=${(e) => set(k, Number(e.target.value))} /></label>`;
    })}
    <${Action} label="⚡ Ejecutar" disabled=${readonly} confirm=${danger} onRun=${() => act(a.id, effective, a.title)} />
  </li>`;
}

export function ChaosPanel({ view, act, readonly }) {
  const [catalog, setCatalog] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    api.catalog().then(setCatalog, (e) => setError(e.message));
  }, []);
  if (error) return html`<p class="bad">No se pudo leer el catálogo: ${error}</p>`;
  if (!catalog) return html`<p class="muted">Cargando…</p>`;
  return html`<div class="summary">
    ${readonly ? html`<p class="muted small">Es una reproducción: se puede leer, pero no actuar sobre el cluster.</p>` : null}
    <ul class="chaos-list">${catalog.map((a) => html`<${ActionForm} key=${a.id} a=${a} view=${view} act=${act} readonly=${readonly} />`)}</ul>
  </div>`;
}

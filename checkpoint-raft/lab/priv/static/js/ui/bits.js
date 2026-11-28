// Piezas chicas que comparten los paneles.
import { html, useState } from "/vendor/preact-htm.js";
import { eventLine } from "../model/eventText.js";

/**
 * El "?" de un término: abre su concepto encima (nivel 5). type="button": dentro
 * de un formulario (el de la carga), un botón sin tipo lo enviaría.
 */
export function Q({ id, dispatch, title }) {
  return html`<button type="button" class="q" title=${title ?? "¿Qué es esto?"}
    onClick=${() => dispatch({ type: "push", panel: { kind: "concept", id } })}>?</button>`;
}

export function clock(ms) {
  if (ms == null) return "—";
  const d = new Date(ms);
  return d.toLocaleTimeString("es-AR", { hour12: false }) + "." + Math.floor(d.getMilliseconds() / 100);
}

export const ago = (t, since) => (since == null ? "" : `hace ${Math.max(0, Math.round((t - since) / 1000))} s`);

/** Una lista de eventos, el más nuevo arriba. Un clic salta a ese momento (pausa). */
export function EventList({ events, view, dispatch, limit = 8 }) {
  const lines = [];
  for (let i = events.length - 1; i >= 0 && lines.length < limit; i--) {
    const l = eventLine(events[i], view);
    if (l) lines.push({ e: events[i], ...l });
  }
  if (!lines.length) return html`<p class="muted small">Sin eventos en el último minuto.</p>`;
  return html`<ul class="events">${lines.map(({ e, text, tone, derived, side }) => html`
    <li key=${e.lab_seq + ":" + e.type} class=${tone + " " + side}>
      <button class="link time" title="Ir a ese momento (pausa)" onClick=${() => dispatch({ type: "seek", t: e.lab_at })}>${clock(e.lab_at)}</button>
      ${" "}${text}${derived ? html` <span class="muted" title="deducido de comparar estados">≈</span>` : null}
    </li>`)}</ul>`;
}

/** Los datos crudos (nivel 6), plegados. */
export function Raw({ data, label = "Ver los datos crudos" }) {
  const [open, setOpen] = useState(false);
  return html`<div class="raw">
    <button class="link" onClick=${() => setOpen(!open)}>{ } ${open ? "Ocultar" : label}</button>
    ${open ? html`<pre>${JSON.stringify(data, null, 2)}</pre>` : null}
  </div>`;
}

/**
 * Un botón de acción. Con `confirm`, primero pide confirmación dentro del
 * panel (nunca un diálogo del navegador) con un botón rojo explícito.
 */
export function Action({ label, onRun, confirm = null, disabled = false, title }) {
  const [asking, setAsking] = useState(false);
  if (asking) {
    return html`<div class="confirm">
      <p>${confirm.text}</p>
      <button class="danger" onClick=${() => { setAsking(false); onRun(); }}>${confirm.yes}</button>
      <button class="link" onClick=${() => setAsking(false)}>Cancelar</button>
    </div>`;
  }
  return html`<button class="act" disabled=${disabled} title=${title ?? (disabled ? "En una reproducción no se puede actuar sobre el cluster" : null)}
    onClick=${() => (confirm ? setAsking(true) : onRun())}>${label}</button>`;
}

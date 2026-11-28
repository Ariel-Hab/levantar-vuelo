// El historial (spec §6): los eventos hasta el instante t, filtrables por
// vuelo, nodo o tipo. Un clic en una fila salta a ese momento.
import { html, useState } from "/vendor/preact-htm.js";
import { eventLine, aboutCard, aboutFlight } from "../model/eventText.js";
import { clock } from "./bits.js";

const LIMIT = 300;

export function History({ rec, view, dispatch, onClose }) {
  const [flight, setFlight] = useState("");
  const [card, setCard] = useState("");
  const [type, setType] = useState("");
  const { from } = rec.range();
  const all = from == null ? [] : rec.eventsBetween(from - 1, view.t);
  const types = [...new Set(all.map((e) => e.type))].filter((x) => x !== "load_stats").sort();
  const c = card ? view.cardsByKey[card] : null;

  const rows = [];
  for (let i = all.length - 1; i >= 0 && rows.length < LIMIT; i--) {
    const e = all[i];
    if (type && e.type !== type) continue;
    if (flight && !aboutFlight(e, flight)) continue;
    if (c && !aboutCard(e, c)) continue;
    const l = eventLine(e, view);
    if (l) rows.push({ e, ...l });
  }

  return html`<div class="history" onClick=${(e) => e.stopPropagation()}>
    <div class="history-head">
      <b>📜 Historial</b> <span class="muted small">hasta ${clock(view.t)}</span>
      <select value=${flight} onChange=${(e) => setFlight(e.target.value)}><option value="">todos los vuelos</option>
        ${view.flightIds.map((id) => html`<option value=${id}>${view.flights[id].short}</option>`)}</select>
      <select value=${card} onChange=${(e) => setCard(e.target.value)}><option value="">todos los nodos</option>
        ${view.cards.map((k) => html`<option value=${k.key}>${k.erlang ? "nodo" : "pod"} ${k.short}</option>`)}</select>
      <select value=${type} onChange=${(e) => setType(e.target.value)}><option value="">todos los tipos</option>
        ${types.map((t) => html`<option value=${t}>${t}</option>`)}</select>
      <span class="spacer"></span>
      <button class="close" onClick=${onClose}>✕</button>
    </div>
    <ul class="events">${rows.map(({ e, text, tone, side, derived }) => html`<li key=${(e.lab_seq ?? e.lab_at) + e.type} class=${tone + " " + side}>
      <button class="link time" onClick=${() => dispatch({ type: "seek", t: e.lab_at })}>${clock(e.lab_at)}</button>
      ${" "}<span class="muted small">${e.type}</span> ${text}${derived ? html` <span class="muted" title="deducido de comparar estados">≈</span>` : null}
    </li>`)}</ul>
    ${rows.length === LIMIT ? html`<p class="muted small">Se muestran los últimos ${LIMIT}.</p>` : null}
  </div>`;
}

// Vuelos (spec §4.6): primero una lista simple, con los que tienen problemas
// arriba; "ver como tabla" muestra la matriz vuelos × nodos.
import { html, useState } from "/vendor/preact-htm.js";
import { nodeShort } from "../model/names.js";
import { Q } from "./bits.js";

const ORDER = { "no-puede-vender": 0, "buscando-lider": 1, vendiendo: 2, agotado: 3, cerrado: 4 };
const WORD = { "no-puede-vender": "no puede vender", "buscando-lider": "buscando líder", vendiendo: "vendiendo", agotado: "agotado", cerrado: "cerrado" };
const SYMBOL = { lider: "★", copia: "●", candidato: "◐", "pre-voto": "◔", "poniendose-al-dia": "◑", respaldo: "◌", perdida: "✕" };

export function FlightsPanel({ view, dispatch }) {
  const [table, setTable] = useState(false);
  const flights = view.flightIds.map((id) => view.flights[id]).sort((a, b) => ORDER[a.state] - ORDER[b.state] || (a.id < b.id ? -1 : 1));
  if (!flights.length) return html`<p class="muted">No hay vuelos todavía. Arrancá una carga (▶ Carga): crea los suyos.</p>`;
  const pick = (id) => dispatch({ type: "select", flight: id, push: true });

  if (!table) {
    return html`<div class="summary">
      <ul class="flights">${flights.map((f) => html`<li key=${f.id} class=${f.state}>
        <button class="link" onClick=${() => pick(f.id)}>${f.short}</button>
        <span class="muted small"> ${f.id}</span><br />
        <span class=${"state " + f.state}>● ${WORD[f.state]}</span>
        <span class="muted small"> · ${f.leader ? `líder en nodo ${nodeShort(f.leader)}` : "sin líder"}${f.rps ? ` · ${f.rps}/s` : ""}</span>
      </li>`)}</ul>
      <button class="link" onClick=${() => setTable(true)}>ver como tabla ▸</button>
    </div>`;
  }

  const cards = view.cards.filter((c) => c.erlang && !c.ghost);
  return html`<div class="summary">
    <button class="link" onClick=${() => setTable(false)}>◂ ver como lista</button>
    <div class="matrix-wrap"><table class="matrix">
      <thead><tr><th>vuelo</th>${cards.map((c) => html`<th key=${c.key} title=${c.erlang}>${c.short}</th>`)}<th>T <${Q} id="eleccion-y-termino" dispatch=${dispatch} /></th><th>quórum</th><th>DR</th></tr></thead>
      <tbody>${flights.map((f) => html`<tr key=${f.id} class=${f.state} onClick=${() => pick(f.id)}>
        <td>${f.short}</td>
        ${cards.map((c) => {
          const m = f.members.find((x) => x.card === c.key);
          return html`<td key=${c.key} class=${m ? "role " + m.role : ""} title=${m?.role ?? ""}>${m ? SYMBOL[m.role] : ""}</td>`;
        })}
        <td>${f.term}</td><td class=${f.votersAlive < f.majority ? "bad" : ""}>${f.votersAlive}/${f.voters}</td>
        <td>${f.drLag == null ? "—" : f.drLag <= 10 ? "al día" : `−${f.drLag}`}</td>
      </tr>`)}</tbody>
    </table></div>
    <p class="muted small">★ líder · ● copia · ◑ poniéndose al día · ◌ respaldo sin voto · ✕ perdida · ◐ candidato · ◔ pre-voto</p>
  </div>`;
}

// El panel lateral: una pila (spec §4.6). "‹ volver" y Esc sacan el de arriba;
// ✕ cierra todos. Cada tipo de panel es un componente.
import { html } from "/vendor/preact-htm.js";
import { FlightSummary } from "./FlightSummary.js";
import { FlightDetail } from "./FlightDetail.js";
import { NodePanel } from "./NodePanel.js";
import { RegionPanel } from "./RegionPanel.js";
import { FlightsPanel } from "./FlightsPanel.js";
import { LoadPanel } from "./LoadPanel.js";
import { ChaosPanel } from "./ChaosPanel.js";
import { ConceptCard, conceptTitle } from "./ConceptCard.js";
import { ExperimentsPanel, ExperimentPanel, experimentTitle } from "./ExperimentPanel.js";

const TITLES = {
  flight: (p, v) => `Vuelo ${v.flights[p.id]?.short ?? p.id}`,
  detail: (p, v) => `Detalle técnico · ${v.flights[p.id]?.short ?? p.id}`,
  node: (p, v) => `${v.cardsByKey[p.key]?.erlang ? "Nodo" : "Pod"} ${v.cardsByKey[p.key]?.short ?? ""}`,
  region: (p) => (p.site === "principal" ? "Región principal" : "Contingencia"),
  flights: () => "Vuelos", load: () => "Carga", chaos: () => "⚡ Fallas",
  concept: (p) => conceptTitle(p.id), experiments: () => "🧪 Experimentos", experiment: (p) => experimentTitle(p.id),
};

export function Panel(props) {
  const { ui, view, dispatch } = props;
  const p = ui.panels.at(-1);
  if (!p) return null;
  const f = p.id ? view.flights[p.id] : null;
  const missing = html`<p class="muted">Esto no aparece en este momento.</p>`;

  let body;
  switch (p.kind) {
    case "flight": body = f ? html`<${FlightSummary} f=${f} ...${props} />` : missing; break;
    case "detail": body = f ? html`<${FlightDetail} f=${f} ...${props} />` : missing; break;
    case "node": body = html`<${NodePanel} card=${view.cardsByKey[p.key]} ...${props} />`; break;
    case "region": body = html`<${RegionPanel} site=${p.site} ...${props} />`; break;
    case "flights": body = html`<${FlightsPanel} ...${props} />`; break;
    case "load": body = html`<${LoadPanel} ...${props} />`; break;
    case "chaos": body = html`<${ChaosPanel} ...${props} />`; break;
    case "concept": body = html`<${ConceptCard} id=${p.id} expected=${p.expected} ...${props} />`; break;
    case "experiments": body = html`<${ExperimentsPanel} ...${props} />`; break;
    case "experiment": body = html`<${ExperimentPanel} id=${p.id} ...${props} />`; break;
    default: body = missing;
  }

  return html`<aside class="panel" aria-label="Panel">
    <div class="panel-head">
      ${ui.panels.length > 1 ? html`<button class="link" onClick=${() => dispatch({ type: "pop" })}>‹ volver</button>` : html`<span></span>`}
      <button class="close" title="Cerrar (Esc)" onClick=${() => dispatch({ type: "closeAll" })}>✕</button>
    </div>
    <h2>${(TITLES[p.kind] ?? (() => p.kind))(p, view)}</h2>
    ${body}
  </aside>`;
}

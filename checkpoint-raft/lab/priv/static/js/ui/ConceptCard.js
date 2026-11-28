// Un concepto por capas (spec §5, nivel 5): la frase, "Ahora" con datos
// reales, "Qué debería pasar ahora ✎" si viene de un globo, cómo funciona,
// en el TP, la pregunta de examen, los relacionados y dónde leer más.
import { html, useState } from "/vendor/preact-htm.js";
import { CONCEPT_BY_ID } from "../content/concepts.js";
import { Illustration } from "./Illustrations.js";

export const conceptTitle = (id) => CONCEPT_BY_ID[id]?.titulo ?? "Concepto";

export function ConceptCard({ id, expected, view, ui, dispatch }) {
  const c = CONCEPT_BY_ID[id];
  const [drawing, setDrawing] = useState(false);
  if (!c) return html`<p class="muted">No hay un concepto "${id}".</p>`;
  let now = null;
  try {
    now = c.ahora?.(view, ui.selected) ?? null;
  } catch {
    now = null;
  }

  return html`<div class="concept">
    <p class="muted small">${c.tema}</p>
    <p class="frase">${c.frase}</p>
    ${now ? html`<p class="now"><b>Ahora:</b> ${now.replace(/^Ahora,? /, "")}</p>` : null}
    ${expected ? html`<div class="pencil-note"><b>Qué debería pasar ahora ✎</b><p>${expected}</p>
      <p class="small">Si no pasa, encontraste algo: pausá (Espacio) y mirá el historial.</p></div>` : null}
    <h3>Cómo funciona</h3>
    <p>${c.como}</p>
    ${c.ilustracion ? html`<p><button class="link" onClick=${() => setDrawing(!drawing)}>${drawing ? "▼" : "▶"} ver cómo funciona ✎</button></p>
      ${drawing ? html`<${Illustration} kind=${c.ilustracion} view=${view} sel=${ui.selected} />` : null}` : null}
    <h3>En el TP</h3>
    <p>${c.enElTp}</p>
    <details class="exam"><summary>Pregunta de examen ▸</summary>
      <p><b>${c.examen.pregunta}</b></p><p>${c.examen.respuesta}</p></details>
    ${c.relacionados.length ? html`<p class="small">Relacionados: ${c.relacionados.map((r, i) => html`${i ? " · " : ""}<button class="link"
        onClick=${() => dispatch({ type: "push", panel: { kind: "concept", id: r } })}>${conceptTitle(r)}</button>`)}</p>` : null}
    <p class="small">Para leer más:
      ${(c.fuentes.r ?? []).map((n) => html` <a href=${`/resumen#r${n}`} target="_blank" rel="noopener">resumen §${n}</a>`)}
      ${(c.fuentes.t ?? []).map((n) => html` <a href=${`/doc.html?f=tradeoffs.md#s${n}`} target="_blank" rel="noopener">tradeoffs §${n}</a>`)}
    </p>
  </div>`;
}

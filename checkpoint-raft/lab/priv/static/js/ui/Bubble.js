// Los globos (spec §4.4): oscuros, junto a lo que pasó. Si el mouse está
// encima no se van (los fija App). "¿Por qué pasa esto? ▸" abre el concepto
// con "Qué debería pasar ahora ✎".
import { html } from "/vendor/preact-htm.js";

const WIDTH = 236;
const LINE = 14;
const CHARS = 36;

/** Parte un texto en renglones de hasta `max` letras. */
export function wrap(text, max = CHARS) {
  const lines = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && (line + " " + word).length > max) {
      lines.push(line);
      line = word;
    } else line = line ? line + " " + word : word;
  }
  if (line) lines.push(line);
  return lines;
}

function anchorPoint(b, lay, view) {
  const a = b.anchor ?? {};
  if (a.card && lay.cards[a.card]) {
    const r = lay.cards[a.card];
    return { x: r.x + r.w * 0.6, y: r.y };
  }
  if (a.flight && lay.chips[a.flight]) {
    const r = lay.chips[a.flight];
    return { x: r.x + r.w / 2, y: r.y };
  }
  if (a.flight && view.flights[a.flight]?.home && lay.cards[view.flights[a.flight].home]) {
    const r = lay.cards[view.flights[a.flight].home];
    return { x: r.x + r.w / 2, y: r.y };
  }
  if (a.users) return { x: lay.users.x + 120, y: lay.users.y + 26 };
  const r = lay.regions[a.region ?? "principal"];
  return { x: r.x + r.w / 2, y: r.y };
}

const FILL = { event: "#1f2430", neutral: "#3b4252", bad: "#8f2f2f" };

export function Bubbles({ bubbles, lay, view, onWhy, onDismiss, onHover }) {
  const placed = [];
  return html`<g class="bubbles">${bubbles.map((b) => {
    const lines = wrap(b.text);
    const h = 12 + lines.length * LINE + (b.concept ? 18 : 0) + (b.deduced ? 12 : 0);
    const p = anchorPoint(b, lay, view);
    const x = Math.max(6, Math.min(lay.width - WIDTH - 6, p.x - 40));
    let y = p.y - h - 12;
    if (y < 4) y = p.y + 16;
    // Que no se pisen: si choca con uno ya ubicado, va debajo
    for (const q of placed) if (x < q.x + WIDTH && q.x < x + WIDTH && y < q.y + q.h && q.y < y + h) y = q.y + q.h + 6;
    placed.push({ x, y, h });
    const tipX = Math.max(x + 12, Math.min(x + WIDTH - 12, p.x));
    const below = y > p.y;

    return html`<g key=${b.id} class="bubble" onMouseEnter=${() => onHover(b)} onMouseLeave=${() => onHover(null)}
                   onClick=${(e) => e.stopPropagation()}>
      <path d=${below ? `M${tipX - 6},${y} L${tipX},${y - 7} L${tipX + 6},${y}` : `M${tipX - 6},${y + h} L${tipX},${y + h + 7} L${tipX + 6},${y + h}`}
            fill=${FILL[b.tone]} opacity="0.96" />
      <rect x=${x} y=${y} width=${WIDTH} height=${h} rx="8" fill=${FILL[b.tone]} opacity="0.96" />
      ${lines.map((line, i) => html`<text x=${x + 12} y=${y + 18 + i * LINE} font-size="11" fill="#fff">${line}</text>`)}
      ${b.deduced ? html`<text x=${x + 12} y=${y + 16 + lines.length * LINE} font-size="9.5" fill="#c9cdd6">≈ deducido de los estados</text>` : null}
      ${b.concept ? html`<text x=${x + 12} y=${y + h - 9} font-size="10.5" fill="#9cc0ff" style=${{ cursor: "pointer" }}
                             onClick=${() => onWhy(b)}>¿Por qué pasa esto? ▸</text>` : null}
      <text x=${x + WIDTH - 14} y=${y + 15} font-size="11" fill="#c9cdd6" style=${{ cursor: "pointer" }}
            onClick=${() => onDismiss(b)}>✕</text>
    </g>`;
  })}</g>`;
}

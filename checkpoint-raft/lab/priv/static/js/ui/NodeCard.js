// Una tarjeta por pod (spec §4.2 y §4.3): su nombre, su estado en palabras y,
// adentro, las fichas de los vuelos que lidera (las dibuja FlightChip).
// El aspecto de cada estado es el del glosario (sección "Nodo"). Con la
// capacidad simulada prendida, una barrita con la utilización del nodo.
import { html } from "/vendor/preact-htm.js";
import { C, fit } from "./palette.js";

const LOOK = {
  funcionando: { fill: "#f7f9fc", stroke: C.ok, width: 2, text: C.okText, word: "funcionando", dot: C.ok },
  arrancando: { fill: "#f3f6fb", stroke: "#8fa7cf", width: 2, dash: "6 4", cls: "march", text: "#6a7896", word: "arrancando" },
  "no-contesta": { fill: "#f1f2f4", stroke: C.unk, width: 2, text: C.muted, word: "no contesta …", wordCls: "blink" },
  apagandose: { fill: "#fdf9ef", stroke: C.warn, width: 2, dash: "6 4", cls: "march-back", text: C.warnText, word: "apagándose" },
  "se-apago": { fill: "none", stroke: C.pencil, width: 1.4, dash: "4 4", pencil: true, text: C.pencil, word: "se apagó", italic: true },
  caido: { fill: "#f4f4f5", stroke: C.bad, width: 1.6, dash: "5 4", text: C.bad, word: "caído", nameColor: C.unk },
  "sin-datos": { fill: "#f1f2f4", stroke: C.unk, width: 2, text: C.muted, word: "sin datos" },
};

const ago = (t, since) => (since == null ? "" : ` hace ${Math.max(0, Math.round((t - since) / 1000))} s`);

// La barrita de la utilización: verde, amarilla desde el 70 %, roja desde el 90 % o si rechaza
const METER = { w: 34, h: 6 };
const LEVEL = { ok: [C.ok, C.okText], warn: [C.warn, C.warnText], bad: [C.bad, C.badText] };

/** La capacidad simulada en palabras (tooltip y panel del nodo). */
export function capacityText(cap) {
  return `capacidad simulada ${cap.perS} pedidos/s · ocupado ${cap.util} % de los últimos ${cap.windowS} s`
    + (cap.rejected ? ` · rechazó ${cap.rejected} ${cap.rejected === 1 ? "pedido" : "pedidos"}` : "");
}

/** El tooltip (nivel 2): una línea con lo esencial. */
export function cardTitle(card, t) {
  const parts = [`nodo ${card.short}`, LOOK[card.state]?.word ?? card.state];
  if (card.step) parts.push(card.step);
  if (card.reason) parts.push(card.reason);
  if (card.machineShort) parts.push(`en ${card.machineShort}`);
  if (card.state === "funcionando") parts.push(`lidera ${card.leads.length} · ${card.copies} copias`);
  if (card.capacity) parts.push(capacityText(card.capacity));
  if (card.state === "caido" && card.since != null) parts.push(`caído${ago(t, card.since)}`);
  return parts.join(" · ");
}

/**
 * La falla de red puesta a propósito (lab): "✂ aislado" en rojo o "📉 pierde
 * 30 %" en ámbar, arriba a la derecha de la tarjeta. x es su borde derecho.
 */
function NetBadge({ net, x, y }) {
  const bad = net.kind === "aislado";
  const w = net.text.length * 5.6 + 14;
  return html`<g pointer-events="none">
    <title>${net.long} (a propósito)</title>
    <rect x=${x - w} y=${y} width=${w} height="16" rx="8" fill=${bad ? C.badSoft : C.warnSoft} stroke=${bad ? C.bad : C.warn} stroke-width="1" />
    <text x=${x - w / 2} y=${y + 11.5} text-anchor="middle" font-size="9.5" font-weight="600" fill=${bad ? C.badText : C.warnText}>${net.text}</text>
  </g>`;
}

export function NodeCard({ card, rect, t, onClick, dim }) {
  const look = LOOK[card.state] ?? LOOK["sin-datos"];
  const name = card.erlang ? `nodo ${card.short}` : `pod ${card.short}`;
  let word = look.word;
  if (card.state === "caido") word += ago(t, card.since);
  const sub = card.step ?? card.reason;
  // Sin fichas, el detalle va debajo del estado; con fichas, al pie de la tarjeta
  const subY = card.leads.length ? rect.y + rect.h - 9 : rect.y + 48;
  const inline = "";
  const cap = card.ghost ? null : card.capacity;
  const meterX = rect.x + rect.w - 12 - METER.w;
  const [barColor, textColor] = LEVEL[cap?.level ?? "ok"];

  return html`<g class="node-card" onClick=${onClick} style=${{ cursor: "pointer", opacity: dim ? 0.55 : 1 }}>
    <title>${cardTitle(card, t)}</title>
    <g filter=${look.pencil ? "url(#pencil)" : null}>
      <rect class=${look.cls} x=${rect.x} y=${rect.y} width=${rect.w} height=${rect.h} rx="10"
            fill=${look.fill} stroke=${look.stroke} stroke-width=${look.width} stroke-dasharray=${look.dash} />
    </g>
    <text x=${rect.x + 12} y=${rect.y + 19} font-size="12.5" font-weight="600" fill=${look.nameColor ?? (look.pencil ? C.unk : C.ink)}>
      ${fit(name, rect.w - 24 - (card.net && !card.ghost ? card.net.text.length * 5.6 + 18 : 0), 12.5)}
    </text>
    ${look.dot ? html`<circle cx=${rect.x + 15} cy=${rect.y + 32} r="3" fill=${look.dot} />` : null}
    <text class=${look.wordCls} x=${rect.x + (look.dot ? 22 : 12)} y=${rect.y + 35.5} font-size="10" fill=${look.text}
          font-style=${look.italic ? "italic" : null}>
      ${fit(word + inline, rect.w - 30 - (cap ? METER.w + 34 : 0), 10)}
    </text>
    ${cap ? html`<g class="cap-meter">
      <title>${capacityText(cap)}</title>
      <text x=${meterX - 4} y=${rect.y + 35.5} font-size="9.5" text-anchor="end" fill=${textColor}>${cap.util} %</text>
      <rect x=${meterX} y=${rect.y + 29} width=${METER.w} height=${METER.h} rx="3" fill="#eceef2" />
      <rect x=${meterX} y=${rect.y + 29} width=${(METER.w * Math.min(100, cap.util)) / 100} height=${METER.h} rx="3" fill=${barColor} />
    </g>` : null}
    ${sub ? html`<text x=${rect.x + 12} y=${subY} font-size="9.5" fill="#8a93a6">
      ${fit((card.deduced ? "≈ " : "") + sub, rect.w - 24, 9.5)}
    </text>` : null}
    ${card.state === "arrancando" && !card.leads.length && !card.copies ? html`<text x=${rect.x + 12} y=${rect.y + 62} font-size="9" fill="#a3aab8">todavía sin vuelos</text>` : null}
    ${card.net && !card.ghost ? html`<${NetBadge} net=${card.net} x=${rect.x + rect.w - (card.skewMs ? 28 : 10)} y=${rect.y + 7} />` : null}
    ${card.skewMs ? html`<g transform=${`translate(${rect.x + rect.w - 16},${rect.y + 15})`}>
      <title>Reloj desfasado ${card.skewMs > 0 ? "+" : ""}${Math.round(card.skewMs / 1000)} s (a propósito)</title>
      <circle r="7" fill="#fff" stroke=${C.warn} stroke-width="1.5" />
      <line x1="0" y1="0" x2="0" y2="-4.5" stroke=${C.warn} stroke-width="1.3" stroke-linecap="round" />
      <line x1="0" y1="0" x2="3.2" y2="1.8" stroke=${C.warn} stroke-width="1.3" stroke-linecap="round" />
    </g>` : null}
  </g>`;
}

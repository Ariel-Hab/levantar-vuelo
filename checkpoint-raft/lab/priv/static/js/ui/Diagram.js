// El diagrama: es la pantalla (spec §2). Dibuja la vista con el layout; no
// calcula estados. Los clics abren paneles (un clic, una cosa).
import { html } from "/vendor/preact-htm.js";
import { Defs } from "./Defs.js";
import { NodeCard } from "./NodeCard.js";
import { FlightChip, CopyChip, flightTitle } from "./FlightChip.js";
import { ElectionRings } from "./Election.js";
import { UsersLines, LinePorts, userFlows } from "./UsersLines.js";
import { Particles } from "./Particles.js";
import { Bubbles } from "./Bubble.js";
import { SelectedFlow, selectedGeometry } from "./SelectedFlow.js";
import { C, toneColor, fit } from "./palette.js";
import { nodeShort } from "../model/names.js";

/** El título de una región va por encima de las líneas de los usuarios, con un borde del color del fondo. */
function RegionTitle({ r, title, warm }) {
  return html`<text x=${r.x + 14} y=${r.y + 19} font-size="10" letter-spacing=".08em" fill=${warm ? "#9a7440" : "#6a7896"}
      stroke=${warm ? "#faf4ea" : "#f1f5fb"} stroke-width="4" paint-order="stroke" pointer-events="none">${title}</text>`;
}

function Region({ r, title, phrase, tone, sub, solid, warm, onClick }) {
  return html`<g onClick=${onClick} style=${{ cursor: "pointer" }}>
    <title>${title}: ${phrase}</title>
    <rect x=${r.x} y=${r.y} width=${r.w} height=${r.h} rx="14"
          fill=${warm ? "#faf4ea" : "#f1f5fb"} stroke=${warm ? (solid ? C.warn : "#d8b07a") : "#b6c3d8"}
          stroke-width=${solid ? 2 : 1} stroke-dasharray=${solid ? null : "5 3"} />
    ${(sub ? sub.split(" · ") : []).map((line, i) => html`<text x=${r.x + 14} y=${r.y + 40 + i * 14} font-size="10.5"
        fill=${i ? (line.startsWith("copia al") ? "#23794a" : "#b03a3a") : "#9a7440"}>${fit(line, r.w - 28, 10.5)}</text>`)}
    <text x=${r.x + 14} y=${r.y + r.h - 13} font-size="12" font-weight="600" fill=${toneColor[tone] ?? C.muted}>
      ${fit(phrase, r.w - 28, 12)}
    </text>
  </g>`;
}

/**
 * Arriba a la derecha de la región principal, mientras cambia de tamaño: "▲
 * creando 1 pod · objetivo 4 pods" (verde) o "▼ apagando 1 pod" (ámbar), con la
 * flecha titilando.
 */
function ScalingBadge({ r, s }) {
  if (!s) return null;
  const up = s.dir === "up";
  const warn = s.dir === "warn";
  const text = fit(s.text, r.w * (warn ? 0.75 : 0.6), 10.5);
  const w = text.length * 5.9 + 20;
  const x = r.x + r.w - 12 - w;
  return html`<g pointer-events="none">
    <title>${s.text}</title>
    <rect x=${x} y=${r.y + 7} width=${w} height="18" rx="9" fill=${up ? "#e8f5ec" : warn ? C.badSoft : C.warnSoft}
          stroke=${up ? C.ok : warn ? C.bad : C.warn} stroke-width="1" />
    <text x=${x + 10} y=${r.y + 20} font-size="10.5" font-weight="600" fill=${up ? C.okText : warn ? C.badText : C.warnText}>
      <tspan class="blink">${text.slice(0, 1)}</tspan>${text.slice(1)}
    </text>
  </g>`;
}

/** La línea "copia" entre las dos regiones; cortada, con una ✕ roja. */
function DrLink({ lay, cut }) {
  const p = lay.regions.principal;
  const c = lay.regions.contingencia;
  const y = p.y + p.h / 2;
  const x1 = p.x + p.w + 2;
  const x2 = c.x - 2;
  const mid = (x1 + x2) / 2;
  return html`<g>
    <title>${cut ? "Enlace con contingencia cortado: no le llegan las copias" : "Contingencia recibe una copia de cada venta"}</title>
    <line x1=${x1} y1=${y} x2=${x2} y2=${y} stroke=${cut ? C.bad : "#c9a06a"} stroke-width="1.6"
          stroke-dasharray=${cut ? "3 3" : null} marker-end=${cut ? null : "url(#a-dr)"} />
    <text x=${mid} y=${y - 8} text-anchor="middle" font-size="9.5" fill=${cut ? C.bad : "#9a7440"}>${cut ? "cortado" : "copia"}</text>
    ${cut ? html`<path d=${`M${mid - 6},${y - 6} L${mid + 6},${y + 6} M${mid + 6},${y - 6} L${mid - 6},${y + 6}`} stroke=${C.bad} stroke-width="2.4" />` : null}
  </g>`;
}

function Machines({ view, lay }) {
  return view.machines.map((m) => {
    const r = lay.machines[m.name];
    if (!r) return null;
    const off = m.state === "apagada";
    return html`<g key=${m.name}>
      <title>${m.short}: ${m.state === "cerrada" ? "cerrada a pods nuevos (la vaciaste)" : m.state}</title>
      <rect x=${r.x} y=${r.y} width=${r.w} height=${r.h} rx="7" fill=${off ? "url(#hatch)" : "#ffffff"} fill-opacity=${off ? 1 : 0.55}
            stroke=${m.state === "cerrada" ? C.warn : "#b9bec8"} stroke-width=${m.state === "cerrada" ? 1.4 : 1} />
      <circle cx=${r.x + 8} cy=${r.y + 8} r="2" fill=${off ? C.unk : C.ok} />
      <circle cx=${r.x + 14} cy=${r.y + 8} r="2" fill=${off ? C.unk : m.state === "cerrada" ? C.warn : C.ok} />
      <text x=${r.x + 22} y=${r.y + 11} font-size="9" fill=${C.muted}>${m.short}${m.state !== "prendida" ? " · " + m.state : ""}</text>
    </g>`;
  });
}

/**
 * Los vuelos que se acaban de mudar, por tarjeta de origen. Cuando un nodo se
 * apaga entrega varios liderazgos a la vez: van en un solo cartel, si no los
 * textos se dibujan uno encima del otro.
 */
function movedByCard(view, lay) {
  const out = {};
  for (const id of view.flightIds) {
    const f = view.flights[id];
    if (!f.movedFrom || !lay.cards[f.movedFrom] || f.movedFrom === f.home) continue;
    (out[f.movedFrom] ??= []).push(f.short);
  }
  return out;
}

const movedText = (names) => names.length === 1
  ? `${names[0]} se mudó →`
  : `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]} se mudaron →`;

/** El halo del "Mirá:" de un experimento: dónde mirar. */
function Highlight({ h, view, lay }) {
  if (!h) return null;
  let r = null;
  if (h.kind === "vuelo") r = lay.chips[h.id] ?? lay.cards[view.flights[h.id]?.home];
  else if (h.kind === "region") r = lay.regions[h.id];
  else if (h.kind === "nodo") r = lay.cards[h.id];
  else if (h.kind === "usuarios") r = { x: lay.users.x - 40, y: lay.users.y - 30, w: 220, h: 56 };
  if (!r) return null;
  return html`<rect class="blink" x=${r.x - 6} y=${r.y - 6} width=${r.w + 12} height=${r.h + 12} rx="12" fill="none"
                    stroke=${C.acc} stroke-width="3" stroke-dasharray="8 5" pointer-events="none"><title>Mirá: ${h.text}</title></rect>`;
}

export function Diagram({ view, lay, ui, dispatch, speed, flows, bubbles = [], onWhy, onDismiss, onHover, highlight, onDeleteOld }) {
  const sel = ui.selected && view.flights[ui.selected] ? view.flights[ui.selected] : null;
  const leaderShort = (f) => (f.leader ? nodeShort(f.leader) : null);
  const { principal, contingencia } = view.regions;
  const open = (panel) => (e) => {
    e.stopPropagation();
    dispatch({ type: "open", panel });
  };
  const geom = sel && flows ? selectedGeometry(view, lay, sel, flows) : null;
  const particles = geom ? geom.particles : userFlows(lay);

  return html`<svg class="diagram" viewBox=${`0 0 ${lay.width} ${lay.height}`} preserveAspectRatio="xMidYMin meet"
                   role="img" aria-label=${`${principal.phrase}. Contingencia: ${contingencia.phrase}`}
                   onClick=${() => sel && dispatch({ type: "deselect" })}>
    <${Defs} />
    <${Region} r=${lay.regions.principal} title="REGIÓN PRINCIPAL" phrase=${principal.phrase} tone=${principal.tone}
               onClick=${open({ kind: "region", site: "principal" })} />
    <${Region} r=${lay.regions.contingencia} title="CONTINGENCIA" phrase=${contingencia.phrase} tone=${contingencia.tone}
               sub=${contingencia.backup?.text ?? null} solid=${contingencia.promoted} warm
               onClick=${open({ kind: "region", site: "contingencia" })} />
    <${DrLink} lay=${lay} cut=${view.drLink === "cortado"} />
    ${ui.showMachines ? html`<${Machines} view=${view} lay=${lay} />` : null}

    ${geom ? html`<${SelectedFlow} view=${view} lay=${lay} f=${sel} geom=${geom} />`
           : html`<${UsersLines} view=${view} lay=${lay} onClick=${open({ kind: "load" })} onDeleteOld=${onDeleteOld} />`}
    <${RegionTitle} r=${lay.regions.principal} title="REGIÓN PRINCIPAL" />
    <${ScalingBadge} r=${lay.regions.principal} s=${view.regions.principal.scaling} />
    <${RegionTitle} r=${lay.regions.contingencia} title="CONTINGENCIA" warm />

    ${view.cards.map((c) => lay.cards[c.key] && html`<${NodeCard} key=${c.key} card=${c} rect=${lay.cards[c.key]} t=${view.t}
        dim=${sel && !sel.members.some((m) => m.card === c.key) && sel.home !== c.key}
        onClick=${open({ kind: "node", key: c.key })} />`)}

    ${geom ? null : html`<${LinePorts} view=${view} lay=${lay} onSelect=${(id) => dispatch({ type: "select", flight: id })}
        onCard=${(key) => dispatch({ type: "open", panel: { kind: "node", key } })} />`}

    ${Object.entries(movedByCard(view, lay)).map(([key, names]) => {
      const r = lay.cards[key];
      return html`<g key=${"moved-" + key} filter="url(#pencil)" pointer-events="none">
        <text x=${r.x + r.w - 12} y=${r.y + r.h - 9} text-anchor="end" font-size="9.5" font-style="italic" fill=${C.pencil}>${fit(movedText(names), r.w - 24, 9.5)}</text>
      </g>`;
    })}

    ${view.flightIds.map((id) => {
      const f = view.flights[id];
      const rect = lay.chips[id];
      if (!rect) return null;
      return html`<${FlightChip} key=${id} f=${f} rect=${rect} title=${flightTitle(f, leaderShort(f))}
          selected=${sel?.id === id} dim=${sel && sel.id !== id}
          onClick=${(e) => { e.stopPropagation(); dispatch({ type: "select", flight: id }); }} />`;
    })}

    ${sel ? Object.entries(lay.copies).map(([key, rect]) => {
      const m = sel.members.find((x) => x.card === key);
      return m ? html`<${CopyChip} key=${"copy-" + key} f=${sel} member=${m} rect=${rect}
          onClick=${open({ kind: "node", key })} />` : null;
    }) : null}

    ${sel?.election ? html`<${ElectionRings} view=${view} lay=${lay} f=${sel} paused=${ui.paused != null} />` : null}

    ${Object.entries(lay.overflow).map(([key, o]) => html`<g key=${"over-" + key} onClick=${open({ kind: "node", key })} style=${{ cursor: "pointer" }}>
      <title>${o.n} vuelos más: abrí el nodo para verlos</title>
      <rect x=${o.x} y=${o.y} width=${o.w} height=${o.h} rx="6" fill="#f1f2f4" stroke="#d5d8de" />
      <text x=${o.x + o.w / 2} y=${o.y + o.h / 2 + 3.5} text-anchor="middle" font-size="10" fill=${C.muted}>+${o.n}</text>
    </g>`)}

    <${Highlight} h=${highlight} view=${view} lay=${lay} />
    <${Particles} flows=${particles} speed=${speed} />
    <${Bubbles} bubbles=${bubbles} lay=${lay} view=${view} onWhy=${onWhy} onDismiss=${onDismiss} onHover=${onHover} />
  </svg>`;
}

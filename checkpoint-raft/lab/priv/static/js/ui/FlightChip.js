// La ficha de un vuelo (spec §4.2): nombre corto, punto de estado, pedidos/s o
// la palabra de estado, y una barrita de asientos vendidos. Se mueve sola
// cuando el vuelo se muda (transición CSS de transform). Aspecto: glosario,
// "Vuelos al entrar" y "Vuelo elegido".
import { html } from "/vendor/preact-htm.js";
import { C, fit } from "./palette.js";

const LOOK = {
  vendiendo: { fill: "#fff", stroke: "#cfd6e2", name: C.ink },
  agotado: { fill: "#f6f6f7", stroke: "#dfe1e5", name: "#8a909a", word: ["agotado"], wordColor: "#8a909a" },
  cerrado: { fill: "#f6f6f7", stroke: "#dfe1e5", name: "#8a909a", word: ["cerrado"], wordColor: "#8a909a" },
  "buscando-lider": { fill: C.warnSoft, stroke: C.warn, width: 1.6, dash: "4 3", name: C.warnText, word: ["buscando", "líder"], wordColor: C.warnText, blink: true },
  "no-puede-vender": { fill: C.badSoft, stroke: C.bad, width: 1.6, name: C.badText, word: ["no puede", "vender"], wordColor: C.bad },
};

const STATE_WORD = { vendiendo: "vendiendo", agotado: "agotado", cerrado: "cerrado", "buscando-lider": "buscando líder", "no-puede-vender": "no puede vender" };

// Un vuelo de una carga anterior del lab: está en el cluster, pero nadie le pide
const OTHER_LOAD = { fill: "#f6f6f7", stroke: "#dfe1e5", name: "#8a909a" };

export function flightTitle(f, leaderShort) {
  const parts = [f.id, STATE_WORD[f.state]];
  if (f.otherLoad) parts.push("de una carga anterior: la carga de ahora no le manda pedidos");
  if (f.rps) parts.push(`${f.rps} pedidos/s`);
  if (f.sales) parts.push(`${f.sales.sold} de ${f.sales.capacity} asientos${f.salesStale ? " (último dato)" : ""}`);
  if (leaderShort) parts.push(`líder en nodo ${leaderShort}`);
  return parts.join(" · ");
}

// Solo se anima la ficha que se mudó de nodo (movimiento = pasa algo); las que
// se reacomodan porque apareció o se fue una tarjeta saltan sin animación
const move = (r, animate = false) => ({ transform: `translate(${r.x}px, ${r.y}px)`, transition: animate ? "transform .6s ease, opacity .3s" : "opacity .3s" });

function SeatsBar({ x, y, w, sales, full }) {
  const ratio = sales ? Math.min(1, sales.sold / Math.max(1, sales.capacity)) : 0;
  return html`<rect x=${x} y=${y} width=${w} height="4" rx="2" fill=${full ? "#b9bec8" : "#eef0f3"} />
    ${!full && sales ? html`<rect x=${x} y=${y} width=${w * ratio} height="4" rx="2" fill="#8a93a3" />` : null}`;
}

export function FlightChip({ f, rect, title, selected, dim, onClick }) {
  if (rect.compact) {
    const look = f.otherLoad && f.state === "vendiendo" ? OTHER_LOAD : LOOK[f.state] ?? LOOK.vendiendo;
    const dot = f.otherLoad ? C.unk : { vendiendo: C.ok, "buscando-lider": C.warn, "no-puede-vender": C.bad }[f.state] ?? C.unk;
    return html`<g style=${{ ...move(rect, !!f.movedAt), opacity: dim ? 0.33 : 1, cursor: "pointer" }} class=${look.blink ? "blink" : null} onClick=${onClick}>
      <title>${title}</title>
      <rect width=${rect.w} height=${rect.h} rx="6" fill=${selected ? "#f4f7fe" : look.fill} stroke=${selected ? C.acc : look.stroke}
            stroke-width=${selected ? 2 : look.width ?? 1} stroke-dasharray=${look.dash} />
      <circle cx="9" cy=${rect.h / 2} r="3" fill=${dot} />
      <text x="16" y=${rect.h / 2 + 3.5} font-size="10" font-weight="700" fill=${selected ? C.acc : look.name}>${fit(f.short, rect.w - 18, 10)}</text>
    </g>`;
  }

  if (selected) {
    return html`<g style=${{ ...move(rect, !!f.movedAt), cursor: "pointer" }} onClick=${onClick}>
      <title>${title}</title>
      <rect width="48" height="54" rx="8" fill="#f4f7fe" stroke=${C.acc} stroke-width="2.4" />
      <text x="24" y="21" text-anchor="middle" font-size="13" font-weight="700" fill=${C.acc}>${fit(f.short, 44, 13)}</text>
      <text x="24" y="37" text-anchor="middle" font-size="10" fill=${C.acc}>${f.leader ? "★ líder" : "sin líder"}</text>
      <${SeatsBar} x="8" y="44" w="32" sales=${f.sales} />
    </g>`;
  }

  const base = LOOK[f.state] ?? LOOK.vendiendo;
  const look = f.otherLoad && f.state === "vendiendo" ? OTHER_LOAD : base;
  return html`<g style=${{ ...move(rect, !!f.movedAt), opacity: dim ? 0.33 : 1, cursor: "pointer" }} onClick=${onClick}>
    <title>${title}</title>
    <g class=${look.blink ? "blink" : null}>
      <rect width="48" height="54" rx="8" fill=${look.fill} stroke=${look.stroke} stroke-width=${look.width ?? 1} stroke-dasharray=${look.dash} />
      <text x="24" y="21" text-anchor="middle" font-size="13" font-weight="700" fill=${look.name}>${fit(f.short, 44, 13)}</text>
      ${look.word
        ? look.word.length === 1
          ? html`<text x="24" y="37.5" text-anchor="middle" font-size="10" fill=${look.wordColor}>${look.word[0]}</text>`
          : html`<text x="24" y="35" text-anchor="middle" font-size="9" fill=${look.wordColor}>${look.word[0]}</text>
                 <text x="24" y="46" text-anchor="middle" font-size="9" fill=${look.wordColor}>${look.word[1]}</text>`
        : html`<circle cx="11" cy="34" r="3.5" fill=${f.otherLoad ? C.unk : C.ok} />
               <text x="29" y="37.5" text-anchor="middle" font-size="10.5" fill=${f.otherLoad ? "#8a909a" : C.okText}>${f.rps}/s</text>`}
      ${f.state === "vendiendo" || look.word?.length === 1 ? html`<${SeatsBar} x="8" y="44" w="32" sales=${f.sales} full=${f.state !== "vendiendo"} />` : null}
    </g>
  </g>`;
}

const ROLE = {
  copia: { word: "copia" }, candidato: { word: "candidato", blink: true }, "pre-voto": { word: "pre-voto" },
  "poniendose-al-dia": { word: "copiando" }, respaldo: { word: "respaldo", dash: "4 3" },
  perdida: { word: "perdida", dash: "3 3", color: C.unk },
};

/** La copia del vuelo elegido en otra tarjeta (spec §4.5). */
export function CopyChip({ f, member, rect, onClick }) {
  const r = ROLE[member.role] ?? ROLE.copia;
  const color = r.color ?? C.acc;
  return html`<g style=${{ ...move(rect), cursor: "pointer" }} class=${r.blink ? "blink" : null} onClick=${onClick}>
    <title>${f.id} · ${r.word}${member.lastIndex != null ? ` · log hasta ${member.lastIndex}` : ""}</title>
    <rect width=${rect.w} height=${rect.h} rx=${rect.compact ? 6 : 8} fill="#fff" stroke=${color} stroke-width="1.5" stroke-dasharray=${r.dash} />
    ${rect.compact
      ? html`<text x=${rect.w / 2} y=${rect.h / 2 + 3} text-anchor="middle" font-size="8.5" font-weight="700" fill=${color}>${fit(r.word, rect.w - 4, 8)}</text>`
      : html`<text x="24" y="22" text-anchor="middle" font-size="13" font-weight="700" fill=${color}>${fit(f.short, 44, 13)}</text>
             <text x="24" y="39" text-anchor="middle" font-size="10" fill=${color}>${r.word}</text>`}
  </g>`;
}

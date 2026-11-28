// Los usuarios, arriba, y una línea por vuelo hasta su tarjeta (spec §4.2): el
// grosor es pedidos/s. Cada línea termina en una etiqueta con el nombre del
// vuelo, sobre el borde de la tarjeta y justo arriba de su ficha (LinePorts).
// Al entrar no se dibuja nada interno (ni el Service ni el reenvío al líder):
// eso aparece al elegir un vuelo.
import { html } from "/vendor/preact-htm.js";
import { curve, pathOf } from "./geometry.js";
import { C } from "./palette.js";

export function lineColor(l) {
  // Si la mayoría de sus pedidos quedan sin respuesta, la línea se tiñe de violeta
  return l.rps && l.noAnswer / l.rps > 0.5 ? "#e2c9ef" : l.rps && l.error / l.rps > 0.5 ? "#f2cfcf" : "#dfe2e7";
}

/** El color del borde y del nombre de la etiqueta: el de la línea, más oscuro. */
function portColor(l) {
  return l.rps && l.noAnswer / l.rps > 0.5 ? C.unc : l.rps && l.error / l.rps > 0.5 ? C.bad : "#8a93a3";
}

const lineTitle = (view, l) =>
  `${l.flight ? view.flights[l.flight]?.short ?? l.flight : l.label}: ${l.rps} pedidos/s · ${l.ok} con respuesta`
  + `${l.error ? ` · ${l.error} con error` : ""}${l.noAnswer ? ` · ${l.noAnswer} sin respuesta` : ""}`;

/**
 * A qué vuelos va la carga, en pocas letras: "#1 a #3" si son seguidos de la
 * carga de ahora; si no, los nombres (hasta 3).
 */
export function targetsText(view) {
  const names = view.users.lines.map((l) => view.flights[l.flight]?.short ?? l.flight);
  const nums = names.map((n) => /^#(\d+)$/.exec(n)?.[1]).map(Number);
  if (nums.every((n) => n > 0)) {
    nums.sort((a, b) => a - b);
    const seguidos = nums.every((n, i) => !i || n === nums[i - 1] + 1);
    if (nums.length > 2 && seguidos) return `${names.length > 1 ? "a los vuelos" : "al vuelo"} #${nums[0]} a #${nums[nums.length - 1]}`;
  }
  const list = names.length > 3 ? names.slice(0, 3).join(", ") + "…" : names.join(", ").replace(/, ([^,]*)$/, " y $1");
  return `${names.length > 1 ? "a los vuelos" : "al vuelo"} ${list}`;
}

/**
 * Los vuelos que quedaron de cargas anteriores: están, pero nadie les pide.
 * Cuántos hay, o 0 si no hay una carga que los distinga.
 */
export function otherLoadCount(view) {
  return view.users.lines.length ? view.flightIds.filter((id) => view.flights[id].otherLoad).length : 0;
}

export function UsersLines({ view, lay, onClick, onDeleteOld }) {
  const { users } = view;
  const u = lay.users;
  const text = users.lines.length
    ? `${users.rps} pedidos/s ${targetsText(view)}${users.noAnswer ? ` · ${users.noAnswer} sin respuesta` : ""}`
    : "sin carga del lab";
  const others = otherLoadCount(view);
  // El link para borrarlos (en una reproducción no hay: no se actúa sobre el cluster)
  const remove = (e) => {
    e.stopPropagation();
    onDeleteOld();
  };
  return html`<g>
    ${lay.lines.map((l) => html`<path key=${l.id} d=${pathOf(curve(l.from, l.to))} fill="none"
        stroke=${lineColor(l)} stroke-width=${l.width} stroke-linecap="round">
        <title>${lineTitle(view, l)}</title>
      </path>`)}
    <g style=${{ cursor: "pointer" }} onClick=${onClick}>
      <title>Los usuarios: los pedidos que manda la carga del lab, por vuelo. Cada carga crea sus vuelos (#1, #2…) y solo les pide a esos.</title>
      <use href="#users" transform=${`translate(${u.x},${u.y}) scale(0.62)`} />
      <text x=${u.x + 34} y=${u.y - 2} font-size="12" font-weight="600" fill=${C.ink}>Usuarios</text>
      <text x=${u.x + 34} y=${u.y + 12} font-size="10.5" fill=${users.noAnswer ? C.unc : C.muted}>${text}</text>
      ${others ? html`<text x=${u.x + 34} y=${u.y + 26} font-size="10.5" fill="#8a909a">en gris, vuelos de cargas anteriores: nadie les pide${onDeleteOld
        ? html` · <tspan fill=${C.acc} text-decoration="underline" onClick=${remove}>borrarlos<title>Borra ${others === 1 ? "el vuelo" : `los ${others} vuelos`} de cargas anteriores en todos los nodos. Cada vuelo es un grupo Raft que gasta CPU aunque nadie le pida.</title></tspan>`
        : null}</text>` : null}
    </g>
  </g>`;
}

/**
 * Las etiquetas donde terminan las líneas, con el nombre del vuelo. Van por
 * encima de las tarjetas (las líneas, por debajo). Un clic elige el vuelo.
 */
export function LinePorts({ view, lay, onSelect, onCard }) {
  return lay.lines.map((l) => {
    const p = l.port;
    const color = portColor(l);
    const click = (e) => {
      e.stopPropagation();
      if (l.flight) onSelect(l.flight);
      else onCard(l.card);
    };
    return html`<g key=${"port-" + l.id} style=${{ cursor: "pointer" }} onClick=${click}>
      <title>${lineTitle(view, l)}</title>
      <rect x=${p.x} y=${p.y} width=${p.w} height=${p.h} rx=${p.h / 2} fill="#fff" stroke=${color} stroke-width="1.2" />
      <text x=${p.x + p.w / 2} y=${p.y + p.h / 2 + 3.6} text-anchor="middle" font-size="10" font-weight="700" fill=${color === "#8a93a3" ? C.ink : color}>${l.label}</text>
    </g>`;
  });
}

/** Las partículas de las líneas usuario → vuelo. */
export function userFlows(lay) {
  return lay.lines.map((l) => ({
    id: l.id, rate: l.rps, geom: { curve: curve(l.from, l.to) },
    colors: { ok: l.ok, error: l.error, noAnswer: l.noAnswer },
  }));
}

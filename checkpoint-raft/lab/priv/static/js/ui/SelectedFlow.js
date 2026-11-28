// Con un vuelo elegido aparece lo interno (spec §4.5): el Service, por qué
// nodo entra cada pedido, el viaje al líder por un carril debajo de las fichas
// (verde) y las copias del líder a cada miembro (azul). Los datos son reales
// (model/flows.js); las partículas los muestran agregados por segundo.
import { html } from "/vendor/preact-htm.js";
import { curve, pathOf } from "./geometry.js";
import { C } from "./palette.js";
import { lineColor } from "./UsersLines.js";

const bottom = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h });
const shift = (p, dx) => ({ x: p.x + dx, y: p.y });
// Las respuestas de las copias al líder: violeta, un carril aparte
const ACK = "#8a63d2";
const ACK_DX = 8;
const ACK_DY = 7;
const top = (r) => ({ x: r.x + r.w / 2, y: r.y });

/** Las líneas fijas y las partículas del vuelo elegido. */
export function selectedGeometry(view, lay, f, flows) {
  const users = { x: lay.users.x, y: lay.users.y + 22 };
  const svc = lay.service;
  const svcTop = { x: svc.x, y: svc.y - 12 };
  const svcBottom = { x: svc.x, y: svc.y + 12 };
  const laneY = lay.lane.y;
  const lines = [];
  const particles = [];
  const userLine = view.users.lines.find((l) => l.flight === f.id);

  const c0 = curve(users, svcTop);
  lines.push({ id: "users-svc", d: pathOf(c0), stroke: userLine ? lineColor(userLine) : "#dfe2e7", width: 2.5 });
  if (userLine) particles.push({ id: "p-users", rate: userLine.rps, geom: { curve: c0 }, colors: userLine });

  for (const e of flows.entries) {
    const r = lay.cards[e.card];
    if (!r) continue;
    const c = curve(svcBottom, top(r));
    lines.push({ id: "svc-" + e.card, d: pathOf(c), stroke: "#cfd6e2", width: 1.5 });
    particles.push({ id: "p-svc-" + e.card, rate: e.rate, geom: { curve: c }, color: C.ok });
  }

  const leaderCard = f.leader ? view.cards.find((c) => c.erlang === f.leader)?.key : null;
  const lr = leaderCard ? lay.cards[leaderCard] : null;
  const viaLane = (from, to) => [from, { x: from.x, y: laneY }, { x: to.x, y: laneY }, to];

  for (const fw of flows.forwards) {
    const a = lay.cards[fw.fromCard];
    const b = lay.cards[fw.toCard];
    if (!a || !b) continue;
    const pts = viaLane(bottom(a), bottom(b));
    lines.push({ id: "fw-" + fw.fromCard, points: pts, stroke: "#bfe3cd", width: 1.5, dash: "4 3" });
    particles.push({ id: "p-fw-" + fw.fromCard, rate: fw.rate, geom: { points: pts }, color: C.ok });
  }

  if (lr) {
    for (const cp of flows.copies) {
      const r = lay.cards[cp.card];
      if (!r) continue;
      const pts = viaLane(bottom(lr), bottom(r));
      lines.push({ id: "copy-" + cp.card, points: pts, stroke: "#bcd0f6", width: 1.3, dash: cp.role === "respaldo" ? "2 3" : "5 3" });
      if (cp.rate) particles.push({ id: "p-copy-" + cp.card, rate: cp.rate, geom: { points: pts }, color: C.acc, r: 2.6 });
      // La respuesta del miembro al líder ("guardé hasta acá"): un carril más
      // abajo y corrido, de vuelta. Sin respuestas, el líder no junta mayoría
      const back = [shift(bottom(r), ACK_DX), { x: bottom(r).x + ACK_DX, y: laneY + ACK_DY },
                    { x: bottom(lr).x + ACK_DX, y: laneY + ACK_DY }, shift(bottom(lr), ACK_DX)];
      lines.push({ id: "ack-" + cp.card, points: back, stroke: "#d9cdf3", width: 1.1, dash: "1 3" });
      if (cp.rate) particles.push({ id: "p-ack-" + cp.card, rate: cp.rate, geom: { points: back }, color: ACK, r: 2 });
    }
  }
  return { lines, particles, servicePort: portOf(view.raw?.target) };
}

function portOf(url) {
  const m = /:(\d+)/.exec(String(url ?? "").replace(/^https?:\/\//, ""));
  return m ? m[1] : "";
}

export function SelectedFlow({ view, lay, f, geom }) {
  const s = lay.service;
  const label = view.infra === "compose" ? `nginx :${geom.servicePort}` : `Service :${geom.servicePort}`;
  const userLine = view.users.lines.find((l) => l.flight === f.id);
  const u = lay.users;
  return html`<g pointer-events="none">
    ${geom.lines.map((l) => (l.d
      ? html`<path key=${l.id} d=${l.d} fill="none" stroke=${l.stroke} stroke-width=${l.width} stroke-dasharray=${l.dash} />`
      : html`<polyline key=${l.id} points=${l.points.map((p) => `${p.x},${p.y}`).join(" ")} fill="none"
                       stroke=${l.stroke} stroke-width=${l.width} stroke-dasharray=${l.dash} stroke-linejoin="round" />`))}
    <use href="#users" transform=${`translate(${u.x},${u.y}) scale(0.62)`} />
    <text x=${u.x + 34} y=${u.y - 2} font-size="12" font-weight="600" fill=${C.ink}>Usuarios</text>
    <text x=${u.x + 34} y=${u.y + 12} font-size="10.5" fill=${C.muted}>
      ${userLine ? `${userLine.rps} pedidos/s a ${f.short}` : `sin carga del lab para ${f.short}`}
    </text>
    <g>
      <rect x=${s.x - 58} y=${s.y - 12} width="116" height="24" rx="12" fill="#eef0fb" stroke="#9aa3c7" />
      <text x=${s.x} y=${s.y + 4} text-anchor="middle" font-size="10.5" fill="#46507a">${label}</text>
    </g>
    <text x=${lay.lane.x1} y=${lay.lane.y - 5} font-size="9" fill="#a3aab8">viaje al líder · copias (azul) · respuestas al líder (violeta)</text>
  </g>`;
}

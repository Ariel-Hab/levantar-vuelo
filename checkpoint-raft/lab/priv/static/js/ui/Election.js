// La elección de un vuelo, ilustrada (no son datos medidos): un anillo por copia
// que se vacía con los tiempos de ra. Se muestra con un vuelo elegido, cuando
// el laboratorio ve que su líder se cayó (view.js: flight.election).
//
// Cómo es en ra (deps/ra/src/ra_server_proc.erl), distinto del Raft del paper:
//   - no hay latidos por grupo: un vuelo sin ventas no manda nada. Cada copia
//     vigila al líder con un monitor de Erlang y con aten, un detector de
//     fallas que late entre NODOS (uno por par de nodos, para todos los grupos)
//     y sondea cada 1 s;
//   - recién cuando detecta la caída arranca un temporizador al azar (1 a 2 s
//     si avisa aten; 0,1 a 0,6 s si se cortó la conexión), y el primero que
//     llega a cero se postula y pide votos;
//   - las copias de contingencia no votan: ignoran el temporizador.
// El valor que sorteó cada copia no se ve desde afuera, y las elecciones duran
// menos que la lectura del estado (1 s): los tiempos de acá son ilustrativos.
// El final sí es real: gana la copia que de verdad quedó de líder.
import { html, useState, useEffect, useRef } from "/vendor/preact-htm.js";
import { C } from "./palette.js";
import { nodeShort } from "../model/names.js";
import { timers, phaseAt, DETECT_MS, CAMPAIGN_MS, SHOW_WON_MS } from "../model/election.js";

const LOOK = {
  detecta: { stroke: "#b8bec9", dash: "3 3", text: C.muted },
  espera: { stroke: C.acc, dash: null, text: C.acc },
  candidata: { stroke: C.warn, dash: null, text: C.warnText },
  lider: { stroke: C.ok, dash: null, text: C.okText },
  siguio: { stroke: "#c9d3e6", dash: null, text: C.muted },
  "no-vota": { stroke: "#e3d3b8", dash: "2 3", text: "#9a7440" },
};

/** El "ahora" de la animación: el t de la vista, corrido con el reloj de pared entre lecturas. */
function useClock(t, paused) {
  const base = useRef({ t, wall: performance.now() });
  if (base.current.t !== t) base.current = { t, wall: performance.now() };
  const [now, setNow] = useState(t);
  useEffect(() => {
    if (paused) return undefined;
    let id;
    const loop = () => {
      setNow(base.current.t + Math.min(1500, performance.now() - base.current.wall));
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, [paused]);
  return paused ? t : now;
}

export function ElectionRings({ view, lay, f, paused }) {
  const now = useClock(view.t, paused);
  const e = f.election;
  if (!e) return null;
  const ms = now - e.at;
  const members = f.members.filter((m) => m.card && m.node !== e.from && !m.lost);
  const voters = members.filter((m) => m.membership === "voter");
  const tm = timers(voters, e);
  const election = { ...e, winnerTimer: e.winner ? tm[e.winner] : null };
  const winnerDone = e.winner ? DETECT_MS + tm[e.winner] + CAMPAIGN_MS : null;
  if (winnerDone != null && ms > winnerDone + SHOW_WON_MS) return null;

  const rectOf = (m) => lay.copies[m.card] ?? (lay.chips[f.id]?.card === m.card ? lay.chips[f.id] : null);
  const r0 = lay.regions.principal;
  return html`<g pointer-events="none" class="election">
    ${members.map((m) => {
      const rect = rectOf(m);
      if (!rect) return null;
      const isVoter = m.membership === "voter";
      const p = phaseAt(m, ms, tm[m.node], election, isVoter);
      const look = LOOK[p.phase];
      const cx = rect.x + rect.w / 2;
      const cy = rect.y + rect.h / 2;
      const rad = Math.max(rect.w, rect.h) / 2 + 6;
      const circ = 2 * Math.PI * rad;
      const full = p.phase === "detecta" || p.phase === "no-vota" || p.phase === "lider" || p.phase === "siguio";
      return html`<g key=${"el-" + m.node}>
        <title>${nodeShort(m.node)}: ${p.text} (ilustración con los tiempos de ra)</title>
        <circle cx=${cx} cy=${cy} r=${rad} fill="none" stroke="#eef0f4" stroke-width="3" />
        <circle cx=${cx} cy=${cy} r=${rad} fill="none" stroke=${look.stroke} stroke-width="3" stroke-linecap="round"
                stroke-dasharray=${look.dash ?? `${circ} ${circ}`}
                stroke-dashoffset=${look.dash || full ? 0 : circ * (1 - p.left)}
                transform=${`rotate(-90 ${cx} ${cy})`} />
        <text x=${cx} y=${rect.y + rect.h + 15} text-anchor="middle" font-size="9" font-weight="600" fill=${look.text}
              stroke="#fff" stroke-width="3" paint-order="stroke">${p.text}</text>
      </g>`;
    })}
    <text x=${r0.x + 14} y=${lay.lane.y + 22} font-size="9.5" font-style="italic" fill=${C.pencil}>
      Elección de ${f.short} · ilustración con los tiempos de ra (el temporizador de cada copia no se ve desde afuera); el ganador es el real
    </text>
  </g>`;
}

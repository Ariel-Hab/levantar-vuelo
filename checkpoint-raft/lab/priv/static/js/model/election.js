// Los tiempos de la ilustración de una elección (ui/Election.js): cuándo
// detecta cada copia la caída del líder, cuánto espera y quién gana. Son los
// rangos de ra (deps/ra/src/ra_server_proc.erl), no lo que sorteó cada copia,
// que no se ve desde afuera. El ganador sí es el real.

export const DETECT_MS = 1000;   // aten sondea cada 1 s
export const CAMPAIGN_MS = 450;  // pre-voto y votación
export const SHOW_WON_MS = 2500; // cuánto queda "ganó"

/** Un número estable entre 0 y 1 para cada copia y elección (no cambia entre cuadros). */
function unit(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

/**
 * Los temporizadores de las copias que votan: entre 1 y 2 s, y el ganador
 * real (si ya se sabe) con el más corto.
 */
export function timers(voters, election) {
  const out = {};
  for (const m of voters) out[m.node] = 1000 + Math.round(1000 * unit(`${election.at}:${m.node}`));
  const w = election.winner;
  if (w && out[w] != null) {
    const others = Object.entries(out).filter(([n]) => n !== w).map(([, v]) => v);
    const min = others.length ? Math.min(...others) : 2000;
    if (out[w] >= min) out[w] = Math.max(1000, min - 150);
  }
  return out;
}

/**
 * Qué muestra cada copia en el instante `ms` desde que se vio la caída:
 * { phase: "detecta"|"espera"|"candidata"|"lider"|"siguio"|"no-vota", left (0..1), text }.
 */
export function phaseAt(m, ms, timer, election, isVoter) {
  if (!isVoter) return { phase: "no-vota", left: 0, text: "no vota" };
  if (ms < DETECT_MS) return { phase: "detecta", left: 1 - ms / DETECT_MS, text: "¿y el líder? (aten)" };
  const end = DETECT_MS + timer;
  const won = election.winner === m.node;
  // Cuándo ganó el ganador real: desde ahí, las demás lo escuchan y siguen
  const wonAt = election.winner ? DETECT_MS + election.winnerTimer + CAMPAIGN_MS : null;
  if (!won && wonAt != null && ms >= wonAt) return { phase: "siguio", left: 1, text: "escuchó al líder nuevo" };
  if (ms < end) return { phase: "espera", left: 1 - (ms - DETECT_MS) / timer, text: `${((end - ms) / 1000).toFixed(1)} s` };
  if (won) return ms < end + CAMPAIGN_MS ? { phase: "candidata", left: 0, text: "candidata: pide votos" }
    : { phase: "lider", left: 0, text: `líder · término ${election.term ?? "?"}` };
  return { phase: "candidata", left: 0, text: "candidata: pide votos" };
}

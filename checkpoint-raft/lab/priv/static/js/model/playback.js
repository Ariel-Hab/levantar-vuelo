// La reproducción pausada (spec §6): saltar de evento en evento, avanzar en
// cámara lenta y las marcas de la línea de tiempo. Funciones puras.

import { eventLine, isUserAction, SYSTEM_TYPES } from "./eventText.js";

/** Los eventos que cuentan para ⏮ ⏭ (no las estadísticas de cada segundo). */
const steppable = (e) => isUserAction(e) || SYSTEM_TYPES.has(e.type) || ["raft_state", "node_down", "node_up", "clock", "chaos"].includes(e.type);

export function nextEvent(rec, t) {
  const to = rec.range().to;
  return rec.eventsBetween(t, to).find(steppable)?.lab_at ?? null;
}

export function prevEvent(rec, t) {
  const from = rec.range().from;
  const list = rec.eventsBetween(from - 1, t - 1).filter(steppable);
  return list.length ? list.at(-1).lab_at : null;
}

/** El instante después de dtReal ms de reproducción a `speed`, sin pasar del final. */
export function advance(t, dtReal, speed, to) {
  return Math.min(to, t + dtReal * speed);
}

const COLORS = { usuario: "#2b62d9", event: "#6b7280", warn: "#c98500", bad: "#d64545", neutral: "#2b62d9" };

/** Las marcas: arriba, lo que hizo el usuario; abajo, lo que pasó en el sistema. */
export function marks(rec, view) {
  const { from, to } = rec.range();
  if (from == null) return [];
  const out = [];
  for (const e of rec.eventsBetween(from - 1, to)) {
    if (!isUserAction(e) && !SYSTEM_TYPES.has(e.type)) continue;
    const line = eventLine(e, view);
    if (!line) continue;
    // Un líder que se pierde por un pase de liderazgo (data.transfer) no es una caída
    const bad = ["node_left", "dr_cut", "machine_stopped", "split_brain"].includes(e.type) || (e.type === "leader_lost" && !e.data?.transfer)
      || (e.type === "pod_gone" && !e.data?.after_terminating);
    out.push({
      at: e.lab_at, side: line.side, type: e.type, text: line.text,
      color: line.side === "usuario" ? COLORS.usuario : bad ? COLORS.bad : e.type === "promote" ? COLORS.warn : COLORS.event,
    });
  }
  return out;
}

// Nombres cortos para dibujar. El nombre completo va siempre en el tooltip y
// en los paneles (spec §4.2, "Nombres cortos").

const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

/** "levantar@10.244.1.2" → "1.2"; "levantar@nodo1" → "nodo1". */
export function nodeShort(erlangNode) {
  if (!erlangNode) return "?";
  const host = String(erlangNode).split("@").pop();
  return IPV4.test(host) ? host.split(".").slice(2).join(".") : host;
}

/** Para un pod que todavía no tiene nodo de Erlang: "levantar-vuelo-7c9f-x7k2" → "…x7k2". */
export function podShort(podName) {
  const parts = String(podName).split("-");
  const last = parts.pop();
  // En compose el último tramo es un número ("app-1"): se deja el servicio
  return "…" + (/^\d+$/.test(last) && parts.length ? parts.pop() + "-" + last : last);
}

/**
 * Vuelos de la carga del lab ("LAB-<corrida>-<n>"): "#n" si son de la corrida
 * actual; si no, los 3 últimos dígitos de la corrida y "-n". Cualquier otro,
 * hasta 5 caracteres.
 */
export function flightShort(id, currentRun = null) {
  if (currentRun && id.startsWith(currentRun + "-")) return "#" + id.slice(currentRun.length + 1);
  const m = /^LAB-(\d+)-(\d+)$/.exec(id);
  if (m) return m[1].slice(-3) + "-" + m[2];
  return id.length <= 5 ? id : id.slice(0, 5);
}

/** "levantar-vuelo-raft-worker2" → "worker 2" (el primero de kind no tiene número). */
export function machineShort(name) {
  if (!name) return null;
  const m = /worker(\d*)$/.exec(name);
  return m ? "worker " + (m[1] || "1") : name;
}

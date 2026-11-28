// Las llamadas del dashboard al lab. Las fallas van siempre async: el
// resultado llega después como evento `chaos` (y se ve en el diagrama).

async function send(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.message ?? json.error ?? `HTTP ${res.status}`);
  return json;
}

export const api = {
  // wait: espera el resultado (?wait=true) en vez del 202, para encadenar acciones en orden y ver si fallaron
  chaos: (action, params = {}, { wait = false } = {}) =>
    send("POST", `/api/chaos/${encodeURIComponent(action)}${wait ? "?wait=true" : ""}`, params),
  catalog: () => send("GET", "/api/chaos"),
  loadStart: (params) => send("POST", "/api/load", params),
  loadStop: () => send("DELETE", "/api/load"),
  // Cambia el ritmo de la carga que está corriendo (mismos vuelos)
  loadRate: (rate) => send("PATCH", "/api/load", { rate }),
  loadStatus: () => send("GET", "/api/load"),
  poll: (ms) => send("POST", "/api/poll", { ms }),
  history: () => send("GET", "/api/history"),
};

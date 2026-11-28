// La conexión en vivo con el lab: GET /api/events (SSE). Se lee con fetch y
// no con EventSource porque EventSource solo entrega los eventos cuyo tipo se
// conoce de antemano, y el cluster puede sumar tipos nuevos.
// Si se corta, reintenta: 1 s, 2 s, 4 s y después cada 5 s.

/** Parte el texto SSE en eventos completos ({event, data}) y devuelve el resto. */
export function parseSSE(buffer) {
  const blocks = buffer.replace(/\r\n/g, "\n").split("\n\n");
  const rest = blocks.pop();
  const events = [];
  for (const block of blocks) {
    let event = "message";
    const data = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":") || line === "") continue;
      const i = line.indexOf(":");
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (data.length) events.push({ event, data: data.join("\n") });
  }
  return { events, rest };
}

/** Un evento del lab como frame de la grabación. */
export function toFrame(type, data) {
  return { kind: type === "state" ? "state" : "event", lab_at: data.lab_at, lab_seq: data.lab_seq, data };
}

export const nextDelay = (attempt) => Math.min(5000, 1000 * 2 ** attempt);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Se conecta y le pasa cada frame a onFrame. onStatus recibe "conectando",
 * "ok" o "reconectando". Devuelve una función para cortar.
 */
export function connect(onFrame, onStatus, { url = "/api/events", fetchImpl = fetch } = {}) {
  let stopped = false;
  let controller = null;

  (async () => {
    let attempt = 0;
    onStatus("conectando");
    while (!stopped) {
      try {
        controller = new AbortController();
        const res = await fetchImpl(url, { signal: controller.signal, headers: { Accept: "text/event-stream" } });
        if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
        onStatus("ok");
        attempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { events, rest } = parseSSE(buffer);
          buffer = rest;
          for (const e of events) {
            try {
              onFrame(toFrame(e.event, JSON.parse(e.data)));
            } catch {
              // Un evento que no es JSON no debería llegar; se ignora
            }
          }
        }
      } catch {
        // cortado o sin conexión: se reintenta abajo
      }
      if (stopped) return;
      onStatus("reconectando");
      await sleep(nextDelay(attempt++));
    }
  })();

  return () => {
    stopped = true;
    controller?.abort();
  };
}

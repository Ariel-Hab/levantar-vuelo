// Reproduce una sesión grabada (mix lab.record, o la sintética "demo") como
// si llegara en vivo: /?replay=<nombre>[&speed=4]. Misma interfaz que stream.js.

/** Cada frame con su demora desde el primero, dividida por speed. */
export function schedule(frames, speed = 1) {
  if (!frames.length) return [];
  const t0 = frames[0].lab_at;
  return frames.map((frame) => ({ delay: (frame.lab_at - t0) / speed, frame }));
}

/**
 * Baja /fixtures/<nombre>.json y entrega los frames respetando sus tiempos.
 * onStatus recibe "conectando", "reproduccion", "fin" o "error:<motivo>".
 * Devuelve una función para cortar.
 */
export function replay(name, onFrame, onStatus, { speed = 1, fetchImpl = fetch } = {}) {
  let stopped = false;
  let timer = null;

  (async () => {
    onStatus("conectando");
    try {
      const res = await fetchImpl(`/fixtures/${encodeURIComponent(name)}.json`);
      if (!res.ok) throw new Error(`no existe la sesión "${name}"`);
      const plan = schedule((await res.json()).frames, speed);
      onStatus("reproduccion");
      const start = performance.now();
      let i = 0;
      const tick = () => {
        if (stopped) return;
        const elapsed = performance.now() - start;
        while (i < plan.length && plan[i].delay <= elapsed) onFrame(plan[i++].frame);
        if (i < plan.length) timer = setTimeout(tick, 50);
        else onStatus("fin");
      };
      tick();
    } catch (e) {
      onStatus("error:" + e.message);
    }
  })();

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// Las partículas de pedidos (regla "movimiento = pasa algo"). Un solo bucle
// requestAnimationFrame que mueve círculos SVG a mano, fuera de Preact.
//
// flows: [{ id, rate (por segundo), geom: {curve} | {points}, colors: {ok, error, noAnswer} | color }]
// speed: 1 en vivo; 0.25…1 reproduciendo en cámara lenta; 0 en pausa (no se mueve nada).
// Con prefers-reduced-motion no se dibujan: el estado se ve igual por color y grosor.
import { html, useEffect, useRef } from "/vendor/preact-htm.js";
import { pointAt } from "./geometry.js";
import { C } from "./palette.js";

const NS = "http://www.w3.org/2000/svg";
const MAX = 150;
const TRAVEL_MS = 1800;

/** Un punto a lo largo de una poligonal, en t ∈ [0, 1]. */
export function polyPoint(points, t) {
  const lens = [];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const l = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    lens.push(l);
    total += l;
  }
  let d = t * total;
  for (let i = 0; i < lens.length; i++) {
    if (d <= lens[i] || i === lens.length - 1) {
      const k = lens[i] ? Math.min(1, d / lens[i]) : 0;
      return { x: points[i].x + (points[i + 1].x - points[i].x) * k, y: points[i].y + (points[i + 1].y - points[i].y) * k };
    }
    d -= lens[i];
  }
  return points[0];
}

function colorOf(flow) {
  if (flow.color) return flow.color;
  const { ok = 0, error = 0, noAnswer = 0 } = flow.colors ?? {};
  const r = Math.random() * (ok + error + noAnswer || 1);
  return r < ok ? C.ok : r < ok + error ? C.bad : noAnswer ? C.unc : C.ok;
}

export function Particles({ flows, speed = 1 }) {
  const group = useRef(null);
  const flowsRef = useRef(flows);
  flowsRef.current = flows;

  useEffect(() => {
    if (!speed || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return undefined;
    const live = [];
    const acc = new Map();
    let last = performance.now();
    let raf;

    const frame = (now) => {
      const dt = Math.min(0.25, (now - last) / 1000) * speed;
      last = now;
      for (const f of flowsRef.current) {
        const a = (acc.get(f.id) ?? Math.random()) + Math.min(f.rate, 10) * dt;
        let n = Math.floor(a);
        acc.set(f.id, a - n);
        while (n-- > 0 && live.length < MAX && group.current) {
          const el = document.createElementNS(NS, "circle");
          el.setAttribute("r", f.r ?? 3);
          el.setAttribute("fill", colorOf(f));
          group.current.appendChild(el);
          live.push({ geom: f.geom, age: 0, el });
        }
      }
      for (let i = live.length - 1; i >= 0; i--) {
        const p = live[i];
        p.age += dt * 1000;
        const t = p.age / TRAVEL_MS;
        if (t >= 1) {
          p.el.remove();
          live.splice(i, 1);
          continue;
        }
        const pt = p.geom.curve ? pointAt(p.geom.curve, t) : polyPoint(p.geom.points, t);
        p.el.setAttribute("cx", pt.x.toFixed(1));
        p.el.setAttribute("cy", pt.y.toFixed(1));
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      for (const p of live) p.el.remove();
    };
  }, [speed]);

  return html`<g ref=${group} pointer-events="none" />`;
}

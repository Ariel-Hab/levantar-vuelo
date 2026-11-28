// Las tres ilustraciones en lápiz (spec §5): lo que Raft hace pero no se mide
// mensaje por mensaje. Son pasos que se muestran de a uno (~1,8 s cada uno),
// con "repetir"; con prefers-reduced-motion se ven todos quietos, uno abajo
// del otro. Usan los nodos del vuelo elegido, o A, B y C.
import { html, useEffect, useState } from "/vendor/preact-htm.js";
import { nodeShort } from "../model/names.js";

const PEN = "#5f6773";
const STEP_MS = 1800;

function names(view, sel) {
  const f = sel && view.flights[sel];
  const main = f ? f.members.filter((m) => m.role !== "respaldo").map((m) => nodeShort(m.node)) : [];
  const dr = f?.members.find((m) => m.role === "respaldo");
  const pick = (i, d) => main[i] ?? d;
  return { a: pick(0, "A"), b: pick(1, "B"), c: pick(2, "C"), d: dr ? nodeShort(dr.node) : "D" };
}

const Node = ({ x, y, label, star, down, color = PEN }) => html`<g>
  <rect x=${x - 26} y=${y - 18} width="52" height="36" rx="8" fill=${down ? "#eee" : "#fff"} stroke=${down ? "#b5b9c0" : color} stroke-width="1.4" />
  <text x=${x} y=${y + 4} text-anchor="middle" font-size="11" fill=${down ? "#9aa0a6" : color}>${star ? "★ " : ""}${label}</text>
  ${down ? html`<path d=${`M${x - 12},${y - 10} L${x + 12},${y + 10} M${x + 12},${y - 10} L${x - 12},${y + 10}`} stroke="#d64545" stroke-width="2" />` : null}
</g>`;

const Arrow = ({ x1, y1, x2, y2, label, dash, color = PEN }) => html`<g>
  <line x1=${x1} y1=${y1} x2=${x2} y2=${y2} stroke=${color} stroke-width="1.3" stroke-dasharray=${dash} marker-end="url(#ill-arrow)" />
  ${label ? html`<text x=${(x1 + x2) / 2} y=${(y1 + y2) / 2 - 5} text-anchor="middle" font-size="9.5" fill=${color}>${label}</text>` : null}
</g>`;

const Log = ({ x, y, n, of = 6, commit, extra = 0, lost = [], cell = 11 }) => html`<g>
  ${Array.from({ length: of }, (_, i) => {
    const filled = i < n;
    const isLost = lost.includes(i + 1);
    return html`<rect x=${x + i * cell} y=${y} width=${cell - 2} height="9" rx="1.5" fill=${isLost ? "#f6d4d4" : filled ? (i >= n - extra ? "#cfe0ff" : "#dfe2e7") : "none"}
                     stroke=${isLost ? "#d64545" : "#9aa0a6"} stroke-width="0.8" />`;
  })}
  ${commit ? html`<line x1=${x + commit * cell - 1} y1=${y - 3} x2=${x + commit * cell - 1} y2=${y + 12} stroke="#2b62d9" stroke-width="1.6" />` : null}
</g>`;

// --- Cada ilustración: una lista de pasos {caption, draw(n)} ------------------

function eleccion(n) {
  return [
    { caption: `El líder (${n.a}) manda latidos: "sigo acá".`, draw: () => html`
      <${Node} x=${60} y=${60} label=${n.a} star /><${Node} x=${200} y=${40} label=${n.b} /><${Node} x=${200} y=${120} label=${n.c} />
      <${Arrow} x1=${88} y1=${55} x2=${172} y2=${42} dash="3 3" label="latido" /><${Arrow} x1=${88} y1=${68} x2=${172} y2=${116} dash="3 3" />` },
    { caption: `${n.a} se cae: ${n.b} y ${n.c} dejan de oír latidos y esperan un rato al azar.`, draw: () => html`
      <${Node} x=${60} y=${60} label=${n.a} down /><${Node} x=${200} y=${40} label=${n.b} /><${Node} x=${200} y=${120} label=${n.c} />
      <text x=${200} y=${78} text-anchor="middle" font-size="10" fill=${PEN}>…</text>` },
    { caption: `Pre-voto: ${n.b} pregunta "¿me votarías?" sin subir el término.`, draw: () => html`
      <${Node} x=${60} y=${60} label=${n.a} down /><${Node} x=${200} y=${40} label=${n.b} /><${Node} x=${200} y=${120} label=${n.c} />
      <${Arrow} x1=${200} y1=${58} x2=${200} y2=${100} label="¿ganaría?" />` },
    { caption: `${n.b} se postula: sube el término y pide votos. ${n.c} lo vota, porque su log no es más nuevo que el de ${n.b}.`, draw: () => html`
      <${Node} x=${60} y=${60} label=${n.a} down /><${Node} x=${200} y=${40} label=${`${n.b} T+1`} /><${Node} x=${200} y=${120} label=${n.c} />
      <${Arrow} x1=${200} y1=${58} x2=${200} y2=${100} label="votame" /><${Arrow} x1=${230} y1=${102} x2=${230} y2=${58} label="sí" color="#2f9e5b" />` },
    { caption: `Con 2 de 3 votos (mayoría), ${n.b} es el líder del término nuevo.`, draw: () => html`
      <${Node} x=${60} y=${60} label=${n.a} down /><${Node} x=${200} y=${40} label=${n.b} star /><${Node} x=${200} y=${120} label=${n.c} />
      <${Arrow} x1=${200} y1=${58} x2=${200} y2=${100} dash="3 3" label="latido" />` },
  ];
}

function copiaCommit(n) {
  const nodes = (logs) => html`
    <${Node} x=${50} y=${40} label=${n.a} star /><${Log} x=${90} y=${36} ...${logs.a} />
    <${Node} x=${50} y=${95} label=${n.b} /><${Log} x=${90} y=${91} ...${logs.b} />
    <${Node} x=${50} y=${150} label=${n.c} /><${Log} x=${90} y=${146} ...${logs.c} />`;
  return [
    { caption: "Cada copia tiene el log. La línea azul es el commit: va por la entrada 4.", draw: () => nodes({ a: { n: 5, commit: 4 }, b: { n: 5, commit: 4 }, c: { n: 4, commit: 4 } }) },
    { caption: `Llega una venta: el líder (${n.a}) la anota al final de su log (6).`, draw: () => html`${nodes({ a: { n: 6, commit: 4, extra: 1 }, b: { n: 5, commit: 4 }, c: { n: 4, commit: 4 } })}
      <${Arrow} x1=${250} y1=${20} x2=${160} y2=${36} label="vender 12A" />` },
    { caption: "La manda a las copias.", draw: () => html`${nodes({ a: { n: 6, commit: 4, extra: 1 }, b: { n: 6, commit: 4, extra: 1 }, c: { n: 4, commit: 4 } })}
      <${Arrow} x1=${70} y1=${58} x2=${70} y2=${77} /><${Arrow} x1=${30} y1=${58} x2=${30} y2=${132} dash="3 3" />` },
    { caption: `${n.b} confirma: con 2 de 3 la tiene una mayoría y el commit avanza a 6.`, draw: () => html`${nodes({ a: { n: 6, commit: 6 }, b: { n: 6, commit: 4 }, c: { n: 4, commit: 4 } })}
      <${Arrow} x1=${80} y1=${77} x2=${80} y2=${58} label="ok" color="#2f9e5b" />` },
    { caption: `Recién ahí se aplica y se le contesta al cliente. ${n.c} se pone al día después; si el líder cayera, la venta ya no se pierde.`, draw: () => html`
      ${nodes({ a: { n: 6, commit: 6 }, b: { n: 6, commit: 6 }, c: { n: 6, commit: 6, extra: 2 } })}
      <${Arrow} x1=${160} y1=${36} x2=${250} y2=${20} label="200 ok" color="#2f9e5b" />` },
  ];
}

function desastre(n) {
  const region = (dim) => html`<rect x="8" y="8" width="170" height="160" rx="10" fill="none" stroke=${dim ? "#d64545" : "#9aa0a6"} stroke-dasharray="5 3" />
    <text x="16" y="24" font-size="9" fill=${PEN}>REGIÓN PRINCIPAL</text>`;
  const cont = html`<rect x="198" y="8" width="114" height="160" rx="10" fill="none" stroke="#c9a06a" stroke-dasharray="5 3" />
    <text x="206" y="24" font-size="9" fill="#9a7440">CONTINGENCIA</text>`;
  return [
    { caption: `Contingencia (${n.d}) recibe una copia de cada venta, sin votar.`, draw: () => html`${region()}${cont}
      <${Node} x=${50} y=${60} label=${n.a} star /><${Log} x=${84} y=${56} n=${10} of=${14} commit=${10} cell=${6} />
      <${Node} x=${255} y=${60} label=${n.d} /><${Log} x=${205} y=${90} n=${10} of=${10} cell=${10} />
      <${Arrow} x1=${178} y1=${60} x2=${226} y2=${60} label="copia" color="#c9a06a" />` },
    { caption: `Se corta el enlace. La principal sigue vendiendo (11 a 14); ${n.d} se queda en 10.`, draw: () => html`${region()}${cont}
      <${Node} x=${50} y=${60} label=${n.a} star /><${Log} x=${84} y=${56} n=${14} of=${14} commit=${14} extra=${4} cell=${6} />
      <${Node} x=${255} y=${60} label=${n.d} /><${Log} x=${205} y=${90} n=${10} of=${10} cell=${10} />
      <path d="M196,52 L206,68 M206,52 L196,68" stroke="#d64545" stroke-width="2" />` },
    { caption: "Desastre: se pierde la región principal, con sus logs.", draw: () => html`${region(true)}${cont}
      <${Node} x=${50} y=${60} label=${n.a} down /><${Node} x=${50} y=${120} label=${n.b} down />
      <${Node} x=${255} y=${60} label=${n.d} /><${Log} x=${205} y=${90} n=${10} of=${10} cell=${10} />` },
    { caption: `Se promueve ${n.d} con lo que tenía: atiende sola, pero las ventas 11 a 14 se perdieron. Ese atraso es el RPO.`, draw: () => html`${region(true)}${cont}
      <${Node} x=${255} y=${60} label=${n.d} star color="#9a6700" /><${Log} x=${205} y=${90} n=${10} of=${10} cell=${10} />
      <text x=${255} y=${125} text-anchor="middle" font-size="10" fill="#d64545">11 · 12 · 13 · 14</text>
      <text x=${255} y=${139} text-anchor="middle" font-size="9.5" fill="#d64545">perdidas (RPO)</text>` },
  ];
}

const KINDS = { eleccion, "copia-commit": copiaCommit, desastre };

const Frame = ({ step }) => html`<svg viewBox="0 0 320 180" class="illustration-svg">
  <defs>
    <filter id="ill-pencil"><feTurbulence type="fractalNoise" baseFrequency="0.04" numOctaves="2" seed="3" result="n" />
      <feDisplacementMap in="SourceGraphic" in2="n" scale="1.8" /></filter>
    <marker id="ill-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,1 L9,5 L0,9 z" fill=${PEN} /></marker>
  </defs>
  <g filter="url(#ill-pencil)">${step.draw()}</g>
</svg>`;

export function Illustration({ kind, view, sel }) {
  const steps = (KINDS[kind] ?? eleccion)(names(view, sel));
  const still = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const [i, setI] = useState(0);
  const [run, setRun] = useState(0);
  useEffect(() => {
    if (still) return undefined;
    setI(0);
    const id = setInterval(() => setI((x) => (x + 1 < steps.length ? x + 1 : x)), STEP_MS);
    return () => clearInterval(id);
  }, [run, kind]);

  if (still) {
    return html`<div class="illustration">${steps.map((s, k) => html`<div key=${k}><${Frame} step=${s} /><p class="small">${k + 1}. ${s.caption}</p></div>`)}
      <p class="ill-tag">✎ ilustración</p></div>`;
  }
  return html`<div class="illustration">
    <${Frame} step=${steps[i]} />
    <p class="small">${i + 1}/${steps.length} · ${steps[i].caption}</p>
    <p class="ill-tag">✎ ilustración · <button class="link" onClick=${() => setRun(run + 1)}>repetir</button></p>
  </div>`;
}

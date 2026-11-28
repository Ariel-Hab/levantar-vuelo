// Las definiciones SVG compartidas, las mismas del glosario: el trazo de
// lápiz (ilustraciones y rastros), el rayado de una máquina apagada y la
// silueta de los usuarios.
import { html } from "/vendor/preact-htm.js";

export function Defs() {
  return html`<defs>
    <filter id="pencil" x="-10%" y="-40%" width="120%" height="180%">
      <feTurbulence type="fractalNoise" baseFrequency="0.04" numOctaves="2" seed="3" result="n" />
      <feDisplacementMap in="SourceGraphic" in2="n" scale="2.4" />
    </filter>
    <pattern id="hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="5" height="5" fill="#f3f4f6" /><line x1="0" y1="0" x2="0" y2="5" stroke="#cfd2d8" stroke-width="2" />
    </pattern>
    <marker id="a-gray" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M0,1 L9,5 L0,9 z" fill="#9aa0a6" />
    </marker>
    <marker id="a-dr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M0,1 L9,5 L0,9 z" fill="#c9a06a" />
    </marker>
    <g id="users" fill="#9aa3b5">
      <circle cx="-26" cy="-14" r="8" /><path d="M-40,14 Q-26,-8 -12,14 Z" />
      <circle cx="0" cy="-20" r="9" /><path d="M-16,14 Q0,-12 16,14 Z" />
      <circle cx="26" cy="-14" r="8" /><path d="M12,14 Q26,-8 40,14 Z" />
    </g>
  </defs>`;
}

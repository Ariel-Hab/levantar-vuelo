// Las líneas del diagrama son curvas de Bézier: verticales al salir y al
// llegar. La misma cuenta sirve para dibujarlas y para mover las partículas.

export function curve(from, to) {
  const dy = (to.y - from.y) * 0.55;
  return { p0: from, p1: { x: from.x, y: from.y + dy }, p2: { x: to.x, y: to.y - dy }, p3: to };
}

export const pathOf = ({ p0, p1, p2, p3 }) => `M${p0.x},${p0.y} C${p1.x},${p1.y} ${p2.x},${p2.y} ${p3.x},${p3.y}`;

/** El punto de la curva en t ∈ [0, 1]. */
export function pointAt({ p0, p1, p2, p3 }, t) {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

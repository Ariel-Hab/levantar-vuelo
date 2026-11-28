// Colores del diagrama. Son los tokens de app.css y del glosario (un atributo
// de SVG no acepta var(--x)); si cambian allá, cambian acá.
export const C = {
  paper: "#fbfaf7", ink: "#1f2430", muted: "#6b7280", line: "#e4e6eb",
  acc: "#2b62d9", accSoft: "#e3ebfc",
  ok: "#2f9e5b", okText: "#23794a",
  warn: "#c98500", warnText: "#8a5d00", warnSoft: "#fdf7e8",
  bad: "#d64545", badText: "#b03a3a", badSoft: "#fdf0f0",
  unk: "#9aa0a6", unc: "#a347d1", pencil: "#7d8590",
};

/** Color del texto de una frase según su tono. */
export const toneColor = { ok: C.okText, warn: C.warnText, bad: C.badText, unk: C.muted, muted: "#9a7440" };

/** Recorta un texto para que entre en `px` (aproximado, por cantidad de letras). */
export function fit(text, px, fontSize = 10) {
  const max = Math.max(3, Math.floor(px / (fontSize * 0.56)));
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

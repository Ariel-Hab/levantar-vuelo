// La línea de tiempo (spec §6): aparece al pausar. Marcas arriba (lo que
// hiciste) y abajo (lo que pasó), arrastrar, ⏮ ⏭ de evento en evento, ▶ en
// cámara lenta y volver a en vivo. En vivo no ocupa lugar.
import { html, useMemo, useRef } from "/vendor/preact-htm.js";
import { marks as buildMarks, nextEvent, prevEvent } from "../model/playback.js";
import { clock } from "./bits.js";

export function Timeline({ rec, view, ui, dispatch, playing, setPlaying, speed, setSpeed, historyOpen, setHistoryOpen, version }) {
  const track = useRef(null);
  const { from, to } = rec.range();
  const ms = useMemo(() => buildMarks(rec, view), [version]);
  if (from == null || ui.paused == null) return null;
  const span = Math.max(1, to - from);
  const pct = (t) => `${(100 * (t - from)) / span}%`;
  const seekAt = (clientX) => {
    const r = track.current.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    dispatch({ type: "seek", t: Math.round(from + f * span) });
  };
  const onDown = (e) => {
    seekAt(e.clientX);
    const move = (ev) => seekAt(ev.clientX);
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const jump = (t) => t != null && dispatch({ type: "seek", t });

  return html`<div class="timeline" onClick=${(e) => e.stopPropagation()}>
    <div class="tl-controls">
      <b>⏸ PAUSADO</b> ${clock(view.t)} <span class="muted">(hace ${Math.round((to - view.t) / 1000)} s)</span>
      <button class="tb" title="Evento anterior (←)" onClick=${() => jump(prevEvent(rec, view.t))}>⏮</button>
      <button class="tb" title="Evento siguiente (→)" onClick=${() => jump(nextEvent(rec, view.t))}>⏭</button>
      <button class="tb" title="Reproducir desde acá" onClick=${() => setPlaying(!playing)}>${playing ? "⏸" : "▶"}</button>
      <select value=${speed} onChange=${(e) => setSpeed(Number(e.target.value))} title="Velocidad">
        <option value="0.25">0.25×</option><option value="0.5">0.5×</option><option value="1">1×</option>
        <option value="2">2×</option><option value="4">4×</option>
      </select>
      <button class="tb active" onClick=${() => dispatch({ type: "live" })}>Volver a EN VIVO</button>
      <span class="spacer"></span>
      <button class=${"tb" + (historyOpen ? " active" : "")} onClick=${() => setHistoryOpen(!historyOpen)}>📜 Historial</button>
    </div>
    <div class="tl-track" ref=${track} onPointerDown=${onDown}>
      <span class="tl-label top">lo que hiciste</span><span class="tl-label bottom">lo que pasó</span>
      <div class="tl-line"></div>
      ${ms.map((m, i) => html`<button key=${i} class=${"tl-mark " + (m.side === "usuario" ? "user" : "sys")}
          style=${{ left: pct(m.at), background: m.color }} title=${`${clock(m.at)} · ${m.text}`}
          onPointerDown=${(e) => { e.stopPropagation(); dispatch({ type: "seek", t: m.at }); }}></button>`)}
      <div class="tl-cursor" style=${{ left: pct(view.t) }}></div>
      <span class="tl-edge left">hace ${Math.round((to - from) / 60000) || "<1"} min</span><span class="tl-edge right">ahora</span>
    </div>
  </div>`;
}

// La barra de arriba (spec §4.1): siempre visible, una línea. Carga, Fallas y
// Experimentos abren su panel; no ocupan lugar fijo.
import { html, useState } from "/vendor/preact-htm.js";
import { toggleLoad } from "./LoadPanel.js";

const SPEEDS = [0.25, 0.5, 1, 2, 4];

/**
 * Reiniciar el sistema (falla reset), con una confirmación en la misma barra:
 * deja todo como al principio, sin borrar vuelos.
 */
function ResetButton({ act, readonly }) {
  const [asking, setAsking] = useState(false);
  if (readonly) return null;
  if (asking) {
    return html`<span class="tb-confirm">¿Reiniciar todo? Para la carga, saca las fallas y vuelve a 3 pods.
      <button class="tb danger" onClick=${() => { setAsking(false); act("reset", {}, "Reiniciaste el sistema: en un par de minutos queda como al principio"); }}>Sí, reiniciar</button>
      <button class="tb" onClick=${() => setAsking(false)}>No</button></span>`;
  }
  return html`<button class="tb" title="Dejar todo como al principio: sin carga, sin fallas, 3 pods principales (no borra vuelos)" onClick=${() => setAsking(true)}>↺ Reiniciar</button>`;
}

function connection(status, view, source) {
  if (source.kind === "replay") {
    if (status.startsWith("error:")) return { cls: "bad", text: status.slice(6) };
    return { cls: status === "fin" ? "unk" : "ok", text: status === "fin" ? "fin de la sesión" : "reproduciendo" };
  }
  if (status !== "ok") return { cls: "unk blink", text: status === "conectando" ? "conectando…" : "reconectando…" };
  if (view.clusterError) return { cls: "bad", text: "sin cluster" };
  return { cls: "ok", text: "conectado" };
}

/** Lo que dice el botón de escalado: la capacidad por nodo y si algo escala solo. */
export function scalingOf(view) {
  const r = view.regions.principal;
  const perS = r.capacity?.perS;
  // Siempre dice si escala solo o a mano (el lab arranca con el autoescalador prendido)
  const on = !!(r.autoscaler?.on || r.autoscale?.on);
  const mode = r.autoscaler?.on ? "auto" : r.autoscale?.on ? "auto (HPA)" : "manual";
  const parts = [perS ? `${perS}/s por nodo` : null, r.scaling?.short].filter(Boolean);
  // Sin datos del lab todavía (o una grabación de antes): no se afirma nada
  const known = r.autoscaler != null || r.autoscale != null;
  return {
    on, mode, known,
    tag: parts.length ? ` · ${parts.join(" · ")}` : "",
    title: on
      ? `Autoescalado prendido (${r.autoscaler?.on ? "el del lab" : "el HPA"}): la cantidad de pods la decide él. Clic para la capacidad, el objetivo y apagarlo`
      : "Autoescalado apagado: la cantidad de pods la elegís vos. Clic para prenderlo o escalar a mano",
  };
}

export function TopBar({ view, status, source, ui, dispatch, exp, act, readonly, speed, setSpeed, setPlaying, feedOpen, setFeedOpen, unread, notify }) {
  const conn = connection(status, view, source);
  const n = view.flightIds.length;
  const { seekingLeader, cannotSell, splitBrain } = view.problems;
  const problems = [
    seekingLeader && `${seekingLeader} buscando líder`,
    cannotSell && `${cannotSell} no ${cannotSell === 1 ? "puede" : "pueden"} vender`,
    splitBrain && `${splitBrain} con dos líderes`,
  ].filter(Boolean).join(" · ");
  const sel = ui.selected ? view.flights[ui.selected] : null;
  const top = ui.panels.at(-1)?.kind;
  const open = (kind) => () => dispatch(top === kind ? { type: "closeAll" } : { type: "open", panel: { kind } });
  const rps = view.users.rps;
  const loadStatus = view.raw?.load?.status;
  const loadRunning = loadStatus === "running" || loadStatus === "preparing";
  const [loadBusy, setLoadBusy] = useState(false);
  const onLoadToggle = async () => {
    setLoadBusy(true);
    await toggleLoad(loadRunning, notify);
    setLoadBusy(false);
  };
  // En vivo no se puede ir más rápido que el cluster: menos de 1× pausa y
  // reproduce en cámara lenta desde ahora; pausado, reproduce a esa velocidad
  const changeSpeed = (v) => {
    setSpeed(v);
    if (ui.paused == null) {
      if (v < 1) {
        dispatch({ type: "pause", t: view.t });
        setPlaying(true);
      }
    } else setPlaying(true);
  };
  // La configuración del escalado (capacidad por nodo, autoescalador, pods a
  // mano) vive en el panel de la región principal: este botón lo abre
  const scaling = scalingOf(view);
  const openScaling = () => dispatch(top === "region"
    ? { type: "closeAll" }
    : { type: "open", panel: { kind: "region", site: "principal" } });

  return html`<header class="topbar">
    <button class=${"tb" + (feedOpen ? " active" : "")} onClick=${() => setFeedOpen(!feedOpen)}
            title=${feedOpen ? "Ocultar la columna de eventos" : "Mostrar la columna de eventos (lo que hiciste y lo que pasó)"}>
      ☰ Eventos${!feedOpen && unread ? html` <b class="feed-unread">${unread > 99 ? "99+" : unread}</b>` : null}</button>
    <span class="brand">Levantar Vuelo · lab</span>
    <span class=${"conn " + conn.cls} title=${conn.text}>● ${view.infra ?? "…"}</span>
    ${source.kind === "replay" ? html`<span class="badge" title="Una sesión grabada, no el cluster en vivo">REPRODUCCIÓN · ${source.name}</span>` : null}
    ${sel
      ? html`<button class="tb active" onClick=${() => dispatch({ type: "deselect" })} title="Dejar de mirar este vuelo (Esc)">Vuelo ${sel.short} ✕</button>`
      : html`<button class=${"tb" + (top === "flights" ? " active" : "")} onClick=${open("flights")}>
          Vuelos ${n}${problems ? html` <span class="warn">· ${problems}</span>` : null}
        </button>`}
    <span class="tb-group">
      ${readonly ? null : html`<button class=${"tb tb-play" + (loadRunning ? " on" : "")} disabled=${loadBusy} onClick=${onLoadToggle}
          title=${loadRunning ? "Parar la carga" : "Arrancar la carga con la última configuración (la cambiás en Carga)"}>${loadBusy ? "…" : loadRunning ? "■" : "▶"}</button>`}
      <button class=${"tb" + (top === "load" ? " active" : "")} onClick=${open("load")} title="Configurar la carga: pedidos/s, vuelos, mezcla">
        Carga${loadRunning ? ` ${rps ?? 0}/s` : ""} ⚙</button>
    </span>
    <button class=${"tb" + (top === "chaos" ? " active" : "")} onClick=${open("chaos")}>⚡ Fallas</button>
    <button class=${"tb" + (top === "region" ? " active" : "")} onClick=${openScaling} title=${scaling.title}>⚙ Escalado
      ${scaling.known ? html`<span class=${"scale-mode " + (scaling.on ? "on" : "off")}>${scaling.on ? "●" : "○"} ${scaling.mode}</span>` : null}${scaling.tag}</button>
    ${exp
      ? html`<button class="tb active" onClick=${() => dispatch({ type: "open", panel: { kind: "experiment", id: exp.def.id } })}
               title=${exp.def.pregunta}>🧪 paso ${Math.min(exp.current + 1, exp.def.pasos.length)} de ${exp.def.pasos.length}</button>`
      : html`<button class=${"tb" + (top === "experiments" ? " active" : "")} onClick=${open("experiments")}>🧪 Experimentos</button>`}
    <span class="spacer"></span>
    <button class="tb" title=${ui.paused ? "Volver a en vivo (Espacio)" : "Pausar (Espacio)"}
            onClick=${() => dispatch(ui.paused != null ? { type: "live" } : { type: "pause", t: view.t })}>
      ${ui.paused != null ? "▶ en vivo" : "⏸"}
    </button>
    <select class="tb-speed" value=${ui.paused != null ? speed : 1} onChange=${(e) => changeSpeed(Number(e.target.value))}
            title="Velocidad. En vivo, elegir menos de 1× pasa a cámara lenta desde ahora; pausado, reproduce a esa velocidad">
      ${SPEEDS.map((s) => html`<option key=${s} value=${s}>${s}×</option>`)}
    </select>
    <${ResetButton} act=${act} readonly=${readonly} />
    <a class="tb" href="/glosario" target="_blank" rel="noopener" title="Qué significa cada símbolo (?)">?</a>
  </header>`;
}

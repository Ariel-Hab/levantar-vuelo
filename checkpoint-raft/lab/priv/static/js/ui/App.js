// La aplicación: conecta la fuente (en vivo o una sesión grabada) con la
// grabación, calcula la vista en el instante que corresponde y la dibuja.
// También lleva lo que no es del cluster: la pausa y la reproducción, el
// experimento en curso y los globos fijados o cerrados.
import { html, useEffect, useMemo, useReducer, useRef, useState } from "/vendor/preact-htm.js";
import { connect } from "../data/stream.js";
import { replay } from "../data/replay.js";
import { buildView } from "../model/view.js";
import { layout } from "../model/layout.js";
import { initialUi, reduce } from "../model/ui-state.js";
import { feedAt, bubblesAt } from "../model/bubbles.js";
import { EventFeed } from "./EventFeed.js";
import { flowsFor } from "../model/flows.js";
import { nextEvent, prevEvent, advance } from "../model/playback.js";
import { start, step, tick, fill } from "../model/experiment.js";
import { api } from "../api.js";
import { TopBar } from "./TopBar.js";
import { Diagram } from "./Diagram.js";
import { Panel } from "./Panel.js";
import { Timeline } from "./Timeline.js";
import { History } from "./History.js";

const REDRAW_MS = 250; // como mucho 4 redibujos por segundo por datos nuevos
const FEED_MS = 15 * 60_000; // la lista de eventos: los últimos 15 min

function storage(key, value) {
  try {
    if (value === undefined) return window.localStorage.getItem(key);
    window.localStorage.setItem(key, value);
  } catch {
    // sin almacenamiento (ventana privada): se muestra igual
  }
  return null;
}

/** Qué resalta el "Mirá:" del paso actual del experimento. */
function highlightOf(exp) {
  const s = exp && step(exp);
  const target = s?.mira?.resaltar ? fill(s.mira.resaltar, exp.vars) : null;
  if (!target) return null;
  const [kind, id] = target.split(":");
  return { kind, id: id ?? null, text: s.mira.texto };
}

export function App({ rec, source }) {
  // ?vuelo=<id> abre el dashboard con ese vuelo elegido
  // ?panel=<tipo>:<id> lo abre encima
  const [ui, dispatch] = useReducer(reduce, initialUi, (u) => {
    let s = source.flight ? reduce(u, { type: "select", flight: source.flight }) : u;
    if (source.panel) s = reduce(s, { type: s.panels.length ? "push" : "open", panel: source.panel });
    return s;
  });
  const [status, setStatus] = useState("conectando");
  const [version, setVersion] = useState(0);
  const [notice, setNotice] = useState(null);
  const [hint, setHint] = useState(() => storage("lab.pista-vista") !== "1");
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(0.5);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [exp, setExp] = useState(null);
  const [purchases, setPurchases] = useState(null);

  useEffect(() => {
    let pending = false;
    const onFrame = (frame) => {
      rec.push(frame);
      if (!pending) {
        pending = true;
        setTimeout(() => {
          pending = false;
          setVersion((v) => v + 1);
        }, REDRAW_MS);
      }
    };
    return source.kind === "replay"
      ? replay(source.name, onFrame, setStatus, { speed: source.speed })
      : connect(onFrame, setStatus);
  }, []);

  // ?pausa=<s>: pausa en ese segundo de la grabación apenas llega
  const pausedOnce = useRef(false);
  useEffect(() => {
    if (source.pauseAt == null || pausedOnce.current) return;
    const { from, to } = rec.range();
    if (from != null && to - from >= source.pauseAt * 1000) {
      pausedOnce.current = true;
      dispatch({ type: "pause", t: from + source.pauseAt * 1000 });
    }
  }, [version]);

  const view = useMemo(() => buildView(rec, ui.paused), [version, ui.paused]);
  const lay = useMemo(() => layout(view, { showMachines: ui.showMachines, selected: ui.selected }),
                      [view, ui.showMachines, ui.selected]);
  const flows = useMemo(() => (ui.selected && view.t != null ? flowsFor(rec, view, ui.selected, view.t) : null), [view, ui.selected]);

  // --- Eventos: la columna de la izquierda (ocultable). Ya no aparecen globos
  // solos sobre el diagrama: solo el del evento elegido en la lista, junto a
  // lo que pasó
  const [feedOpen, setFeedOpenState] = useState(() => storage("lab.eventos") !== "0");
  const setFeedOpen = (v) => {
    setFeedOpenState(v);
    storage("lab.eventos", v ? "1" : "0");
  };
  // El texto de un evento depende de la vista (cuántos vuelos buscan líder,
  // si el nodo ya se apagó…): se guarda como se vio cuando pasó, y no se
  // recalcula después. Al abrir la página, lo anterior se arma con la vista de ahora
  const store = useRef(new Map());
  const feed = useMemo(() => {
    if (view.t == null) return [];
    const m = store.current;
    if (!m.size) for (const b of feedAt(rec, view.t, view)) m.set(b.id, b);
    for (const b of bubblesAt(rec, view.t, view)) m.set(b.id, { ...m.get(b.id), ...b });
    const list = [...m.values()].filter((b) => b.at <= view.t && b.at > view.t - FEED_MS).sort((a, b) => b.at - a.at);
    if (m.size > 400) for (const b of list.slice(300)) m.delete(b.id);
    return list.slice(0, 150);
  }, [view]);
  const [seenAt, setSeenAt] = useState(0);
  useEffect(() => {
    if (feedOpen && feed.length && feed[0].at > seenAt) setSeenAt(feed[0].at);
  }, [feedOpen, feed]);
  const unread = feedOpen ? 0 : feed.filter((b) => b.at > seenAt).length;
  const [pinned, setPinned] = useState(null);
  const bubbles = pinned ? [pinned] : [];
  const onWhy = (b) => dispatch({ type: "open", panel: { kind: "concept", id: b.concept, expected: b.expected } });
  const onDismiss = () => setPinned(null);
  const onSeek = (t) => dispatch({ type: "seek", t });

  // --- Reproducción pausada en cámara lenta
  const playRef = useRef({ speed, t: ui.paused });
  playRef.current = { speed, t: ui.paused };
  useEffect(() => {
    if (!playing || ui.paused == null) return undefined;
    let last = performance.now();
    const id = setInterval(() => {
      const now = performance.now();
      const { to } = rec.range();
      const t = advance(playRef.current.t, now - last, playRef.current.speed, to);
      last = now;
      dispatch({ type: "seek", t });
      if (t >= to) setPlaying(false);
    }, 100);
    return () => clearInterval(id);
  }, [playing, ui.paused == null]);
  useEffect(() => {
    if (ui.paused == null) setPlaying(false);
  }, [ui.paused == null]);

  // --- El experimento en curso avanza solo con lo que llega (sobre la grabación)
  useEffect(() => {
    if (!exp) return;
    const latest = rec.range().to;
    if (latest != null) setExp((x) => (x ? tick(x, rec, latest, { history: purchases }) : x));
  }, [version]);
  useEffect(() => {
    if (!exp || source.kind === "replay") return undefined;
    const load = () => api.history().then(setPurchases, () => {});
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [!!exp]);
  const startExp = (def) => {
    setExp(start(def, { now: rec.range().to ?? view.t, flight: ui.selected }));
    if (source.kind !== "replay") api.poll(500).catch(() => {});
  };
  const stopExp = () => {
    setExp(null);
    if (source.kind !== "replay") api.poll(1000).catch(() => {});
  };

  // --- Teclado
  useEffect(() => {
    const onKey = (e) => {
      if (e.target.closest?.("input, textarea, select")) return;
      if (e.key === "Escape") dispatch(ui.panels.length ? { type: "pop" } : { type: "deselect" });
      else if (e.key === " ") {
        e.preventDefault();
        dispatch(ui.paused != null ? { type: "live" } : { type: "pause", t: view.t });
      } else if (e.key === "?") window.open("/glosario", "_blank", "noopener");
      else if (ui.paused != null && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        e.preventDefault();
        const t = e.key === "ArrowRight" ? nextEvent(rec, ui.paused) : prevEvent(rec, ui.paused);
        if (t != null) dispatch({ type: "seek", t });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ui, view.t]);

  const readonly = source.kind === "replay";
  const notify = (text, tone = "neutral") => {
    setNotice({ text, tone });
    setTimeout(() => setNotice(null), 6000);
  };
  const act = async (action, params, text) => {
    try {
      await api.chaos(action, params);
      notify(text);
    } catch (e) {
      notify(`No se pudo: ${e.message}`, "bad");
    }
  };
  const dismissHint = () => {
    setHint(false);
    storage("lab.pista-vista", "1");
  };
  const shared = { ui, view, rec, dispatch, act, api, notify, readonly, exp, setExp, startExp, stopExp, version };

  return html`<div class="app">
    <${TopBar} view=${view} status=${status} source=${source} ui=${ui} dispatch=${dispatch} exp=${exp}
               act=${act} readonly=${readonly} speed=${speed} setSpeed=${setSpeed} setPlaying=${setPlaying}
               feedOpen=${feedOpen} setFeedOpen=${setFeedOpen} unread=${unread} notify=${notify} />
    <div class="main">
      <${EventFeed} items=${feed} t=${view.t} open=${feedOpen} setOpen=${setFeedOpen} unread=${unread}
                    selected=${pinned} onSelect=${setPinned} onWhy=${onWhy} onSeek=${onSeek} />
      <div class="stage">
        <${Diagram} view=${view} lay=${lay} ui=${ui} dispatch=${dispatch} speed=${ui.paused != null ? (playing ? speed : 0) : 1}
                    flows=${flows} bubbles=${bubbles} onWhy=${onWhy} onDismiss=${onDismiss} onHover=${() => {}}
                    highlight=${highlightOf(exp)}
                    onDeleteOld=${readonly ? null : () => act("delete_old_flights", {}, "Borrando los vuelos de cargas anteriores…")} />
        ${view.machines.length
          ? html`<label class="machines-toggle">
              <input type="checkbox" checked=${ui.showMachines} onChange=${() => dispatch({ type: "toggleMachines" })} />
              Ver máquinas (Kubernetes)
            </label>`
          : null}
        ${hint && view.cards.length && ui.paused == null
          ? html`<div class="hint">Clic en una región, un nodo o un vuelo para ver más
              <button class="close" onClick=${dismissHint}>✕</button></div>`
          : null}
        ${notice ? html`<div class=${"notice " + notice.tone}>${notice.text}</div>` : null}
        ${historyOpen && ui.paused != null ? html`<${History} rec=${rec} view=${view} dispatch=${dispatch} onClose=${() => setHistoryOpen(false)} />` : null}
        <${Timeline} rec=${rec} view=${view} ui=${ui} dispatch=${dispatch} playing=${playing} setPlaying=${setPlaying}
                     speed=${speed} setSpeed=${setSpeed} historyOpen=${historyOpen} setHistoryOpen=${setHistoryOpen} version=${version} />
      </div>
      <${Panel} ...${shared} />
    </div>
  </div>`;
}

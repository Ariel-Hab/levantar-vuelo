// La carga (spec §4.6): los parámetros de POST /api/load con su ayuda, arrancar
// y parar, cambiar el ritmo con la carga corriendo (PATCH /api/load), y los
// últimos 60 s de pedidos/s y p99.
import { html, useState } from "/vendor/preact-htm.js";
import { api } from "../api.js";
import { Q } from "./bits.js";

const FIELDS = [
  { key: "rate", label: "Pedidos por segundo", help: "De 1 a 2000. El cliente no lanza más de 400 a la vez.", def: 20 },
  { key: "flights", label: "Vuelos", help: "Los crea para la corrida (LAB-<corrida>-<n>).", def: 3 },
  { key: "capacity", label: "Asientos de cada tipo", help: "Ventanilla, pasillo y medio, por vuelo.", def: 100 },
  { key: "hot", label: "Vuelo caliente", help: "Proporción de pedidos al primer vuelo (0 a 1).", def: 0, step: 0.1 },
  { key: "duration_s", label: "Duración (s)", help: "Vacío: sigue hasta pararla.", def: "" },
];

function Sparkline({ points, color, label, unit }) {
  if (points.length < 2) return html`<p class="muted small">${label}: sin datos todavía</p>`;
  const max = Math.max(1, ...points.map((p) => p ?? 0));
  const w = 300;
  const h = 40;
  const d = points.map((p, i) => `${i ? "L" : "M"}${(i * w) / (points.length - 1)},${h - ((p ?? 0) * h) / max}`).join(" ");
  return html`<div class="spark"><span class="small">${label}: <b>${points.at(-1) ?? "—"}</b>${unit} <span class="muted">(máx ${max}${unit})</span></span>
    <svg viewBox=${`0 0 ${w} ${h}`} preserveAspectRatio="none"><path d=${d} fill="none" stroke=${color} stroke-width="1.5" /></svg></div>`;
}

// Las estadísticas de un segundo; si faltan los totales, se suman los de cada vuelo
const completed = (e) => e.data?.completed ?? Object.values(e.data?.by_flight ?? {}).reduce((a, f) => a + (f.rps ?? 0), 0);
const p99 = (e) => e.data?.latency_ms?.p99 ?? (Math.max(0, ...Object.values(e.data?.by_flight ?? {}).map((f) => f.p99_ms ?? 0)) || null);

// La última configuración del formulario queda guardada en el navegador: el
// botón ▶ de la barra de arriba arranca con ella sin abrir el panel
const SAVED = "lab.carga";
function saved() {
  try { return JSON.parse(localStorage.getItem(SAVED)) ?? {}; } catch { return {}; }
}
function save(form) {
  try { localStorage.setItem(SAVED, JSON.stringify(form)); } catch { /* sin almacenamiento: no se recuerda */ }
}

export function initialForm(load) {
  return {
    ...Object.fromEntries(FIELDS.map((f) => [f.key, load?.config?.[f.key] ?? f.def])),
    reserve: 45, assign: 35, get: 20, target: "principal",
    // Por defecto, la carga borra antes los vuelos de cargas anteriores (Lab.Load)
    delete_old: load?.config?.delete_old ?? true,
    ...saved(),
  };
}

/** El cuerpo de POST /api/load a partir del formulario. */
export function loadParams(form) {
  const num = (k) => (form[k] === "" || form[k] == null ? null : Number(form[k]));
  return {
    rate: num("rate"), flights: num("flights"), capacity: num("capacity"), hot: num("hot"), duration_s: num("duration_s"),
    mix: { reserve: num("reserve"), assign: num("assign"), get: num("get") }, target: form.target,
    delete_old: form.delete_old,
  };
}

/** Arrancar (con la última configuración) o parar, desde la barra de arriba. */
export async function toggleLoad(running, notify) {
  try {
    if (running) {
      await api.loadStop();
      notify("Paraste la carga");
    } else {
      const form = initialForm(null);
      await api.loadStart(loadParams(form));
      notify(`Arrancó la carga: ${form.rate} pedidos/s a ${form.flights} vuelos`);
    }
  } catch (e) {
    notify(running ? `No se pudo parar: ${e.message}` : `La carga no arrancó: ${e.message}`, "bad");
  }
}

export function LoadPanel({ view, rec, notify, readonly, dispatch }) {
  const load = view.raw?.load;
  const running = load && (load.status === "running" || load.status === "preparing");
  const [form, setFormState] = useState(() => initialForm(load));
  const setForm = (f) => {
    setFormState(f);
    save(f);
  };
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const stats = rec.eventsBetween(view.t - 60_000, view.t).filter((e) => e.type === "load_stats");
  // Los vuelos que dejó el lab (LAB-...): al arrancar otra carga, todos pasan a ser "de cargas anteriores"
  const labFlights = view.flightIds.filter((id) => id.startsWith("LAB-")).length;

  const start = async () => {
    try {
      await api.loadStart(loadParams(form));
      notify("Arrancó la carga");
    } catch (e) {
      notify(`La carga no arrancó: ${e.message}`, "bad");
    }
  };
  const [rate, setRate] = useState(load?.config?.rate ?? 20);
  const changeRate = async () => {
    try {
      await api.loadRate(Number(rate));
      notify(`La carga pasa a ${rate} pedidos/s`);
    } catch (e) {
      notify(`No se pudo cambiar el ritmo: ${e.message}`, "bad");
    }
  };
  const stop = async () => {
    try {
      await api.loadStop();
      notify("Paraste la carga");
    } catch (e) {
      notify(`No se pudo parar: ${e.message}`, "bad");
    }
  };

  return html`<div class="summary">
    <p class="headline">${running ? `Corriendo ${load.run ?? ""}` : "Parada"}</p>
    <${Sparkline} points=${stats.map(completed)} color="#2f9e5b" label="Pedidos/s" unit="" />
    <${Sparkline} points=${stats.map(p99)} color="#2b62d9" label="Latencia p99" unit=" ms" />
    <form class="form" onSubmit=${(e) => { e.preventDefault(); start(); }}>
      ${FIELDS.map((f) => html`<label key=${f.key}>${f.label}
        <input type="number" step=${f.step ?? 1} value=${form[f.key]} onInput=${set(f.key)} disabled=${running} />
        <span class="help">${f.help}</span></label>`)}
      <fieldset><legend>Mezcla (%)</legend>
        ${["reserve", "assign", "get"].map((k) => html`<label class="inline" key=${k}>${{ reserve: "reservar", assign: "comprar", get: "consultar" }[k]}
          <input type="number" min="0" max="100" value=${form[k]} onInput=${set(k)} disabled=${running} /></label>`)}
      </fieldset>
      <label>Contra <select value=${form.target} onChange=${set("target")} disabled=${running}>
        <option value="principal">la región principal</option><option value="contingencia">contingencia (después de un desastre)</option></select></label>
      <label class="inline"><input type="checkbox" checked=${form.delete_old} disabled=${running}
          onChange=${(e) => setForm({ ...form, delete_old: e.target.checked })} /> Borrar antes los vuelos de cargas anteriores</label>
      <span class="help">Cada vuelo es un grupo Raft que gasta CPU aunque nadie le pida (latidos del líder, la revisión de
        Membership cada 2 s): con 54 vuelos, cada pod gastaba ~0,5 CPU sin carga.${labFlights && !running
          ? ` Ahora hay ${labFlights} ${labFlights === 1 ? "vuelo" : "vuelos"} del lab.` : ""} Destildalo para dejarlos (por ejemplo, para comparar con la carga anterior).
        Solo borra vuelos LAB-… <${Q} id="borrar-un-vuelo" dispatch=${dispatch} /></span>
      <p class="muted small">Un pedido sin respuesta (timeout) deja la compra incierta: pudo haberse hecho <${Q} id="sin-respuesta" dispatch=${dispatch} />.</p>
      ${running
        ? html`<label class="inline">Nuevo ritmo <input type="number" min="1" max="2000" value=${rate} onInput=${(e) => setRate(e.target.value)} /> pedidos/s</label>
          <button type="button" class="act" disabled=${readonly} onClick=${changeRate}>Cambiar el ritmo</button>
          <span class="help">Sigue con los mismos vuelos: sirve para ver reaccionar al autoescalador.</span>
          <button type="button" class="act" disabled=${readonly} onClick=${stop}>■ Parar</button>`
        : html`<button type="submit" class="act" disabled=${readonly}>▶ Arrancar</button>`}
    </form>
  </div>`;
}

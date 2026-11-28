// Lo que miden los experimentos (spec §7). Cada medida sale de la grabación
// en una ventana [from, to] (y, si hace falta, de /api/history). Nada se
// inventa: si no se puede medir, lo dice.
//
// measure(name, rec, { from, to, flight, history }) → { valor, texto }

import { buildView } from "./view.js";
import { leadersOf } from "./derive.js";
import { nodeShort } from "./names.js";

const s1 = (ms) => (ms / 1000).toFixed(1).replace(".", ",");
const none = (why) => ({ valor: null, texto: `no se pudo medir: ${why}` });
const firstAfter = (events, t, pred) => events.find((e) => e.lab_at >= t && pred(e));
const isAction = (e, actions) => e.type === "chaos" && e.data?.status === "empezó" && (!actions || actions.includes(e.data.action));
// Un líder nuevo por un pase de liderazgo (rebalanceo, o un nodo que se apaga) no es una caída ni una detección
const newLeader = (e) => (e.type === "leader_moved" || e.type === "leader_found") && !e.data?.transfer;
const mins = (ms) => (ms < 90_000 ? `${s1(ms)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

/** El estado en t, o el primero de los 5 s siguientes (una grabación puede empezar con un evento). */
function stateNear(rec, t) {
  return rec.stateAt(t) ?? rec.statesBetween(t, t + 5000)[0]?.data ?? null;
}

/** El líder de un vuelo en t: { node, term } o null. */
function leaderAt(rec, t, flight) {
  const st = stateNear(rec, t);
  return (st && leadersOf(st.cluster)[flight]) ?? null;
}

function termAt(rec, t, flight) {
  return leaderAt(rec, t, flight)?.term ?? null;
}

const MEASURES = {
  /** Desde que el vuelo pierde el líder (o se lo matan) hasta que tiene otro. */
  sin_lider_s(rec, { from, to, flight }) {
    if (!flight) return none("falta elegir un vuelo");
    const evs = rec.eventsBetween(from - 1, to);
    const start = firstAfter(evs, from, (e) => (isAction(e, ["kill_leader", "isolate_node", "net_loss"]) && e.data.params?.flight === flight)
      || (e.type === "leader_lost" && e.data.flight === flight && !e.data.transfer && !e.data.deleted) || (isAction(e, ["kill_pod", "stop_machine", "drain_machine", "scale"])));
    if (!start) return none("no hubo una caída del líder en la ventana");
    // Un pod "matado de golpe" puede seguir vivo un par de segundos y volver a
    // figurar como líder con el mismo término: eso no es un líder nuevo
    const before = leaderAt(rec, start.lab_at - 1, flight);
    const end = firstAfter(evs, start.lab_at, (e) => (e.type === "leader_moved" || e.type === "leader_found") && e.data.flight === flight
      && (!before || e.data.to !== before.node || e.data.term > before.term));
    if (!end) return none("todavía no eligió otro líder");
    return { valor: (end.lab_at - start.lab_at) / 1000, texto: `${s1(end.lab_at - start.lab_at)} s sin líder (con la precisión de la lectura del estado)` };
  },

  /** Pedidos que quedaron sin respuesta (timeout o conexión), según el cliente del lab. */
  sin_respuesta(rec, { from, to, flight }) {
    const stats = rec.eventsBetween(from, to).filter((e) => e.type === "load_stats");
    if (!stats.length) return none("no había carga del lab");
    const n = stats.reduce((sum, e) => sum + Object.entries(e.data?.by_flight ?? {})
      .filter(([id]) => !flight || id === flight).reduce((s, [, v]) => s + (v.no_answer ?? 0), 0), 0);
    return { valor: n, texto: `${n} ${n === 1 ? "pedido" : "pedidos"} sin respuesta` };
  },

  /** El término antes y después. */
  termino(rec, { from, to, flight }) {
    if (!flight) return none("falta elegir un vuelo");
    const a = termAt(rec, from, flight);
    const b = termAt(rec, to, flight);
    if (a == null || b == null) return none("no se vio el líder al principio o al final");
    return { valor: b - a, texto: `término ${a} → ${b}` };
  },

  /** El mayor atraso de contingencia (entradas) en la ventana. */
  atraso_contingencia(rec, { from, to }) {
    let max = null;
    for (const s of rec.statesBetween(from, to)) {
      if (s.data.dr_link === "cortado") continue;
      const leaders = leadersOf(s.data.cluster);
      const nodes = s.data.cluster?.nodes ?? [];
      const dr = nodes.find((n) => n.site === "contingencia" && n.reachable);
      if (!dr) continue;
      for (const f of dr.flights ?? []) {
        const l = leaders[f.id];
        const lf = l && nodes.find((n) => n.node === l.node)?.flights?.find((x) => x.id === f.id);
        if (lf && lf !== f) max = Math.max(max ?? 0, lf.commit_index - f.last_index);
      }
    }
    const cut = rec.statesBetween(from, to).some((x) => x.data.dr_link === "cortado");
    const note = cut ? " (con el enlace cortado el lab no ve contingencia: lo perdido lo mide ventas_perdidas)" : "";
    return max == null ? none("no se vio contingencia" + note) : { valor: max, texto: `contingencia llegó a estar ${max} entradas atrás${note}` };
  },

  /** Asientos que el cliente tenía confirmados y no están en contingencia después de promoverla. */
  ventas_perdidas(rec, { to, history }) {
    if (!history) return none("falta el historial de compras (/api/history)");
    const view = buildView(rec, to);
    let lost = 0;
    const per = [];
    for (const [id, h] of Object.entries(history)) {
      const f = view.flights[id];
      if (!f?.sales) continue;
      const confirmed = Object.values(h.seats ?? {}).reduce((a, b) => a + b, 0);
      const missing = Math.max(0, confirmed - f.sales.sold);
      lost += missing;
      if (missing) per.push(`${f.short}: ${missing}`);
    }
    return { valor: lost, texto: lost ? `se perdieron ${lost} asientos confirmados (${per.join(", ")})` : "no se perdió ninguna compra confirmada" };
  },

  /** Desde que se va un pod principal hasta que vuelve a haber tantos listos como antes. */
  reemplazo_pod_s(rec, { from, to }) {
    const evs = rec.eventsBetween(from - 1, to);
    const start = firstAfter(evs, from, (e) => (e.type === "pod_gone" || e.type === "pod_terminating") && !e.data.pod?.includes("contingencia"));
    if (!start) return none("no se fue ningún pod en la ventana");
    const readyAt = (t) => (rec.stateAt(t)?.topology?.pods ?? []).filter((p) => p.site === "principal" && p.ready && !p.terminating).length;
    const before = readyAt(start.lab_at - 1);
    const back = rec.statesBetween(start.lab_at, to).find((s) => readyAt(s.lab_at) >= before);
    if (!back) return none("el reemplazo todavía no está listo");
    return { valor: (back.lab_at - start.lab_at) / 1000, texto: `${s1(back.lab_at - start.lab_at)} s hasta tener ${before} pods listos otra vez` };
  },

  /** Desde la acción hasta que Erlang da por caído al nodo. */
  deteccion_erlang_s(rec, { from, to }) {
    return sinceAction(rec, from, to, (e) => e.type === "node_down" || e.type === "node_left", "Erlang lo dio por caído");
  },

  /** Desde la acción hasta el primer líder nuevo (no cuentan los pases de liderazgo del rebalanceo). */
  deteccion_raft_s(rec, { from, to }) {
    return sinceAction(rec, from, to, newLeader, "hubo un líder nuevo");
  },

  /** Desde la acción hasta que Kubernetes crea el pod de reemplazo. */
  deteccion_k8s_s(rec, { from, to }) {
    return sinceAction(rec, from, to, (e) => e.type === "pod_new" && e.data.site === "principal", "Kubernetes creó el reemplazo");
  },

  /** Pedidos/s que entran por cada nodo, al principio y al final de la ventana. */
  pedidos_por_nodo(rec, { from, to }) {
    const per = (t) => {
      const out = {};
      for (let s = Math.floor(t / 1000) - 5; s < Math.floor(t / 1000); s++) {
        for (const byNode of Object.values(rec.requestsAt(s).http)) {
          for (const [n, c] of Object.entries(byNode)) out[nodeShort(n)] = (out[nodeShort(n)] ?? 0) + c / 5;
        }
      }
      return out;
    };
    const a = per(from + 5000);
    const b = per(to);
    return { valor: { antes: a, despues: b }, texto: `entran: al principio ${fmtRate(a)}; al final ${fmtRate(b)}` };
  },

  /**
   * Pedidos/s que ordena el líder de cada nodo (eventos command), al principio y
   * al final: cuánto trabajo le toca a cada uno. Un vuelo caliente queda en un solo nodo.
   */
  pedidos_por_lider(rec, { from, to }) {
    const per = (t) => {
      const out = {};
      for (let s = Math.floor(t / 1000) - 5; s < Math.floor(t / 1000); s++) {
        for (const byKey of Object.values(rec.requestsAt(s).command)) {
          for (const [k, c] of Object.entries(byKey)) {
            const leader = nodeShort(k.split(">")[1]);
            out[leader] = (out[leader] ?? 0) + c / 5;
          }
        }
      }
      return out;
    };
    const a = per(from + 5000);
    const b = per(to);
    return { valor: { antes: a, despues: b }, texto: `ordena cada líder: al principio ${fmtRate(a)}; al final ${fmtRate(b)}` };
  },

  /** Lo que movió Membership: copias y líderes del rebalanceo, liderazgos entregados al apagarse y copias repuestas. */
  rebalanceo(rec, { from, to }) {
    const evs = rec.eventsBetween(from - 1, to);
    const count = (type, pred) => evs.filter((e) => e.type === type && pred(e.data ?? {})).length;
    const valor = {
      copias: count("membership", (d) => d.reason === "rebalance" && d.action === "add"),
      lideres: count("leader_transfer", (d) => d.reason === "rebalance"),
      entregas: count("leader_transfer", (d) => d.reason === "shutdown"),
      reparadas: count("membership", (d) => d.reason === "repair" && d.action === "add" && d.membership !== "non_voter"),
    };
    let texto = valor.copias || valor.lideres
      ? `el rebalanceo movió ${valor.copias} ${valor.copias === 1 ? "copia" : "copias"} y ${valor.lideres} ${valor.lideres === 1 ? "líder" : "líderes"}`
      : "el rebalanceo no movió nada";
    if (valor.entregas) texto += `; al apagarse, los nodos entregaron ${valor.entregas} ${valor.entregas === 1 ? "liderazgo" : "liderazgos"}`;
    if (valor.reparadas) texto += `; Membership repuso ${valor.reparadas} ${valor.reparadas === 1 ? "copia" : "copias"}`;
    return { valor, texto };
  },

  /**
   * El autoescalado: desde que arranca la carga hasta que hay un pod principal
   * más que al principio (un reemplazo no cuenta), hasta cuántos llegó y, si se
   * paró la carga, cuándo volvió.
   */
  escalado_s(rec, { from, to }) {
    const evs = rec.eventsBetween(from - 1, to);
    const load = firstAfter(evs, from, (e) => e.type === "load" && e.data?.status === "corriendo");
    if (!load) return none("no arrancó una carga en la ventana");
    const pods = (s) => (s.data.topology?.pods ?? []).filter((p) => p.site === "principal" && !p.terminating).length;
    const states = rec.statesBetween(load.lab_at, to).filter((s) => s.data.topology);
    if (!states.length) return none("no se vio la topología");
    const start = stateNear(rec, load.lab_at);
    const before = start?.topology ? pods({ data: start }) : pods(states[0]);
    const up = states.find((s) => pods(s) > before);
    if (!up) return none(`no se sumó ningún pod principal (siguió en ${before})`);
    const max = Math.max(...states.map(pods));
    const ms = up.lab_at - load.lab_at;
    let texto = `${mins(ms)} desde que arrancó la carga hasta el primer pod nuevo; llegó a ${max} pods principales`;
    const stop = firstAfter(evs, load.lab_at, (e) => e.type === "load" && ["detenida", "terminada"].includes(e.data?.status));
    if (stop) {
      const back = states.find((s) => s.lab_at >= stop.lab_at && pods(s) <= before);
      texto += back ? ` y volvió a ${before} a los ${mins(back.lab_at - stop.lab_at)} de parar la carga` : `; a ${mins(to - stop.lab_at)} de parar la carga, todavía no volvió a ${before}`;
    }
    return { valor: ms / 1000, texto };
  },

  /**
   * El autoescalador del lab: con cuántos pods y qué utilización decidió subir
   * la primera vez (y cuánto después de cambiar la carga), hasta cuántos pods
   * llegó y qué dio la última cuenta. El valor es el máximo de pods.
   */
  autoescalador(rec, { from, to }) {
    const evs = rec.eventsBetween(from - 1, to);
    const checks = evs.filter((e) => e.type === "autoscaler" && e.data?.avg != null);
    if (!checks.length) return none("el autoescalador del lab no hizo ninguna cuenta en la ventana");
    const scales = evs.filter((e) => e.type === "autoscaler_scale");
    const up = scales.find((e) => e.data.to > e.data.from);
    const last = checks.at(-1).data;
    const max = Math.max(checks[0].data.current ?? 0, ...scales.map((e) => e.data.to));
    const end = `la última cuenta dio ${last.avg} % con ${last.current} pods (objetivo ${last.target} %)`;
    if (!up) return { valor: max, texto: `no sumó pods: ${end}, ${last.why ?? "sin cambios"}` };
    const d = up.data;
    const load = evs.filter((e) => e.type === "load" && ["corriendo", "ritmo"].includes(e.data?.status) && e.lab_at <= up.lab_at).at(-1);
    const after = load ? ` a los ${s1(up.lab_at - load.lab_at)} s de cambiar la carga` : "";
    return { valor: max, texto: `con ${d.from} pods al ${d.avg} % quiso ${d.desired}${after}; subió de a uno hasta ${max} pods; ${end}` };
  },

  /**
   * La utilización simulada de cada nodo principal cuando el autoescalador
   * decidió subir (o 20 s después de empezar, si no subió) y al final.
   */
  utilizacion_por_nodo(rec, { from, to }) {
    const up = rec.eventsBetween(from - 1, to).find((e) => e.type === "autoscaler_scale" && e.data.to > e.data.from);
    const at = (t) => {
      const out = {};
      for (const n of stateNear(rec, t)?.cluster?.nodes ?? []) {
        if (n.site === "principal" && n.reachable && n.capacity?.per_s) out[nodeShort(n.node)] = n.capacity.utilization ?? 0;
      }
      return out;
    };
    const a = at(up ? up.lab_at : from + 20_000);
    const b = at(to);
    if (!Object.keys(a).length && !Object.keys(b).length) return none("ningún nodo tenía la capacidad simulada prendida");
    const fmt = (o) => Object.entries(o).sort().map(([n, v]) => `${n}: ${v} %`).join(" · ") || "sin datos";
    return { valor: { antes: a, despues: b }, texto: `${up ? "al decidir subir" : "al principio"} ${fmt(a)}; al final ${fmt(b)}` };
  },

  /** Pedidos rechazados por la capacidad simulada (503 saturated), según el cliente del lab, y el vuelo con más. */
  rechazados(rec, { from, to }) {
    const stats = rec.eventsBetween(from, to).filter((e) => e.type === "load_stats");
    if (!stats.length) return none("no había carga del lab");
    let total = 0;
    let all = 0;
    const per = {};
    for (const e of stats) {
      total += e.data?.by_category?.["503:saturated"] ?? 0;
      all += e.data?.completed ?? 0;
      for (const [id, v] of Object.entries(e.data?.by_flight ?? {})) per[id] = (per[id] ?? 0) + (v.saturated ?? 0);
    }
    const [worst, n] = Object.entries(per).sort((a, b) => b[1] - a[1])[0] ?? [];
    const view = buildView(rec, to);
    const who = n ? `; el que más, ${view.flights[worst]?.short ?? worst} con ${n}` : "";
    return { valor: total, texto: total ? `${total} de ${all} pedidos rechazados por saturación${who}` : "ningún pedido rechazado por saturación" };
  },

  /**
   * El nodo del vuelo caliente (el que más pedidos recibe) al final: cuánto
   * está ocupado y cuánto rechaza, contra el promedio de los demás nodos.
   */
  nodo_caliente(rec, { to }) {
    const stats = rec.eventsBetween(to - 10_000, to).filter((e) => e.type === "load_stats").at(-1);
    if (!stats) return none("no había carga del lab");
    const [hot] = Object.entries(stats.data?.by_flight ?? {}).sort((a, b) => b[1].rps - a[1].rps)[0] ?? [];
    const view = buildView(rec, to);
    const f = view.flights[hot];
    if (!f?.leader) return none("no se vio el líder del vuelo caliente");
    const nodes = (view.raw?.cluster?.nodes ?? []).filter((n) => n.site === "principal" && n.reachable && n.capacity?.per_s);
    const mine = nodes.find((n) => n.node === f.leader);
    if (!mine) return none("el nodo del vuelo caliente no tenía la capacidad simulada prendida");
    const others = nodes.filter((n) => n !== mine);
    const avg = others.length ? Math.round(others.reduce((s, n) => s + (n.capacity.utilization ?? 0), 0) / others.length) : null;
    const c = mine.capacity;
    return {
      valor: c.utilization,
      texto: `el vuelo caliente (${f.short}) lo atiende el nodo ${nodeShort(f.leader)}: ocupado ${c.utilization} %${c.rejected ? `, rechazó ${c.rejected} pedidos` : ""} en los últimos ${c.window_s ?? 10} s`
        + (avg == null ? "" : `; los otros ${others.length} nodos, ${avg} % en promedio`),
    };
  },

  /** Vuelos sin mayoría: el máximo en la ventana. */
  sin_quorum(rec, { from, to }) {
    let max = 0;
    for (const s of rec.statesBetween(from, to)) max = Math.max(max, buildView(rec, s.lab_at).problems.cannotSell);
    return { valor: max, texto: max ? `hasta ${max} ${max === 1 ? "vuelo quedó" : "vuelos quedaron"} sin mayoría` : "ningún vuelo quedó sin mayoría" };
  },
};

/** Pedidos/s por nodo, ordenados por nodo: "1.2: 48/s · 2.2: 6/s". */
const fmtRate = (o) => Object.entries(o).sort().map(([n, v]) => `${n}: ${Math.round(v)}/s`).join(" · ") || "sin pedidos";

function sinceAction(rec, from, to, pred, what) {
  const evs = rec.eventsBetween(from - 1, to);
  const start = firstAfter(evs, from, (e) => isAction(e));
  if (!start) return none("no hubo una acción del lab en la ventana");
  const end = firstAfter(evs, start.lab_at, pred);
  if (!end) return none(`no se vio que ${what}`);
  return { valor: (end.lab_at - start.lab_at) / 1000, texto: `${s1(end.lab_at - start.lab_at)} s hasta que ${what}` };
}

export const MEASURE_NAMES = Object.keys(MEASURES);

export function measure(name, rec, opts) {
  const fn = MEASURES[name];
  if (!fn) return none(`no existe la medida ${name}`);
  try {
    return fn(rec, opts);
  } catch (e) {
    return none(e.message);
  }
}

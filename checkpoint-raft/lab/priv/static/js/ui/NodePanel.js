// El panel de un nodo (spec §4.6): cómo está, qué vuelos lidera, qué guarda,
// su reloj, el detalle de la VM y sus últimos eventos. Y lo que se le puede hacer.
import { html, useState } from "/vendor/preact-htm.js";
import { aboutCard } from "../model/eventText.js";
import { fmtSkew } from "../model/bubbles.js";
import { cardTitle, capacityText } from "./NodeCard.js";
import { Q, EventList, Raw, Action } from "./bits.js";

const WORD = { funcionando: "Funcionando", arrancando: "Arrancando", "no-contesta": "No contesta a tiempo", apagandose: "Apagándose",
               "se-apago": "Se apagó", caido: "Caído", "sin-datos": "Sin datos: el lab no puede leer el cluster" };

/**
 * Las fallas de red del nodo (solo kind): aislarlo, hacerle perder paquetes y
 * curarlo. No hay latencia: el kernel de Docker Desktop no trae netem.
 */
function NetActions({ card, pod, act, readonly }) {
  const [pct, setPct] = useState(30);
  const net = card.net;
  return html`<p class="small">Red${net ? html` · <b>${net.long}</b>` : null}:
    ${net ? html`<${Action} label="Curar la red" disabled=${readonly} onRun=${() => act("heal_node", { pod: pod.name }, `Curaste la red de ${card.short}`)} />` : null}
    ${net?.kind !== "aislado" ? html`<${Action} label="✂ Aislarlo" disabled=${readonly} onRun=${() => act("isolate_node", { pod: pod.name }, `Aislaste a ${card.short}`)} />` : null}
    <label class="inline">perder <input type="number" min="1" max="100" value=${pct}
      onInput=${(e) => setPct(Math.max(1, Math.min(100, Number(e.target.value) || 1)))} /> %</label>
    <${Action} label="📉 Perder paquetes" disabled=${readonly} onRun=${() => act("net_loss", { pod: pod.name, loss_pct: pct }, `${card.short} pierde el ${pct} % de los paquetes`)} />
    <span class="muted"> Solo el tráfico con los otros nodos: el lab le sigue llegando.</span></p>`;
}

export function NodePanel({ card, view, rec, dispatch, act, readonly }) {
  if (!card) return html`<p class="muted">Este nodo ya no está en este momento.</p>`;
  const n = card.raw.node;
  const p = card.raw.pod;
  const events = rec.eventsBetween(view.t - 60_000, view.t).filter((e) => aboutCard(e, card));
  const machine = view.machines.find((m) => m.name === card.machine);
  const gone = card.ghost || card.state === "se-apago";

  return html`<div class="summary">
    <p class="headline">${WORD[card.state] ?? card.state}${card.step ? ` · ${card.step}` : ""}${card.reason ? ` · ${card.deduced ? "≈ " : ""}${card.reason}` : ""}</p>
    <p class="muted small">${cardTitle(card, view.t)}</p>
    ${n?.reachable && n.readiness?.open === false ? html`<p class="small warn">Todavía no está listo para Kubernetes: ${card.step}.
      Hasta entonces no le mandan pedidos y una actualización no sigue con el próximo pod <${Q} id="listo-espera-reparacion" dispatch=${dispatch} /></p>` : null}
    <p>${card.site === "contingencia" ? "Contingencia" : "Región principal"}${card.machineShort ? html` · corre en <b>${card.machineShort}</b> <${Q} id="dos-nodos" dispatch=${dispatch} title="Máquina y nodo de Erlang: dos cosas llamadas nodo" />` : ""}
      ${p ? html`<br /><span class="muted small">pod ${p.name}${p.restarts ? ` · ${p.restarts} reinicios` : ""}</span>` : null}</p>

    <h3>Vuelos <${Q} id="rendezvous" dispatch=${dispatch} title="Dónde vive cada vuelo" /></h3>
    ${card.leads.length
      ? html`<ul class="list">${card.leads.map((id) => html`<li key=${id}>
          <button class="link" onClick=${() => dispatch({ type: "select", flight: id, push: true })}>${view.flights[id].short}</button>
          <span class="muted"> · ${view.flights[id].state.replace(/-/g, " ")}${view.flights[id].leader === card.erlang ? " · lo lidera" : " · lo lideraba"}</span></li>`)}</ul>`
      : html`<p class="muted">No lidera vuelos.</p>`}
    <p class="small">Guarda ${card.copies} ${card.copies === 1 ? "copia" : "copias"} de vuelos${card.rpsIn ? ` · entran ${card.rpsIn} pedidos/s por este nodo` : ""}.</p>
    ${card.skewMs ? html`<p class="small warn">Reloj desfasado ${fmtSkew(card.skewMs)} <${Q} id="desfase" dispatch=${dispatch} /></p>` : null}
    ${card.capacity ? html`<p class=${"small" + (card.capacity.saturated ? " bad" : "")}>${capacityText(card.capacity)[0].toUpperCase() + capacityText(card.capacity).slice(1)}${card.capacity.served ? ` · atendió ${card.capacity.served}` : ""}${card.capacity.queueMs ? ` · cola de ${card.capacity.queueMs} ms` : ""}.
      Se cobra en el nodo del líder de cada vuelo, no en el que recibe el pedido <${Q} id="capacidad-simulada" dispatch=${dispatch} /></p>` : null}

    ${n?.reachable ? html`<details class="small"><summary>Detalle de la VM</summary>
      <dl><dt>Memoria</dt><dd>${n.memory_mb} MB</dd><dt>Procesos</dt><dd>${n.processes}</dd>
          <dt>Cola de ejecución</dt><dd>${n.run_queue}</dd><dt>Conectado a</dt><dd>${n.connected?.length ?? 0} nodos</dd>
          <dt>Vivo desde</dt><dd>hace ${Math.round((n.uptime_ms ?? 0) / 1000)} s</dd></dl></details>` : null}

    <h3>Últimos eventos</h3>
    <${EventList} events=${events} view=${view} dispatch=${dispatch} />
    <${Raw} data=${{ lab_at: view.t, pod: p, node: n, machine }} />

    ${gone ? null : html`<div class="actions">Probar:
      ${p ? html`<${Action} label="⚡ Matar el pod (de golpe)" disabled=${readonly} onRun=${() => act("kill_pod", { pod: p.name, force: true }, `Mataste el pod ${p.name}`)} />
              <${Action} label="Borrarlo ordenado" disabled=${readonly} onRun=${() => act("kill_pod", { pod: p.name, force: false }, `Borraste el pod ${p.name}`)} />
              <${Action} label="Reiniciar el contenedor" disabled=${readonly} onRun=${() => act("restart_pod", { pod: p.name }, `Reiniciaste el contenedor de ${p.name}`)} />` : null}
      ${p && view.infra === "kind" ? html`<${NetActions} card=${card} pod=${p} act=${act} readonly=${readonly} />` : null}
      ${card.erlang && n?.reachable ? html`<${Action} label=${card.skewMs ? "Poner el reloj en hora" : "Adelantar el reloj 5 min"} disabled=${readonly}
          onRun=${() => act("clock", { node: card.erlang, skew_ms: card.skewMs ? 0 : 300_000 }, card.skewMs ? "Pusiste el reloj en hora" : "Adelantaste el reloj 5 min")} />` : null}
      ${machine ? html`
        ${machine.state === "apagada"
          ? html`<${Action} label=${`Prender ${machine.short}`} disabled=${readonly} onRun=${() => act("start_machine", { machine: machine.name }, `Prendiste ${machine.short}`)} />`
          : html`<${Action} label=${`Apagar ${machine.short}`} disabled=${readonly} onRun=${() => act("stop_machine", { machine: machine.name }, `Apagaste ${machine.short}`)} />`}
        ${machine.state === "cerrada"
          ? html`<${Action} label=${`Reabrir ${machine.short}`} disabled=${readonly} onRun=${() => act("uncordon_machine", { machine: machine.name }, `Reabriste ${machine.short}`)} />`
          : html`<${Action} label=${`Vaciar ${machine.short} (drain)`} disabled=${readonly} onRun=${() => act("drain_machine", { machine: machine.name }, `Vaciaste ${machine.short}`)} />`}` : null}
    </div>`}
  </div>`;
}

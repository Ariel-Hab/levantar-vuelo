// El panel de una región (spec §4.6). La principal: deseados contra listos,
// la capacidad simulada, el autoescalador del lab y el HPA (en kind), sus
// nodos, cuántos pods pedir y quién decide eso. Contingencia: el
// atraso de cada vuelo, el enlace, el desastre, la vuelta y (avanzado)
// promover sin desastre.
import { html, useState } from "/vendor/preact-htm.js";
import { Q, Action } from "./bits.js";

function NodeList({ view, keys, dispatch }) {
  return html`<ul class="list">${keys.map((k) => {
    const c = view.cardsByKey[k];
    return html`<li key=${k}><button class="link" onClick=${() => dispatch({ type: "push", panel: { kind: "node", key: k } })}>
      ${c.erlang ? "nodo" : "pod"} ${c.short}</button> <span class="muted">· ${c.state.replace(/-/g, " ")}${c.leads.length ? ` · lidera ${c.leads.length}` : ""}</span></li>`;
  })}</ul>`;
}

const clamp = (v, lo, hi, def) => Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : def));

/** La capacidad simulada de cada nodo: el campo y el botón (vale con cualquier autoescalado). */
function CapacityForm({ cap, act, readonly, dispatch }) {
  const [perS, setPerS] = useState(cap?.perS || 40);
  return html`<p class="small">
    <label class="inline">Capacidad de cada nodo <input type="number" min="0" max="10000" value=${perS}
      onInput=${(e) => setPerS(clamp(Number(e.target.value), 0, 10000, 0))} /> pedidos/s</label>
    <${Action} label="Fijar la capacidad" disabled=${readonly}
      onRun=${() => act("capacity", { per_s: perS }, perS ? `Fijaste la capacidad en ${perS} pedidos/s por nodo` : "Apagaste la capacidad simulada")} />
    <span class="muted"> 0 = sin límite. Es la "CPU" que mira el autoescalador del lab <${Q} id="capacidad-simulada" dispatch=${dispatch} />.</span></p>`;
}

function Principal({ view, dispatch, act, readonly }) {
  const r = view.regions.principal;
  const auto = r.autoscale; // el HPA; null en compose
  const lab = r.autoscaler; // el autoescalador del lab; null en grabaciones viejas
  const [replicas, setReplicas] = useState(r.desired ?? 3);
  const [target, setTarget] = useState(lab?.target ?? 60);
  const [max, setMax] = useState(lab?.max ?? 5);
  const risky = replicas < 2;
  // Quién decide cuántos pods hay: el autoescalador del lab, el HPA o vos
  const owner = lab?.on ? "lab" : auto?.on ? "hpa" : null;
  return html`<div class="summary">
    <p class=${"headline " + r.tone}>${r.phrase}</p>
    ${r.desired != null ? html`<p>Kubernetes <${Q} id="pod-y-reemplazo" dispatch=${dispatch} />: <b>${r.desired}</b> pods deseados · <b>${r.ready}</b> listos.</p>` : null}
    ${r.capacity ? html`<p class=${r.capacity.perS ? "" : "muted small"}>${r.capacity.text} <${Q} id="capacidad-simulada" dispatch=${dispatch} /></p>` : null}
    ${lab ? html`<p class=${lab.on ? "" : "muted small"}>${lab.text} <${Q} id="autoescalador" dispatch=${dispatch} /></p>` : null}
    ${auto ? html`<p class=${auto.on ? "" : "muted small"}>${auto.text}</p>` : null}
    <h3>Nodos</h3>
    <${NodeList} view=${view} keys=${r.cards} dispatch=${dispatch} />
    <div class="actions">Probar:
    ${owner === "lab"
      ? html`<${Action} label="Apagar el autoescalador" disabled=${readonly} onRun=${() => act("autoscaler_off", {}, "Apagaste el autoescalador del lab")} />
          <p class="muted small">Con el autoescalador prendido, la cantidad de pods la decide él: escalar a mano, el desastre y la vuelta quedan bloqueados.
            Cada 15 s hace la cuenta del HPA con la utilización simulada; sube de a un pod cada 30 s y baja de a uno por minuto <${Q} id="autoescalador" dispatch=${dispatch} />.</p>`
      : owner === "hpa"
      ? html`<${Action} label="Apagar el autoescalado (HPA)" disabled=${readonly} onRun=${() => act("autoscale_off", {}, "Apagaste el autoescalado")} />
          <p class="muted small">Con el autoescalado prendido, la cantidad de pods la decide el HPA: escalar a mano, el desastre y la vuelta quedan bloqueados.
            Sube de a un pod cada 30 s y baja de a uno por minuto, para que Membership reponga las copias <${Q} id="reemplazo-de-copias" dispatch=${dispatch} />.</p>`
      : html`<label class="inline">Pods principales <input type="number" min="0" max="6" value=${replicas}
            onInput=${(e) => setReplicas(clamp(Number(e.target.value), 0, 6, 0))} /></label>
          <${Action} label="Escalar" disabled=${readonly} onRun=${() => act("scale", { replicas }, `Pediste ${replicas} pods principales`)}
            confirm=${risky ? { text: `Con ${replicas} pod${replicas === 1 ? "" : "s"} no hay mayoría: los vuelos dejan de vender.`, yes: `Sí, escalar a ${replicas}` } : null} />
          <p class="muted small">Con menos de 2 no hay mayoría <${Q} id="no-puede-vender" dispatch=${dispatch} />. Al escalar, Membership reparte los vuelos entre los nodos (rebalanceo) <${Q} id="escalar-con-estado" dispatch=${dispatch} />.
            El lab arranca con el autoescalador prendido; acá escalás vos porque está apagado.</p>
          ${lab ? html`<p class="small"><label class="inline">Objetivo <input type="number" min="10" max="95" value=${target}
              onInput=${(e) => setTarget(clamp(Number(e.target.value), 10, 95, 60))} /> %</label>
            <label class="inline">hasta <input type="number" min="3" max="6" value=${max}
              onInput=${(e) => setMax(clamp(Number(e.target.value), 3, 6, 5))} /> pods</label>
            <${Action} label="Prender el autoescalador del lab" disabled=${readonly}
              onRun=${() => act("autoscaler_on", { target, max }, `Prendiste el autoescalador (objetivo ${target} %, hasta ${max} pods)`)} />
            <span class="muted"> Mide la capacidad de cada nodo: si está en 0, la fija en 40 pedidos/s (la cambiás abajo).</span></p>` : null}
          ${auto ? html`<${Action} label="Prender el HPA (CPU real)" disabled=${readonly} onRun=${() => act("autoscale_on", {}, "Prendiste el autoescalado")} />
            <p class="muted small">El HPA mide la CPU de verdad, pero todos los pods comparten la de esta máquina: para estudiar el autoescalado conviene el del lab.</p>` : null}`}
    ${lab ? html`<${CapacityForm} cap=${r.capacity} act=${act} readonly=${readonly} dispatch=${dispatch} />` : null}
    </div>
  </div>`;
}

function Contingency({ view, dispatch, act, readonly }) {
  const r = view.regions.contingencia;
  const cut = view.drLink === "cortado";
  const lagged = view.flightIds.map((id) => view.flights[id]).filter((f) => f.drLag != null);
  return html`<div class="summary">
    <p class=${"headline " + r.tone}>${r.phrase} <${Q} id="contingencia" dispatch=${dispatch} /></p>
    ${r.backup?.text ? html`<p>${r.backup.text}</p>` : null}
    <p>Enlace: <b class=${cut ? "bad" : ""}>${cut ? "cortado" : "conectado"}</b> <${Q} id="particion" dispatch=${dispatch} /></p>
    ${lagged.length ? html`<h3>Atraso por vuelo <${Q} id="rpo-rto" dispatch=${dispatch} /></h3>
      <ul class="list">${lagged.map((f) => html`<li key=${f.id}>${f.short}: ${f.drLag <= 10 ? "al día" : `${f.drLag} entradas atrás`}</li>`)}</ul>` : null}
    <h3>Nodos</h3>
    <${NodeList} view=${view} keys=${r.cards} dispatch=${dispatch} />
    <div class="actions">Probar:
      ${cut ? html`<${Action} label="Reconectar contingencia" disabled=${readonly} onRun=${() => act("heal_dr", {}, "Reconectaste contingencia")} />`
            : html`<${Action} label="Cortar el enlace" disabled=${readonly} onRun=${() => act("cut_dr", {}, "Cortaste el enlace con contingencia")} />`}
      <${Action} label="⚠ Declarar el desastre" disabled=${readonly} onRun=${() => act("disaster", {}, "Declaraste el desastre")}
        confirm=${{ text: "Borra la región principal (con sus logs) y promueve contingencia. Lo que no le llegó a contingencia se pierde.", yes: "Sí, declarar el desastre" }} />
      <${Action} label="Volver a la región principal" disabled=${readonly} onRun=${() => act("failback", {}, "Pediste volver a la región principal")} />
      <details class="small"><summary>Avanzado</summary>
        <p class="muted">Promover contingencia con la región principal viva puede dejar dos líderes vendiendo el mismo vuelo <${Q} id="split-brain" dispatch=${dispatch} />.</p>
        <${Action} label="Promover sin desastre" disabled=${readonly} onRun=${() => act("promote", {}, "Promoviste contingencia")}
          confirm=${{ text: "La región principal sigue viva: puede haber dos regiones vendiendo lo mismo.", yes: "Sí, promover" }} />
      </details>
    </div>
  </div>`;
}

export function RegionPanel({ site, ...props }) {
  return site === "principal" ? html`<${Principal} ...${props} />` : html`<${Contingency} ...${props} />`;
}

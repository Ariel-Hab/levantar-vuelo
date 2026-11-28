// El detalle técnico de un vuelo (spec §4.6, nivel 4): el grupo Raft, el log
// de cada miembro con la línea de commit, y sus últimos eventos. Cada término
// tiene su "?". Referencia: la maqueta de detalle técnico, paso 3.
import { html } from "/vendor/preact-htm.js";
import { nodeShort } from "../model/names.js";
import { aboutFlight } from "../model/eventText.js";
import { Q, ago, EventList, Raw } from "./bits.js";

const ROLE = { lider: "★ líder", copia: "copia", candidato: "candidato", "pre-voto": "pre-voto",
               "poniendose-al-dia": "poniéndose al día", respaldo: "respaldo (sin voto)", perdida: "perdida" };

function LogBars({ f }) {
  const leader = f.members.find((m) => m.role === "lider");
  const commit = leader?.commitIndex ?? Math.max(0, ...f.members.map((m) => m.commitIndex ?? 0));
  const max = Math.max(1, commit, ...f.members.map((m) => m.lastIndex ?? 0));
  const base = Math.max(0, Math.min(...f.members.map((m) => m.lastIndex ?? max)) - 20); // que las diferencias se vean
  const pct = (x) => `${(100 * (x - base)) / Math.max(1, max - base)}%`;
  return html`<div class="logbars">
    ${f.members.map((m) => html`<div class="logrow" key=${m.node}>
      <span class="who">nodo ${nodeShort(m.node)}${m.role === "lider" ? " ★" : ""}${m.role === "respaldo" ? " ◌" : ""}</span>
      <span class="track">
        ${m.lastIndex != null ? html`<span class=${"fill " + m.role} style=${{ width: pct(m.lastIndex) }}></span>` : null}
        <span class="commit" style=${{ left: pct(commit) }} title=${`commit ${commit}`}></span>
      </span>
      <span class="num">${m.lastIndex ?? "—"}${m.lastIndex != null && m.lastIndex < commit ? ` · −${commit - m.lastIndex}` : ""}</span>
    </div>`)}
  </div>`;
}

export function FlightDetail({ f, view, rec, dispatch }) {
  const events = rec.eventsBetween(view.t - 60_000, view.t).filter((e) => aboutFlight(e, f.id));
  const raw = (view.raw?.cluster?.nodes ?? [])
    .map((n) => ({ node: n.node, reachable: n.reachable, flight: (n.flights ?? []).find((x) => x.id === f.id) }))
    .filter((x) => x.flight);
  return html`<div class="detail">
    <h3>Grupo Raft <${Q} id="grupo-raft" dispatch=${dispatch} /></h3>
    <dl>
      <dt>Líder <${Q} id="lider" dispatch=${dispatch} /></dt>
      <dd>${f.leader ? `nodo ${nodeShort(f.leader)}${f.leaderSince ? `, ${ago(view.t, f.leaderSince)}` : ", desde hace más de 1 min"}` : "ninguno ahora"}
          ${f.splitBrain ? html` <b class="bad">· ¡dos líderes!</b>` : null}</dd>
      <dt>Término <${Q} id="eleccion-y-termino" dispatch=${dispatch} /></dt><dd>${f.term}</dd>
      <dt>Quórum <${Q} id="quorum" dispatch=${dispatch} /></dt>
      <dd class=${f.votersAlive < f.majority ? "bad" : ""}>${f.votersAlive} de ${f.voters} votantes vivos · hacen falta ${f.majority}</dd>
    </dl>
    <h3>Log de cada miembro <${Q} id="log-y-commit" dispatch=${dispatch} /></h3>
    <${LogBars} f=${f} />
    <p class="muted small">La línea es el commit <${Q} id="log-y-commit" dispatch=${dispatch} />: lo que está a su izquierda ya no se pierde.
      Los roles <${Q} id="votantes" dispatch=${dispatch} />: ${f.members.map((m) => `${nodeShort(m.node)} ${ROLE[m.role]}`).join(" · ")}.</p>
    ${f.drLag != null ? html`<p class="small">Contingencia <${Q} id="contingencia" dispatch=${dispatch} />: ${f.drLag <= 10 ? "al día" : `atrasada ${f.drLag} entradas`}.</p>` : null}
    <h3>Últimos eventos de ${f.short}</h3>
    <${EventList} events=${events} view=${view} dispatch=${dispatch} />
    <${Raw} data=${{ lab_at: view.t, flight: f.id, members: raw }} />
  </div>`;
}

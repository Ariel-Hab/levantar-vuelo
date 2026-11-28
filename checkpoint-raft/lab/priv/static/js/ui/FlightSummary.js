// El resumen de un vuelo en palabras comunes (spec §4.5, nivel 3). Lo técnico
// queda detrás de "Ver detalle técnico".
import { html } from "/vendor/preact-htm.js";
import { nodeShort } from "../model/names.js";

const HEADLINE = {
  vendiendo: ["ok", "Vendiendo con normalidad"],
  agotado: ["unk", "Agotado: ya no vende"],
  cerrado: ["unk", "Cerrado: terminó la oferta"],
  "buscando-lider": ["warn", "Buscando líder: sus pedidos esperan"],
  "no-puede-vender": ["bad", "No puede vender: no hay mayoría"],
};

export function FlightSummary({ f, view, dispatch, act, readonly }) {
  const [tone, headline] = HEADLINE[f.state];
  const others = f.members.filter((m) => m.role !== "lider" && m.role !== "respaldo" && !m.lost);
  const backup = f.members.find((m) => m.role === "respaldo");
  const dr = view.drLink === "cortado" ? "no recibe copias: el enlace está cortado"
    : f.drLag == null ? "tiene una copia" : f.drLag <= 10 ? "está al día" : `está atrasada ${f.drLag} ventas`;

  return html`<div class="summary">
    <p class=${"headline " + tone}>● ${headline}</p>
    ${f.sales ? html`<p>Asientos vendidos: <b>${f.sales.sold}</b> de ${f.sales.capacity}${f.salesStale ? " (último dato)" : ""}
      <span class="bar"><span style=${{ width: `${(100 * f.sales.sold) / Math.max(1, f.sales.capacity)}%` }}></span></span></p>` : null}
    <p>
      ${f.rps ? `${f.rps} pedidos por segundo. ` : "Ahora no le llegan pedidos de la carga del lab. "}
      ${f.leader
        ? html`Entran por cualquier nodo y viajan al <b>nodo ${nodeShort(f.leader)}</b>, el líder, que decide el orden de las ventas.`
        : html`Ahora no hay líder: nadie puede ordenar las ventas.`}
    </p>
    ${f.leader ? html`<p>El líder copia cada venta a ${others.length === 1 ? "otro nodo" : `los otros ${others.length} nodos`}${backup ? html` y a contingencia, que <b>${dr}</b>` : ""}.</p>` : null}
    ${f.members.some((m) => m.lost) ? html`<p class="warn">Tiene ${f.members.filter((m) => m.lost).length} copia(s) perdida(s) en nodos caídos, hasta que el líder las reemplace.</p>` : null}
    <p class="legend"><span class="dot ok"></span> pedido que viaja al líder <span class="dot acc"></span> copia del líder a cada miembro <span class="dot" style="background:#8a63d2"></span> respuesta del miembro al líder ("guardé hasta acá")</p>
    <p><button class="link" onClick=${() => dispatch({ type: "push", panel: { kind: "detail", id: f.id } })}>Ver detalle técnico ▸</button></p>
    <p><button class="link" onClick=${() => dispatch({ type: "push", panel: { kind: "concept", id: "grupo-raft" } })}>? ¿Cómo se guarda un vuelo en varios nodos?</button></p>
    <div class="actions">Probar:
      <button class="act" disabled=${readonly || !f.leader} onClick=${() => act("kill_leader", { flight: f.id }, `Mataste el pod del líder de ${f.short}`)}>⚡ Matar al líder</button>
    </div>
  </div>`;
}

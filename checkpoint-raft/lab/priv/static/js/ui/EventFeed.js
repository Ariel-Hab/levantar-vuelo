// Los eventos, en una columna a la izquierda que se oculta (reemplaza a los
// globos que aparecían solos sobre el diagrama). Cada fila es un grupo de
// eventos (model/bubbles.js: feedAt); un clic la abre: el texto entero, por
// qué pasa (el concepto), ir a ese momento, y su globo aparece en el diagrama
// junto a lo que pasó.
import { html } from "/vendor/preact-htm.js";
import { clock } from "./bits.js";

const ago = (t, at) => {
  const s = Math.max(0, Math.round((t - at) / 1000));
  return s < 60 ? `hace ${s} s` : `hace ${Math.round(s / 60)} min`;
};

export function EventFeed({ items, t, open, setOpen, unread, selected, onSelect, onWhy, onSeek }) {
  if (!open) {
    return html`<button class="feed-tab" onClick=${() => setOpen(true)} title="Mostrar los eventos">
      <span>Eventos</span>${unread ? html`<b class="feed-unread">${unread > 99 ? "99+" : unread}</b>` : null}
    </button>`;
  }
  return html`<aside class="feed" onClick=${(e) => e.stopPropagation()}>
    <div class="feed-head">
      <b>Eventos</b> <span class="muted small">últimos 15 min</span>
      <span class="spacer"></span>
      <button class="close" onClick=${() => setOpen(false)} title="Ocultar los eventos">⟨</button>
    </div>
    ${items.length ? null : html`<p class="muted small">Todavía no pasó nada. Probá una falla o arrancá una carga.</p>`}
    <ul class="feed-list">${items.map((b) => {
      const isSel = selected?.id === b.id;
      return html`<li key=${b.id} class=${"feed-item " + b.tone + (isSel ? " sel" : "")}>
        <button class="feed-row" onClick=${() => onSelect(isSel ? null : b)}>
          <span class="feed-time" title=${clock(b.at)}>${ago(t, b.at)}</span>
          <span class="feed-text">${b.deduced ? "≈ " : ""}${b.text}</span>
          ${b.count > 1 ? html`<span class="feed-count">×${b.count}</span>` : null}
        </button>
        ${isSel ? html`<div class="feed-detail">
          <p class="small">${clock(b.since)}${b.since !== b.at ? ` a ${clock(b.at)}` : ""}${b.deduced ? " · ≈ deducido de los estados (no lo informó nadie)" : ""}</p>
          ${b.expected ? html`<p class="small muted">Qué debería pasar: ${b.expected}</p>` : null}
          <p class="small">
            ${b.concept ? html`<button class="link" onClick=${() => onWhy(b)}>¿Por qué pasa esto? ▸</button> · ` : null}
            <button class="link" onClick=${() => onSeek(b.since)}>Ir a ese momento ▸</button>
          </p>
        </div>` : null}
      </li>`;
    })}</ul>
  </aside>`;
}

// Arranque del dashboard. Parámetros de la URL:
//   replay=<sesión>[&speed=4]  reproduce una sesión grabada (test/fixtures/sesiones) en vez de conectarse en vivo
//   vuelo=<id>                 arranca con ese vuelo elegido
//   panel=<tipo>[:<id>]        arranca con ese panel abierto (concept:quorum, experiment:desastre, flights, load…)
//   pausa=<s>                  pausa en el segundo s de la grabación (útil con replay)
import { html, render } from "/vendor/preact-htm.js";
import { createRecorder } from "./data/recorder.js";
import { App } from "./ui/App.js";

const params = new URLSearchParams(location.search);
const name = params.get("replay");
const [panelKind, panelId] = (params.get("panel") ?? "").split(":");
const source = {
  ...(name ? { kind: "replay", name, speed: Math.max(0.25, Number(params.get("speed")) || 1) } : { kind: "live" }),
  flight: params.get("vuelo"),
  panel: panelKind ? { kind: panelKind, id: panelId || undefined, key: panelId || undefined, site: panelId || undefined } : null,
  pauseAt: params.has("pausa") ? Number(params.get("pausa")) : null,
};

// Preact no borra lo que ya había en el contenedor ("Conectando…")
const root = document.getElementById("app");
root.textContent = "";
render(html`<${App} rec=${createRecorder()} source=${source} />`, root);

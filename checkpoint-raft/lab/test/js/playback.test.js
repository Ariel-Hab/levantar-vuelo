import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { buildView } from "../../priv/static/js/model/view.js";
import { nextEvent, prevEvent, advance, marks } from "../../priv/static/js/model/playback.js";

const demo = JSON.parse(readFileSync(new URL("../fixtures/sesiones/demo.json", import.meta.url), "utf8"));
const rec = createRecorder();
for (const f of demo.frames) rec.push(f);
const T = (s) => demo.recorded_at + s * 1000;

test("⏭ y ⏮ saltan de evento en evento, sin contar las estadísticas de carga", () => {
  const n = nextEvent(rec, T(10));
  assert.equal(n, T(19.5), "la próxima es la acción de matar al líder");
  const after = nextEvent(rec, n);
  assert.ok(after > n && after <= T(20.3));
  assert.equal(prevEvent(rec, n), T(0.2), "antes, solo el arranque de la carga");
  assert.equal(prevEvent(rec, T(0.1)), null);
  assert.equal(nextEvent(rec, T(89.9)), null);
});

test("la cámara lenta avanza más despacio y no pasa del final", () => {
  assert.equal(advance(1000, 400, 0.25, 9999), 1100);
  assert.equal(advance(9000, 4000, 1, 9999), 9999);
});

test("marcas: arriba lo que hiciste, abajo lo que pasó", () => {
  const ms = marks(rec, buildView(rec, T(89)));
  const user = ms.filter((m) => m.side === "usuario");
  const sys = ms.filter((m) => m.side === "sistema");
  assert.ok(user.some((m) => m.text.startsWith("Mataste al líder")));
  assert.ok(user.some((m) => m.text.startsWith("Vaciaste worker 3")));
  assert.ok(sys.some((m) => m.type === "node_left" && m.color === "#d64545"));
  assert.ok(sys.some((m) => m.type === "pod_new"));
  assert.ok(ms.every((m) => m.at >= T(0) && m.text));
});

test("un líder que se pierde por un pase de liderazgo no se marca en rojo", () => {
  const r = createRecorder();
  const lost = (transfer) => ({ kind: "event", lab_at: T(1), lab_seq: 1, data: { source: "derivado", derived: true, type: "leader_lost", data: { flight: "F", from: "n", transfer } } });
  r.push(lost(undefined));
  const r2 = createRecorder();
  r2.push(lost("rebalance"));
  const color = (rec) => marks(rec, buildView(rec)).find((m) => m.type === "leader_lost").color;
  assert.equal(color(r), "#d64545");
  assert.notEqual(color(r2), "#d64545");
});

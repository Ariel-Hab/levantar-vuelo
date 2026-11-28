import { test } from "node:test";
import assert from "node:assert/strict";
import { initialUi, reduce } from "../../priv/static/js/model/ui-state.js";

const run = (...actions) => actions.reduce(reduce, initialUi);

test("elegir un vuelo desde el diagrama deja solo su resumen; desde un panel, lo apila", () => {
  const s = run({ type: "open", panel: { kind: "node", key: "n1" } }, { type: "select", flight: "F" });
  assert.equal(s.selected, "F");
  assert.deepEqual(s.panels, [{ kind: "flight", id: "F" }]);

  const p = run({ type: "open", panel: { kind: "node", key: "n1" } }, { type: "select", flight: "F", push: true });
  assert.deepEqual(p.panels.map((x) => x.kind), ["node", "flight"]);
});

test("volver un paso: si el que se cierra es el resumen del vuelo, también lo deselecciona", () => {
  const s = run({ type: "select", flight: "F" }, { type: "push", panel: { kind: "detail", id: "F" } });
  const back1 = reduce(s, { type: "pop" });
  assert.deepEqual([back1.panels.length, back1.selected], [1, "F"]);
  const back2 = reduce(back1, { type: "pop" });
  assert.deepEqual([back2.panels.length, back2.selected], [0, null]);
  // Sin paneles, volver no hace nada raro
  assert.deepEqual(reduce(back2, { type: "pop" }), back2);
});

test("push del mismo panel que ya está arriba no lo repite", () => {
  const s = run({ type: "push", panel: { kind: "concept", id: "quorum" } }, { type: "push", panel: { kind: "concept", id: "quorum" } });
  assert.equal(s.panels.length, 1);
});

test("cerrar todo y deseleccionar", () => {
  const s = run({ type: "select", flight: "F" }, { type: "push", panel: { kind: "detail", id: "F" } });
  assert.deepEqual(reduce(s, { type: "closeAll" }).panels, []);
  assert.equal(reduce(s, { type: "closeAll" }).selected, null);
  const d = reduce(s, { type: "deselect" });
  assert.deepEqual([d.selected, d.panels.map((p) => p.kind)], [null, []]);
});

test("pausa, mover el instante y volver a en vivo", () => {
  const s = run({ type: "pause", t: 5000 }, { type: "seek", t: 4000 });
  assert.equal(s.paused, 4000);
  assert.equal(reduce(s, { type: "live" }).paused, null);
  assert.equal(reduce(initialUi, { type: "seek", t: 1 }).paused, 1, "mover el instante pausa");
});

test("ver máquinas se prende y se apaga", () => {
  assert.equal(run({ type: "toggleMachines" }).showMachines, true);
  assert.equal(run({ type: "toggleMachines" }, { type: "toggleMachines" }).showMachines, false);
});

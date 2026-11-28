import { test } from "node:test";
import assert from "node:assert/strict";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { buildView } from "../../priv/static/js/model/view.js";
import { flowsFor } from "../../priv/static/js/model/flows.js";
import { cluster, event, erl, resetSeq } from "./builders.js";

test("por dónde entran los pedidos, el reenvío al líder y las copias", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000 }));
  for (let i = 0; i < 4; i++) {
    const entry = i % 2 ? erl("2.2") : erl("1.2");
    r.push(event("http", { status: 201, flight: "LAB-12345-1" }, { lab_at: 1100 + i * 10, node: entry }));
    r.push(event("command", { flight: "LAB-12345-1", member: entry, leader: erl("1.2"), result: "ok" }, { lab_at: 1101 + i * 10, node: entry }));
  }
  // un segundo después, las copias avanzaron
  const next = cluster({ lab_at: 2000 });
  for (const n of next.data.cluster.nodes) for (const f of n.flights) if (n.node === erl("2.2")) f.last_index += 3;
  r.push(next);

  const v = buildView(r, 2000);
  const flows = flowsFor(r, v, "LAB-12345-1", 2000);
  assert.deepEqual(flows.entries.map((e) => [e.node, e.rate]).sort(), [[erl("1.2"), 2], [erl("2.2"), 2]]);
  assert.deepEqual(flows.forwards.map((f) => [f.from, f.to, f.rate]), [[erl("2.2"), erl("1.2"), 2]], "el que entró por el líder no viaja");
  const copy = Object.fromEntries(flows.copies.map((c) => [c.node, c.rate]));
  assert.equal(copy[erl("2.2")], 3);
  assert.equal(copy[erl("3.2")], 0);
  assert.ok(erl("4.2", "contingencia") in copy, "la copia de contingencia también");
});

test("un vuelo sin líder no copia; uno que no existe no tiene flujos", () => {
  resetSeq();
  const r = createRecorder();
  r.push(cluster({ lab_at: 1000, leaders: { F: null } }));
  const v = buildView(r, 1000);
  assert.deepEqual(flowsFor(r, v, "F", 1000).copies, []);
  assert.deepEqual(flowsFor(r, v, "X", 1000), { entries: [], forwards: [], copies: [] });
});

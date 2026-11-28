import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSSE, toFrame, nextDelay } from "../../priv/static/js/data/stream.js";
import { schedule } from "../../priv/static/js/data/replay.js";

test("parseSSE arma los eventos completos y deja el resto", () => {
  const { events, rest } = parseSSE(': laboratorio\n\nevent: state\ndata: {"lab_at":1}\n\nevent: chaos\ndata: {"a"');
  assert.deepEqual(events, [{ event: "state", data: '{"lab_at":1}' }]);
  assert.equal(rest, 'event: chaos\ndata: {"a"');
  const more = parseSSE(rest + ':1}\r\n\r\n: ping\n\n');
  assert.deepEqual(more.events, [{ event: "chaos", data: '{"a":1}' }]);
  assert.equal(more.rest, "");
});

test("toFrame: state o event, con lab_at y lab_seq", () => {
  assert.deepEqual(toFrame("state", { lab_at: 5, lab_seq: 2, x: 1 }), { kind: "state", lab_at: 5, lab_seq: 2, data: { lab_at: 5, lab_seq: 2, x: 1 } });
  assert.equal(toFrame("node_down", { lab_at: 6, lab_seq: 3 }).kind, "event");
});

test("reintentos: 1 s, 2 s, 4 s y después siempre 5 s", () => {
  assert.deepEqual([0, 1, 2, 3, 9].map(nextDelay), [1000, 2000, 4000, 5000, 5000]);
});

test("replay: cada frame a su distancia del primero, más rápido con speed", () => {
  const frames = [{ lab_at: 1000 }, { lab_at: 1500 }, { lab_at: 3000 }];
  assert.deepEqual(schedule(frames).map((s) => s.delay), [0, 500, 2000]);
  assert.deepEqual(schedule(frames, 4).map((s) => s.delay), [0, 125, 500]);
  assert.deepEqual(schedule([]), []);
});

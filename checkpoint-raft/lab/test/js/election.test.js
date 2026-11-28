import { test } from "node:test";
import assert from "node:assert/strict";
import { timers, phaseAt, DETECT_MS, CAMPAIGN_MS } from "../../priv/static/js/model/election.js";

const voters = [{ node: "levantar@a" }, { node: "levantar@b" }];

test("los temporizadores van de 1 a 2 s y el ganador real tiene el más corto", () => {
  const e = { at: 123, from: "levantar@c", winner: "levantar@b", term: 4 };
  const tm = timers(voters, e);
  for (const v of Object.values(tm)) assert.ok(v >= 1000 && v <= 2000);
  assert.ok(tm["levantar@b"] < tm["levantar@a"]);
  // Estables: la misma elección da los mismos tiempos
  assert.deepEqual(timers(voters, e), tm);
});

test("las fases: detecta, espera, candidata, líder; la otra escucha al nuevo; contingencia no vota", () => {
  const e = { at: 0, from: "levantar@c", winner: "levantar@b", term: 4 };
  const tm = timers(voters, e);
  const el = { ...e, winnerTimer: tm["levantar@b"] };
  const b = { node: "levantar@b" };
  const a = { node: "levantar@a" };
  assert.equal(phaseAt(b, 500, tm[b.node], el, true).phase, "detecta");
  assert.equal(phaseAt(b, DETECT_MS + 10, tm[b.node], el, true).phase, "espera");
  const end = DETECT_MS + tm[b.node];
  assert.equal(phaseAt(b, end + 10, tm[b.node], el, true).phase, "candidata");
  assert.match(phaseAt(b, end + CAMPAIGN_MS + 10, tm[b.node], el, true).text, /término 4/);
  assert.equal(phaseAt(a, end + CAMPAIGN_MS + 10, tm[a.node], el, true).phase, "siguio");
  assert.equal(phaseAt({ node: "contingencia@d" }, 1500, 0, el, false).phase, "no-vota");
});

test("sin ganador todavía, la primera que llega a cero se postula", () => {
  const e = { at: 0, from: "levantar@c", winner: null, term: null };
  const tm = timers(voters, e);
  const el = { ...e, winnerTimer: null };
  const first = Object.entries(tm).sort((x, y) => x[1] - y[1])[0];
  assert.equal(phaseAt({ node: first[0] }, DETECT_MS + first[1] + 5, first[1], el, true).phase, "candidata");
});

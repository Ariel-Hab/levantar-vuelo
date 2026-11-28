import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeShort, podShort, flightShort, machineShort } from "../../priv/static/js/model/names.js";

test("nodo: los dos últimos octetos de la IP, o el host", () => {
  assert.equal(nodeShort("levantar@10.244.1.2"), "1.2");
  assert.equal(nodeShort("contingencia@10.244.4.2"), "4.2");
  assert.equal(nodeShort("levantar@nodo1"), "nodo1");
  assert.equal(nodeShort(null), "?");
});

test("pod: el final del nombre", () => {
  assert.equal(podShort("levantar-vuelo-7c9f-x7k2"), "…x7k2");
  assert.equal(podShort("checkpoint-raft-app-1"), "…app-1");
});

test("vuelo: #n en la corrida actual, corrida-n en otra, o hasta 5 letras", () => {
  assert.equal(flightShort("LAB-12345-1", "LAB-12345"), "#1");
  assert.equal(flightShort("LAB-99345-2", "LAB-12345"), "345-2");
  assert.equal(flightShort("LAB-99345-2"), "345-2");
  assert.equal(flightShort("AR1"), "AR1");
  assert.equal(flightShort("VUELOLARGO"), "VUELO");
});

test("máquina: worker N", () => {
  assert.equal(machineShort("levantar-vuelo-raft-worker"), "worker 1");
  assert.equal(machineShort("levantar-vuelo-raft-worker2"), "worker 2");
  assert.equal(machineShort("otra"), "otra");
  assert.equal(machineShort(null), null);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { buildView } from "../../priv/static/js/model/view.js";
import { layout } from "../../priv/static/js/model/layout.js";
import { state, node, member, pod, loadStats, resetSeq, cluster } from "./builders.js";

const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (a, r) => a.x >= r.x - 0.01 && a.y >= r.y - 0.01 && a.x + a.w <= r.x + r.w + 0.01 && a.y + a.h <= r.y + r.h + 0.01;

/** n nodos principales y contingencia; `flights` vuelos repartidos en ronda entre los principales. */
function viewWith(n, flights = 0, { load = false, perNode = null } = {}) {
  resetSeq();
  const shorts = Array.from({ length: n }, (_, i) => `${i + 1}.2`);
  const ids = Array.from({ length: flights }, (_, i) => `LAB-12345-${i + 1}`);
  const leaderOf = (i) => (perNode ? shorts[0] : shorts[i % n]);
  const nodes = shorts.map((s) => node({ short: s, flights: ids.map((id, i) => member({ id, raft_state: leaderOf(i) === s ? "leader" : "follower" })) }));
  nodes.push(node({ short: "9.2", site: "contingencia" }));
  const pods = shorts.map((s) => pod({ short: s, machine: `levantar-vuelo-raft-worker${s[0]}` }))
    .concat(pod({ short: "9.2", site: "contingencia", machine: "levantar-vuelo-raft-worker9" }));
  const machines = [...shorts, "9.2"].map((s) => ({ name: `levantar-vuelo-raft-worker${s[0]}`, site: s === "9.2" ? "contingencia" : "principal", control_plane: false, ready: true, running: true, schedulable: true }));
  const rec = createRecorder();
  rec.push(state({ lab_at: 1000, nodes, pods, machines }));
  if (load) rec.push(loadStats(Object.fromEntries(ids.map((id, i) => [id, { rps: i + 1, ok: i + 1 }])), 1500));
  return buildView(rec);
}

test("de 1 a 6 nodos: las tarjetas no se pisan y quedan dentro de su región", () => {
  for (let n = 1; n <= 6; n++) {
    const v = viewWith(n, 6);
    const l = layout(v);
    const main = v.cards.filter((c) => c.site === "principal").map((c) => l.cards[c.key]);
    assert.equal(main.length, n);
    for (const r of main) assert.ok(inside(r, l.regions.principal), `n=${n}: tarjeta fuera de la región`);
    for (let i = 0; i < main.length; i++) for (let j = i + 1; j < main.length; j++) assert.ok(!overlap(main[i], main[j]), `n=${n}: se pisan`);
    const cont = l.cards[v.cards.find((c) => c.site === "contingencia").key];
    assert.ok(cont.x >= l.regions.principal.x + l.regions.principal.w, "contingencia a la derecha");
    assert.ok(inside(cont, l.regions.contingencia));
  }
});

test("hasta 6 fichas normales por nodo; con 7, compactas; si no entran, +N", () => {
  const six = layout(viewWith(1, 6, { perNode: true }));
  assert.equal(Object.values(six.chips).filter((c) => !c.compact).length, 6);

  const seven = layout(viewWith(1, 7, { perNode: true }));
  assert.ok(Object.values(seven.chips).every((c) => c.compact));
  assert.equal(Object.keys(seven.chips).length, 7);

  const many = layout(viewWith(1, 60, { perNode: true }));
  const [over] = Object.values(many.overflow);
  assert.ok(over && over.n > 0);
  assert.equal(Object.keys(many.chips).length + over.n, 60);
});

test("30 vuelos en 3 nodos: ninguna ficha se pisa y todas quedan dentro de su tarjeta", () => {
  const v = viewWith(3, 30);
  const l = layout(v);
  const chips = Object.values(l.chips);
  for (const c of chips) assert.ok(inside(c, l.cards[c.card]), "ficha fuera de su tarjeta");
  for (let i = 0; i < chips.length; i++) for (let j = i + 1; j < chips.length; j++) assert.ok(!overlap(chips[i], chips[j]));
});

test("líneas: una por vuelo con ficha normal, de 1 a 8 px; las compactas se juntan por tarjeta", () => {
  const l = layout(viewWith(3, 6, { load: true }));
  assert.equal(l.lines.length, 6);
  const widths = l.lines.map((x) => x.width);
  assert.equal(Math.max(...widths), 8);
  assert.ok(Math.min(...widths) >= 1);
  // Cada línea termina en su puerto: sobre el borde de arriba de la tarjeta, justo encima de su ficha
  for (const line of l.lines) {
    const chip = l.chips[line.flight];
    const card = l.cards[chip.card];
    assert.equal(line.to.x, chip.x + 24);
    assert.ok(line.to.y < card.y, "la línea no entra a la tarjeta");
    assert.ok(line.port.y + line.port.h > card.y, "el puerto se apoya en el borde");
    assert.equal(line.label, "#" + line.flight.split("-").pop());
  }

  const grouped = layout(viewWith(1, 9, { load: true, perNode: true }));
  assert.equal(grouped.lines.length, 1);
  assert.equal(grouped.lines[0].rps, 45);

  assert.deepEqual(layout(viewWith(3, 0)).lines, []);
  assert.deepEqual(layout(viewWith(3, 6)).lines, [], "sin carga, sin líneas");
});

test("las tarjetas principales van en una fila: ninguna línea pasa por detrás de otra tarjeta", () => {
  for (let n = 1; n <= 6; n++) {
    const v = viewWith(n, 2 * n, { load: true });
    const l = layout(v);
    const main = v.cards.filter((c) => c.site === "principal").map((c) => l.cards[c.key]);
    assert.equal(new Set(main.map((r) => r.y)).size, 1, `n=${n}: una sola fila`);
    const top = Math.min(...main.map((r) => r.y));
    for (const line of l.lines) assert.ok(line.to.y < top, `n=${n}: la línea termina antes de las tarjetas`);
    assert.ok(l.regions.contingencia.x + l.regions.contingencia.w <= l.width, `n=${n}: contingencia entra en el ancho`);
  }
  assert.equal(layout(viewWith(3, 3)).width, 1000, "con hasta 3 nodos el ancho no cambia");
});

test("los vuelos con carga van primero en su tarjeta; los puertos no se pisan", () => {
  // 1 nodo con 6 vuelos: solo el 5 y el 6 reciben pedidos
  resetSeq();
  const ids = Array.from({ length: 6 }, (_, i) => `LAB-12345-${i + 1}`);
  const rec = createRecorder();
  rec.push(state({
    lab_at: 1000,
    nodes: [node({ short: "1.2", flights: ids.map((id) => member({ id, raft_state: "leader" })) })],
    pods: [pod({ short: "1.2", machine: "levantar-vuelo-raft-worker" })],
    load: { status: "running", run: "LAB-99999", flights: ["LAB-12345-5", "LAB-12345-6"] },
  }));
  rec.push(loadStats({ "LAB-12345-5": { rps: 4, ok: 4 }, "LAB-12345-6": { rps: 2, ok: 2 } }, 1500, "LAB-99999"));
  const v = buildView(rec);
  const l = layout(v);
  const card = v.cards.find((c) => c.short === "1.2");
  assert.deepEqual(card.leads.slice(0, 2), ["LAB-12345-5", "LAB-12345-6"]);
  assert.equal(v.flights["LAB-12345-1"].otherLoad, true, "de otra carga: no recibe pedidos");
  assert.equal(v.flights["LAB-12345-5"].otherLoad, false);
  const ports = l.lines.map((x) => x.port);
  assert.equal(ports.length, 2);
  assert.ok(ports[0].x + ports[0].w <= ports[1].x || ports[1].x + ports[1].w <= ports[0].x, "los puertos no se pisan");
});

test("ver máquinas: cada máquina envuelve las tarjetas de sus pods", () => {
  const v = viewWith(3, 3);
  const l = layout(v, { showMachines: true });
  for (const m of v.machines) {
    for (const k of m.cards) assert.ok(inside(l.cards[k], l.machines[m.name]));
  }
  assert.deepEqual(layout(v).machines, {});
});

test("con un vuelo elegido, sus copias tienen ranura en las otras tarjetas", () => {
  resetSeq();
  const rec = createRecorder();
  rec.push(cluster({ lab_at: 1000 }));
  const v = buildView(rec);
  const l = layout(v, { selected: "LAB-12345-1" });
  const home = v.flights["LAB-12345-1"].home;
  const others = v.cards.filter((c) => c.key !== home).map((c) => c.key);
  assert.deepEqual(Object.keys(l.copies).sort(), others.sort());
  for (const k of others) assert.ok(inside(l.copies[k], l.cards[k]));
});

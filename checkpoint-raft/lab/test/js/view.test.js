import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { buildView } from "../../priv/static/js/model/view.js";
import { readFileSync } from "node:fs";
import { cluster, pod, chaos, event, loadStats, erl, resetSeq, state, node, member, cap } from "./builders.js";
import { autoscalerView, scalingView, netOf } from "../../priv/static/js/model/view.js";

/** Un recorder con los frames dados (en orden). */
function rec(...frames) {
  resetSeq();
  const r = createRecorder();
  for (const f of frames.flat()) r.push(typeof f === "function" ? f() : f);
  return r;
}
const card = (v, short) => v.cards.find((c) => c.short === short);

describe("tarjetas: el ciclo de vida del pod", () => {
  test("todo funcionando: tres principales y contingencia, cada una con sus vuelos", () => {
    const v = buildView(rec(cluster({ lab_at: 1000 })));
    assert.deepEqual(v.cards.map((c) => [c.short, c.site, c.state]), [
      ["1.2", "principal", "funcionando"], ["2.2", "principal", "funcionando"], ["3.2", "principal", "funcionando"],
      ["4.2", "contingencia", "funcionando"],
    ]);
    assert.deepEqual(card(v, "1.2").leads, ["LAB-12345-1"]);
    assert.deepEqual(card(v, "4.2").leads, []);
    assert.equal(card(v, "1.2").copies, 3);
    assert.equal(card(v, "1.2").machineShort, "worker 1");
  });

  test("arrancando: esperando máquina, creando el contenedor, uniéndose al cluster", () => {
    const sinMaquina = pod({ name: "levantar-vuelo-a", machine: null, ready: false, phase: "Pending" });
    const creando = pod({ name: "levantar-vuelo-b", machine: "levantar-vuelo-raft-worker2", ready: false, waiting: "ContainerCreating", phase: "Pending" });
    const conIp = pod({ name: "levantar-vuelo-c", short: "5.9", ready: false });
    const v = buildView(rec(cluster({ lab_at: 1000, extraPods: [sinMaquina, creando, conIp] })));
    const by = (name) => v.cards.find((c) => c.pod === name);
    assert.deepEqual([by("levantar-vuelo-a").state, by("levantar-vuelo-a").step], ["arrancando", "esperando máquina"]);
    assert.equal(by("levantar-vuelo-a").short, "…a");
    assert.equal(by("levantar-vuelo-b").step, "creando el contenedor en worker 2");
    assert.equal(by("levantar-vuelo-c").step, "uniéndose al cluster");
  });

  test("arrancando: el nodo responde pero todavía no está listo", () => {
    const v = buildView(rec(cluster({ lab_at: 1000, nodeReady: { "3.2": false } })));
    assert.deepEqual([card(v, "3.2").state, card(v, "3.2").step], ["arrancando", "uniéndose al cluster"]);
  });

  test("reiniciando: subieron los reinicios del pod (mismo pod, misma IP)", () => {
    const v = buildView(rec(
      cluster({ lab_at: 1000 }),
      cluster({ lab_at: 2000, down: ["2.2"], podOverrides: { "2.2": { restarts: 1, ready: false } } }),
    ));
    assert.deepEqual([card(v, "2.2").state, card(v, "2.2").step], ["arrancando", "reiniciando: vuelve con su log"]);
  });

  test("no contesta: respondía, sigue en el snapshot, pero no respondió a tiempo", () => {
    const v = buildView(rec(cluster({ lab_at: 1000 }), cluster({ lab_at: 2000, unreachable: ["2.2"] })));
    assert.equal(card(v, "2.2").state, "no-contesta");
  });

  test("un nodo que nunca respondió y no contesta todavía se está uniendo", () => {
    const v = buildView(rec(cluster({ lab_at: 1000, unreachable: ["2.2"] })));
    assert.deepEqual([card(v, "2.2").state, card(v, "2.2").step], ["arrancando", "uniéndose al cluster"]);
  });

  test("matado de golpe: aunque Kubernetes lo esté borrando, es una caída (rojo), no un apagado", () => {
    const r = rec(
      cluster({ lab_at: 1000 }),
      chaos("kill_leader", { flight: "LAB-12345-2" }, 1500),
      event("chaos", { action: "kill_leader", params: { flight: "LAB-12345-2" }, status: "ok", message: "líder x (levantar-vuelo-2.2): ok" },
            { lab_at: 1800, source: "lab" }),
      cluster({ lab_at: 2000, podOverrides: { "2.2": { terminating: true } } }),
      cluster({ lab_at: 3000, down: ["2.2"], dropPods: ["2.2"] }),
    );
    assert.equal(card(buildView(r, 2000), "2.2").state, "caido");
    assert.equal(card(buildView(r, 3000), "2.2").state, "caido", "y cuando se va, queda rojo");
  });

  test("apagándose, con el motivo que deduce de la última acción del lab", () => {
    const terminating = { podOverrides: { "2.2": { terminating: true } } };
    const drain = buildView(rec(
      cluster({ lab_at: 1000 }),
      chaos("drain_machine", { machine: "levantar-vuelo-raft-worker2" }, 1500),
      cluster({ lab_at: 2000, ...terminating }),
    ));
    const c = card(drain, "2.2");
    assert.deepEqual([c.state, c.reason, c.deduced, c.since], ["apagandose", "vaciaste worker 2", true, 2000]);

    const scale = buildView(rec(chaos("scale", { replicas: 1 }, 500), cluster({ lab_at: 1000, ...terminating })));
    assert.equal(card(scale, "2.2").reason, "bajaste a 1 réplica");

    const sinMotivo = buildView(rec(cluster({ lab_at: 1000, ...terminating })));
    assert.equal(card(sinMotivo, "2.2").reason, "Kubernetes lo está sacando");
  });

  test("se apagó: pasó por apagándose y se fue; queda 10 s y desaparece", () => {
    const r = rec(
      cluster({ lab_at: 1000 }),
      cluster({ lab_at: 2000, podOverrides: { "2.2": { terminating: true } } }),
      cluster({ lab_at: 3000, down: ["2.2"], dropPods: ["2.2"], leaders: { "LAB-12345-1": "1.2", "LAB-12345-2": "3.2", "LAB-12345-3": "3.2" } }),
      cluster({ lab_at: 14_000, down: ["2.2"], dropPods: ["2.2"], leaders: { "LAB-12345-1": "1.2", "LAB-12345-2": "3.2", "LAB-12345-3": "3.2" } }),
    );
    const v = buildView(r, 3000);
    assert.deepEqual([card(v, "2.2").state, card(v, "2.2").ghost, card(v, "2.2").since], ["se-apago", true, 3000]);
    assert.equal(card(buildView(r, 14_000), "2.2"), undefined);
  });

  test("caído: se fue sin apagarse (matado de golpe), con la última vez que respondió", () => {
    const r = rec(
      cluster({ lab_at: 1000 }),
      cluster({ lab_at: 2000, down: ["2.2"], dropPods: ["2.2"] }),
    );
    const c = card(buildView(r, 2000), "2.2");
    assert.deepEqual([c.state, c.ghost, c.since], ["caido", true, 1000]);
  });

  test("caído: la máquina se apagó; el pod sigue en la topología pero su nodo ya no responde", () => {
    const r = rec(cluster({ lab_at: 1000 }), cluster({ lab_at: 2000, down: ["2.2"] }));
    const c = card(buildView(r), "2.2");
    assert.deepEqual([c.state, c.ghost, c.since], ["caido", false, 1000]);
  });

  test("sin datos: el lab no pudo leer el cluster; los pods no se dan por arrancando", () => {
    const v = buildView(rec(cluster({ lab_at: 1000, cluster: false })));
    assert.deepEqual(v.cards.map((c) => c.state), ["sin-datos", "sin-datos", "sin-datos", "sin-datos"]);
  });

  test("sin topología (compose sin máquinas) funciona igual", () => {
    const v = buildView(rec(state({ lab_at: 1000, infra: "compose", nodes: [node({ short: "1.2" })], main: null })));
    assert.deepEqual(v.cards.map((c) => c.state), ["funcionando"]);
    assert.deepEqual(v.machines, []);
  });
});

describe("vuelos", () => {
  test("vendiendo, agotado y cerrado, en el nodo que lo lidera", () => {
    const v = buildView(rec(cluster({
      lab_at: 1000,
      sales: { "LAB-12345-2": { sold: 100, capacity: 100, status: "sold_out" }, "LAB-12345-3": { sold: 5, capacity: 100, status: "expired" } },
    })));
    const f = v.flights;
    assert.deepEqual([f["LAB-12345-1"].state, f["LAB-12345-2"].state, f["LAB-12345-3"].state], ["vendiendo", "agotado", "cerrado"]);
    assert.equal(f["LAB-12345-1"].home, card(v, "1.2").key);
    assert.equal(f["LAB-12345-1"].leader, erl("1.2"));
    assert.deepEqual(f["LAB-12345-1"].sales, { sold: 40, capacity: 100, status: "open" });
    assert.deepEqual([f["LAB-12345-1"].voters, f["LAB-12345-1"].votersAlive, f["LAB-12345-1"].majority], [3, 3, 2]);
  });

  test("buscando líder: sin líder pero con mayoría; la ficha queda en el último líder", () => {
    const r = rec(
      cluster({ lab_at: 1000 }),
      cluster({ lab_at: 2000, down: ["2.2"], leaders: { "LAB-12345-1": "1.2", "LAB-12345-2": null, "LAB-12345-3": "3.2" } }),
    );
    const v = buildView(r);
    const f = v.flights["LAB-12345-2"];
    assert.equal(f.state, "buscando-lider");
    assert.equal(f.home, card(v, "2.2").key, "sigue en la tarjeta del nodo caído");
    assert.equal(f.votersAlive, 2);
    assert.deepEqual(f.sales, { sold: 40, capacity: 100, status: "open" });
    assert.equal(f.salesStale, true);
    assert.equal(v.problems.seekingLeader, 1);
    assert.equal(f.members.find((m) => m.node === erl("2.2")).role, "perdida");
  });

  test("no puede vender: los votantes vivos no son mayoría", () => {
    const r = rec(
      cluster({ lab_at: 1000 }),
      cluster({ lab_at: 2000, down: ["2.2", "3.2"], leaders: { "LAB-12345-1": null, "LAB-12345-2": null, "LAB-12345-3": null } }),
    );
    const v = buildView(r);
    assert.equal(v.flights["LAB-12345-1"].state, "no-puede-vender");
    assert.equal(v.problems.cannotSell, 3);
  });

  test("se mudó: el líder cambió de nodo hace menos de 5 s", () => {
    const moved = { "LAB-12345-1": "1.2", "LAB-12345-2": "3.2", "LAB-12345-3": "3.2" };
    const r = rec(cluster({ lab_at: 1000 }), cluster({ lab_at: 2000, term: 2, leaders: moved }), cluster({ lab_at: 8000, term: 2, leaders: moved }));
    const v = buildView(r, 2000);
    const f = v.flights["LAB-12345-2"];
    assert.deepEqual([f.home, f.movedFrom, f.movedAt, f.term], [card(v, "3.2").key, card(v, "2.2").key, 2000, 2]);
    assert.equal(buildView(r, 8000).flights["LAB-12345-2"].movedFrom, null);
  });

  test("los roles de cada copia y el atraso de contingencia", () => {
    const v = buildView(rec(cluster({ lab_at: 1000, drLag: 3 })));
    const f = v.flights["LAB-12345-1"];
    assert.deepEqual(f.members.map((m) => [nodeOf(m), m.role]), [["1.2", "lider"], ["2.2", "copia"], ["3.2", "copia"], ["4.2", "respaldo"]]);
    assert.equal(f.drLag, 3);
  });

  test("candidato, pre-voto y poniéndose al día", () => {
    const members = [{ node: erl("1.2"), membership: "voter" }, { node: erl("2.2"), membership: "voter" },
                     { node: erl("3.2"), membership: "promotable" }];
    const r = rec(
      state({ lab_at: 1000, nodes: [
        node({ short: "1.2", flights: [member({ id: "F", raft_state: "leader", members })] }),
        node({ short: "2.2", flights: [member({ id: "F" })] }),
        node({ short: "3.2", flights: [member({ id: "F", membership: "promotable" })] }),
      ] }),
      state({ lab_at: 2000, nodes: [
        node({ short: "1.2", flights: [member({ id: "F", raft_state: "candidate" })] }),
        node({ short: "2.2", flights: [member({ id: "F", raft_state: "pre_vote" })] }),
        node({ short: "3.2", flights: [member({ id: "F", membership: "promotable" })] }),
      ] }),
    );
    const f = buildView(r).flights.F;
    assert.deepEqual(f.members.map((m) => m.role), ["candidato", "pre-voto", "poniendose-al-dia"]);
    assert.equal(f.state, "buscando-lider");
  });

  test("dos líderes a la vez (split brain) se marca", () => {
    const r = rec(state({ lab_at: 1000, nodes: [
      node({ short: "1.2", flights: [member({ id: "F", raft_state: "leader", term: 3 })] }),
      node({ short: "4.2", site: "contingencia", flights: [member({ id: "F", raft_state: "leader", term: 4 })] }),
    ] }));
    const v = buildView(r);
    assert.equal(v.flights.F.splitBrain, true);
    assert.equal(v.flights.F.leader, erl("4.2", "contingencia"), "el de término mayor");
    assert.equal(v.problems.splitBrain, 1);
  });

  test("nombre corto con la corrida de carga actual", () => {
    const v = buildView(rec(cluster({ lab_at: 1000 }), loadStats({ "LAB-12345-1": { rps: 9, ok: 9 } }, 1500, "LAB-12345"),
                            cluster({ lab_at: 2000 })));
    assert.equal(v.flights["LAB-12345-1"].short, "#1");
  });
});

const nodeOf = (m) => m.node.split("@")[1].split(".").slice(2).join(".");

describe("regiones, usuarios y máquinas", () => {
  const phrase = (...frames) => buildView(rec(...frames)).regions.principal.phrase;

  test("las frases de la región principal", () => {
    assert.equal(phrase(cluster({ lab_at: 1000 })), "Funcionando · atiende todos los pedidos");
    assert.equal(
      phrase(cluster({ lab_at: 1000 }), cluster({ lab_at: 2000, down: ["2.2"], main: { desired: 3, ready: 2 },
                                                    leaders: { "LAB-12345-1": "1.2", "LAB-12345-2": null, "LAB-12345-3": "3.2" } })),
      "Funcionando con 2 de 3 nodos · 1 vuelo buscando líder");
    assert.equal(
      phrase(cluster({ lab_at: 1000, main: { desired: 3, ready: 3 }, extraPods: [pod({ name: "levantar-vuelo-x", machine: null, ready: false })] })),
      "Funcionando · atiende todos los pedidos · Kubernetes está levantando 1 pod");
    assert.equal(
      phrase(cluster({ lab_at: 1000, main: { desired: 3, ready: 3 }, podOverrides: { "2.2": { terminating: true } } })),
      "Funcionando con 2 de 3 nodos · Kubernetes está apagando 1 pod");
    assert.equal(
      phrase(cluster({ lab_at: 1000 }), cluster({ lab_at: 2000, down: ["2.2", "3.2"], leaders: { "LAB-12345-1": null } })),
      "1 vuelo no puede vender");
    assert.equal(phrase(cluster({ lab_at: 1000, cluster: false })), "Sin respuesta");
  });

  test("apagada: no quedan pods principales y contingencia lidera", () => {
    const r = rec(state({ lab_at: 1000, pods: [pod({ short: "4.2", site: "contingencia" })], nodes: [
      node({ short: "4.2", site: "contingencia", flights: [member({ id: "F", raft_state: "leader", term: 9 })] }),
    ] }));
    const v = buildView(r);
    assert.equal(v.regions.principal.phrase, "Apagada · contingencia atiende");
    assert.equal(v.regions.contingencia.phrase, "Atiende sola · decide 1 vuelo");
    assert.equal(v.regions.contingencia.promoted, true);
  });

  test("contingencia en espera: al día, atrasada o sin enlace", () => {
    const cont = (opts) => buildView(rec(cluster({ lab_at: 1000, ...opts }))).regions.contingencia;
    assert.equal(cont({}).backup.text, "Respaldo de 3 vuelos · copia al día");
    assert.equal(cont({ drLag: 40 }).backup.text, "Respaldo de 3 vuelos · atrasada 40 ventas");
    assert.equal(cont({ dr_link: "cortado" }).backup.text, "Respaldo de 3 vuelos · sin enlace");
    assert.equal(cont({}).phrase, "En espera · no atiende");
  });

  test("usuarios: las líneas salen de la carga por vuelo del último segundo", () => {
    const v = buildView(rec(
      cluster({ lab_at: 1000 }),
      loadStats({ "LAB-12345-1": { rps: 9, ok: 7, rejected: 1, no_answer: 1 }, "LAB-12345-2": { rps: 5, ok: 4, unavailable: 1 } }, 1500),
    ));
    assert.deepEqual(v.users.lines, [
      { flight: "LAB-12345-1", rps: 9, ok: 8, error: 0, noAnswer: 1 },
      { flight: "LAB-12345-2", rps: 5, ok: 4, error: 1, noAnswer: 0 },
    ]);
    assert.deepEqual([v.users.rps, v.users.noAnswer], [14, 1]);
    assert.equal(v.flights["LAB-12345-1"].rps, 9);
    // Sin estadísticas de los últimos 3 s, no hay líneas
    assert.deepEqual(buildView(rec(cluster({ lab_at: 1000 }), loadStats({ X: { rps: 1 } }, 1500), cluster({ lab_at: 9000 }))).users.lines, []);
  });

  test("máquinas: prendida, cerrada y apagada, con sus pods", () => {
    const v = buildView(rec(cluster({ lab_at: 1000, machinesOver: {
      "levantar-vuelo-raft-worker2": { schedulable: false }, "levantar-vuelo-raft-worker3": { running: false } } })));
    assert.deepEqual(v.machines.map((m) => [m.short, m.state, m.cards.length]),
                     [["worker 1", "prendida", 1], ["worker 2", "cerrada", 1], ["worker 3", "apagada", 1], ["worker 4", "prendida", 1]]);
  });

  test("autoescalado: la CPU contra el objetivo y cuántos pods quiere el HPA", () => {
    const auto = (autoscale) => buildView(rec(cluster({ lab_at: 1000, autoscale }))).regions.principal.autoscale;
    const on = { on: true, min: 3, max: 6, current: 3, desired: 5, cpu: 72, target: 60 };
    assert.equal(auto(on).text, "Autoescalado: CPU 72 % (objetivo 60 %) · quiere 5 pods");
    assert.deepEqual([auto(on).on, auto(on).cpu, auto(on).desired], [true, 72, 5]);
    // Conforme: muestra los pods que hay y entre cuántos se mueve
    assert.equal(auto({ ...on, desired: 3, cpu: 20 }).text, "Autoescalado: CPU 20 % (objetivo 60 %) · 3 pods (de 3 a 6)");
    // Recién prendido: metrics-server todavía no midió y el HPA no decidió nada
    assert.equal(auto({ ...on, cpu: null, current: null, desired: null }).text, "Autoescalado: CPU sin medir todavía (objetivo 60 %)");
    assert.deepEqual(auto({ on: false }), { on: false, text: "Autoescalado: apagado" });
    // compose (o no se pudo leer): no hay línea
    assert.equal(auto(undefined), null);
    assert.equal(auto(null), null);
    // La frase de la región no cambia: el panel muestra la línea
    assert.equal(buildView(rec(cluster({ lab_at: 1000, autoscale: on }))).regions.principal.phrase, "Funcionando · atiende todos los pedidos");
  });

  test("capacidad simulada: la utilización de cada tarjeta y el promedio de la región", () => {
    const v = buildView(rec(cluster({ lab_at: 1000, capacity: { "1.2": cap(85), "2.2": cap(40), "3.2": cap(30) } })));
    assert.deepEqual([card(v, "1.2").capacity.util, card(v, "1.2").capacity.level], [85, "warn"]);
    assert.deepEqual([card(v, "2.2").capacity.level, card(v, "2.2").capacity.saturated], ["ok", false]);
    // Contingencia no la informa en este armado: sin barrita
    assert.equal(card(v, "4.2").capacity, null);
    assert.equal(v.regions.principal.capacity.text, "Capacidad simulada: 40 pedidos/s por nodo · utilización promedio 52 %");
    assert.equal(v.regions.principal.phrase, "Funcionando · atiende todos los pedidos");
  });

  test("un nodo que rechaza pedidos está saturado: rojo, y la región lo dice", () => {
    const v = buildView(rec(cluster({ lab_at: 1000, capacity: { "1.2": cap(100, { rejected: 37 }), "2.2": cap(20), "3.2": cap(20) } })));
    assert.deepEqual([card(v, "1.2").capacity.level, card(v, "1.2").capacity.saturated], ["bad", true]);
    assert.equal(v.regions.principal.phrase, "Funcionando · el nodo 1.2 está saturado: rechaza pedidos");
    assert.equal(v.regions.principal.tone, "warn");
  });

  test("capacidad apagada, distinta entre nodos, o de antes de que existiera", () => {
    const off = buildView(rec(cluster({ lab_at: 1000, capacity: { "1.2": cap(0, { per_s: 0 }), "2.2": cap(0, { per_s: 0 }), "3.2": cap(0, { per_s: 0 }) } })));
    assert.equal(card(off, "1.2").capacity, null);
    assert.deepEqual(off.regions.principal.capacity, { perS: 0, avg: null, mixed: false, text: "Capacidad simulada: apagada (sin límite)" });
    // Un pod nuevo que todavía no copió la de sus vecinos
    const mixed = buildView(rec(cluster({ lab_at: 1000, capacity: { "1.2": cap(50), "2.2": cap(50), "3.2": cap(0, { per_s: 0 }) } })));
    assert.equal(mixed.regions.principal.capacity.text, "Capacidad simulada: 40 pedidos/s por nodo · utilización promedio 50 % (no todos los nodos tienen la misma)");
    // Grabaciones viejas: ni barrita ni línea
    const old = buildView(rec(cluster({ lab_at: 1000 })));
    assert.equal(card(old, "1.2").capacity, null);
    assert.equal(old.regions.principal.capacity, null);
    assert.equal(old.regions.principal.autoscaler, null);
  });

  test("autoescalador del lab: la cuenta en una línea", () => {
    const on = { on: true, target: 60, min: 3, max: 5, every_s: 15 };
    const last = { avg: 85, pods: 3, missing: 0, current: 3, desired: 5, target: 60 };
    assert.equal(autoscalerView({ ...on, last: { ...last, decision: "sube", to: 4 } }).text,
                 "Autoescalador: 85 % con 3 pods (objetivo 60 %) → quiere 5; sube a 4 (de a 1 pod cada 30 s)");
    assert.equal(autoscalerView({ ...on, last: { ...last, avg: 63, pods: 4, missing: 1, current: 4, desired: 4, decision: "queda", why: "dentro de la tolerancia (±10 % del objetivo)" } }).text,
                 "Autoescalador: 63 % con 4 pods, 1 sin medir todavía (objetivo 60 %) → quiere 4; se queda en 4: dentro de la tolerancia (±10 % del objetivo)");
    assert.equal(autoscalerView({ ...on, last: { ...last, avg: 20, pods: 5, current: 5, desired: 3, decision: "baja", to: 4 } }).text,
                 "Autoescalador: 20 % con 5 pods (objetivo 60 %) → quiere 3; baja a 4 (de a 1 pod por minuto)");
    assert.match(autoscalerView({ ...on, last: { decision: "sin-datos", why: "la capacidad simulada está apagada (0): fijala con la falla capacity" } }).text,
                 /^Autoescalador: sin mediciones · la capacidad simulada está apagada/);
    assert.match(autoscalerView({ ...on, last: null }).text, /prendido \(objetivo 60 %, de 3 a 5 pods\)/);
    assert.deepEqual(autoscalerView({ on: false }), { on: false, text: "Autoescalador del lab: apagado" });
    assert.equal(autoscalerView(undefined), null);
    // En la vista, desde el estado del lab
    const v = buildView(rec(cluster({ lab_at: 1000, autoscaler: { ...on, last: { ...last, decision: "sube", to: 4 } } })));
    assert.deepEqual([v.regions.principal.autoscaler.on, v.regions.principal.autoscaler.desired], [true, 5]);
  });

  test("el autoescalador del lab baja un pod: se apaga ordenado, y lo dice", () => {
    const on = { on: true, target: 60, min: 3, max: 5, last: null };
    const r = rec(
      cluster({ lab_at: 1000, autoscaler: on }),
      cluster({ lab_at: 2000, autoscaler: on, podOverrides: { "2.2": { terminating: true } } }),
    );
    assert.deepEqual([card(buildView(r, 2000), "2.2").state, card(buildView(r, 2000), "2.2").reason], ["apagandose", "el autoescalador lo saca"]);
  });

  test("antes del primer estado, una vista vacía que dice que espera", () => {
    const v = buildView(createRecorder());
    assert.equal(v.cards.length, 0);
    assert.match(v.regions.principal.phrase, /Esperando/);
    assert.equal(v.regions.principal.autoscale, null);
  });
});

describe("la sesión demo (test/fixtures/sesiones/demo.json)", () => {
  const demo = JSON.parse(readFileSync(new URL("../fixtures/sesiones/demo.json", import.meta.url), "utf8"));
  const r = createRecorder();
  for (const f of demo.frames) r.push(f);
  const at = (s) => buildView(r, demo.recorded_at + s * 1000 + 990);

  test("a los 10 s todo funciona y cada nodo atiende sus vuelos", () => {
    const v = at(10);
    assert.ok(v.cards.every((c) => c.state === "funcionando"));
    assert.equal(v.regions.principal.phrase, "Funcionando · atiende todos los pedidos");
    assert.deepEqual(card(v, "2.2").leads.map((id) => v.flights[id].short), ["#2", "#5"]);
    assert.ok(v.users.rps > 0);
  });

  test("a los 21 s cayó 2.2: #2 busca líder en su tarjeta y #5 ya se mudó", () => {
    const v = at(21);
    assert.equal(card(v, "2.2").state, "caido");
    assert.equal(v.flights["LAB-12345-2"].state, "buscando-lider");
    assert.equal(v.flights["LAB-12345-2"].home, card(v, "2.2").key);
    assert.equal(v.flights["LAB-12345-5"].home, card(v, "3.2").key);
    assert.equal(v.regions.principal.phrase, "Funcionando con 2 de 3 nodos · 1 vuelo buscando líder");
    assert.ok(v.users.noAnswer > 0);
  });

  test("a los 26 s el pod de reemplazo se está creando; a los 33 ya funciona", () => {
    assert.match(at(26).cards.find((c) => c.pod === "levantar-vuelo-7f2k").step, /creando el contenedor en worker 2/);
    assert.equal(card(at(33), "2.7").state, "funcionando");
  });

  test("a los 52 s worker 3 se vacía: 3.2 se apaga con el motivo, y la máquina está cerrada", () => {
    const v = at(52);
    assert.deepEqual([card(v, "3.2").state, card(v, "3.2").reason], ["apagandose", "vaciaste worker 3"]);
    assert.equal(v.machines.find((m) => m.short === "worker 3").state, "cerrada");
    assert.match(v.regions.principal.phrase, /levantando 1 y apagando 1 pods/);
  });

  test("a los 57 s 3.2 se apagó (gris, no rojo) y sus vuelos ya se mudaron", () => {
    const v = at(57);
    assert.equal(card(v, "3.2").state, "se-apago");
    assert.equal(v.flights["LAB-12345-6"].home, card(v, "2.7").key);
  });

  test("a los 75 s el enlace está cortado y contingencia se atrasa", () => {
    const v = at(75);
    assert.equal(v.regions.contingencia.backup.copy, "sin-enlace");
    assert.ok(v.flights["LAB-12345-1"].drLag > 10);
  });
});

describe("rebalanceo y autoescalado", () => {
  test("a mitad de un pase de liderazgo, el vuelo no está buscando líder: se muda", () => {
    const r = rec(
      cluster({ lab_at: 1000 }),
      event("leader_transfer", { flight: "LAB-12345-1", from: erl("1.2"), to: erl("3.2"), reason: "rebalance" }, { lab_at: 1500, node: erl("1.2") }),
      cluster({ lab_at: 2000, leaders: { "LAB-12345-1": null, "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }),
    );
    const v = buildView(r, 2000);
    const f = v.flights["LAB-12345-1"];
    assert.equal(f.state, "vendiendo");
    assert.equal(v.problems.seekingLeader, 0);
    assert.deepEqual([f.home, f.movedFrom], [card(v, "3.2").key, card(v, "1.2").key]);
  });

  test("sin pase, el mismo hueco sí es buscar líder", () => {
    const r = rec(cluster({ lab_at: 1000 }), cluster({ lab_at: 2000, leaders: { "LAB-12345-1": null, "LAB-12345-2": "2.2", "LAB-12345-3": "3.2" } }));
    assert.equal(buildView(r, 2000).flights["LAB-12345-1"].state, "buscando-lider");
  });

  test("el autoescalado baja un pod: se apaga ordenado aunque el nodo se vaya antes que el pod", () => {
    const on = { on: true, min: 3, max: 6, current: 4, desired: 3, cpu: 10, target: 60 };
    const r = rec(
      cluster({ lab_at: 1000, autoscale: on }),
      cluster({ lab_at: 2000, autoscale: on, podOverrides: { "2.2": { terminating: true } } }),
      cluster({ lab_at: 3000, autoscale: on, down: ["2.2"], podOverrides: { "2.2": { terminating: true } } }),
      cluster({ lab_at: 4000, autoscale: on, down: ["2.2"], dropPods: ["2.2"] }),
    );
    assert.deepEqual([card(buildView(r, 2000), "2.2").state, card(buildView(r, 2000), "2.2").reason], ["apagandose", "el autoescalado lo saca"]);
    assert.equal(card(buildView(r, 3000), "2.2").state, "apagandose", "el nodo ya se fue, el pod todavía no");
    assert.equal(card(buildView(r, 4000), "2.2").state, "se-apago");
  });

  test("una máquina que se cayó: Kubernetes borra el pod con el nodo ya caído, sigue rojo", () => {
    const r = rec(
      cluster({ lab_at: 1000 }),
      cluster({ lab_at: 2000, down: ["2.2"] }),
      cluster({ lab_at: 3000, down: ["2.2"], podOverrides: { "2.2": { terminating: true } } }),
      cluster({ lab_at: 4000, down: ["2.2"], dropPods: ["2.2"] }),
    );
    assert.equal(card(buildView(r, 3000), "2.2").state, "caido");
    assert.equal(card(buildView(r, 4000), "2.2").state, "caido");
  });
});

describe("el pestillo de /ready y los vuelos borrados", () => {
  test("un pod que contesta pero espera reparaciones sigue arrancando, con la cuenta", () => {
    const readiness = { "3.2": { open: false, reason: "repairs", pending: 7, waiting_ms: 4000 } };
    const v = buildView(rec(cluster({ lab_at: 1000, readiness })));
    assert.deepEqual([card(v, "3.2").state, card(v, "3.2").step], ["arrancando", "espera que se reparen 7 vuelos"]);
    assert.equal(card(v, "3.2").waitingRepairs, 7);
    assert.equal(card(v, "1.2").waitingRepairs, null);
    assert.match(v.regions.principal.phrase, /Kubernetes está levantando 1 pod/);
  });

  test("con el pestillo abierto, o sin él (grabaciones viejas, compose), funciona como siempre", () => {
    const v = buildView(rec(cluster({ lab_at: 1000, readiness: { "1.2": { open: true } } })));
    assert.equal(card(v, "1.2").state, "funcionando");
    assert.equal(card(v, "2.2").state, "funcionando");
    const otros = buildView(rec(cluster({ lab_at: 1000, readiness: { "2.2": { open: false, reason: "no_answer", nodes: [erl("1.2")], pending: 0 } } })));
    assert.equal(card(otros, "2.2").step, "espera que conteste el nodo 1.2");
  });

  test("un vuelo borrado desaparece sin pasar por \"buscando líder\", y el resto sigue igual", () => {
    const sin2 = { "LAB-12345-1": "1.2", "LAB-12345-3": "3.2" };
    const r = rec(
      cluster({ lab_at: 1000 }),
      // Mientras se borra: queda una copia sin líder en el estado
      cluster({ lab_at: 2000, leaders: { ...sin2, "LAB-12345-2": null } }),
      event("flight_deleted", { flight: "LAB-12345-2", mode: "orderly", members: [erl("2.2")] }, { lab_at: 2100, node: erl("1.2") }),
      cluster({ lab_at: 3000, leaders: sin2 }),
    );
    assert.deepEqual(buildView(r, 3000).flightIds, ["LAB-12345-1", "LAB-12345-3"]);
    assert.deepEqual(buildView(r, 2100).flightIds, ["LAB-12345-1", "LAB-12345-3"], "los restos de un vuelo que se está borrando no se dibujan");
    assert.equal(buildView(r, 2000).flights["LAB-12345-2"].state, "buscando-lider", "antes del evento no se sabe");
  });

  test("un vuelo que se vuelve a crear después de borrado se ve", () => {
    const r = rec(
      cluster({ lab_at: 1000 }),
      event("flight_deleted", { flight: "LAB-12345-2", mode: "forced" }, { lab_at: 1500, node: erl("1.2") }),
      event("flight_created", { flight: "LAB-12345-2" }, { lab_at: 1800, node: erl("1.2") }),
      cluster({ lab_at: 2000 }),
    );
    assert.ok(buildView(r, 2000).flights["LAB-12345-2"]);
  });
});

describe("indicador de escalado (scalingView)", () => {
  const card = (state, ghost = false) => ({ state, ghost });
  test("sin cambios no muestra nada", () => {
    assert.equal(scalingView([card("funcionando"), card("funcionando")], 2, null), null);
  });
  test("un pod arrancando: creando, con el objetivo", () => {
    const s = scalingView([card("funcionando"), card("arrancando")], 2, null);
    assert.equal(s.dir, "up");
    assert.equal(s.short, "▲ creando pod");
    assert.match(s.text, /creando 1 pod · objetivo 2 pods/);
  });
  test("un pod apagándose: bajando", () => {
    const s = scalingView([card("funcionando"), card("apagandose")], 1, null);
    assert.equal(s.dir, "down");
    assert.equal(s.short, "▼ apagando pod");
  });
  test("las tarjetas fantasma no cuentan", () => {
    assert.equal(scalingView([card("funcionando"), card("arrancando", true)], 1, null), null);
  });
  test("el autoescalador quiere más y espera su turno: por subir, dentro del tope", () => {
    const a = { on: true, min: 3, max: 5, last: { current: 4, desired: 9 } };
    const s = scalingView([card("funcionando")], 1, a);
    assert.equal(s.dir, "up");
    assert.equal(s.short, "▲ por subir a 5");
  });
  test("el autoescalador ya está en el tope: nada", () => {
    const a = { on: true, min: 3, max: 5, last: { current: 5, desired: 9 } };
    assert.equal(scalingView([card("funcionando")], 1, a), null);
  });
  test("Kubernetes pidió un pod que todavía no tiene tarjeta: creando", () => {
    const s = scalingView([card("funcionando"), card("funcionando")], 3, null);
    assert.equal(s.short, "▲ creando pod");
  });
  test("sobra un pod que todavía no empezó a apagarse: apagando", () => {
    const s = scalingView([card("funcionando"), card("funcionando"), card("funcionando")], 2, null);
    assert.equal(s.short, "▼ apagando pod");
  });
  test("el autoescalador prendido sin poder medir: aviso", () => {
    const a = { on: true, min: 3, max: 5, last: { decision: "sin-datos", why: "la capacidad simulada está apagada (0): fijala con la falla capacity" } };
    const s = scalingView([card("funcionando")], 1, a);
    assert.equal(s.dir, "warn");
    assert.match(s.text, /capacidad simulada está apagada/);
  });
});

describe("fallas de red en la tarjeta (netOf)", () => {
  const net = { "10.244.1.9": { isolated: true }, "10.244.1.10": { loss_pct: 30 } };
  test("aislado, pérdida y nada", () => {
    assert.equal(netOf(net, "10.244.1.9").kind, "aislado");
    assert.equal(netOf(net, "10.244.1.10").text, "📉 pierde 30 %");
    assert.equal(netOf(net, "10.244.1.11"), null);
  });
  test("grabaciones de antes, sin network, o un pod sin IP", () => {
    assert.equal(netOf(undefined, "10.244.1.9"), null);
    assert.equal(netOf(net, null), null);
  });
});

// Pruebas sobre sesiones reales, grabadas en kind con `mix lab.record` (Fase K
// del plan). Si un archivo no está, su prueba se saltea.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRecorder } from "../../priv/static/js/data/recorder.js";
import { buildView } from "../../priv/static/js/model/view.js";
import { measure } from "../../priv/static/js/model/measure.js";

function load(name) {
  const url = new URL(`../fixtures/sesiones/${name}.json`, import.meta.url);
  if (!existsSync(url)) return null;
  const s = JSON.parse(readFileSync(url, "utf8"));
  const rec = createRecorder();
  for (const f of s.frames) rec.push(f);
  const { from, to } = rec.range();
  const events = rec.eventsBetween(from - 1, to);
  const action = events.find((e) => e.type === "chaos" && e.data?.status === "empezó");
  return { rec, from, to, events, action, end: buildView(rec, to) };
}
const sesion = (name, fn) => {
  const s = load(name);
  test(`sesión real "${name}"`, { skip: !s && "no está grabada" }, () => fn(s));
};
const main = (v) => v.cards.filter((c) => c.site === "principal" && !c.ghost);

sesion("normal", ({ end }) => {
  assert.equal(main(end).length, 3);
  assert.ok(main(end).every((c) => c.state === "funcionando"));
  assert.equal(end.regions.principal.phrase, "Funcionando · atiende todos los pedidos");
  assert.equal(end.flightIds.length, 3);
  for (const id of end.flightIds) {
    const f = end.flights[id];
    assert.equal(f.state, "vendiendo");
    assert.ok(f.sales?.sold > 0 && f.sales.capacity > 0, "asientos reales del snapshot");
    assert.deepEqual(f.members.map((m) => m.role).sort(), ["copia", "copia", "lider", "respaldo"]);
    assert.ok(f.drLag <= 10);
  }
  assert.equal(end.users.lines.length, 3);
  assert.match(end.regions.contingencia.backup.text, /copia al día/);
});

sesion("muere-el-lider", ({ rec, from, to, action, end }) => {
  const flight = action.data.params.flight;
  // A los 2 s de la acción, el pod del líder figura caído (no "apagándose")
  const v = buildView(rec, action.lab_at + 2500);
  assert.ok(v.cards.some((c) => c.state === "caido"), v.cards.map((c) => c.state).join(","));
  assert.ok(!v.cards.some((c) => c.state === "apagandose"));
  const sinLider = measure("sin_lider_s", rec, { from, to, flight });
  assert.ok(sinLider.valor > 0.5 && sinLider.valor < 15, sinLider.texto);
  assert.ok(measure("termino", rec, { from, to, flight }).valor >= 1, "sube el término");
  assert.equal(measure("sin_quorum", rec, { from, to }).valor, 0);
  assert.ok(main(end).every((c) => c.state === "funcionando"));
  assert.ok(end.flightIds.every((id) => end.flights[id].state === "vendiendo"));
});

sesion("reemplazo", ({ rec, from, to, events, end }) => {
  // Primero se agrega la copia nueva y después se saca la perdida, en cada vuelo
  for (const id of end.flightIds) {
    const add = events.find((e) => e.type === "membership" && e.data.flight === id && e.data.action === "add");
    const remove = events.find((e) => e.type === "membership" && e.data.flight === id && e.data.action === "remove");
    assert.ok(add && remove && add.lab_at <= remove.lab_at, `${id}: agregar antes de sacar`);
  }
  assert.equal(measure("sin_quorum", rec, { from, to }).valor, 0, "nunca se pierde la mayoría");
  assert.ok(measure("reemplazo_pod_s", rec, { from, to }).valor < 60);
  assert.ok(main(end).every((c) => c.state === "funcionando"));
});

sesion("reloj", ({ rec, from, to, events, end }) => {
  const clock = events.find((e) => e.type === "clock");
  assert.ok(clock, "el nodo avisó el desfase");
  // Raft ni se entera: ningún vuelo cambia de líder ni de término
  assert.ok(!events.some((e) => e.type === "leader_moved" || e.type === "leader_found"));
  for (const id of end.flightIds) assert.equal(measure("termino", rec, { from, to, flight: id }).valor, 0);
  // Los pedidos que atiende ese nodo llegan "del futuro": su hora va 5 min adelante
  // (los pedidos se guardan agregados por segundo, con una muestra)
  const samples = [];
  for (let sec = Math.floor(clock.lab_at / 1000) + 1; sec <= Math.floor(to / 1000); sec++) samples.push(...rec.requestsAt(sec).samples);
  const fromNode = samples.filter((e) => e.node === clock.node);
  assert.ok(fromNode.length > 0 && fromNode.every((e) => e.at - e.lab_at > 290_000));
  assert.ok(end.cards.find((c) => c.erlang === clock.node).skewMs >= 290_000);
});

sesion("apagar-maquina", ({ rec, from, to, events, end }) => {
  const stop = events.find((e) => e.type === "machine_stopped");
  assert.ok(stop, "se vio la máquina apagada");
  // Su pod nunca se ve "apagándose": está caído hasta que Kubernetes lo reemplaza
  for (const st of rec.statesBetween(stop.lab_at + 5000, to)) {
    const v = buildView(rec, st.lab_at);
    assert.ok(!v.cards.some((c) => c.machine === stop.data.machine && c.state === "apagandose"), `apagándose a los ${st.lab_at - from} ms`);
  }
  assert.ok(measure("deteccion_raft_s", rec, { from, to }).valor < 15, "Raft se entera en segundos");
  const k8s = measure("deteccion_k8s_s", rec, { from, to }).valor;
  assert.ok(k8s > 40 && k8s < 180, `Kubernetes tarda más de un minuto (${k8s} s)`);
  assert.equal(measure("sin_quorum", rec, { from, to }).valor, 0);
  assert.ok(end.flightIds.every((id) => end.flights[id].leader));
});

sesion("drain", ({ rec, from, to, events }) => {
  assert.equal(events.filter((e) => e.type === "machine_cordoned").length, 2);
  // El PDB saca de a un pod: nunca hay dos principales apagándose a la vez
  for (const st of rec.statesBetween(from, to)) {
    const terminating = (st.data.topology?.pods ?? []).filter((p) => p.site === "principal" && p.terminating);
    assert.ok(terminating.length <= 1, `dos pods saliendo a la vez a los ${st.lab_at - from} ms`);
  }
  // Lo vaciado se apaga ordenado: no se ve rojo
  for (const st of rec.statesBetween(from, to)) {
    assert.ok(!buildView(rec, st.lab_at).cards.some((c) => c.state === "caido"));
  }
  // En esta corrida, Membership repuso cada copia antes del desalojo siguiente
  assert.equal(measure("sin_quorum", rec, { from, to }).valor, 0);
});

// Grabada ANTES del rebalanceo (etapa 1 de 2026-11-20): los nodos nuevos quedaban vacíos.
// Con la app de ahora reciben copias y algunos liderazgos; hay que volver a grabarla en kind.
sesion("escalar", ({ rec, events, end }) => {
  const news = events.filter((e) => e.type === "pod_new").length;
  assert.equal(news, 2, "dos pods nuevos");
  const fresh = main(end).filter((c) => !c.leads.length);
  assert.ok(fresh.length >= 2, "los nodos nuevos no lideran ningún vuelo");
  // Sin rebalanceo, los nodos nuevos no recibían copias de los vuelos que ya existían
  const before = buildView(rec, rec.range().from + 5000);
  const known = new Set(before.cards.map((c) => c.erlang));
  for (const c of main(end).filter((x) => !known.has(x.erlang))) assert.equal(c.copies, 0, `nodo ${c.short}`);
});

sesion("desastre", ({ rec, from, to, end }) => {
  // Contingencia queda sola, decidiendo todos los vuelos; la región principal, apagada
  assert.equal(end.regions.principal.phrase, "Apagada · contingencia atiende");
  assert.ok(end.regions.contingencia.promoted);
  const cont = end.cards.find((c) => c.site === "contingencia");
  assert.equal(cont.leads.length, end.flightIds.length);
  assert.ok(measure("sin_quorum", rec, { from, to }).valor > 0, "mientras se borraba la principal, nadie podía vender");
  // El RPO, medido: lo confirmado por el cliente que no llegó a contingencia
  const history = JSON.parse(readFileSync(new URL("../fixtures/sesiones/desastre-compras.json", import.meta.url), "utf8"));
  const lost = measure("ventas_perdidas", rec, { to, history });
  assert.ok(lost.valor > 0, lost.texto);
});

sesion("failback", ({ rec, from, to, end }) => {
  // La principal se rearma y recupera el liderazgo; contingencia vuelve a ser respaldo, al día
  assert.ok(!end.regions.contingencia.promoted);
  assert.equal(end.regions.contingencia.backup.copy, "al-dia");
  assert.ok(end.flightIds.every((id) => end.flights[id].leader?.startsWith("levantar@")));
  assert.equal(measure("sin_quorum", rec, { from, to }).valor, 0);
});

sesion("escalar-a-1", ({ rec, events, end }) => {
  const scale = events.find((e) => e.type === "chaos" && e.data?.action === "scale" && e.data.params?.replicas === 1);
  // Unos segundos después, ningún vuelo puede vender (ni el que tenía el líder en el pod que quedó)
  const v = buildView(rec, scale.lab_at + 10_000);
  assert.equal(v.problems.cannotSell, v.flightIds.length);
  assert.match(v.regions.principal.phrase, /no pueden vender/);
  // Volver a 3 pods no los arregla: los pods nuevos llegan vacíos y sin mayoría no se pueden sumar
  assert.ok(end.problems.cannotSell > 0);
});

sesion("promover", ({ events, end }) => {
  assert.ok(events.some((e) => e.type === "split_brain"), "dos líderes a la vez");
  const v = buildView(load("promover").rec, events.find((e) => e.type === "split_brain").lab_at);
  assert.ok(v.problems.splitBrain > 0);
  assert.match(v.regions.principal.phrase, /dos líderes/);
  assert.ok(v.regions.contingencia.promoted);
  assert.ok(v.cards.filter((c) => c.site === "principal").every((c) => c.state === "funcionando"), "con la principal viva");
});

// Con la app de ahora (con rebalanceo): 3 nodos estables y carga de 20/s en 6 vuelos.
// Los vuelos nacen con el líder que prefiere el hash: no hay nada que mover
sesion("rebalanceo", ({ rec, from, to, events, end }) => {
  const membership = events.filter((e) => e.type === "membership");
  assert.ok(membership.length > 0 && membership.every((e) => e.data.reason === "repair"), "solo reparaciones (la copia de contingencia)");
  assert.ok(!events.some((e) => e.type === "leader_transfer" || e.type === "leader_moved"));
  assert.equal(measure("rebalanceo", rec, { from, to }).texto, "el rebalanceo no movió nada");
  assert.equal(measure("sin_quorum", rec, { from, to }).valor, 0);
  assert.ok(end.flightIds.every((id) => end.flights[id].state === "vendiendo"));
});

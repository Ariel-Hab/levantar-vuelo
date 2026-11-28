// El viaje de los pedidos de un vuelo elegido (spec §4.5), con datos reales:
//   - por qué nodo entran (eventos `http`: el Service los reparte),
//   - el reenvío al líder (eventos `command`: miembro → líder),
//   - las copias del líder a cada miembro (cuánto avanzó su log en el último segundo),
//   - y las respuestas de cada miembro al líder: en Raft, el que guarda una
//     entrada le contesta al líder hasta dónde tiene (así el líder sabe cuándo
//     hay mayoría). El dato es el mismo: si su log avanzó, contestó.
// Cuenta el último segundo completo antes de t.

export function flowsFor(rec, view, flightId, t) {
  const f = view.flights[flightId];
  if (!f) return { entries: [], forwards: [], copies: [] };
  const keyOf = new Map(view.cards.filter((c) => c.erlang).map((c) => [c.erlang, c.key]));
  const req = rec.requestsAt(Math.floor(t / 1000) - 1);

  const entries = Object.entries(req.http[flightId] ?? {})
    .map(([node, rate]) => ({ node, card: keyOf.get(node) ?? null, rate }))
    .filter((x) => x.card);

  const forwards = Object.entries(req.command[flightId] ?? {})
    .map(([pair, rate]) => {
      const [from, to] = pair.split(">");
      return { from, to, fromCard: keyOf.get(from) ?? null, toCard: keyOf.get(to) ?? null, rate };
    })
    .filter((x) => x.from !== x.to && x.fromCard && x.toCard);

  let copies = [];
  if (f.leader) {
    const before = rec.stateAt(t - 1000);
    const lastIndex = (node) => before?.cluster?.nodes?.find((n) => n.node === node)?.flights?.find((x) => x.id === flightId)?.last_index;
    copies = f.members
      .filter((m) => m.role !== "lider" && !m.lost && m.card && m.lastIndex != null)
      .map((m) => {
        const prev = lastIndex(m.node);
        return { node: m.node, card: m.card, role: m.role, rate: prev == null ? 0 : Math.min(10, Math.max(0, m.lastIndex - prev)) };
      });
  }
  return { entries, forwards, copies };
}

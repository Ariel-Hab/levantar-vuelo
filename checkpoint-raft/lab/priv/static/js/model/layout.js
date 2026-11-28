// Dónde va cada cosa del diagrama. El alto sale del contenido y el ancho, de
// cuántos nodos haya: el SVG usa viewBox y el navegador escala. Función pura
// de la vista.
//
// layout(view, { showMachines, selected }) → {
//   width, height, users, service, lane, regions: {principal, contingencia},
//   cards: {key: rect}, chips: {flightId: rect & {compact, card}},
//   overflow: {cardKey: {n, x, y}}, copies: {cardKey: rect},
//   lines: [{ id, flight, card, label, port, from, to, width, rps, ok, error, noAnswer }],
//   machines: {name: rect}
// }
//
// Las tarjetas principales van siempre en una sola fila: con dos filas, las
// líneas de los usuarios pasaban por detrás de las tarjetas de arriba y no se
// veía a dónde iban. Con 4 nodos o más, la región se ensancha.

// Entre las dos regiones queda lugar para la línea "copia" (el enlace)
const MARGIN = 16;
const MAIN_Y = 140;
const MAIN_MIN_W = 712;   // con hasta 3 nodos el diagrama mide 1000 de ancho
const LINK_W = 48;
const CONT_W = 208;
const USERS_Y = 40;
const SERVICE_Y = 100;
const TITLE_H = 30;
const BACKUP_H = 40;      // las dos líneas del respaldo, en contingencia
const PHRASE_H = 34;
const LANE_H = 28;
const GAP = 16;
const CARD_MAX_W = 220;
const WIDE_CARD_W = 200;  // con 4 nodos o más; entran 3 fichas por fila
const HEAD = 44;          // nombre y estado de la tarjeta
const PAD = 10;
const FOOT_H = 14;        // el pie de la tarjeta: el motivo de "apagándose", "X se mudó"
const MIN_CARD_H = 100;   // alcanza para "arrancando" + el paso + "todavía sin vuelos"
const MIN_CONT_CARD_H = 94;   // entra una fila de fichas compactas (la copia del vuelo elegido)
const MIN_REGION_H = 230;
const CHIP = { w: 48, h: 54, gap: 8 };
const COMPACT = { w: 44, h: 22, gap: 6 };
const MAX_NORMAL = 6;     // spec: hasta 6 fichas normales por nodo
const MAX_COMPACT_ROWS = 5;
const PORT_H = 15;        // la etiqueta con el nombre del vuelo donde termina cada línea

const perRowOf = (w, s) => Math.max(1, Math.floor((w - 2 * PAD + s.gap) / (s.w + s.gap)));

/**
 * El alto que necesita una tarjeta de ancho w para sus fichas. Se reserva una
 * ranura más, la de la copia del vuelo elegido, así elegir uno no mueve nada.
 * Las fichas son normales hasta 6 vuelos; con más, compactas.
 */
function neededHeight(card, w, min) {
  if (!card.leads.length) return min;
  const compact = card.leads.length > MAX_NORMAL;
  const s = compact ? COMPACT : CHIP;
  const slotsNeeded = compact ? card.leads.length + 1 : Math.min(card.leads.length + 1, MAX_NORMAL);
  const rows = Math.min(compact ? MAX_COMPACT_ROWS : 2, Math.ceil(slotsNeeded / perRowOf(w, s)));
  return Math.max(min, HEAD + rows * (s.h + s.gap) - s.gap + PAD + FOOT_H);
}

export function layout(view, { showMachines = false, selected = null } = {}) {
  const main = view.cards.filter((c) => c.site === "principal");
  const cont = view.cards.filter((c) => c.site !== "principal");
  const cardW = cardWidth(main.length);
  const mainW = Math.max(MAIN_MIN_W, main.length * cardW + (main.length + 1) * GAP);
  const P = { x: MARGIN, y: MAIN_Y, w: mainW };
  const CT = { x: P.x + P.w + LINK_W, y: MAIN_Y, w: CONT_W };
  const out = {
    width: CT.x + CT.w + MARGIN, height: 0,
    users: { x: P.x + P.w / 2, y: USERS_Y }, service: { x: P.x + P.w / 2, y: SERVICE_Y },
    regions: {}, lane: null,
    cards: {}, chips: {}, overflow: {}, copies: {}, lines: [], machines: {},
  };

  const mainH = placeMain(out, main, P, cardW);
  const contH = placeCont(out, cont, CT);
  const regionH = Math.max(MIN_REGION_H, mainH, contH);
  out.regions = { principal: { ...P, h: regionH }, contingencia: { ...CT, h: regionH } };
  out.lane = { y: P.y + regionH - PHRASE_H - LANE_H / 2, x1: P.x + GAP, x2: P.x + P.w - GAP };
  out.height = P.y + regionH + 14;

  for (const c of view.cards) placeChips(out, c, view, selected);
  placeLines(out, view);
  if (showMachines) placeMachines(out, view);
  return out;
}

/** El ancho de las tarjetas principales: hasta 3 llenan la región; con más, 200 cada una. */
function cardWidth(n) {
  if (n <= 3) return Math.min(CARD_MAX_W, (MAIN_MIN_W - 2 * GAP - (Math.max(1, n) - 1) * GAP) / Math.max(1, n));
  return WIDE_CARD_W;
}

/** Ubica las tarjetas principales, en una fila, y devuelve el alto que necesita la región. */
function placeMain(out, cards, P, cardW) {
  const n = cards.length;
  if (!n) return 0;
  const cardH = Math.max(...cards.map((c) => neededHeight(c, cardW, MIN_CARD_H)));
  const rowW = n * cardW + (n - 1) * GAP;
  const x0 = P.x + (P.w - rowW) / 2;
  cards.forEach((c, i) => {
    out.cards[c.key] = { x: x0 + i * (cardW + GAP), y: P.y + TITLE_H, w: cardW, h: cardH };
  });
  return TITLE_H + cardH + GAP + LANE_H + PHRASE_H;
}

function placeCont(out, cards, CT) {
  const w = CT.w - 2 * GAP;
  let y = CT.y + TITLE_H + BACKUP_H;
  for (const c of cards) {
    const h = neededHeight(c, w, MIN_CONT_CARD_H);
    out.cards[c.key] = { x: CT.x + GAP, y, w, h };
    y += h + GAP;
  }
  return y - CT.y + PHRASE_H;
}

/** Las ranuras de fichas de una tarjeta, normales o compactas. */
function slots(rect, compact) {
  const s = compact ? COMPACT : CHIP;
  const perRow = Math.max(1, Math.floor((rect.w - 2 * PAD + s.gap) / (s.w + s.gap)));
  const rows = Math.max(0, Math.floor((rect.h - HEAD - PAD - FOOT_H + s.gap) / (s.h + s.gap)));
  const at = (i) => ({
    x: rect.x + PAD + (i % perRow) * (s.w + s.gap),
    y: rect.y + HEAD + Math.floor(i / perRow) * (s.h + s.gap),
    w: s.w, h: s.h, compact,
  });
  return { capacity: perRow * rows, at };
}

function placeChips(out, card, view, selected) {
  const rect = out.cards[card.key];
  if (!rect) return;
  const leads = card.leads;
  // Con un vuelo elegido, sus copias ocupan una ranura más en las otras tarjetas
  const member = selected && view.flights[selected]?.members.some((m) => m.card === card.key) && !leads.includes(selected);
  const need = leads.length + (member ? 1 : 0);

  const normal = slots(rect, false);
  const compact = leads.length > MAX_NORMAL || need > normal.capacity;
  const s = compact ? slots(rect, true) : normal;
  let shown = leads.length;
  if (need > s.capacity) {
    shown = Math.max(0, s.capacity - 1 - (member ? 1 : 0));
    const last = s.at(s.capacity - 1);
    out.overflow[card.key] = { n: leads.length - shown, x: last.x, y: last.y, w: last.w, h: last.h };
  }
  leads.slice(0, shown).forEach((id, i) => {
    out.chips[id] = { ...s.at(i), card: card.key };
  });
  if (member && s.capacity > 0) out.copies[card.key] = { ...s.at(shown), card: card.key };
}

/**
 * Una línea por vuelo, desde los usuarios hasta el borde de arriba de su
 * tarjeta, donde termina en una etiqueta con el nombre del vuelo (el "puerto").
 * Las líneas no entran a la tarjeta: adentro pasarían por el nombre del nodo y
 * por encima de las fichas de la primera fila. Los vuelos con carga van
 * primero en la tarjeta (view.js), así el puerto queda justo arriba de su
 * ficha; si no se puede (fichas compactas o en segunda fila), los puertos se
 * reparten a lo ancho y el nombre dice cuál es cuál.
 */
function placeLines(out, view) {
  const lines = view.users.lines;
  if (!lines.length) return;
  const from = { x: out.users.x, y: out.users.y + 22 };
  const byCard = new Map(); // tarjeta → sus líneas, en el orden de las fichas
  const grouped = new Map(); // tarjeta → suma de los vuelos que no tienen ficha propia normal
  const add = (key, item) => byCard.set(key, [...(byCard.get(key) ?? []), item]);
  for (const l of lines) {
    const f = view.flights[l.flight];
    const chip = out.chips[l.flight];
    if (chip && !chip.compact) {
      add(chip.card, { id: l.flight, flight: l.flight, card: chip.card, label: f?.short ?? l.flight, chip, ...pick(l) });
    } else if (f?.home && out.cards[f.home]) {
      const g = grouped.get(f.home) ?? { n: 0, rps: 0, ok: 0, error: 0, noAnswer: 0 };
      g.n += 1;
      for (const k of ["rps", "ok", "error", "noAnswer"]) g[k] += l[k];
      grouped.set(f.home, g);
    }
  }
  for (const [key, g] of grouped) {
    const { n, ...stats } = g;
    add(key, { id: "card:" + key, flight: null, card: key, label: n === 1 ? "1 vuelo" : `${n} vuelos`, chip: null, ...stats });
  }

  const items = [];
  for (const [key, list] of byCard) {
    const r = out.cards[key];
    const order = (it) => (it.chip ? (it.chip.y - r.y) * 1000 + it.chip.x : Infinity);
    list.sort((a, b) => order(a) - order(b));
    const firstRow = r.y + HEAD;
    const aligned = list.every((it) => it.chip && it.chip.y === firstRow);
    list.forEach((it, i) => {
      const x = aligned ? it.chip.x + it.chip.w / 2 : r.x + PAD + ((i + 0.5) * (r.w - 2 * PAD)) / list.length;
      const w = Math.max(24, it.label.length * 6.4 + 10);
      const { chip, ...rest } = it;
      items.push({ ...rest, port: { x: x - w / 2, y: r.y - PORT_H / 2, w, h: PORT_H }, to: { x, y: r.y - PORT_H / 2 } });
    });
  }
  const max = Math.max(1, ...items.map((i) => i.rps));
  out.lines = items.map((i) => ({ ...i, from, width: 1 + (7 * i.rps) / max }));
}

const pick = (l) => ({ rps: l.rps, ok: l.ok, error: l.error, noAnswer: l.noAnswer });

function placeMachines(out, view) {
  for (const m of view.machines) {
    const rects = m.cards.map((k) => out.cards[k]).filter(Boolean);
    if (!rects.length) continue;
    const x1 = Math.min(...rects.map((r) => r.x)) - 6;
    const y1 = Math.min(...rects.map((r) => r.y)) - 18;
    const x2 = Math.max(...rects.map((r) => r.x + r.w)) + 6;
    const y2 = Math.max(...rects.map((r) => r.y + r.h)) + 6;
    out.machines[m.name] = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }
}

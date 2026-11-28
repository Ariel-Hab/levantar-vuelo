// El estado de la interfaz (no del cluster): qué vuelo está elegido, qué
// paneles están abiertos (una pila: "‹ volver" y Esc sacan el de arriba), si
// está pausado y en qué instante, y si se ven las máquinas. Reducer puro.
//
// Panel = { kind: "flight" | "detail" | "node" | "region" | "concept" | "flights"
//                 | "load" | "chaos" | "experiments" | "experiment" | "raw", ...datos }

export const initialUi = { selected: null, panels: [], paused: null, showMachines: false };

const same = (a, b) => a && b && JSON.stringify(a) === JSON.stringify(b);

export function reduce(s, a) {
  switch (a.type) {
    // Elegir un vuelo: desde el diagrama deja solo su resumen; desde un panel, lo apila
    case "select": {
      const panel = { kind: "flight", id: a.flight };
      const base = a.push ? s.panels.filter((p) => !(p.kind === "flight" && p.id === a.flight)) : [];
      return { ...s, selected: a.flight, panels: [...base, panel] };
    }
    case "deselect":
      return { ...s, selected: null, panels: s.panels.filter((p) => p.kind !== "flight" && p.kind !== "detail") };

    // Abrir algo desde la barra o el diagrama: reemplaza la pila (un clic, una cosa)
    case "open":
      return { ...s, panels: [a.panel], selected: a.panel.kind === "flight" ? a.panel.id : s.selected };

    // Profundizar dentro de un panel
    case "push":
      return same(s.panels.at(-1), a.panel) ? s : { ...s, panels: [...s.panels, a.panel] };

    case "pop": {
      if (!s.panels.length) return s;
      const top = s.panels.at(-1);
      const panels = s.panels.slice(0, -1);
      const selected = top.kind === "flight" && top.id === s.selected ? null : s.selected;
      return { ...s, panels, selected };
    }
    case "closeAll":
      return { ...s, panels: [], selected: null };

    case "pause":
    case "seek":
      return { ...s, paused: a.t };
    case "live":
      return { ...s, paused: null };

    case "toggleMachines":
      return { ...s, showMachines: !s.showMachines };

    default:
      return s;
  }
}

/** A dot with its name under it. */
export interface LayoutNode {
  /** Radius of the dot. */
  r: number;
  /** Width of the name as drawn. */
  label: number;
}

export interface Layout {
  /** Where each dot's centre is, in the order given. */
  at: { x: number; y: number }[];
  /** What the drawing covers, names included. */
  box: { x: number; y: number; w: number; h: number };
}

/** Height of a name, with the gap above it. */
export const LABEL_HEIGHT = 18;
const GAP = 8;
const STEPS = 260;
const MARGIN = 14;

/**
 * Places dots so that linked ones sit together and no dot or name covers another. Dots push each
 * other apart, links pull, and everything leans to the middle; then boxes that still overlap are
 * moved apart. No randomness: the same graph always gets the same picture. Meant for up to about 200 dots.
 */
export function layout(nodes: LayoutNode[], links: [number, number][], spread = 70): Layout {
  const n = nodes.length;
  if (n === 0) return { at: [], box: { x: 0, y: 0, w: 1, h: 1 } };
  const degree = new Array<number>(n).fill(0);
  for (const [a, b] of links) {
    degree[a]!++;
    degree[b]!++;
  }
  // The most linked start in the middle, on a spiral that never puts two in one place.
  const x = new Array<number>(n).fill(0);
  const y = new Array<number>(n).fill(0);
  [...nodes.keys()]
    .sort((a, b) => degree[b]! - degree[a]! || a - b)
    .forEach((i, rank) => {
      const r = spread * 0.8 * Math.sqrt(rank + 0.5);
      x[i] = r * Math.cos(rank * 2.39996);
      y[i] = r * Math.sin(rank * 2.39996);
    });

  for (let step = 0; step < STEPS; step++) {
    const fx = new Array<number>(n).fill(0);
    const fy = new Array<number>(n).fill(0);
    for (let a = 0; a < n; a++) {
      for (let b = a + 1; b < n; b++) {
        const dx = x[a]! - x[b]!;
        const dy = y[a]! - y[b]!;
        const push = (spread * spread) / Math.max(dx * dx + dy * dy, 1);
        fx[a]! += dx * push;
        fy[a]! += dy * push;
        fx[b]! -= dx * push;
        fy[b]! -= dy * push;
      }
      // Names are wide, so the picture is flatter than it is broad.
      fx[a]! -= x[a]! * 0.1;
      fy[a]! -= y[a]! * 0.45;
    }
    for (const [a, b] of links) {
      const dx = x[a]! - x[b]!;
      const dy = y[a]! - y[b]!;
      const pull = Math.hypot(dx, dy) / spread;
      fx[a]! -= dx * pull;
      fy[a]! -= dy * pull;
      fx[b]! += dx * pull;
      fy[b]! += dy * pull;
    }
    const limit = spread * (1 - step / STEPS) * 0.5 + 0.5;
    for (let i = 0; i < n; i++) {
      const f = Math.hypot(fx[i]!, fy[i]!) || 1;
      x[i]! += (fx[i]! / f) * Math.min(f, limit);
      y[i]! += (fy[i]! / f) * Math.min(f, limit);
    }
  }

  const w = nodes.map((d) => Math.max(2 * d.r, d.label) + GAP);
  const h = nodes.map((d) => 2 * d.r + LABEL_HEIGHT + GAP);
  // A box hangs from its dot, so its middle is half a name below the dot's.
  for (let round = 0, moved = true; moved && round < 400; round++) {
    moved = false;
    for (let a = 0; a < n; a++) {
      for (let b = a + 1; b < n; b++) {
        const dx = x[b]! - x[a]!;
        const dy = y[b]! - y[a]!;
        const overX = (w[a]! + w[b]!) / 2 - Math.abs(dx);
        const overY = (h[a]! + h[b]!) / 2 - Math.abs(dy);
        if (overX <= 0.01 || overY <= 0.01) continue;
        moved = true;
        if (overX < overY) {
          const by = (overX / 2 + 0.1) * (dx < 0 ? -1 : 1);
          x[a]! -= by;
          x[b]! += by;
        } else {
          const by = (overY / 2 + 0.1) * (dy < 0 ? -1 : 1);
          y[a]! -= by;
          y[b]! += by;
        }
      }
    }
  }

  const round = (v: number): number => Math.round(v * 10) / 10;
  const at = nodes.map((_, i) => ({ x: round(x[i]!), y: round(y[i]!) }));
  const left = Math.min(...at.map((p, i) => p.x - w[i]! / 2)) - MARGIN;
  const right = Math.max(...at.map((p, i) => p.x + w[i]! / 2)) + MARGIN;
  const top = Math.min(...at.map((p, i) => p.y - nodes[i]!.r)) - MARGIN;
  const bottom = Math.max(...at.map((p, i) => p.y + nodes[i]!.r + LABEL_HEIGHT)) + MARGIN;
  return { at, box: { x: round(left), y: round(top), w: round(right - left), h: round(bottom - top) } };
}

// Where a cutter standing at one height may not go, exactly: the boundary of
// "the part would hold this cutter up higher than z here", for every z asked.
//
// Two ways of answering that were in use for a waterline and neither is good on
// a slope. Offsetting the silhouette asks a cylinder's question and is right on
// a vertical wall only. A raster drop cutter answers in cells, and errs high by a
// cell times the slope: 0.05 to 0.07mm proud on a 27 degree face, where 0.01 was
// asked for, and no finer stepdown helps because the levels are not what is wrong.
//
// The exact drop cutter (drop-cutter.js) gives the height at a point. This walks
// the line it equals z along: marching squares over a grid of those heights,
// which settles *which* loops there are, with every place the line crosses a grid
// edge then closed in on by asking the drop cutter itself. So the points are on
// the boundary to a micron or two whatever the cell is, on a slope, round a
// ball's own radius over the edge of a step, and at a sheer wall where the height
// jumps. Between points it is a chord a cell long, which at a twelfth of the cutter's
// radius is a few microns off the curve it goes round.
//
// One thing a grid does to a line is cut its corners. A cutter in the inside
// corner of a pocket stands at a sharp point, and the chord across the cell it is
// in stops short of it; going round the outside of one near its own tip, where it
// has hardly any width, it turns as sharply, and there the chord goes through the
// metal. So the two sides are run on to where they meet.

import { createDropCutter, cutterForm } from './drop-cutter.js';

/** How closely a crossing is found, mm along the grid edge it is on. */
const CLOSE = 5e-4;
const MAX_NODES = 1_500_000;
/** The widest cell, mm: a big cutter goes round a small radius of the part as a small one does. */
const WIDEST = 0.25;
/** Cells looked over at a time. */
const BLOCK = 8;

/**
 * The same cutter grown by `skin` all round, and how far below the tip of the
 * real one its own is: a cutter whose rounded corner is grown stands lower by the
 * skin, one that is straight lines is only made wider.
 */
export function grownTool(tool, skin) {
  if (!(skin > 0)) return { tool, drop: 0 };
  if (tool.type === 'ball') return { tool: { ...tool, diameter: tool.diameter + 2 * skin }, drop: skin };
  if (tool.type === 'bull' && tool.cornerRadius > 0) {
    return {
      tool: { ...tool, diameter: tool.diameter + 2 * skin, cornerRadius: tool.cornerRadius + skin }, drop: skin,
    };
  }
  const { flat } = cutterForm(tool);
  return {
    tool: { ...tool, diameter: tool.diameter + 2 * skin, ...(flat < tool.diameter / 2 - 1e-9 ? { tipDiameter: 2 * (flat + skin) } : {}) },
    drop: 0,
  };
}

/**
 * @param skin how far outside the surface the boundary is drawn, mm
 * @returns null for a cutter the exact drop cutter cannot answer for, else
 *   { at(z) => loops, drop(x, y), height(x, y), sink } — tool-centre keepout at tip
 *   height z, metal on the left of every loop; the exact drop cutter of the cutter
 *   itself; and that of the grown one the loops are drawn with, whose answer on the
 *   loop at z is z less `sink`
 */
export function createLevelContours(mesh, tool, { skin = 0, cell = null } = {}) {
  const drop = createDropCutter(mesh, tool);
  if (!drop) return null;
  const grown = grownTool(tool, skin);
  const height = skin > 0 ? createDropCutter(mesh, grown.tool) : drop;
  if (!height) return null;
  const r = grown.tool.diameter / 2;
  const { positions: p } = mesh;
  const min = [Infinity, Infinity];
  const max = [-Infinity, -Infinity];
  for (let k = 0; k < p.length; k += 3) {
    if (p[k] < min[0]) min[0] = p[k];
    if (p[k] > max[0]) max[0] = p[k];
    if (p[k + 1] < min[1]) min[1] = p[k + 1];
    if (p[k + 1] > max[1]) max[1] = p[k + 1];
  }
  const spanX = max[0] - min[0] + 2 * r;
  const spanY = max[1] - min[1] + 2 * r;
  const g = Math.max(cell ?? Math.min(r / 12, WIDEST), Math.sqrt((spanX * spanY) / MAX_NODES));
  // off the round numbers a part is drawn in, so a wall does not lie along a
  // line of nodes and the crossing be a coin toss at every one of them
  const x0 = min[0] - r - g * 1.37;
  const y0 = min[1] - r - g * 1.41;
  const width = Math.ceil((max[0] + r - x0) / g) + 2;
  const rows = Math.ceil((max[1] + r - y0) / g) + 2;

  const field = new Float64Array(width * rows);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < width; i++) {
      field[j * width + i] = height(x0 + i * g, y0 + j * g);
    }
  }

  // Where the line was last found on each edge: the two ends of the stretch it
  // was narrowed to and the heights there. Down a wall it is in the same place at
  // every level, and then those heights still stand either side of the next one
  // and nothing has to be asked: most of a part is wall.
  const known = new Int32Array(field.length * 2).fill(-1);
  let found = new Float64Array(4096);
  let foundCount = 0;

  /** Where between node a (held up) and node b (clear) the line runs, as a share of the edge from a. */
  const crossing = (edge, ax, ay, bx, by, fa, fb, level) => {
    let lo = 0;
    let hi = 1;
    let fl = fa;
    let fh = fb;
    let slot = known[edge];
    if (slot >= 0) {
      const l = found[slot]; const h = found[slot + 1];
      const f0 = found[slot + 2]; const f1 = found[slot + 3];
      // counted from a, whichever end of the edge that was last time
      if (f0 > level) { lo = l; fl = f0; } else if (l > 0) { hi = l; fh = f0; }
      if (f1 <= level) { if (hi > h) { hi = h; fh = f1; } } else if (h < 1) { lo = h; fl = f1; }
    }
    for (let n = 0; n < 20 && (hi - lo) * g > CLOSE; n++) {
      // the straight line first, which is exact on a plane; halves once that has
      // had its chance, and at once at a wall, where the height does not run but jumps
      const runs = n < 3 && fl - fh < 8 * g * (hi - lo);
      let t = runs ? lo + ((hi - lo) * (fl - level)) / (fl - fh) : (lo + hi) / 2;
      const least = Math.min((hi - lo) / 4, CLOSE / g / 2);
      if (t < lo + least) t = lo + least; else if (t > hi - least) t = hi - least;
      const f = height(ax + (bx - ax) * t, ay + (by - ay) * t);
      if (f > level) { lo = t; fl = f; } else { hi = t; fh = f; if (f > level - 2e-6) break; }
    }
    if (slot < 0) {
      slot = foundCount;
      foundCount += 4;
      if (foundCount > found.length) { const more = new Float64Array(found.length * 2); more.set(found); found = more; }
      known[edge] = slot;
    }
    found[slot] = lo; found[slot + 1] = hi; found[slot + 2] = fl; found[slot + 3] = fh;
    return hi;      // the clear side of it
  };

  // The lowest and highest of each stretch of cells, so the ones a level does not
  // run through are passed over whole.
  const blocks = Math.ceil((width - 1) / BLOCK);
  const blockLow = new Float64Array(blocks * (rows - 1));
  const blockTop = new Float64Array(blocks * (rows - 1));
  for (let j = 0; j + 1 < rows; j++) {
    for (let q = 0; q < blocks; q++) {
      let low = Infinity;
      let top = -Infinity;
      for (let i = q * BLOCK, end = Math.min(width - 1, (q + 1) * BLOCK); i <= end; i++) {
        const k = j * width + i;
        const u = field[k];
        const v = field[k + width];
        if (u < low) low = u;
        if (v < low) low = v;
        if (u > top) top = u;
        if (v > top) top = v;
      }
      blockLow[j * blocks + q] = low;
      blockTop[j * blocks + q] = top;
    }
  }

  const at = (z) => {
    const level = z - grown.drop;
    // each edge the line crosses, by its number, and the edge it crosses next
    const next = new Map();
    for (let j = 0; j + 1 < rows; j++) {
      for (let q = 0; q < blocks; q++) {
        if (!(blockTop[j * blocks + q] > level) || blockLow[j * blocks + q] > level) continue;
        for (let i = q * BLOCK, end = Math.min(width - 1, (q + 1) * BLOCK); i < end; i++) {
          const k = j * width + i;
          const a = field[k] > level;
          const b = field[k + 1] > level;
          const c = field[k + 1 + width] > level;
          const d = field[k + width] > level;
          if (a === b && b === c && c === d) continue;
          // the cell's sides: south, east, north, west. Metal is kept on the left.
          const S = k * 2; const E = (k + 1) * 2 + 1; const N = (k + width) * 2; const W = k * 2 + 1;
          const shape = (a ? 1 : 0) | (b ? 2 : 0) | (c ? 4 : 0) | (d ? 8 : 0);
          switch (shape) {
            case 1: next.set(S, W); break;
            case 2: next.set(E, S); break;
            case 3: next.set(E, W); break;
            case 4: next.set(N, E); break;
            case 6: next.set(N, S); break;
            case 7: next.set(N, W); break;
            case 8: next.set(W, N); break;
            case 9: next.set(S, N); break;
            case 11: next.set(E, N); break;
            case 12: next.set(W, E); break;
            case 13: next.set(S, E); break;
            case 14: next.set(W, S); break;
            default: {
              const joined = height(x0 + (i + 0.5) * g, y0 + (j + 0.5) * g) > level;
              if (shape === 5) {
                if (joined) { next.set(S, E); next.set(N, W); } else { next.set(S, W); next.set(N, E); }
              } else if (joined) { next.set(E, N); next.set(W, S); } else { next.set(E, S); next.set(W, N); }
            }
          }
        }
      }
    }
    const loops = [];
    while (next.size) {
      const [first] = next.keys();
      const loop = [];
      let edge = first;
      while (edge !== undefined && next.has(edge)) {
        const to = next.get(edge);
        next.delete(edge);
        const k = edge >> 1;
        const n = edge & 1 ? k + width : k + 1;
        const ax = x0 + (k % width) * g; const ay = y0 + Math.floor(k / width) * g;
        const bx = x0 + (n % width) * g; const by = y0 + Math.floor(n / width) * g;
        const fa = field[k]; const fb = field[n];
        const t = fa > level ? crossing(edge, ax, ay, bx, by, fa, fb, level)
          : 1 - crossing(edge, bx, by, ax, ay, fb, fa, level);
        loop.push(ax + (bx - ax) * t, ay + (by - ay) * t);
        edge = to;
      }
      if (loop.length >= 6) loops.push(sharpened(loop, g, (x, y) => height(x, y) <= level));
    }
    return loops;
  };
  return { at, drop, height, sink: grown.drop };
}

/** The least a line turns across one cell for it to be a corner that was cut off and not a curve. */
const CORNER = Math.PI / 9;

/**
 * Put back the corners the grid cut off: where the line turns sharply the two
 * sides are run on to where they meet — if the cutter may stand there.
 */
function sharpened(loop, g, clear) {
  const n = loop.length / 2;
  if (n < 6) return loop;
  const X = (i) => loop[(((i % n) + n) % n) * 2];
  const Y = (i) => loop[(((i % n) + n) % n) * 2 + 1];
  // the way a side runs, read far enough along it that a micron at either end is nothing
  const side = (i, step) => {
    let k = i + step;
    for (let c = 0; c < 3 && Math.hypot(X(k) - X(i), Y(k) - Y(i)) < g / 2; c++) k += step;
    const dx = X(k) - X(i);
    const dy = Y(k) - Y(i);
    const len = Math.hypot(dx, dy) || 1;
    return [dx / len, dy / len];
  };
  let out = null;
  for (let i = 0; i < n; i++) {
    const ax = X(i); const ay = Y(i);
    const bx = X(i + 1); const by = Y(i + 1);
    if (out) out.push(ax, ay);
    const mx = bx - ax; const my = by - ay;
    const gap = Math.hypot(mx, my);
    if (!(gap > g * 0.02)) continue;
    const [bkx, bky] = side(i, -1);
    const [ox, oy] = side(i + 1, 1);
    const ix = -bkx; const iy = -bky;           // the way the line comes in…
    // …and leaves
    if (Math.abs(Math.atan2(ix * oy - iy * ox, ix * ox + iy * oy)) < CORNER) continue;
    const cross = ix * oy - iy * ox;
    if (Math.abs(cross) < 1e-9) continue;
    const s = (mx * oy - my * ox) / cross;       // along the way in, from a
    const t = (mx * iy - my * ix) / cross;       // back along the way out, from b
    if (!(s > 0) || !(t < 0) || s > 2 * g || -t > 2 * g) continue;
    const x = ax + ix * s;
    const y = ay + iy * s;
    if (!clear(x, y)) continue;
    if (!out) out = loop.slice(0, (i + 1) * 2);
    out.push(x, y);
  }
  return out ?? loop;
}

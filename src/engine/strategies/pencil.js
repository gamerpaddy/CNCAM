// Pencil finishing: trace the creases a bigger cutter could not reach.
//
// A finishing pass with a ⌀6 ball leaves a fillet of radius 3 in every inside
// corner, however sharp the part is there. A pencil pass takes a smaller cutter
// down those corners and along those valleys, once, and leaves a fillet of its own
// radius — a far smaller one, in a fraction of the time a second full finish
// would take.
//
// What it traces is found, not drawn. The reference ball is slid over the surface
// from above wherever it can go; everything inside the ball comes away, so what is
// left at any point is the *lowest* the ball's underside reaches there, over every
// position that covers it. Where that stands above the part — an inside corner, a
// valley narrower than the ball — is metal the reference cutter left, and the
// height it stands there is how much. The line along the top of that residue is
// the crease, and the pencil cutter is settled into it: slid along the line until
// it is as low as it can go, which in a square corner puts it a radius from the
// wall with its tip on the floor, and in a V puts it on the bottom.
//
// Seen from above, like the other heightmap finishers: an undercut is not a
// crease it can see.

import { surfaceProbe } from '../../geom/heightmap.js';
import { createDropCutter } from '../../geom/drop-cutter.js';
import { thin, tracePaths } from '../../geom/skeleton.js';
import { prepareFinish, emitOrdered } from './parallel3d.js';
import { heldOff } from './surface-passes.js';
import { regionsActive } from '../regions.js';

/** How far round a crease may go on where it has come to a corner: a pocket's own, or a sharper or blunter one. */
const TURNS = [90, -90, 60, -60, 120, -120, 30, -30].map((degrees) => (degrees * Math.PI) / 180);

/**
 * Runs of cells put back together where a branch broke them.
 *
 * A thinned line is traced from junction to junction, and a crease throws a short
 * spur wherever the band beside it has a bump — so one ring comes back as dozens
 * of pieces. The spurs go first: a piece with a loose end and no longer than
 * `spur` cells says nothing about where the crease is. What is left is joined end
 * to end, the straightest way on at each meeting.
 */
function joinedRuns(runs, spur) {
  const near = (a, b) => Math.abs(a[0] - b[0]) <= 2 && Math.abs(a[1] - b[1]) <= 2;
  const ends = new Map();
  const at = ([i, j]) => `${i >> 2},${j >> 2}`;
  let left = runs.map((cells) => ({ cells }));
  const file = () => {
    ends.clear();
    for (const run of left) {
      for (const end of [run.cells[0], run.cells[run.cells.length - 1]]) {
        const key = at(end);
        if (!ends.has(key)) ends.set(key, []);
        ends.get(key).push(run);
      }
    }
  };
  const meeting = (cell, but) => {
    const found = new Set();
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        for (const run of ends.get(`${(cell[0] >> 2) + di},${(cell[1] >> 2) + dj}`) ?? []) {
          if (run === but || run.gone) continue;
          if (near(run.cells[0], cell) || near(run.cells[run.cells.length - 1], cell)) found.add(run);
        }
      }
    }
    return [...found];
  };
  file();
  left = left.filter((run) => {
    if (run.cells.length > spur) return true;
    const a = meeting(run.cells[0], run).length;
    const b = meeting(run.cells[run.cells.length - 1], run).length;
    // one by itself is no spur but a crease hardly longer than the band is wide
    return (a > 0) === (b > 0) && run.cells.length > 1;
  });
  file();
  const heading = (cells, from, step) => {
    const a = cells[from];
    const b = cells[Math.max(0, Math.min(cells.length - 1, from + 4 * step))];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
  };
  const out = [];
  for (const run of left.slice().sort((a, b) => b.cells.length - a.cells.length)) {
    if (run.gone) continue;
    run.gone = true;
    let cells = run.cells;
    for (let way = 0; way < 2; way++) {
      for (;;) {
        const end = cells[cells.length - 1];
        const back = heading(cells, cells.length - 1, -1);
        let next = null;
        let straightest = -0.2;       // a turn of more than about a right angle is another crease
        for (const other of meeting(end, null)) {
          for (const flip of [false, true]) {
            const o = flip ? other.cells.slice().reverse() : other.cells;
            if (!near(o[0], end)) continue;
            const on = heading(o, 0, 1);
            const straight = -(on[0] * back[0] + on[1] * back[1]);
            if (straight > straightest || (o.length < 3 && !next)) { straightest = Math.max(straight, straightest); next = { other, o }; }
          }
        }
        if (!next) break;
        next.other.gone = true;
        cells = cells.concat(next.o);
      }
      cells = cells.slice().reverse();
    }
    out.push(cells);
  }
  return out;
}

export function generatePencil({
  mesh, tool, params: given, stock, regions, earlier = null,
}) {
  const prepared = prepareFinish({
    mesh, tool, params: given, stock, regions, earlier,
    // the cutter is small and goes one place: its own width sets the grid
    stepOf: (t) => Math.max(0.05, t.diameter * 0.25),
    label: 'pencil finishing',
  });
  if (prepared.empty) return prepared.cl.finish();
  const {
    cl, params, r, tolerance, clearance, feedPlane, box, probe, link, stockToLeave,
  } = prepared;

  // The cutter whose leftovers these are. Auto is twice this one, which is the
  // usual finishing-to-pencil step; a bigger gap finds more, a smaller one less.
  const refDiameter = params.pencilRefDiameter > 0 ? params.pencilRefDiameter : tool.diameter * 2;
  if (!(refDiameter > tool.diameter * 1.05)) {
    cl.warn(`the reference cutter (⌀${refDiameter}) is no bigger than this one (⌀${tool.diameter}) — `
      + 'there is nothing a cutter of this size could clear that the other could not');
    return cl.finish();
  }
  const R = refDiameter / 2;
  // How much metal left has to be worth a pass. Below the tolerance it is not
  // metal, it is the model's own rounding.
  const minResidual = params.pencilMinResidual > 0
    ? params.pencilMinResidual : Math.max(0.02, tolerance * 2);

  const reference = createDropCutter(mesh, { type: 'ball', diameter: refDiameter });
  const surfaceAt = surfaceProbe(mesh);

  // --- the residue, on a grid fine enough to see it and coarse enough to afford ---
  const g = R / 8;
  const x0 = box.min[0];
  const y0 = box.min[1];
  const nx = Math.floor((box.max[0] - x0) / g) + 1;
  const ny = Math.floor((box.max[1] - y0) / g) + 1;
  if (nx * ny > 2_500_000) {
    cl.warn('pencil finishing: the area is too large for this reference cutter to measure — '
      + 'pick a region, or a larger reference diameter');
    return cl.finish();
  }
  const surf = new Float32Array(nx * ny).fill(-Infinity);
  const inside = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * g;
      const y = y0 + j * g;
      const k = j * nx + i;
      surf[k] = surfaceAt(x, y);
      // may the pencil be here at all — the window, the regions, the boundary
      if (Number.isFinite(surf[k])) inside[k] = probe(x, y)[2] === null ? 0 : 1;
    }
  }
  // what is left: the lowest the reference ball's underside gets to at each cell,
  // over every position it can take that covers it — the ones past the edge of the
  // part among them, where it comes down round the rim of a slope. Kept on the part,
  // it left a crease all round the foot of a plain dome.
  const reach = Math.ceil(R / g);
  const wide = nx + 2 * reach;
  const tip = new Float32Array(wide * (ny + 2 * reach));
  for (let j = 0, k = 0; j < ny + 2 * reach; j++) {
    for (let i = 0; i < wide; i++, k++) tip[k] = reference(x0 + (i - reach) * g, y0 + (j - reach) * g);
  }
  const rise = [];            // [di, dj, height of the ball above its own tip]
  for (let dj = -reach; dj <= reach; dj++) {
    for (let di = -reach; di <= reach; di++) {
      const d = Math.hypot(di * g, dj * g);
      if (d <= R) rise.push(di, dj, R - Math.sqrt(R * R - d * d));
    }
  }
  /**
   * How much lower the ball gets over cell (i, j) between the places it was tried at than
   * at the best of them, (di, dj) cells off: the bottom of the bowl through that place and
   * the eight round it. On a slope of 60 degrees the places alone are out by as much as a
   * real crease of a tenth of a millimetre, and every steep plain face had one.
   *
   * Only where the way the ball rides is smooth there. Where it bends upwards it is in a
   * corner, which is what is being looked for, and against a wall it jumps to the top of it.
   */
  const between = (i, j, di, dj) => {
    if (Math.max(Math.abs(di), Math.abs(dj)) >= reach) return 0;
    const at = (j + reach + dj) * wide + i + reach + di;
    const t = (a, b) => tip[at + b * wide + a];
    for (const [a, b] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
      if (!(t(a, b) + t(-a, -b) - 2 * t(0, 0) <= 0.2 * g * (a * a + b * b))) return 0;
    }
    const f = (a, b) => {
      const d = ((di + a) ** 2 + (dj + b) ** 2) * g * g;
      return d >= R * R ? NaN : t(a, b) + R - Math.sqrt(R * R - d);
    };
    const mid = f(0, 0);
    const fx = (f(1, 0) - f(-1, 0)) / 2;
    const fy = (f(0, 1) - f(0, -1)) / 2;
    const xx = f(1, 0) - 2 * mid + f(-1, 0);
    const yy = f(0, 1) - 2 * mid + f(0, -1);
    const xy = (f(1, 1) - f(-1, 1) - f(1, -1) + f(-1, -1)) / 4;
    const det = xx * yy - xy * xy;
    if (!(xx > 0) || !(det > 1e-12)) return 0;
    const dx = (xy * fy - yy * fx) / det;
    const dy = (xy * fx - xx * fy) / det;
    return Math.max(Math.abs(dx), Math.abs(dy)) <= 1 ? -(fx * dx + fy * dy) / 2 : 0;
  };
  /**
   * The same by trying places closer together, where the bowl is no answer: a face so
   * steep that the ball touches it near its own equator. Exact, and thirty times the
   * work, so it is asked only where what seems to be left could be the spacing's doing.
   */
  const closer = (i, j, di, dj, height) => {
    const x = x0 + i * g;
    const y = y0 + j * g;
    let [bx, by, best] = [di * g, dj * g, height];
    for (let stride = g / 2; stride > g / 20; stride /= 2) {
      const [cx, cy] = [bx, by];
      for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
        const ox = cx + a * stride;
        const oy = cy + b * stride;
        const d = ox * ox + oy * oy;
        if (d >= R * R) continue;
        const z = reference(x + ox, y + oy) + R - Math.sqrt(R * R - d);
        if (z < best && z > -Infinity) { best = z; bx = ox; by = oy; }
      }
    }
    return height - best;
  };
  const residue = new Float32Array(nx * ny);
  let peak = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (!inside[k]) continue;
      let envelope = Infinity;
      let best = -1;
      for (let n = 0; n < rise.length; n += 3) {
        const z = tip[(j + reach + rise[n + 1]) * wide + i + reach + rise[n]] + rise[n + 2];
        if (z < envelope && z > -Infinity) { envelope = z; best = n; }
      }
      if (best < 0) continue;
      let left = envelope - surf[k];
      if (left >= minResidual) {
        const less = left - between(i, j, rise[best], rise[best + 1]);
        left = less >= minResidual && left < g / 2
          ? Math.min(less, left - closer(i, j, rise[best], rise[best + 1], envelope)) : less;
      }
      if (left > 0) {
        residue[k] = left;
        if (left > peak) peak = left;
      }
    }
  }
  if (peak < minResidual) {
    cl.warn(`pencil finishing found nothing to clean: a ⌀${refDiameter} cutter leaves no more than `
      + `${peak.toFixed(3)}mm anywhere ${regionsActive(regions)
        ? 'the Regions tab, the clamps and the passes before it leave it to go' : 'on this part'}`);
    return cl.finish();
  }

  // --- the crease: the band of the residue, thinned to a line ---
  //
  // The middle of the band and not the ridge along the top of it. A ridge one cell
  // wide, picked out by comparing each cell with its neighbours, is unbroken where
  // the crease runs with the grid and crumbs everywhere else: the foot of
  // test-slope's dome and of clamp1's boss came out in a thousand pieces, none as
  // long as the cutter is wide, and neither was cut. Where along the slope the
  // middle falls does not matter: the cutter is settled from there.
  const band = new Uint8Array(nx * ny);
  for (let k = 0; k < band.length; k++) if (residue[k] >= minResidual) band[k] = 1;
  const runs = joinedRuns(tracePaths(thin(band, nx, ny), nx, ny), Math.max(3, Math.ceil(r / g)));

  // --- from the crease to where the pencil sits ---
  //
  // Along a line square to the crease the cutter's height comes down one side,
  // held up by one face, and runs on or climbs held up by the other, and where the
  // one hands over to the other is where it touches both: a radius off the wall in
  // a square corner, the bottom in a V. That is the sharpest bend upward in the
  // profile, whichever way the ground itself is tilted. The lowest place, which is
  // what used to be looked for, is that only on a level floor: on clamp1's spiral it
  // wandered a millimetre downhill and back from one cell to the next.
  //
  // Either side of the middle of the band is looked at on its own: a channel the
  // reference cutter did not fit into has a corner along both of its walls.
  //
  // Far enough either way for the corner of a pocket, where both walls hold the
  // cutter off: √2 radii.
  const search = 1.45 * r + g;
  const hair = Math.min(0.006, tolerance);
  const heightAt = (x, y) => { const z = probe(x, y)[2]; return z === null ? Infinity : z; };
  /** Less of a bend than this (about 9 degrees) is one facet of a curve meeting the next. */
  const BEND = 0.15;
  const settle = (qx, qy, ux, uy, within = search) => {
    let centre = g / 2;
    let from = -1;
    let to = Math.ceil(within / (g / 2));
    let found = false;
    for (let stride = g / 2; ; stride /= 4) {
      const z = [];
      for (let k = from - 1; k <= to + 1; k++) z.push(heightAt(qx + ux * (centre + k * stride), qy + uy * (centre + k * stride)));
      let best = 0;
      let most = BEND;
      for (let k = from; k <= to; k++) {
        const n = k - from + 1;
        if (!Number.isFinite(z[n])) continue;
        // off the edge of what may be cut the ground is taken to go on level
        const a = Number.isFinite(z[n - 1]) ? z[n - 1] : z[n];
        const b = Number.isFinite(z[n + 1]) ? z[n + 1] : z[n];
        const bend = (a + b - 2 * z[n]) / stride;
        if (bend > most) { most = bend; best = k; found = true; }
      }
      if (!found) return null;
      centre += best * stride;
      if (stride < 0.004) break;
      from = -5;
      to = 5;
    }
    const x = qx + ux * centre;
    const y = qy + uy * centre;
    // the way off whatever is steeper of the two, for `heldOff`
    const up = heightAt(x + ux * 0.02, y + uy * 0.02) - heightAt(x - ux * 0.02, y - uy * 0.02);
    const way = up > 0 ? -1 : 1;
    return [x, y, heightAt(x, y), ux * way, uy * way, centre];
  };
  // On the ground the settled places are on: a crease climbs with its floor, and
  // the cutter must not come up the wall beside it to get from one to the next.
  const floorAt = (x, y, from) => {
    const z = heightAt(x, y);
    return z <= from + r / 2 ? z : null;
  };
  const creased = (x, y) => {
    const i0 = Math.round((x - x0) / g);
    const j0 = Math.round((y - y0) / g);
    const n = Math.ceil((1.45 * r) / g);
    for (let j = Math.max(0, j0 - n); j <= Math.min(ny - 1, j0 + n); j++) {
      for (let i = Math.max(0, i0 - n); i <= Math.min(nx - 1, i0 + n); i++) if (band[j * nx + i]) return true;
    }
    return false;
  };
  // --- every place the cutter settles at, whichever way it was come by ---
  const places = [];          // [x, y, z, the way off the steeper face, …]
  for (const run of runs) {
    for (let n = 0; n < run.length; n++) {
      // which way the crease runs here, over a few cells of it: from one cell to
      // the next it only ever runs in eighths of a turn
      const a = run[Math.max(0, n - 4)];
      const b = run[Math.min(run.length - 1, n + 4)];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 1e-9) continue;
      const ux = -(b[1] - a[1]) / len;
      const uy = (b[0] - a[0]) / len;
      const x = x0 + run[n][0] * g;
      const y = y0 + run[n][1] * g;
      const highest = surf[run[n][1] * nx + run[n][0]] + stockToLeave + r;
      for (const p of [settle(x, y, ux, uy), settle(x, y, -ux, -uy)]) if (p && p[2] <= highest) places.push(p);
    }
  }

  /**
   * The places put in order: from one to the nearest ahead, the straightest way on.
   *
   * Not in the order of the cells they were settled from. The thinned line has a spur at
   * every bump of the band and is in pieces where they branch, so that order went back
   * over itself — once more round a quarter of a plain round pocket.
   */
  const cells = new Map();
  const cellOf = (v) => Math.floor(v / g);
  places.forEach((p, n) => {
    const key = `${cellOf(p[0])},${cellOf(p[1])}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(n);
  });
  const of = new Int32Array(places.length);    // the line a place went to, from 1
  let now = 0;
  const around = (p, within, visit) => {
    const n = Math.ceil(within / g);
    for (let j = -n; j <= n; j++) {
      for (let i = -n; i <= n; i++) {
        for (const k of cells.get(`${cellOf(p[0]) + i},${cellOf(p[1]) + j}`) ?? []) {
          const d = Math.hypot(places[k][0] - p[0], places[k][1] - p[1]);
          if (d <= within && Math.abs(places[k][2] - p[2]) <= Math.max(3 * d, hair)) visit(k, d);
        }
      }
    }
  };
  const take = (p) => around(p, 0.6 * g, (k) => { of[k] ||= now; });
  /** Which way a line is going at its end, over the last few cells of it. */
  const headed = (line) => {
    const end = line[line.length - 1];
    for (let n = line.length - 2; n >= 0; n--) {
      const len = Math.hypot(end[0] - line[n][0], end[1] - line[n][1]);
      if (len >= 2 * g || (n === 0 && len > 1e-6)) return [(end[0] - line[n][0]) / len, (end[1] - line[n][1]) / len];
    }
    return null;
  };
  const gather = (line) => {
    for (;;) {
      const end = line[line.length - 1];
      const way = headed(line);
      let next = -1;
      let least = Infinity;
      around(end, 4 * g, (k, d) => {
        if (of[k] || d < 1e-9) return;
        const on = way ? ((places[k][0] - end[0]) * way[0] + (places[k][1] - end[1]) * way[1]) / d : 1;
        // round a corner it may go, back it may not; over a gap only straight on
        if (on < (d > 2 * g ? 0.8 : -0.2)) return;
        const cost = d * (2 - on);
        if (cost < least) { least = cost; next = k; }
      });
      if (next < 0) return;
      line.push(places[next]);
      take(places[next]);
    }
  };
  /**
   * On from the end of a line to the end of the crease it is in.
   *
   * Thinning takes half the width of the band off its ends as it does off its sides:
   * about the radius of this cutter, at either end of every crease that runs out at an
   * edge of the part. A round cutter is down in the corner only where its axis is, so
   * the foot of an open step kept that much of what the bigger cutter had left.
   *
   * And round the corner, where it ends in one: the short side of a small pocket is all
   * corner to the band, and nothing settled along it.
   */
  const onward = (line) => {
    let stride = g / 2;
    let way = headed(line);
    let side = 0;               // where the side it is on began
    for (let gone = 0; way && gone < R + g;) {
      const end = line[line.length - 1];
      // the same corner, no more than a cell to either side, with the part under it still
      // and the way there neither up a wall nor down one
      const next = ([ux, uy]) => {
        const x = end[0] + ux * stride;
        const y = end[1] + uy * stride;
        const p = settle(x + uy * g, y - ux * g, -uy, ux, 2 * g) ?? settle(x - uy * g, y + ux * g, uy, -ux, 2 * g);
        return p && Math.hypot(p[0] - x, p[1] - y) <= g && Math.abs(p[2] - end[2]) <= 3 * stride
          && p[2] <= surfaceAt(p[0], p[1]) + stockToLeave + r && creased(p[0], p[1]) ? p : null;
      };
      let p = next(way);
      if (!p) {
        if (stride > 0.04) { stride /= 2; continue; }
        stride = g / 2;
        const before = way;
        for (const turn of TURNS) {
          const [c, s] = [Math.cos(turn), Math.sin(turn)];
          way = [before[0] * c - before[1] * s, before[0] * s + before[1] * c];
          p = next(way);
          // that way and no other: what is found may be the side it has just come along
          const gone = p ? Math.hypot(p[0] - end[0], p[1] - end[1]) : 0;
          if (gone > stride / 2 && (p[0] - end[0]) * way[0] + (p[1] - end[1]) * way[1] > 0.9 * gone) break;
          p = null;
        }
        if (!p) return;
        side = line.length - 1;
      }
      line.push(p);
      gone += stride;
      // up to another line, or round to where this one began
      let met = line.slice(0, -12).some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 0.6 * g && Math.abs(p[2] - q[2]) < r / 2);
      around(p, 0.6 * g, (k) => { met ||= of[k] !== now && of[k] > 0; });
      if (met) return;
      way = headed(line.slice(side));
    }
  };
  const lengthOf = (line) => {
    let long = 0;
    for (let n = 1; n < line.length; n++) long += Math.hypot(line[n][0] - line[n - 1][0], line[n][1] - line[n - 1][1]);
    return long;
  };
  const paths = [];
  for (let n = 0; n < places.length; n++) {
    if (of[n]) continue;
    now++;
    const line = [places[n]];
    take(places[n]);
    for (let end = 0; end < 2; end++) {
      gather(line);
      line.reverse();
    }
    for (let end = 0; end < 2; end++) {
      onward(line);
      line.reverse();
    }
    // a crease shorter than the cutter is a speck, not a corner
    if (lengthOf(line) < tool.diameter) continue;
    for (const path of heldOff(line, hair, floorAt)) if (lengthOf(path) >= r) paths.push(path);
  }

  if (paths.length === 0) {
    // the creases are on ground it may cut, so no region is to blame
    cl.warn(`pencil finishing found creases, but a ⌀${tool.diameter} cutter does not get down into any of them — `
      + 'a smaller one may; otherwise check Top Z and Bottom Z');
    return cl.finish();
  }
  cl.info(`${paths.length} crease${paths.length === 1 ? '' : 's'} traced, the worst leaving `
    + `${peak.toFixed(2)}mm after a ⌀${refDiameter} cutter${stockToLeave > 0 ? `, ${stockToLeave}mm left on` : ''}`);
  emitOrdered(cl, paths, { clearance, feedPlane, link });
  return cl.finish();
}

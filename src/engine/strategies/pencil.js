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
import { regionRefusal } from '../regions.js';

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
    return a > 0 && b > 0;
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
  const tip = new Float32Array(nx * ny).fill(-Infinity);
  const inside = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * g;
      const y = y0 + j * g;
      const k = j * nx + i;
      surf[k] = surfaceAt(x, y);
      if (!Number.isFinite(surf[k])) continue;
      tip[k] = reference(x, y);
      // may the pencil be here at all — the window, the regions, the boundary
      inside[k] = probe(x, y)[2] === null ? 0 : 1;
    }
  }
  // what is left: the lowest the reference ball's underside gets to at each cell,
  // over every position it can take that covers it
  const reach = Math.ceil(R / g);
  const rise = [];            // [di, dj, height of the ball above its own tip]
  for (let dj = -reach; dj <= reach; dj++) {
    for (let di = -reach; di <= reach; di++) {
      const d = Math.hypot(di * g, dj * g);
      if (d <= R) rise.push(di, dj, R - Math.sqrt(R * R - d * d));
    }
  }
  const residue = new Float32Array(nx * ny);
  let peak = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (!inside[k] || !Number.isFinite(surf[k])) continue;
      let envelope = Infinity;
      for (let n = 0; n < rise.length; n += 3) {
        const ii = i + rise[n];
        const jj = j + rise[n + 1];
        if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
        const t = tip[jj * nx + ii];
        if (t === -Infinity) continue;
        const z = t + rise[n + 2];
        if (z < envelope) envelope = z;
      }
      const left = envelope - surf[k];
      if (Number.isFinite(envelope) && left > 0) {
        residue[k] = left;
        if (left > peak) peak = left;
      }
    }
  }
  if (peak < minResidual) {
    cl.warn(`pencil finishing found nothing to clean: a ⌀${refDiameter} cutter leaves no more than `
      + `${peak.toFixed(3)}mm anywhere on this part`);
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
  const settle = (qx, qy, ux, uy) => {
    let centre = g / 2;
    let from = -1;
    let to = Math.ceil(search / (g / 2));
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
  const minLength = tool.diameter;
  const paths = [];
  for (const run of runs) {
    // a crease shorter than the cutter is a speck, not a corner
    if (run.length * g < minLength) continue;
    // each side's line, in the stretches it holds together over
    const sides = [[], []];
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
      const settled = [settle(x, y, ux, uy), settle(x, y, -ux, -uy)];
      // one corner seen from both sides is one corner
      if (settled[0] && settled[1] && settled[0][5] + settled[1][5] < g) settled[1] = null;
      settled.forEach((p, side) => {
        if (!p || !(p[2] <= highest)) return;
        const pieces = sides[side];
        const line = pieces[pieces.length - 1];
        const last = line?.[line.length - 1];
        if (last && Math.hypot(p[0] - last[0], p[1] - last[1]) <= 4 * g) line.push(p);
        else pieces.push([p]);
      });
    }
    for (const settled of sides.flat()) {
      for (const path of heldOff(settled, hair, floorAt)) {
        let long = 0;
        for (let n = 1; n < path.length; n++) long += Math.hypot(path[n][0] - path[n - 1][0], path[n][1] - path[n - 1][1]);
        if (long >= minLength / 2) paths.push(path);
      }
    }
  }

  if (paths.length === 0) {
    const why = regionRefusal(regions, r, tolerance);
    cl.warn(why
      ? `pencil finishing produced no passes — ${why}`
      : 'pencil finishing found creases but the cutter cannot be set into any of them — '
        + 'check Top Z and Bottom Z');
    return cl.finish();
  }
  cl.info(`${paths.length} crease${paths.length === 1 ? '' : 's'} traced, the worst leaving `
    + `${peak.toFixed(2)}mm after a ⌀${refDiameter} cutter${stockToLeave > 0 ? `, ${stockToLeave}mm left on` : ''}`);
  emitOrdered(cl, paths, { clearance, feedPlane, link });
  return cl.finish();
}

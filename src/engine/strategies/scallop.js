// Constant-scallop finishing: passes spaced along the *surface*, so the cusp
// between them is the same height everywhere on the part.
//
// A raster steps a fixed distance across the plan view. On a flat floor that
// is the distance between its passes; on a steep wall the same plan step is a
// far longer way along the surface, and the cusp it leaves is far taller — so a
// raster finishing a ramp and a dome is smooth on the one and ridged on the
// other, whatever stepover was asked for. Spacing the passes by distance
// *along the surface* is the fix, and it is what this does.
//
//   spacing   a ball of radius R leaves a cusp of height h between passes s apart
//             where  h = R − √(R² − (s/2)²), so  s = 2·√(2Rh − h²). The height
//             is what is asked for; the spacing follows from the cutter.
//   passes    the distance from the edge of the machinable area, measured over the
//             surface (not across the plan), is a field; its contours at s/2, 3s/2,
//             5s/2 … are the passes. Each is at the same surface distance from
//             the last, which is the whole point. Where the edge is the foot of a
//             wall the first pass is the foot itself, and the rest count from it.
//   middle    contours coming in from two sides meet, and what is between the
//             last of each can be nearly two spacings wide: a line down the middle
//             of it is the last pass.
//
// Seen from above like the other heightmap finishers, so an undercut is not
// finished, and the tool is dropped on the same surface and judged by the same
// links as the parallel pass (see parallel3d.js prepareFinish).

import { missedPlaces, noteMissed } from '../standing.js';
import { surfaceProbe } from '../../geom/heightmap.js';
import { thin, tracePaths } from '../../geom/skeleton.js';
import {
  prepareFinish, emitPath, emitLaps, noteLeftOut,
} from './parallel3d.js';
import {
  DOING, SQUARES, surveySurface, bridgesOf, wallFeet, straightened, laidOver,
} from './surface-passes.js';
import { lastXY } from '../cl.js';
import { regionRefusal } from '../regions.js';

/** The spacing a ball of radius R leaves a cusp of height h at, mm. */
export function scallopSpacing(R, h) {
  if (!(R > 0) || !(h > 0)) return 0;
  const k = Math.min(h, R);
  return 2 * Math.sqrt(2 * R * k - k * k);
}

/** The cutter's radius where it meets the work: a ball's, a bull's corner. */
export function scallopRadius(tool) {
  if (tool.type === 'ball') return tool.diameter / 2;
  if (tool.type === 'bull') return Math.min(tool.cornerRadius || 0, tool.diameter / 2);
  return 0;
}

// the sixteen moves of a grid step and a knight's move: the straight-line error of
// a path over a grid falls from 8% with eight neighbours to under 3% with these
const STEPS = [];
for (let dj = -2; dj <= 2; dj++) {
  for (let di = -2; di <= 2; di++) {
    if ((di === 0 && dj === 0) || Math.abs(di) === 2 && Math.abs(dj) === 2) continue;
    // keep a move only when no shorter move is in the same direction
    const gcd = (a, b) => (b === 0 ? Math.abs(a) : gcd(b, a % b));
    if (gcd(di, dj) !== 1) continue;
    STEPS.push([di, dj]);
  }
}

export function generateScallop({
  mesh, tool, params: given, stock, regions, earlier = null,
}) {
  const R = scallopRadius(tool);
  if (!(R > 0)) {
    const cl = prepareFinish({
      mesh, tool, params: given, stock, regions, earlier, label: 'scallop finishing',
    }).cl;
    cl.toolChange(tool.number);
    cl.warn('scallop finishing needs a ball or a bull-nose cutter: a flat end mill has no radius to leave a '
      + 'scallop of, so its cusp is the stepover itself — use parallel finishing');
    return cl.finish();
  }
  const height = given.scallopHeight > 0 ? given.scallopHeight : 0.02;
  // The field is measured along the steps of a grid, which can only make a way
  // longer than it is: the passes come out up to 3% closer than this, never wider.
  const spacing = Math.max(0.05, Math.min(tool.diameter * 0.9, scallopSpacing(R, height)));
  const prepared = prepareFinish({
    mesh, tool, params: given, stock, regions, earlier, stepOf: () => spacing, label: 'scallop finishing',
    skipFinished: true,
  });
  if (prepared.empty) return prepared.cl.finish();
  // `visitAll` is the whole surface and `visit` is what is left to cut of it. The
  // distance field is spaced over the former, so the passes that remain are
  // exactly where they would have been — leaving a faced top out of the field
  // would make its edge a boundary and move every contour on the dome beside it.
  const {
    cl, clear, r, tolerance, clearance, feedPlane, box, visit, visitAll, link, leftOut, stockToLeave, standing,
  } = prepared;

  // --- the surface, on a grid no finer than the spacing can use ---
  const survey = surveySurface({ visit: visitAll, box, step: spacing / 2 });
  const {
    nx, ny, x0, y0, h, z, doing,
  } = survey;
  const feet = wallFeet({ visit, survey, radius: r, tolerance });
  const bridges = bridgesOf(survey, r);
  const N = nx * ny;
  // `on` is where the cutter may go at all; `part` is the part's own surface,
  // which is what the distance is measured over. The tool's differs wherever it is
  // held off by something — at the foot of a steep face the tool's height climbs
  // while the surface it is cutting stays put — and spacing the passes over the
  // tool's path rather than over the part is what left rings of uncut ground round
  // the foot of the dome in the first version.
  const on = new Uint8Array(N);
  const part = new Float32Array(N);
  const under = surfaceProbe(mesh);
  for (let k = 0; k < N; k++) {
    if (doing[k] === DOING.FINISHING) {
      on[k] = 1;
      const ground = under(x0 + (k % nx) * h, y0 + Math.floor(k / nx) * h) + stockToLeave;
      part[k] = Number.isFinite(ground) ? ground : z[k];
    } else if (bridges[k] >= z[k] - spacing) {
      on[k] = 1;
      z[k] = Math.max(z[k], bridges[k]);
      part[k] = z[k];
    }
  }

  // --- how far each place is from the edge, over the surface ---
  const dist = new Float64Array(N).fill(Infinity);
  const seeds = [];
  // how far from a node the edge is, on the way to a neighbour that is past it: a
  // field started from "half a cell, say" has the grid's own staircase for an edge,
  // and every pass after the first is as jagged as the first
  const toEdge = (k, d) => {
    const x = x0 + (k % nx) * h; const y = y0 + Math.floor(k / nx) * h;
    const dx = Math.abs(d) === 1 ? Math.sign(d) : 0;
    const dy = Math.abs(d) === 1 ? 0 : Math.sign(d);
    let lo = 0;
    let hi = h;
    for (let n = 0; n < 6; n++) {
      const mid = (lo + hi) / 2;
      const p = visitAll(x + dx * mid, y + dy * mid);
      if (p[2] !== null && visitAll.doing === DOING.FINISHING) lo = mid; else hi = mid;
    }
    return hi;
  };
  for (let k = 0; k < N; k++) {
    if (!on[k]) continue;
    let foot = false;
    const off = [Infinity, Infinity];      // along x, along y
    for (const d of [1, -1, nx, -nx]) {
      if (on[k + d]) continue;
      const axis = Math.abs(d) === 1 ? 0 : 1;
      off[axis] = Math.min(off[axis], doing[k] === DOING.FINISHING ? toEdge(k, d) : h / 2);
      if (doing[k + d] === DOING.PASSING && z[k + d] > z[k] + Math.max(0.05, 2 * tolerance)) foot = true;
    }
    if (off[0] === Infinity && off[1] === Infinity) continue;
    // square to the edge, where it is met both ways
    const near = off[0] === Infinity ? off[1] : off[1] === Infinity ? off[0]
      : (off[0] * off[1]) / Math.max(1e-9, Math.hypot(off[0], off[1]));
    // the pass that would be half a spacing in from the foot of a wall is the foot
    dist[k] = near + (foot ? spacing / 2 : 0);
    seeds.push(k);
  }
  if (seeds.length === 0) {
    cl.warn('scallop finishing has no surface to cover: check Top Z, Bottom Z and the regions');
    return cl.finish();
  }
  /**
   * The length of a step as the cusp sees it. Two passes `s` apart over a surface
   * curving away with radius ρ leave a cusp of s²/8 · (1/R + 1/ρ), and the cutter's
   * own centre goes s(1 + R/ρ) between them: so the cusp is that of the geometric
   * mean of the two on a flat. In a hollow it would come out shorter, and there the
   * surface's own length is kept.
   */
  const stepLength = (k, m, flat) => {
    const dp = part[m] - part[k];
    const dt = z[m] - z[k];
    const surface = Math.sqrt(flat + dp * dp);
    const centre = Math.sqrt(flat + dt * dt);
    return centre > surface ? Math.sqrt(surface * centre) : surface;
  };
  spread({ dist, seeds, on, nx, h, stepLength });
  // the grid has its own sixteen directions, and a contour of the field as it comes
  // changes its mind between them: what is left of that after two averagings is
  // under a hundredth of the spacing
  smooth(dist, on, nx, ny, 2, h * 0.08);
  let reach = 0;
  for (let k = 0; k < N; k++) if (on[k] && dist[k] > reach && dist[k] < Infinity) reach = dist[k];

  // --- the contours: one pass at half a spacing, then at every spacing after ---
  const levels = Math.floor((reach - spacing / 2) / spacing) + 1;
  if (levels > 4000) {
    cl.warn(`scallop finishing would need ${levels} passes — a taller scallop or a smaller area keeps it sensible`);
    return cl.finish();
  }
  const lines = contoursOf({ dist, on, nx, ny, x0, y0, h, first: spacing / 2, spacing, levels });
  lines.push(...middles({
    dist, on, nx, ny, x0, y0, h, first: spacing / 2, spacing, stepLength,
  }));

  // --- and down onto the surface ---
  const heightAt = (x, y) => {
    const p = visit(x, y);
    if (p[2] === null) return p;
    if (visit.doing === DOING.PASSING) {
      const k = Math.round((y - y0) / h) * nx + Math.round((x - x0) / h);
      if (bridges[k] > p[2]) return [x, y, bridges[k], false];
    }
    return p;
  };
  const walk = { coarse: Math.min(spacing, r / 2), fine: Math.max(0.02, tolerance), tolerance };
  // the field's own grain, taken out in plan: a twentieth of the spacing either way
  // is a hundredth of the cusp
  const grain = Math.min(0.02, spacing / 20);
  const paths = [];
  for (const { points, closed } of lines) {
    const pieces = laidOver(straightened(points, grain), heightAt, walk);
    for (const piece of pieces) paths.push({ points: piece, closed: closed && pieces.whole });
  }

  if (paths.length === 0 && feet.length === 0) {
    if (noteLeftOut(cl, leftOut(), { cutAnything: false, what: 'scallop finishing' })) {
      return cl.finish();
    }
    const why = regionRefusal(regions, r, tolerance);
    cl.warn(why
      ? `scallop finishing produced no passes — ${why}`
      : 'scallop finishing produced no passes — check Top Z and Bottom Z');
    return cl.finish();
  }
  cl.info(`${levels} passes ${spacing.toFixed(3)}mm apart along the surface — a ${height}mm scallop `
    + `from a ⌀${tool.diameter} cutter of radius ${R}`);
  noteLeftOut(cl, leftOut(), { cutAnything: true, what: 'scallop finishing' });

  const state = { cutting: false, at: null, gap: false };
  const context = { clearance, feedPlane, link };
  for (const path of nearestFirst(paths)) emitPath(cl, path, state, context);
  emitLaps(cl, feet, state, context, { visit, r });
  if (state.cutting) cl.rapid(...lastXY(cl), clearance);
  noteMissed(cl, missedPlaces(standing, {
    tool, leftover: clear.leftover, bottom: prepared.params.bottomZ, ground: under,
  }), { tool });
  return cl.finish();
}

/**
 * Shortest distance over the grid from the seeds, whose own distances are already
 * in `dist`.
 *
 * Nodes are taken from bins a grid step wide rather than from a heap: within a bin
 * the order does not matter as long as one that is bettered goes round again, and
 * that is a push and a pop instead of twenty comparisons — a quarter of the time.
 */
function spread({ dist, seeds, on, nx, h, stepLength }) {
  const bins = [];
  const put = (k, d) => { const b = (d / h) | 0; (bins[b] ??= []).push(k, d); };
  for (const k of seeds) put(k, dist[k]);
  const steps = STEPS.map(([di, dj]) => [dj * nx + di, (di * di + dj * dj) * h * h, di, dj]);
  for (let b = 0; b < bins.length; b++) {
    const bin = bins[b];
    if (!bin) continue;
    for (let n = 0; n < bin.length; n += 2) {
      const k = bin[n];
      const d = bin[n + 1];
      if (d > dist[k]) continue;
      for (const [by, flat, di, dj] of steps) {
        const m = k + by;
        if (!on[m]) continue;
        // a knight's move goes between two nodes, and neither may be a gap
        if (flat > 4 * h * h && !(on[k + (di >> 1) + (dj >> 1) * nx] && on[k + ((di + 1) >> 1) + ((dj + 1) >> 1) * nx])) continue;
        const to = d + stepLength(k, m, flat);
        if (to < dist[m]) { dist[m] = to; put(m, to); }
      }
    }
    bins[b] = null;
  }
}

/** Each node the mean of itself and its neighbours, where it has all four and is no crest. */
function smooth(field, on, nx, ny, times, crest) {
  let from = field;
  let to = new Float64Array(field);
  for (let n = 0; n < times; n++) {
    for (let j = 1; j < ny - 1; j++) {
      for (let i = 1; i < nx - 1; i++) {
        const k = j * nx + i;
        if (!(on[k] && on[k - 1] && on[k + 1] && on[k - nx] && on[k + nx])) { to[k] = from[k]; continue; }
        const mean = (4 * from[k] + from[k - 1] + from[k + 1] + from[k - nx] + from[k + nx]) / 8;
        // the crest down the middle stays: taken off, the last pass goes with it
        to[k] = from[k] - mean > crest ? from[k] : mean;
      }
    }
    [from, to] = [to, from];
  }
  if (from !== field) field.set(from);
}

/**
 * The contours of the field at every level at once: for each cell of four nodes
 * every level that falls in its range crosses it, so one sweep sorts the crossings
 * into their levels without a pass over the grid per level.
 */
function contoursOf({ dist, on, nx, ny, x0, y0, h, first, spacing, levels }) {
  const next = Array.from({ length: Math.max(0, levels) }, () => new Map());
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i;
      if (!(on[a] && on[a + 1] && on[a + nx] && on[a + nx + 1])) continue;
      const da = dist[a]; const db = dist[a + 1]; const dc = dist[a + nx + 1]; const dd = dist[a + nx];
      const lo = Math.min(da, db, dc, dd);
      const hi = Math.max(da, db, dc, dd);
      if (!(hi < Infinity) || hi - lo < 1e-12) continue;
      const from = Math.max(0, Math.ceil((lo - first) / spacing));
      const to = Math.min(levels - 1, Math.floor((hi - first) / spacing));
      if (from > to) continue;
      const e = [2 * a, 2 * (a + 1) + 1, 2 * (a + nx), 2 * a + 1];
      for (let k = from; k <= to; k++) {
        const level = first + k * spacing;
        const code = (da > level ? 1 : 0) | (db > level ? 2 : 0) | (dc > level ? 4 : 0) | (dd > level ? 8 : 0);
        for (const [p, q] of SQUARES[code]) next[k].set(e[p], e[q]);
      }
    }
  }
  const out = [];
  next.forEach((follow, k) => {
    const level = first + k * spacing;
    const place = (edge) => {
      const p = edge >> 1;
      const q = edge & 1 ? p + nx : p + 1;
      const t = (level - dist[p]) / (dist[q] - dist[p]);
      const i = p % nx; const j = (p - i) / nx;
      return edge & 1 ? [x0 + i * h, y0 + (j + t) * h] : [x0 + (i + t) * h, y0 + j * h];
    };
    // a line that starts somewhere is walked from there; what is left are loops
    const arrived = new Set(follow.values());
    const starts = [...follow.keys()].filter((edge) => !arrived.has(edge));
    for (const start of [...starts, ...follow.keys()]) {
      if (!follow.has(start)) continue;
      const points = [];
      let edge = start;
      for (;;) {
        points.push(place(edge));
        const to = follow.get(edge);
        if (to === undefined) break;
        follow.delete(edge);
        edge = to;
      }
      if (points.length > 2) out.push({ points, closed: edge === start });
    }
  });
  return out;
}

/**
 * The line down the middle of what no contour comes near enough to: where the
 * passes from two sides meet with more than a spacing left between them, and in
 * the middle of an area too small for a contour at all.
 */
function middles({ dist, on, nx, ny, x0, y0, h, first, spacing, stepLength }) {
  const N = nx * ny;
  const from = new Float64Array(N).fill(Infinity);
  const seeds = [];
  for (let k = 0; k < N; k++) {
    if (!on[k] || !(dist[k] < Infinity)) continue;
    const band = Math.floor((dist[k] - first) / spacing);
    for (const d of [1, -1, nx, -nx]) {
      const m = k + d;
      if (!on[m] || !(dist[m] < Infinity)) continue;
      const other = Math.floor((dist[m] - first) / spacing);
      if (other === band) continue;
      const level = first + Math.max(band, other) * spacing;
      from[k] = Math.min(from[k], Math.abs(dist[k] - level));
    }
    // the edge itself is as good as a contour to what is beside it, half as far off
    if (dist[k] < first) from[k] = Math.min(from[k], first - dist[k]);
    if (from[k] < Infinity) seeds.push(k);
  }
  spread({ dist: from, seeds, on, nx, h, stepLength });
  const bare = new Uint8Array(N);
  let any = false;
  // Half a spacing is what a contour answers for. A little over it is the field's own
  // grain, and a line for each speck of that is two minutes of air on test-slope.
  for (let k = 0; k < N; k++) if (on[k] && dist[k] < Infinity && from[k] > spacing * 0.64) { bare[k] = 1; any = true; }
  if (!any) return [];
  const out = [];
  for (const run of tracePaths(thin(bare, nx, ny), nx, ny)) {
    const points = run.map(([i, j]) => [x0 + i * h, y0 + j * h]);
    // one node on its own still wants the cutter brought down on it
    if (points.length === 1) points.push([points[0][0] + h / 4, points[0][1]]);
    out.push({ points, closed: false });
  }
  return out;
}

/**
 * Paths in the order that keeps the way between them short, a loop entered at the
 * place nearest the end of the one before it.
 */
function nearestFirst(paths) {
  const left = paths.map((path) => {
    const { points, closed } = path;
    // a loop may be entered anywhere, but a dozen places in the round will do
    const stride = closed ? Math.max(1, Math.floor(points.length / 48)) : points.length - 1;
    const doors = [];
    for (let n = 0; n < points.length; n += Math.max(1, stride)) doors.push(n);
    return { ...path, doors };
  });
  const out = [];
  let at = null;
  while (left.length) {
    let best = 0;
    let door = 0;
    let nearest = Infinity;
    if (at) {
      for (let n = 0; n < left.length; n++) {
        const { points, doors } = left[n];
        for (const k of doors) {
          const d = (points[k][0] - at[0]) ** 2 + (points[k][1] - at[1]) ** 2;
          if (d < nearest) { nearest = d; best = n; door = k; }
        }
      }
    }
    const { points, closed } = left[best];
    left[best] = left[left.length - 1];
    left.pop();
    let path = points;
    if (closed && door > 0 && door < points.length - 1) path = [...points.slice(door), ...points.slice(1, door + 1)];
    else if (!closed && door > 0) path = points.slice().reverse();
    out.push(path);
    at = path[path.length - 1];
  }
  return out;
}

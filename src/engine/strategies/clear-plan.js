// Which ground each level of a Z-level rough has to cut, and in what order.
//
// The levels themselves come from stock.js `depthLevelsFor`: the depth shared
// out evenly, and one more level at each of the part's flats. A level used to
// clear the whole of the area the cutter may stand in at its depth, whatever
// the levels either side of it were about to do. That is right for the even
// ones and mostly waste for the others: a level put in to finish a boss's top
// 0.7mm down took 0.7mm off the entire billet as well, ground the next level
// was going to take 2.2mm deeper anyway in one ordinary bite. On the step plate
// five of the twelve levels were like that, 9.3m of a 15.7m program.
//
// What a level is *for* is the ground no deeper level reaches. So the levels
// are told apart. Some are cut whole — as few of them as the stepdown allows,
// chosen for the least area — and each of the ones between two of those cuts
// only the ground the level below it leaves standing. Every column of the billet
// is still taken down through steps no deeper than the stepdown, and ends at
// exactly the level it ended at before: the surface left behind is the same one.
//
// The ones between are cut *after* the whole level below them, not before. By
// then the ground round them is gone, so what they have to cut is an island
// standing in the open, entered from its side like a billet of its own, instead
// of a patch of a flat face that has to be ramped into and slotted across.

import {
  offsetLoops, diffLoops, intersectLoops, loopArea, unionWithHoles,
} from '../../geom/clipper.js';
import { pointInLoops, distanceToLoops } from '../../geom/inside.js';
import { stockOutline } from '../stock.js';

/** The thinnest wall of standing metal worth a pass, in mm: less is two drawings of one line. */
const FILM = 0.02;

/** What opening a piece costs over cutting it, in mm of cutting — an entry and a way out. */
const PIECE_COST = 30;

/**
 * @param levels [{ z, region }], shallowest first, none of them empty — `region`
 *   where the tool centre may go at that depth
 * @param options.top how high the metal stands where the first of them comes in
 * @param options.stepdown the most any column may be cut at once
 * @returns { stages, nested }: `stages` in cutting order, each
 *   `{ level, floors }` — a level cut whole, by index, and the levels above it
 *   (deepest first) of which only `metal`, the ground the level below leaves, is
 *   to be cut; `nested` whether each level's region lies inside the one above
 *   it, which is what makes "the level above cleared this" true of every column
 */
export function planLevels(levels, {
  top, stepdown, radius, tolerance, step,
}) {
  const n = levels.length;
  if (n === 0) return { stages: [], nested: true };
  const film = Math.max(FILM, 2 * tolerance);
  const thin = (loops) => loops.length === 0
    || offsetLoops(loops, -film / 2, tolerance).length === 0;
  const area = (loops) => loops.reduce((sum, loop) => sum + loopArea(loop), 0);

  // Does each level lie inside the one above it? A part only gets wider going
  // down, so it does — until rest machining comes into it: an earlier pass
  // cleared more ground near the top than near the bottom, and what is left for
  // this one can *open out* on the way down. The levels there are cut whole, in
  // turn, as they always were.
  const inside = levels.map((level, i) => i === 0
    || thin(diffLoops(level.region, levels[i - 1].region)));
  const nested = inside.every(Boolean);

  // what each level leaves for itself once the one below it has been cut
  const metal = new Array(n).fill(null);
  const metalAt = (i) => {
    metal[i] ??= standing(levels[i].region, levels[i + 1].region, radius, tolerance, film);
    return metal[i];
  };
  const whole = levels.map(({ region }) => area(region) / step + PIECE_COST);
  const between = (i) => {
    const m = metalAt(i);
    return m.length === 0 ? 0 : area(m) / step + PIECE_COST * unionWithHoles(m).length;
  };

  // The cheapest way down: best[j] is the least cutting that ends with level j
  // cut whole. Going straight from a to j is allowed when no column between them
  // is deeper than a stepdown; from one level to the next always is, because
  // that is what the levels were spaced for.
  const best = new Array(n).fill(Infinity);
  const from = new Array(n).fill(-1);
  for (let j = 0; j < n; j++) {
    let skipped = 0;
    for (let a = j - 1; a >= -1; a--) {
      // everything between a and j is cut only where j's side leaves it
      if (a < j - 1) {
        if (!inside[a + 2] || !(a < 0 || inside[a + 1])) break;
        const stands = a < 0 ? top : levels[a].z;
        if (stands - levels[j].z > stepdown + 1e-6) break;
        skipped += between(a + 1);
      }
      const cost = (a < 0 ? 0 : best[a]) + skipped + whole[j];
      if (cost < best[j] - 1e-9) { best[j] = cost; from[j] = a; }
    }
  }
  const stages = [];
  for (let j = n - 1; j >= 0; j = from[j]) {
    const floors = [];
    for (let i = j - 1; i > from[j]; i--) {
      if (metalAt(i).length) floors.push({ level: i, metal: metalAt(i) });
    }
    stages.unshift({ level: j, floors });
    if (from[j] < 0) break;
  }
  return { stages, nested };
}

/**
 * The metal a cutter confined to `region` takes and one confined to `below`
 * does not, with the hairlines out of it: along a vertical wall the two regions
 * share an edge, and what is between two drawings of one edge is not metal.
 */
function standing(region, below, radius, tolerance, film) {
  const left = diffLoops(offsetLoops(region, radius, tolerance), offsetLoops(below, radius, tolerance));
  if (left.length === 0) return [];
  const core = offsetLoops(left, -film / 2, tolerance);
  return core.length ? offsetLoops(core, film / 2, tolerance) : [];
}

/**
 * The pieces to cut, in the order to cut them.
 *
 * One pocket is finished to its floor before the next is started, wherever that
 * can be said: a piece at one level is followed by the pieces of the next level
 * inside it, all the way down, and then by the shallower floors round them. Cut
 * a level at a time instead, a part with three pockets has the tool crossing
 * between them at every level, over the top of the part each time.
 *
 * @param stages from planLevels
 * @param pieceOf (level, metal | null) => the pieces of that level, each with
 *   `loops`; `metal` given for a level cut only where the one below leaves it
 * @returns the pieces in order, each given `parent`: the piece of the level
 *   above that cleared the ground over it, or null
 */
export function orderPieces(stages, nested, pieceOf) {
  const rows = stages.map(({ level, floors }) => ({
    whole: pieceOf(level, null),
    floors: floors.flatMap((floor) => pieceOf(floor.level, floor.metal)),
  }));
  if (!nested) return rows.flatMap((row) => [...row.whole, ...row.floors]).map((piece) => ({ ...piece, parent: null }));
  const out = [];
  const visit = (row, parent) => {
    if (row >= rows.length) return;
    const around = parent && offsetLoops(parent.loops, 0.01, 0.01);
    const mine = (piece) => !parent || within(piece.loops, around);
    for (const piece of rows[row].whole) {
      if (piece.taken || !mine(piece)) continue;
      piece.taken = true;
      piece.parent = parent;
      out.push(piece);
      visit(row + 1, piece);
    }
    for (const piece of rows[row].floors) {
      if (piece.taken || !mine(piece)) continue;
      piece.taken = true;
      piece.parent = parent;
      out.push(piece);
    }
  };
  visit(0, null);
  // A piece nobody claimed — its whole edge lies on its parent's, and the test
  // fell the wrong way on every point asked — is cut from the top, last.
  for (const row of rows) {
    for (const piece of [...row.whole, ...row.floors]) {
      if (!piece.taken) { piece.parent = null; out.push(piece); }
    }
  }
  return out;
}

/** The sharpest an inside corner of a rim may turn, in degrees, and still not count as one. */
const RIM_CORNER = 20;

/**
 * The pieces that need no pass of their own because the one under them can take
 * their metal with its own, in one pass as deep as the two together.
 *
 * Below the last of a part's steps all that is left of the billet is its margin:
 * a rim a millimetre wide round the outside, which every level down to the table
 * walked round with a fifth of its cutter's load on. Three to five laps, a tenth
 * to a sixth of the whole operation on three of the four sample parts. What a
 * stepdown limits is the chip, and a chip is as wide as it is deep: a rim a
 * quarter of a stepover wide takes four levels for the load of one.
 *
 * So as deep as that comes to, and not deeper than two diameters (what adaptive
 * takes at such a bite) or the flutes. And only where the rim is all there is:
 * the metal nowhere wider than the bite, open to the air on its outside, the
 * same ground at each of the levels (a sloping wall is what the levels between
 * are for), and with no inside corner in it, where the cutter would meet the rim
 * ahead of it square on with the whole of its width.
 *
 * @param pieces from orderPieces, nested
 * @param options.top how high the metal stands over a piece with no parent
 * @param options.chip the most a pass may take, width times depth, in mm²
 * @param options.deepest the most it may take in depth, in mm
 * @returns the pieces to leave out, as a Set — each also in the `spares` of the
 *   piece that takes it
 */
export function thinRims(pieces, {
  top, radius, step, tolerance, stock, chip, deepest,
}) {
  const out = new Set();
  const billet = stockOutline(stock, 0);
  const under = new Map();
  for (const piece of pieces) {
    if (!piece.parent) continue;
    if (!under.has(piece.parent)) under.set(piece.parent, []);
    under.get(piece.parent).push(piece);
  }
  const width = new Map();
  /** How wide the rim is, or Infinity where the piece is not one. */
  const widthOf = (piece) => {
    if (!width.has(piece)) width.set(piece, piece.metal ? Infinity : rimWidth(piece, billet, step, radius, tolerance));
    return width.get(piece);
  };
  const same = (a, b) => {
    const film = Math.max(FILM, 2 * tolerance);
    return offsetLoops(diffLoops(a.loops, b.loops), -film / 2, tolerance).length === 0;
  };
  for (const piece of pieces) {
    if (out.has(piece) || !Number.isFinite(widthOf(piece))) continue;
    const above = piece.parent ? piece.parent.level.z : top;
    // as far down from here as one pass goes
    const run = [piece];
    for (;;) {
      const next = under.get(run[run.length - 1]) ?? [];
      if (next.length !== 1 || !Number.isFinite(widthOf(next[0])) || !same(run[run.length - 1], next[0])) break;
      const depth = above - next[0].level.z;
      if (depth > deepest + 1e-6 || depth * widthOf(next[0]) > chip + 1e-6) break;
      run.push(next[0]);
    }
    if (run.length < 2) continue;
    const last = run.pop();
    for (const one of run) out.add(one);
    last.parent = piece.parent;
    last.spares = run;
  }
  return out;
}

/** The width of the rim of billet a piece stands for, or Infinity where it is anything else. */
function rimWidth(piece, billet, step, radius, tolerance) {
  const { keepout } = piece.level;
  // Twice the area over the length of the edge is the width of a band, and near
  // enough of anything else to say no to most of what is asked.
  let area = 0;
  let edge = 0;
  for (const loop of piece.loops) {
    area += loopArea(loop);
    for (let i = 0, k = loop.length - 2; i < loop.length; k = i, i += 2) {
      edge += Math.hypot(loop[i] - loop[k], loop[i + 1] - loop[k + 1]);
    }
  }
  if (2 * area > step * edge) return Infinity;
  // one pass along the wall is the whole of it
  const metal = intersectLoops(offsetLoops(piece.loops, radius, tolerance), billet);
  if (metal.length === 0) return Infinity;
  if (offsetLoops(metal, -step / 2, tolerance).length > 0) return Infinity;
  // the air has to be beside all of it: every point of the wall within the rim's
  // width of the billet's edge — a groove between two walls is as thin and is a slot
  for (const loop of piece.loops) {
    if (distanceToLoops(billet, loop[0], loop[1]) > radius + step) return Infinity;
  }
  if (hasInsideCorner(piece.loops, keepout)) return Infinity;
  let lo = 0;
  let hi = step;
  for (let i = 0; i < 6; i++) {
    const mid = (lo + hi) / 2;
    if (offsetLoops(metal, -mid / 2, tolerance).length > 0) lo = mid; else hi = mid;
  }
  return hi;
}

/**
 * Does the wall in `loops` turn a corner the cutter runs into? The line of a tool
 * centre round a part is rounded wherever the part sticks out and sharp wherever
 * it goes in, so a sharp vertex on the wall that turns toward the metal is one.
 */
function hasInsideCorner(loops, keepout) {
  for (const loop of loops) {
    const n = loop.length / 2;
    for (let i = 0; i < n; i++) {
      const [px, py] = [loop[((i + n - 1) % n) * 2], loop[((i + n - 1) % n) * 2 + 1]];
      const [x, y] = [loop[i * 2], loop[i * 2 + 1]];
      const [qx, qy] = [loop[((i + 1) % n) * 2], loop[((i + 1) % n) * 2 + 1]];
      const cross = (x - px) * (qy - y) - (y - py) * (qx - x);
      const dot = (x - px) * (qx - x) + (y - py) * (qy - y);
      // positive: the region is on the outside of the bend — away from the part
      if ((Math.atan2(cross, dot) * 180) / Math.PI > RIM_CORNER
        && distanceToLoops(keepout, x, y) < 1e-3) return true;
    }
  }
  return false;
}

/**
 * Does the piece drawn by `loops` lie inside the one drawn, a hair larger, by
 * `grown`? Pieces
 * of two levels either nest or are apart, so a few points answer it, and more
 * than one is asked because a wall that goes straight down puts the edge of one
 * exactly on the edge of the other.
 */
function within(loops, grown) {
  const [outer] = loops;
  const n = outer.length / 2;
  const stride = Math.max(1, Math.floor(n / 5));
  let yes = 0;
  let no = 0;
  for (let i = 0; i < n; i += stride) {
    if (pointInLoops(grown, outer[i * 2], outer[i * 2 + 1])) yes++; else no++;
  }
  return yes > no;
}

/** The outline of `metal` as the tool centre sees it: where a cutter just touches it. */
export function touching(metal, outer, radius, tolerance) {
  return intersectLoops(offsetLoops(metal, radius, tolerance), outer);
}

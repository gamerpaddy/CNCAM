// Rest machining: what the operations before this one already took off.
//
// A program is a sequence, and every operation in it is generated as though it
// were the first. So the finishing pass re-walks the whole part at full depth
// through air the roughing pass cleared an hour ago, and the second roughing
// pass with the small cutter goes everywhere the big one already went — which
// is the commonest reason a program takes twice as long as it needs to, and it
// is invisible on screen because cutting air looks exactly like cutting.
//
// What is *certainly* gone is not a guess. When a cutter's tip passes at height
// zm, everything above zm within the tool's radius *at that height* is removed.
// So the area cleared down to z is the earlier programs' cutting moves at or
// below z, each buffered by how wide the tool was at z, unioned. No simulation,
// no raster, no thresholds — the toolpath already says it.
//
// "How wide the tool was at z" is the whole of the care needed here. A flat
// cutter is a cylinder and the buffer is its nominal radius whatever height is
// asked about. A ball nose is not: a ⌀6 ball whose tip passed 2mm below the
// height being asked about was only 2.24mm across up there, not 6, and
// buffering it by 3 claims three quarters of a millimetre of metal came off
// that is still standing. That is the one direction this may not be wrong in —
// skipping solid ground costs a cutter, where cutting empty ground costs
// seconds. So the radius is read off the tool's own silhouette
// (tool-geometry.js profileTable), which is the same shape the simulator sweeps.
//
// A blanket fudge used to stand in for that: the deduction was shrunk by a
// tenth of a millimetre whatever the cutter. It never covered the ball nose it
// was for — three quarters of a millimetre is not a tenth — and it cost a full
// lap round the part at every level, because a tenth of a millimetre of
// leftover ribbon is still a region, and a region gets a ring. Measured on the
// step plate, ⌀12 clearing then a ⌀6 rest pass: 10.6m of the rest pass's 10.8m
// of feed motion removed no metal at all.

import { eachMove, OP, FEED } from './cl.js';
import {
  bufferOpenPaths, unionLoops, diffLoops, cleanLoops,
} from '../geom/clipper.js';
import { profileTable } from './tool-geometry.js';
import { stockOutline, depthLevelsFor } from './stock.js';

/**
 * The roughing strategies that start from the billet as it stands, and so are
 * told what a facing pass ahead of them took off without being asked.
 *
 * Rest machining is a switch, and off is the right default for it: whether a
 * second cutter should skip the first one's ground is a decision. Facing is not
 * like that. A facing pass exists to remove the top of the billet, the roughing
 * pass after it opens with a level across the top of the billet, and nobody
 * means the second one to repeat the first. It did: on the step plate the whole
 * of the opening level ran through air a face mill had already been over, 2.1m
 * of a Z-level rough and 7.3m of an adaptive one — a third of that operation.
 *
 * Only these, because they are the ones that start from the top of the stock
 * (toolpath.js START_AT_STOCK_TOP: a pocket and a slot do too, when Top Z is
 * below the billet). A second facing pass at the same height is a spring pass
 * and has to stay one.
 */
const ROUGHS_THE_BILLET = new Set(['clear2d', 'adaptive', 'pocket', 'slot']);

/**
 * The finishing strategies that cover a whole face with path — and so, with a
 * facing pass ahead of them, re-trace the face.
 *
 * The same argument as above, one operation later. A facing pass leaves the top
 * of the part at its finished height, and a raster or a scallop pass over a part
 * with a flat top puts a pass across that top at that height: 83–97% of the
 * cutting length of a scallop pass on the bike-connector body was constant-Z
 * motion over the faced top, in contact with metal it did not remove. Nobody
 * means a finisher to repeat the face, and the saving is exact — these ask the
 * question point by point, at the height they would cut (regions.js
 * clearedProbe), so a face that stopped short of the finished height, or left
 * an allowance, is not skipped where it did not get there.
 *
 * The waterline and the pencil pass are not on the list: they follow the part's
 * contours and creases, not its faces, and have no top to re-trace.
 */
const FINISHES_FLATS = new Set(['parallel3d', 'scallop']);

/**
 * The operations ahead of `op` whose cuts it leaves out, in program order.
 *
 * All of them with rest machining on; the facing passes otherwise, for the
 * strategies above. See programsBefore for who else has to know.
 *
 * Disabled operations are skipped — a pass that is not going to run has cleared
 * nothing.
 */
export function deductedBefore(op, operations) {
  const all = !!op?.params?.restMachining;
  if (!all && !ROUGHS_THE_BILLET.has(op?.type) && !FINISHES_FLATS.has(op?.type)) return [];
  const out = [];
  for (const previous of operations ?? []) {
    if (previous.id === op.id) break;
    if (!previous.enabled) continue;
    if (all || previous.type === 'face') out.push(previous);
  }
  return out;
}

/** How far inside its edge the billet is asked whether it was faced, in mm: a row may end on the edge. */
const BILLET_EDGE = 0.02;

/**
 * The facing passes ahead of `op`, for every milling operation but another of them.
 *
 * Where the billet stands is what nearly all of them start from: a hole is entered a gap
 * above it, a pass travels to the next one a gap above it, and a cut that steps down steps
 * down from it. Each was told the billet as it was clamped, with the millimetre or two on
 * it that a facing pass had taken off at the start of the program: drills fed down through
 * them, a bore went round in them, and a roughing pass spent a level on them. Measured on
 * sixty random parts that are faced, seven minutes in a hundred.
 */
export function facedBefore(op, operations) {
  if (op?.type === 'face' || op?.type === 'command') return [];
  const out = [];
  for (const previous of operations ?? []) {
    if (previous.id === op?.id) break;
    if (previous.enabled && previous.type === 'face') out.push(previous);
  }
  return out;
}

/**
 * Every operation ahead of `op` whose program goes into making it. One answer, because
 * three places need it and they may not disagree: what is handed over
 * (app/regions-ui.js), what the operation's fingerprint is made from
 * (app/op-status.js), and which jobs have to finish before this one is described
 * (app/actions/program.js).
 */
export function programsBefore(op, operations) {
  return [...new Set([...facedBefore(op, operations), ...deductedBefore(op, operations)])];
}

/**
 * How high the billet stands once these facing passes have been over it.
 *
 * Read off the programs, like everything in here: only a pass that took the *whole* of
 * the billet down counts. One held to picked faces, or cut short beside a clamp, leaves
 * the rest standing as high as it was, and that is what a rapid has to clear.
 *
 * @param faced [{ cl, tool }] in program order
 */
export function billetTopAfter(stock, faced) {
  let top = stock?.max?.[2];
  if (!faced?.length || !Number.isFinite(top)) return top;
  const billet = stockOutline(stock, -BILLET_EDGE);
  for (const program of programsOf(faced)) {
    // the corner of a bull nose leaves a ridge between two rows, as high as itself
    const lowest = program.tops[0];
    const at = [lowest, lowest + program.profile.edge].find((z) => z < top - 1e-6
      && diffLoops(billet, unionLoops(sweptBetween(program, -Infinity, z + SAME_LEVEL, z, 0.01))).length === 0);
    if (at !== undefined) top = at;
  }
  return top;
}

/**
 * The cleared ground an operation is told about: what the programs `before` it took off,
 * at every depth it is going to cut at.
 *
 * One area per depth, because how much has already come off depends entirely on how deep
 * you ask. Asking once, at the operation's own Bottom Z, was the whole of an old fault: at
 * the bottom of a part nothing has been cleared but the margin outside it, so the
 * deduction was a ring round the outside and every shallow level — where the earlier pass
 * really had taken everything — got none. Switching rest machining on then made the
 * program *longer*, because the pass had to route round that ring at each level: measured
 * on the step plate, an identical ⌀12 pass repeated with rest machining on cut 11054mm
 * against the 6310mm of the pass it was supposed to be cleaning up after.
 *
 * At the levels the strategy will really cut at, which for an adaptive pass include the
 * fine levels of its step-up passes: those above the first level it cuts itself are where
 * a facing pass is what has been cleared.
 *
 * @param op { type, params, tool, mesh, stock }
 * @param before [{ cl, tool }] in program order: the ones `deductedBefore` names, as far as
 *   they have a toolpath
 */
export function clearedFor({
  type, params, tool, mesh, stock,
}, before) {
  if (!before?.length) return [];
  const levels = new Set(depthLevelsFor(params, mesh, tool));
  const step = Math.round(Math.max(0, params.stepUp ?? 0) * tool.diameter * 1000) / 1000;
  if (type === 'adaptive' && step > 0.05) {
    for (const z of depthLevelsFor({ ...params, stepdown: step }, mesh, tool)) levels.add(z);
  }
  return clearedStack(before, [...levels], { tolerance: params.tolerance ?? 0.01, stock });
}

/**
 * Radii are grouped into buckets this wide, in mm, before the paths are chained.
 *
 * A flat cutter has one radius whatever height it is asked about, so its whole
 * program falls in a single bucket and the chaining is exactly what it was. A
 * ball nose has a different radius at every height, and buffering each move on
 * its own would be the union-of-ten-thousand-capsules the chaining exists to
 * avoid — so the radius is rounded down to a twentieth of a millimetre, which
 * is finer than the deduction is ever read at and coarse enough that a pass at
 * one depth stays one path.
 *
 * Rounded *down*, so a bucket never claims more reach than the tool had.
 */
const RADIUS_BUCKET = 0.05;

/**
 * How far above the depth asked about a move may sit and still be *at* it, in mm.
 *
 * The moves are stored as 32-bit floats and the depth asked about is a double,
 * and the two are the same number only when it happens to be a binary fraction:
 * a level at Z-10.7 is stored as -10.69999981, which is above -10.7. Compared
 * to a billionth of a millimetre, a pass that cut *exactly the level being
 * asked about* never counted — and two roughing passes on one part share their
 * levels by construction, because both add one at each of the part's flats.
 * Measured on the step plate, an adaptive rest pass after a complete Z-level
 * rough: 5.86m of feed, 98.3% of it through air.
 *
 * A float this size is good to better than a hundred-thousandth of a
 * millimetre; a tenth of a micron of standing metal is not a cut.
 */
const SAME_LEVEL = 1e-4;

/**
 * The XY area earlier programs have already cleared down to `z`.
 *
 * @param earlier [{ cl, tool }] in program order — only the ones before this
 *   operation, and only ones that actually have a toolpath
 * @param z the depth to ask about. Material at this height is gone where some
 *   earlier cut passed at or below it.
 * @returns closed loops, or [] when nothing qualifies
 */
export function clearedArea(earlier, z, { tolerance = 0.01 } = {}) {
  const loops = programsOf(earlier).flatMap((program) => sweptBetween(program, -Infinity, z + SAME_LEVEL, z, tolerance));
  return loops.length ? unionLoops(loops) : [];
}

const programsOf = (earlier) => (earlier ?? []).filter(({ cl, tool }) => cl && tool?.diameter > 0)
  .map(({ cl, tool }) => ({ cl, profile: profileTable(tool), tops: cutTopsOf(cl) }));

/**
 * What the moves of a program that count from a height over `from` up to `to` have cleared
 * down to `z`, as closed loops that may overlap.
 */
function sweptBetween({ cl, profile, tops }, from, to, z, tolerance) {
  const loops = [];
  if (countUpTo(tops, to) === countUpTo(tops, from)) return loops;
  for (const { radius, paths } of cuttingPaths(cl, profile, z, from, to)) {
    // A hair past the swept edge, and deliberately: the boundary of what an
    // earlier pass cleared is, on a straight wall, the *same line* as the
    // keep-out the next cutter stands off — both are the part offset by a
    // radius. Stopping exactly on it leaves the two booleans arguing over a
    // shared edge, and the ribbon that survives the argument is cut as a full
    // lap round the part at every level. See the note above `bucketed`.
    loops.push(...bufferOpenPaths(paths, radius + tolerance, tolerance));
  }
  return loops;
}

/** How many of the sorted `tops` are at or below `z`. */
function countUpTo(tops, z) {
  let lo = 0;
  let hi = tops.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tops[mid] <= z) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * The same answer at every depth the operation is going to cut at.
 *
 * One area is not enough, and asking for it at one depth is the whole of the
 * old fault: the cleared area *shrinks* as you go down — at the bottom of a
 * part only the margin outside it has been cleared to there — so an operation
 * that took the answer at its own Bottom Z deducted a ring round the outside
 * and nothing else. The levels where the earlier pass had actually removed
 * everything, which are the shallow ones, got no deduction at all. The pass
 * then had to route round that ring at every level, and rest machining came
 * out *longer* than the same operation with it switched off.
 *
 * A slice per level, each the one below it and what the moves between the two add. What
 * a move clears is a shape in the plane, and it does not matter to their union which of
 * them were chained into one line before they were given their width. Worked out from
 * scratch at each level, a part roughed in fine steps had its deepest pass given its
 * width over again at every one of them: a second and a half for a rest pass that takes
 * as long itself, on the thread the window runs on.
 *
 * Only a move the whole flank of its cutter is below `z` for is kept. Nearer than that a
 * ball is narrower there than it is, so what it cleared is worked out for that height.
 *
 * @param levels the depths to answer at, in any order
 * @returns [{ z, loops }] sorted deepest first — see clearedAt in regions.js
 *   for how a query lands on a slice
 */
export function clearedStack(earlier, levels, options = {}) {
  const tolerance = options.tolerance ?? 0.01;
  // deepest first, which is also smallest first: the area only grows as the
  // question moves up the part
  const zs = [...new Set(levels)].filter((z) => Number.isFinite(z)).sort((a, b) => a - b);
  const outside = options.stock ? outsideOf(options.stock, tolerance) : [];
  const programs = programsOf(earlier);
  // How far above a cut level metal can still stand beside the swath: a ball or
  // bull nose leaves the shape of its own flank at the edge of every pass, up to
  // the height of that flank. Read by whoever enters from "the stock stands at
  // most here" — see regions.js standingTopAt.
  const flank = Math.max(0, ...programs.map(({ profile }) => profile.edge));
  // two arcs drawn along one wall at two levels cross and cross again: without the crumbs
  const joined = (loops, more) => cleanLoops(unionLoops([...(loops.length ? loops : outside), ...more]), 0.001);
  let settled = [];
  let upTo = programs.map(() => -Infinity);
  let loops = [];
  const slices = [];
  for (const z of zs) {
    const clear = programs.map(({ profile }) => z + SAME_LEVEL - (profile.flat ? 0 : profile.edge));
    const fresh = programs.flatMap((program, i) => sweptBetween(program, upTo[i], clear[i], z, tolerance));
    const close = programs.flatMap((program, i) => sweptBetween(program, clear[i], z + SAME_LEVEL, z, tolerance));
    upTo = clear;
    if (fresh.length) settled = joined(settled, fresh);
    // Between two heights nothing was cut at the answer does not change, and it is the
    // same array: what is made of it is remembered by it (regions.js worthSkippingOnce).
    if (close.length) loops = joined(settled, close); else if (fresh.length || loops !== settled) loops = settled;
    if (loops.length) slices.push({ z, loops, flank });
  }
  return slices;
}

const topsCache = new WeakMap();

/** The heights each cutting move of `cl` counts from, sorted — see cuttingPaths. */
function cutTopsOf(cl) {
  let tops = topsCache.get(cl);
  if (tops) return tops;
  tops = [];
  let prev = null;
  eachMove(cl, (op, x, y, moveZ, i, j, k, feed) => {
    if (op === OP.DRILL) tops.push(moveZ);
    else if (op === OP.LINE && feed !== FEED.RAPID && prev) tops.push(Math.max(moveZ, prev[2]));
    prev = [x, y, moveZ];
  });
  tops.sort((a, b) => a - b);
  topsCache.set(cl, tops);
  return tops;
}

/** How far round the billet "there is nothing out here" is stated, in mm. */
const FAR = 1000;

/**
 * Everything that is not billet: a wide frame with the stock's footprint cut
 * out of it.
 *
 * What an earlier pass cleared is read off where its cutter went, and a cutter
 * does not go far past the edge of the stock — so the area it leaves stops a
 * radius or so outside the billet, and the ground beyond that reads as *not
 * cleared*. It is the one place that needs no clearing at all. A rest pass
 * handed that deduction found a band between "cleared" and the edge of its own
 * region, all the way round the billet, and cut it: a lap round the outside of
 * the stock at every level, 489mm of it on the step plate, through nothing.
 *
 * Joined to a slice only where an earlier pass cleared something at that depth
 * — a level nobody has touched keeps the empty answer, and with it the path it
 * always had. Inside the footprint by the same hair `clearedArea` reaches past
 * a swept edge, and for the same reason: two booleans must not share an edge.
 */
function outsideOf(stock, tolerance) {
  const hole = stockOutline(stock, -tolerance);
  if (!hole.length) return [];
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const loop of hole) {
    for (let i = 0; i + 1 < loop.length; i += 2) {
      if (loop[i] < x0) x0 = loop[i];
      if (loop[i] > x1) x1 = loop[i];
      if (loop[i + 1] < y0) y0 = loop[i + 1];
      if (loop[i + 1] > y1) y1 = loop[i + 1];
    }
  }
  if (!(x1 > x0) || !(y1 > y0)) return [];
  const frame = [x0 - FAR, y0 - FAR, x1 + FAR, y0 - FAR, x1 + FAR, y1 + FAR, x0 - FAR, y1 + FAR];
  return diffLoops([frame], hole);
}

/**
 * How wide `tool` is at `height` above its tip, from its own silhouette.
 *
 * `profileTable` holds the other direction — the surface height at each radius
 * — because that is what the sweep needs. This reads it backwards: the widest
 * radius whose flank is still at or below the height asked about. Above the
 * flank the answer is the full cutting radius, which is every height on a flat
 * cutter and every height above the ball on a ball nose.
 */
function radiusAtHeight(profile, height) {
  if (profile.flat || height >= profile.edge) return profile.radius;
  const { table, samples, radius } = profile;
  // At the tip itself (height 0) a ball nose is a point and cleared nothing
  // wider — but a bull nose or a V bit with a flat on its end is as wide as that
  // flat, and a pass cut at exactly this level has swept it. Reading a bull as a
  // point there made every level the cutter had *just* cut look untouched, so a
  // rest pass re-walked each level's whole floor: a ⌀8 bull adaptive took 7.7
  // more minutes of step-up levels on the step plate, half of it through air.
  const limit = Math.max(0, height) + 1e-9;
  let widest = 0;
  for (let i = 0; i <= samples; i++) {
    if (table[i] <= limit) widest = i;
  }
  return (radius * widest) / samples;
}

/**
 * The cutting moves that count from a height over `from` up to `to`, chained into
 * polylines and grouped by how wide the tool was at `z` when it made them.
 *
 * Chained rather than buffered one segment at a time because the union of ten
 * thousand two-point capsules is the same shape as the union of a hundred
 * polylines and takes a great deal longer to compute. Grouped because a shaped
 * cutter's reach depends on how far below `z` its tip was, and one buffer
 * distance for the whole program would have to be the smallest of them to be
 * honest — which would throw away most of the deduction on any part deeper than
 * the tool's tip. A flat cutter yields exactly one group, so this is the old
 * behaviour for the commonest case.
 *
 * A move counts from the *higher* of its two ends: a plunge
 * from clearance down to depth passes through the height being asked about, but
 * it has not cleared the part of the column above where it stopped, and half of
 * a ramp is not a cleared floor. The radius is read there too, which is the
 * narrower part of the tool and so the safe one.
 *
 * @returns [{ radius, paths }] — paths are flat [x0,y0,x1,y1,…]
 */
function cuttingPaths(cl, profile, z, from, to) {
  const groups = new Map();
  // A program holds a handful of distinct heights and a great many moves at
  // each, and reading the silhouette is a scan of its table — so it is read
  // once per height rather than once per move.
  const cache = new Map();
  const bucketFor = (topZ) => {
    const key = Math.round((z - topZ) * 1000);
    let bucket = cache.get(key);
    if (bucket === undefined) {
      const radius = radiusAtHeight(profile, key / 1000);
      // rounded down, so a bucket never claims more reach than the tool had; its
      // full width is one bucket as it is
      bucket = radius >= profile.radius ? profile.radius : Math.floor(radius / RADIUS_BUCKET) * RADIUS_BUCKET;
      cache.set(key, bucket);
    }
    return bucket;
  };
  const pathsFor = (radius) => {
    if (!groups.has(radius)) groups.set(radius, []);
    return groups.get(radius);
  };
  let current = null;
  let currentRadius = null;
  let prev = null;
  eachMove(cl, (op, x, y, moveZ, i, j, k, feed) => {
    const cutting = op === OP.LINE && feed !== FEED.RAPID && prev;
    // A drill is a cut too, and the hole it leaves is exactly the tool: its one
    // move stands for the whole depth, so it counts wherever it ends up.
    const drilling = op === OP.DRILL;
    const top = cutting ? Math.max(moveZ, prev[2]) : moveZ;
    if (!(cutting || drilling) || !(top > from && top <= to)) {
      current = null;
    } else if (drilling) {
      pathsFor(bucketFor(top)).push([x, y, x, y]);
      current = null;
    } else {
      const radius = bucketFor(top);
      if (!current || radius !== currentRadius) {
        current = [prev[0], prev[1]];
        currentRadius = radius;
        pathsFor(radius).push(current);
      }
      current.push(x, y);
    }
    prev = [x, y, moveZ];
  });
  return [...groups.entries()]
    .map(([radius, paths]) => ({ radius, paths: paths.filter((p) => p.length >= 4) }))
    .filter((group) => group.radius > 0 && group.paths.length > 0);
}

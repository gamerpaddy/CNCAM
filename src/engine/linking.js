// Entry linking shared by strategies. cutLoopWithRamp() enters a closed loop
// either by straight plunge (rampAngleDeg <= 0) or by ramping down along the
// loop geometry, then machines one full perimeter at the target depth.
// The caller is responsible for positioning (rapid above loop[0]) beforehand.

import { FEED } from './cl.js';
import { plural } from './text.js';
import { pointInLoops } from '../geom/inside.js';
import { offsetLoops } from '../geom/clipper.js';

/**
 * How high the tool has to be to travel from one pass to the next, read off the
 * levels a Z-level strategy has already computed.
 *
 * A Z-level operation retracts between passes because a pass cannot know what
 * comes next, and the height it retracts to has to be safe for the worst case:
 * the crossing plane, above the whole part. On a job with several features per
 * level that is a full climb and a full descent per loop — the tool leaves a
 * 30mm bore to cut 5mm of the next one and comes straight back, hundreds of
 * times. Read as motion it is pecking, and it is the reported complaint about
 * waterline finishing.
 *
 * Nothing has to be measured again to do better. The stack of silhouettes the
 * strategy already built *is* the shape of the part: `region[k]` is where the
 * tool centre may not be at `levels[k].z`, and because each one is the shadow of
 * everything above it, they nest — outside a region means outside every region
 * above it. So the height that clears a point is found by binary search, and the
 * answer is the level *above* the first region that contains it, which is a
 * height the tool is known to clear rather than one interpolated between two.
 *
 * Sampled along the move, not just at its ends: what matters is the highest
 * thing under the link, and at the edge of a feature that is rarely an endpoint.
 *
 * @param levels [{ z, region }], z descending, region = tool-centre keepout
 * @param ceiling never returns more than this — the strategy's own crossing
 *   plane, so a link is never worse than the retract it replaces
 * @returns (a, b) => height, with `a`/`b` as [x, y, z]
 */
export function zLevelLinker(levels, {
  entryGap = 0, ceiling = Infinity, probeStep = 1, boundarySlack = 0,
} = {}) {
  // Optionally eroded by a hair before anything is asked of it.
  //
  // The passes a Z-level strategy makes lie *on* the boundary of the keepout —
  // that is what a tool-centre offset is — and a point exactly on a loop is
  // inside neither side of it, so the two ends of every link, which are the two
  // places the tool provably is, can read as "material all the way to the top".
  // Measured on a two-pocket part: the tool climbed over the billet to move
  // between two concentric rings 2.4mm apart inside the pocket it was standing
  // in, and a hair of erosion took those retracts from 28 to 10. The same
  // reasoning as the region test in engine/regions.js — an edge belongs to the
  // area it is the edge of.
  //
  // Off by default, and asked for by the callers whose passes sit on the
  // boundary. It is not free: on waterline finishing the same hair *raised*
  // the rapid distance from 494mm to 869mm on the sample part, because the
  // links stop collapsing onto one shared height and each becomes its own
  // retract. Which of those two is right for waterline is a question worth
  // measuring on its own, and not one to answer as a side effect of fixing
  // pocketing.
  const probe = boundarySlack > 0
    ? levels.map((l) => (l.region?.length
      ? { ...l, region: offsetLoops(l.region, -boundarySlack, boundarySlack) }
      : l))
    : levels;

  const heightAt = (x, y) => {
    // first (highest) level whose keepout contains the point
    let lo = 0;
    let hi = probe.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pointInLoops(probe[mid].region, x, y)) hi = mid; else lo = mid + 1;
    }
    if (lo === 0) return Infinity;              // material to the top: only the ceiling clears it
    if (lo >= levels.length) return -Infinity;  // nothing under the tool here at all
    return levels[lo - 1].z;
  };

  return (a, b) => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const distance = Math.hypot(dx, dy);
    const steps = Math.max(1, Math.ceil(distance / Math.max(probeStep, 1e-6)));
    let need = -Infinity;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const h = heightAt(a[0] + dx * t, a[1] + dy * t);
      if (h > need) need = h;
      if (need === Infinity) break;
    }
    if (need === Infinity) return ceiling;
    // clear ground the whole way: still lift off the cut, but only by the gap
    if (need === -Infinity) need = Math.max(a[2], b[2]);
    return Math.min(ceiling, need + entryGap);
  };
}

/**
 * Put a level's loops in an order that does not cross the part to get to each
 * one.
 *
 * The offsetter hands its results back in whatever order the clipping came out
 * in, which bears no relation to where anything is. A pocket with eight islands
 * in it, or a chamfer round eight holes, is eight entries in an arbitrary
 * sequence — so the tool traverses the width of the part between passes that
 * are two millimetres apart, and does it eight times.
 *
 * Nearest first removes the pathological orderings, and leaves the one it is
 * known for: it takes whatever is close until only the far corners are left and
 * then crosses the part for each of them. So the nearest-first order is the
 * start and `improvedOrder` straightens it; on forty holes scattered over a
 * plate that is a sixth to a fifth of the travel.
 *
 * Nothing about the cut changes — the same loops are cut the same way, in a
 * different sequence — so this is free. And it is never longer than nearest
 * first: the better order is only handed back when the travel really adds up to
 * less, measured the way the caller will travel it.
 *
 * @param loops flat [x, y, x, y, …] arrays
 * @param from the tool's current [x, y], or null when it is anywhere
 * @param open the paths do not close on themselves, so the tool finishes at the
 *   far end rather than back where it started
 */
export function orderByProximity(loops, from = null, { open = false } = {}) {
  if (loops.length < 2) return loops;
  const greedy = nearestFirst(loops, from, open);
  // two are only a choice of which goes first, which nearest first gets right
  // more often than not; a drawing of thousands is not worth the wait
  if (loops.length < 3 || loops.length > IMPROVE_AT_MOST) return greedy;
  const better = improvedOrder(greedy, from, open);
  return better && shorterTravel(better, greedy, from, open) ? better : greedy;
}

/** More paths than this are left nearest first: the search goes as their square. */
const IMPROVE_AT_MOST = 200;

function nearestFirst(loops, from, open) {
  const remaining = [...loops];
  const out = [];
  let at = from;

  while (remaining.length > 0) {
    let best = 0;
    if (at) {
      let bestDistance = Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const d = nearestDistanceSq(remaining[i], at);
        if (d < bestDistance) { bestDistance = d; best = i; }
      }
    }
    const [loop] = remaining.splice(best, 1);
    out.push(loop);
    // where the tool will be when that path finishes: back at its start for a
    // closed pass, and at the far end for an open one. Assuming "back at the
    // start" for a span the tool walks away from measures the next hop from the
    // wrong end of it, which is the ordering this function exists to avoid.
    at = open ? [loop[loop.length - 2], loop[loop.length - 1]] : [loop[0], loop[1]];
  }
  return out;
}

/**
 * Whether `a` is less travel than `b`, and by enough to be worth being
 * different.
 *
 * A closed loop is walked two ways: a pass with a lead arrives at the point the
 * loop starts on, and one without breaks in at the vertex nearest the tool (see
 * startNearest). Which of the two the caller does is not known here, so the
 * order has to be no longer either way.
 */
function shorterTravel(a, b, from, open) {
  const fixed = [travelOf(a, from, open, true), travelOf(b, from, open, true)];
  if (open) return fixed[0] < fixed[1] - 1e-6;
  const free = [travelOf(a, from, open, false), travelOf(b, from, open, false)];
  return fixed[0] <= fixed[1] + 1e-6 && free[0] <= free[1] + 1e-6
    && fixed[0] + free[0] < fixed[1] + free[1] - 1e-6;
}

/** How far the tool travels between the paths, entering each at its first point or at its nearest. */
function travelOf(order, from, open, atStart) {
  let total = 0;
  let at = from;
  for (const path of order) {
    const k = at && !atStart ? nearestVertex(path, at) * 2 : 0;
    if (at) total += Math.hypot(path[k] - at[0], path[k + 1] - at[1]);
    at = open ? [path[path.length - 2], path[path.length - 1]] : [path[k], path[k + 1]];
  }
  return total;
}

/**
 * `order` with its detours taken out: a stretch turned round where the tool
 * would otherwise cross its own way (2-opt), and one to three paths moved to
 * where the tool passes anyway (Or-opt), until neither helps.
 *
 * An open path is cut from its first point to its last, so a stretch of them
 * cannot be turned round — the caller has said which way they run — and only
 * the moves are tried.
 */
function improvedOrder(order, from, open) {
  const n = order.length;
  const hop = hopsBetween(order, from, open);
  const none = n;                       // the end of the program: nothing to travel to
  const at = Array.from({ length: n }, (_, i) => i);
  const before = (i) => (i > 0 ? at[i - 1] : -1);
  const after = (i) => (i < n - 1 ? at[i + 1] : none);
  const EPS = 1e-6;
  let improved = false;
  // each round is n² looks; a handful settles any order there is
  for (let round = 0; round < 12; round++) {
    let changed = false;
    if (!open) {
      for (let i = 0; i < n - 1; i++) {
        for (let j = i + 1; j < n; j++) {
          const a = before(i);
          const b = after(j);
          const gain = hop(a, at[i]) + hop(at[j], b) - hop(a, at[j]) - hop(at[i], b);
          if (gain > EPS) {
            for (let p = i, q = j; p < q; p++, q--) [at[p], at[q]] = [at[q], at[p]];
            changed = true;
          }
        }
      }
    }
    for (let length = 1; length <= 3; length++) {
      for (let i = 0; i + length <= n; i++) {
        const j = i + length - 1;
        const first = at[i];
        const last = at[j];
        const a = before(i);
        const b = after(j);
        const freed = hop(a, first) + hop(last, b) - hop(a, b);
        let best = EPS;
        let where = -1;
        for (let k = 0; k <= n; k++) {
          if (k >= i && k <= j + 1) continue;
          const c = k > 0 ? at[k - 1] : -1;
          const d = k < n ? at[k] : none;
          const gain = freed - (hop(c, first) + hop(last, d) - hop(c, d));
          if (gain > best) { best = gain; where = k; }
        }
        if (where < 0) continue;
        const piece = at.splice(i, length);
        at.splice(where > i ? where - length : where, 0, ...piece);
        changed = true;
      }
    }
    if (!changed) break;
    improved = true;
  }
  return improved ? at.map((i) => order[i]) : null;
}

/**
 * (i, j) => what it costs to go from path i to path j; -1 is where the tool
 * stands now and `order.length` is the end of it all.
 *
 * Between two closed loops that is from start to start and across the gap where
 * they come closest, one on top of the other: the first is what a pass with a
 * lead travels and the second, near enough, what one without does. The gap is
 * read off a couple of dozen points a loop, which is plenty to rank by.
 */
function hopsBetween(order, from, open) {
  const n = order.length;
  const cost = new Float64Array((n + 1) * (n + 1));
  const starts = order.map((p) => [p[0], p[1]]);
  const ends = open ? order.map((p) => [p[p.length - 2], p[p.length - 1]]) : starts;
  const sampled = open ? null : order.map((p) => sampleOf(p, 24));
  const gap = (a, b) => {
    let best = Infinity;
    for (let i = 0; i < a.length; i += 2) {
      for (let j = 0; j < b.length; j += 2) {
        const dx = a[i] - b[j];
        const dy = a[i + 1] - b[j + 1];
        const d = dx * dx + dy * dy;
        if (d < best) best = d;
      }
    }
    return Math.sqrt(best);
  };
  for (let j = 0; j < n; j++) {
    if (from) {
      cost[j] = Math.hypot(starts[j][0] - from[0], starts[j][1] - from[1])
        + (open ? 0 : Math.sqrt(nearestDistanceSq(order[j], from)));
    }
    for (let i = open ? 0 : j + 1; i < n; i++) {
      if (i === j) continue;
      const d = Math.hypot(starts[j][0] - ends[i][0], starts[j][1] - ends[i][1])
        + (open ? 0 : gap(sampled[i], sampled[j]));
      cost[(i + 1) * (n + 1) + j] = d;
      if (!open) cost[(j + 1) * (n + 1) + i] = d;
    }
  }
  // the last column is never written: getting to the end costs nothing
  return (i, j) => cost[(i + 1) * (n + 1) + j];
}

/** At most `count` points spread evenly over a path's own. */
function sampleOf(path, count) {
  const n = path.length / 2;
  if (n <= count) return path;
  const out = [];
  for (let k = 0; k < count; k++) {
    const i = Math.floor((k * n) / count);
    out.push(path[i * 2], path[i * 2 + 1]);
  }
  return out;
}

/** Which vertex of a path is nearest to a point. */
function nearestVertex(path, [x, y]) {
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < path.length; i += 2) {
    const dx = path[i] - x;
    const dy = path[i + 1] - y;
    const d = dx * dx + dy * dy;
    if (d < bestDistance) { bestDistance = d; best = i / 2; }
  }
  return best;
}

/** Squared distance from a point to the nearest vertex of a loop. */
function nearestDistanceSq(loop, [x, y]) {
  let best = Infinity;
  for (let i = 0; i < loop.length; i += 2) {
    const dx = loop[i] - x;
    const dy = loop[i + 1] - y;
    const d = dx * dx + dy * dy;
    if (d < best) best = d;
  }
  return best;
}

/**
 * Rotate a closed loop so it begins at the vertex nearest the tool.
 *
 * A loop is a cycle: where you break into it is free, and breaking in at the
 * far side means traversing the whole thing twice — once at clearance to get
 * there and once cutting to come back. Only used where the entry is a plain
 * plunge: a lead-in is placed relative to the first point and a user who set
 * one up has said where they want the tool to arrive.
 */
export function startNearest(loop, from) {
  if (!from || loop.length < 6) return loop;
  const n = loop.length / 2;
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < n; i++) {
    const dx = loop[i * 2] - from[0];
    const dy = loop[i * 2 + 1] - from[1];
    const d = dx * dx + dy * dy;
    if (d < bestDistance) { bestDistance = d; best = i; }
  }
  if (best === 0) return loop;
  const out = new Array(loop.length);
  for (let i = 0; i < n; i++) {
    const k = (best + i) % n;
    out[i * 2] = loop[k * 2];
    out[i * 2 + 1] = loop[k * 2 + 1];
  }
  return out;
}

/**
 * Break into a closed loop at a point the tool can *slide* onto from where it
 * is, rather than at the vertex nearest to it.
 *
 * This is the step from one concentric ring to the next, and it was the
 * heaviest move in a pocketing program — once per ring, every ring.
 *
 * `startNearest` picks the nearest **vertex**, and on rings offset from a
 * rectangle the nearest vertex is a corner. So the tool finished a ring and
 * went diagonally into the corner of the uncut band, where material stands on
 * two sides at once: measured on a 34mm pocket with a ⌀6 cutter at a 0.4xD
 * stepover, **0.97xD at the full 6mm depth of cut**, four times, while the
 * rings either side of it ran at 0.5xD.
 *
 * Landing on the nearest *point* instead — the perpendicular projection — is
 * better and still wrong: crossing a band perpendicular is a full-width cut
 * however short it is. What makes the step light is taking it at a shallow
 * angle, so start the loop a run-in *further along* it. The tool then advances
 * the stepover over `runIn` of travel instead of over nothing, and the band it
 * is opening is the same width as the one the ring itself takes.
 *
 * @param runIn how far along the loop to start, in mm; capped at a quarter of
 *   the loop so a small ring does not spend its length transitioning
 */
export function startNearestSlide(loop, from, runIn) {
  if (!from || loop.length < 6) return loop;
  const n = loop.length / 2;
  const at = (i) => [loop[(i % n) * 2], loop[(i % n) * 2 + 1]];

  // the closest point on the loop, which may be part-way along a segment
  let bestIndex = 0;
  let bestT = 0;
  let bestDistance = Infinity;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = at(i);
    const [bx, by] = at(i + 1);
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    total += Math.sqrt(lenSq);
    let t = lenSq > 0 ? ((from[0] - ax) * dx + (from[1] - ay) * dy) / lenSq : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = ax + dx * t - from[0];
    const py = ay + dy * t - from[1];
    const d = px * px + py * py;
    if (d < bestDistance) { bestDistance = d; bestIndex = i; bestT = t; }
  }

  // walk on along the loop, in the direction it is cut, by the run-in
  let want = Math.max(0, Math.min(runIn, total / 4));
  let index = bestIndex;
  let t = bestT;
  for (let step = 0; step <= n; step++) {
    const [ax, ay] = at(index);
    const [bx, by] = at(index + 1);
    const segment = Math.hypot(bx - ax, by - ay);
    const remaining = segment * (1 - t);
    if (remaining >= want) {
      t += segment > 0 ? want / segment : 0;
      break;
    }
    want -= remaining;
    index += 1;
    t = 0;
  }
  index %= n;

  const [ax, ay] = at(index);
  const [bx, by] = at(index + 1);
  const mid = [ax + (bx - ax) * t, ay + (by - ay) * t];
  // exactly on a vertex is a plain rotation, and saying so keeps a loop that
  // was already in the right place byte-identical
  if (t <= 1e-9) return startNearest(loop, mid);
  if (t >= 1 - 1e-9) return startNearest(loop, [bx, by]);
  const out = [mid[0], mid[1]];
  for (let i = 1; i <= n; i++) {
    const k = (index + i) % n;
    out.push(loop[k * 2], loop[k * 2 + 1]);
  }
  return out;
}

/**
 * How many times a ramp may go back over its own length before the angle is
 * treated as unreachable rather than honoured.
 *
 * A ramp descends by *length*, so a short path at a shallow angle needs a great
 * many laps: a 0.6mm leftover span at 2° descends 20 microns per traversal, and
 * two millimetres of stepdown is a hundred laps. That was measured, not
 * imagined — it is the single biggest source of blocks in an adaptive program,
 * and the reason raising the ramp angle from 2° to 7° cut the file by a third.
 *
 * It is also not a ramp. A hundred passes over half a millimetre is the cutter
 * oscillating inside its own footprint at plunge depth: the same cut as a
 * plunge, taking a hundred times as many blocks and a hundred times as long.
 */
const MAX_RAMP_LAPS = 8;

/**
 * The angle a ramp actually descends at, given how far it has to go down and
 * how much path it has to do it on.
 *
 * The requested angle is a limit on how hard the tool is asked to plunge, so it
 * is honoured wherever it can be. Where it cannot — where honouring it would
 * mean more laps than MAX_RAMP_LAPS — the choice is between steepening and
 * plunging, and steepening is the gentler of the two by exactly the factor the
 * lap cap allows.
 *
 * @returns { slope, laps, steepened } — steepened says the answer is not what
 *   was asked for, so the caller can report it
 */
export function rampSlopeFor(depth, spanLength, rampAngleDeg, maxLaps = MAX_RAMP_LAPS) {
  const asked = Math.tan((rampAngleDeg * Math.PI) / 180);
  if (!(spanLength > 0) || !(depth > 0) || !(asked > 0)) {
    return { slope: asked, laps: 0, steepened: false };
  }
  const laps = depth / (spanLength * asked);
  if (laps <= maxLaps) return { slope: asked, laps, steepened: false };
  return { slope: depth / (spanLength * maxLaps), laps: maxLaps, steepened: true };
}

/**
 * A ramp steeper than this is more plunge than ramp, and is a warning rather
 * than a note.
 */
const RAMP_WARN_DEG = 30;

/**
 * The ramps of one operation that came down steeper than the angle it was set
 * to — kept for the one sentence that says so.
 *
 * The angle is a limit on how hard the tool is asked to plunge, and
 * `rampSlopeFor` overrides it wherever honouring it would mean going back over
 * a short path more than MAX_RAMP_LAPS times. That is the right call and it was
 * a silent one: the panel reads 3° and the program carries entries at 20°.
 * Measured on the clamp part, a Z-level pass set to 3° had 160 of its 952
 * entries steeper than 6°, the worst at 19.9°, and said nothing.
 */
export class SteepRamps {
  constructor() {
    this.count = 0;
    this.steepest = 0;
  }

  /** Hand this to a ramp as `onSteepen`: the angle it actually used, in degrees. */
  note(degrees) {
    this.count++;
    this.steepest = Math.max(this.steepest, degrees);
  }

  /** The sentence, or null when every ramp took the angle it was given. */
  message(askedDeg) {
    if (this.count === 0) return null;
    return `${plural(this.count, 'ramp')} ${this.count === 1 ? 'comes' : 'come'} down at `
      + `up to ${this.steepest.toFixed(1)}°, steeper than the ${askedDeg}° set: the loop or span `
      + `${this.count === 1 ? 'it runs' : 'each runs'} along is too short to lose the depth `
      + `at that angle without going back over itself more than ${MAX_RAMP_LAPS} times. `
      + 'A smaller stepdown keeps them nearer the angle set.';
  }

  /** Say so on `cl` — a warning once the ramp is nearer a plunge than a ramp. */
  report(cl, askedDeg) {
    const text = this.message(askedDeg);
    if (!text) return;
    if (this.steepest > RAMP_WARN_DEG) cl.warn(text); else cl.info(text);
  }
}

/** Length of an open polyline of [x, y] points. */
function pathLength(pts) {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return total;
}

/** Length once round a closed flat loop [x0, y0, …]. */
function loopPerimeter(loop) {
  const n = loop.length / 2;
  let total = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    total += Math.hypot(loop[i * 2] - loop[k * 2], loop[i * 2 + 1] - loop[k * 2 + 1]);
  }
  return total;
}

/** Machine one full perimeter at depth, starting and ending at loop[0]. */
export function cutPerimeter(cl, loop, z) {
  const n = loop.length / 2;
  for (let i = 1; i <= n; i++) {
    const k = i % n;
    cl.cut(loop[k * 2], loop[k * 2 + 1], z);
  }
}

/**
 * @param options.walkPerimeter optional (loop, z) => void: how the final closed
 *   pass at target depth is walked. Defaults to plain cutPerimeter. Used by
 *   contour with tabs, which lifts the cutter for a few short spans as it goes.
 * @param options.alreadyThere the tool is already sitting on the loop at
 *   `zEntry` — do not drop to it again. Set by a pass that arrived along a
 *   lead-in.
 * @param options.lift the tabs the lap rides over (tabs.js tabLift), which the
 *   plunge and the ramp have to keep above as well: a ramp is a lap and a
 *   stepdown long, and one that took no notice of them cut through the tab it
 *   was about to lift over, from the height it passed at down.
 * @param options.onSteepen called with the angle actually used, in degrees, when
 *   the loop is too short to descend at the one asked for without going round it
 *   more than MAX_RAMP_LAPS times — see rampSlopeFor and SteepRamps
 * @returns the loop as it was finally walked, which is *not* the loop passed in
 *   when the ramp reached depth partway round: the last lap then starts and ends
 *   at the ramp-out point. A caller that follows the pass with a lead-out needs
 *   to know where the pass actually finished.
 */
export function cutLoopWithRamp(cl, loop, zEntry, zTarget, rampAngleDeg = 0, options = {}) {
  const n = loop.length / 2;
  const pt = (i) => [loop[(((i % n) + n) % n) * 2], loop[(((i % n) + n) % n) * 2 + 1]];
  const walk = options.walkPerimeter ?? ((l, z) => cutPerimeter(cl, l, z));
  const lift = options.lift ?? null;
  const floorAt = (s) => (lift ? lift.floorAt(s) : -Infinity);
  // rapid down to the feed plane rather than feeding through the air above the
  // material; see heights.js for why that is worth doing
  const dropTo = (x, y, z) => {
    const plane = options.feedPlane;
    if (plane != null && plane > z + 1e-9) cl.rapid(x, y, plane);
    cl.cut(x, y, z, FEED.PLUNGE);
  };

  if (!(rampAngleDeg > 0) || zEntry <= zTarget + 1e-9) {
    const [x0, y0] = pt(0);
    dropTo(x0, y0, Math.max(zTarget, floorAt(0)));
    walk(loop, zTarget);
    return loop;
  }

  // A closed loop ramps round and round itself, so the same lap cap applies:
  // a 3mm hole at 2° is nine laps of the circle per millimetre of depth, and
  // the blocks for all of them buy nothing a steeper descent would not.
  const perimeter = loopPerimeter(loop);
  const ramp = rampSlopeFor(zEntry - zTarget, perimeter, rampAngleDeg);
  const { slope } = ramp;
  if (ramp.steepened) options.onSteepen?.((Math.atan(slope) * 180) / Math.PI);
  const [sx, sy] = pt(0);
  // down to the material top, where the ramp begins — unless a lead-in already
  // brought the tool there, in which case dropping again is a move to where it
  // is standing
  if (!options.alreadyThere) dropTo(sx, sy, Math.max(zEntry, floorAt(0)));

  // One stretch of the ramp, from `a` at `za` to `b` at `zb`, `sa` round the
  // loop at `a`. Over a tab it rides at the tab's top rather than below it,
  // stepping up onto the tab and down off it square, as the lap does.
  let at = Math.max(zEntry, floorAt(0));
  const rampTo = (a, b, len, za, zb, sa) => {
    if (!lift) {
      cl.cut(b[0], b[1], zb, FEED.RAMP);
      return;
    }
    const base = ((sa % lift.total) + lift.total) % lift.total;
    const cuts = [0, len];
    for (const [w0, w1] of lift.windows) {
      for (const bound of [w0, w1]) {
        const local = bound - base;
        if (local > 1e-6 && local < len - 1e-6) cuts.push(local);
      }
    }
    cuts.sort((p, q) => p - q);
    for (let k = 0; k + 1 < cuts.length; k++) {
      const u0 = cuts[k];
      const u1 = cuts[k + 1];
      const floor = floorAt(sa + (u0 + u1) / 2);
      const t0 = len > 0 ? u0 / len : 0;
      const t1 = len > 0 ? u1 / len : 1;
      const z0 = Math.max(za + (zb - za) * t0, floor);
      const z1 = Math.max(za + (zb - za) * t1, floor);
      if (Math.abs(z0 - at) > 1e-9) {
        cl.cut(a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0, z0, FEED.LEAD);
      }
      cl.cut(a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1, z1,
        z1 <= floor + 1e-9 ? FEED.LEAD : FEED.RAMP);
      at = z1;
    }
  };

  let z = zEntry;
  let i = 0;
  let travelled = 0;      // how far round the loop the ramp has come
  let guard = n * (MAX_RAMP_LAPS + 1);   // hard cap; see rampSlopeFor
  while (guard-- > 0) {
    const a = pt(i), b = pt(i + 1);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const dz = len * slope;
    if (dz <= 1e-12) { i++; travelled += len; continue; }

    if (z - dz <= zTarget + 1e-9) {
      // target depth is reached partway along this segment — insert that point,
      // then walk one full perimeter at depth, closing back on it
      const f = (z - zTarget) / dz;
      const px = a[0] + (b[0] - a[0]) * f;
      const py = a[1] + (b[1] - a[1]) * f;
      rampTo(a, [px, py], len * f, z, zTarget, travelled);
      // build a loop that starts at the ramp-out point so the walker can
      // apply tabs symmetrically from there
      const rotated = rotateLoop(loop, i + 1, [px, py]);
      walk(rotated, zTarget);
      return rotated;
    }
    rampTo(a, b, len, z, z - dz, travelled);
    z -= dz;
    travelled += len;
    i++;
  }
  // guard tripped (degenerate loop): finish with a plunge + perimeter
  dropTo(sx, sy, zTarget);
  walk(loop, zTarget);
  return loop;
}

/**
 * Enter and cut an *open* span — the shape a clearing pass leaves once the part
 * has trimmed a ring into pieces.
 *
 * A closed loop can ramp down over its own length and close back on itself, so
 * the wedge left under the ramp is cut away by the time the loop finishes. An
 * open span has no such luck: it descends to one end and stops. So the ramp
 * zig-zags back and forth along the span until it reaches depth, then covers the
 * span in both directions at depth, which is what takes the wedge out.
 *
 * How short is too short to ramp at all: `minLength`, which the caller sets to
 * the cutter's diameter. Below that every point of the span is within one
 * radius of every other, so the whole of it lies inside a single cutter
 * footprint — the tool never leaves the hole it is making, whatever angle it is
 * told to descend at. That is a plunge, and writing it as a plunge is the
 * honest version of what a hundred laps over half a millimetre already was.
 *
 * @param emit (x, y, z, feedClass) => void — the caller's move sink, so a
 *   strategy tracking material removal sees every move the entry makes
 * @param pts array of [x, y]
 * @param options.minLength below this span length, plunge instead
 * @param options.onSteepen called with the angle actually used, in degrees,
 *   when the requested one would have needed more laps than are allowed
 * @param options.maxPlunge the deepest, in mm, the tool goes down into solid in
 *   one stroke when the *span* forces a plunge — one asked for with a ramp angle
 *   of 0 is the caller's own choice and is left alone. Deeper than this the
 *   descent is pecked: see plungeInStrokes. Needs `rapid`.
 * @param options.rapid (x, y, z) => void, how the tool backs out between strokes
 * @param options.onPlunge called with the depth, in mm, of a plunge the span
 *   forced, so the caller can say that its ramp angle was not honoured
 * @returns the [x, y] the tool finishes on
 */
export function cutSpanWithRamp(emit, pts, zEntry, zTarget, rampAngleDeg = 0, options = {}) {
  const {
    minLength = 0, onSteepen = null, maxPlunge = Infinity, rapid = null, onPlunge = null,
  } = options;
  const forward = pts;
  const back = [...pts].reverse();
  // The passes that follow a ramp are still part of getting in: they take off
  // the wedge the ramp left, which is as wide as the cutter however light the
  // rest of the pass is. Classing them as lead moves keeps that visible — to the
  // machinist reading the backplot, and to anything measuring what the cut does.
  const walk = (path, from, z, feed) => {
    for (let i = from; i < path.length; i++) emit(path[i][0], path[i][1], z, feed);
    return path[path.length - 1];
  };

  const length = pathLength(pts);
  const ramping = rampAngleDeg > 0 && zEntry > zTarget + 1e-9;
  // A plunge the caller did not ask for: a ramp *was* asked for and the span
  // cannot take one. That is the app overriding the angle it was given, so it is
  // the plunge that gets held to a stroke and reported; one the caller chose
  // (ramp angle 0) is written as it was chosen.
  const forcedPlunge = () => {
    if (zEntry - zTarget > 1e-9) onPlunge?.(zEntry - zTarget);
    plungeInStrokes(emit, rapid, pts[0][0], pts[0][1], zEntry, zTarget, maxPlunge);
  };
  if (!ramping || pts.length < 2 || length < minLength) {
    if (ramping) forcedPlunge();
    else emit(pts[0][0], pts[0][1], zTarget, FEED.PLUNGE);
    // Which of the two this is decides how the pass that follows is classed,
    // and the distinction is not cosmetic. With no ramp asked for, a plunge is
    // simply how this operation enters and what follows is ordinary cutting,
    // held to the bite limit like everything else. Where a ramp *was* asked for
    // and the span is too short to take one, the pass that follows is the
    // entry — the same material the zig-zag and its two return traversals used
    // to remove, and those were leads. Calling it a cut instead would report a
    // bite that the ramp angle, not the bite limit, is what governs.
    return walk(forward, 1, zTarget, ramping ? FEED.LEAD : FEED.CUT);
  }

  const ramp = rampSlopeFor(zEntry - zTarget, length, rampAngleDeg);
  const { slope } = ramp;
  if (ramp.steepened) onSteepen?.((Math.atan(slope) * 180) / Math.PI);
  emit(pts[0][0], pts[0][1], zEntry, FEED.PLUNGE);   // through air to material top

  let z = zEntry;
  // one spare lap over what the slope was solved for, so float error at the
  // last chord cannot leave the ramp one micron short and fall through
  for (let lap = 0; lap <= MAX_RAMP_LAPS; lap++) {
    const path = lap % 2 === 0 ? forward : back;
    const other = lap % 2 === 0 ? back : forward;
    for (let i = 1; i < path.length; i++) {
      const [ax, ay] = path[i - 1];
      const [x, y] = path[i];
      const len = Math.hypot(x - ax, y - ay);
      const dz = len * slope;
      if (dz <= 1e-12) continue;
      if (z - dz <= zTarget + 1e-9) {
        const f = (z - zTarget) / dz;
        emit(ax + (x - ax) * f, ay + (y - ay) * f, zTarget, FEED.RAMP);
        walk(path, i, zTarget, FEED.LEAD);          // finish this traversal at depth
        return walk(other, 1, zTarget, FEED.LEAD);  // and come back over the wedge
      }
      z -= dz;
      emit(x, y, z, FEED.RAMP);
    }
  }
  // a span too short for the ramp to ever land: drop in and cut it
  forcedPlunge();
  return walk(forward, 1, zTarget, FEED.CUT);
}

/**
 * How far above the top of what it is entering the tool backs out to between
 * strokes of a pecked plunge, and how far above the last depth it comes back
 * down to at rapid before feeding on. Both in mm.
 */
const PECK_LIFT = 1;
const PECK_CLEAR = 0.5;

/**
 * Straight down from `zFrom` — the top of the material being entered — to
 * `zTo`, in strokes no deeper than `stroke`, backing out of the hole between
 * them.
 *
 * A flat end mill plunged into solid cuts a hole exactly its own diameter, with
 * nowhere for the chips to go but up the flutes, and the deeper the hole the
 * longer they have to travel. That is the case for pecking a drill, and it is
 * the same case here: on a square pocket in a 12mm-cutter adaptive pass, the
 * last core of a level was entered with a single 19mm stroke — two thirds of
 * the end face in the material and 1.3cm³ of chips to get out of a hole the
 * cutter itself fills, in one move. Written as strokes of one cutter diameter
 * it is two.
 *
 * Without a way to back out (`rapid`) the descent cannot be pecked, and is one
 * stroke as it always was.
 *
 * @param emit (x, y, z, feedClass) => void, the caller's cutting-move sink
 * @param rapid (x, y, z) => void, or null
 * @param stroke the deepest one stroke goes, in mm; Infinity for no limit
 */
export function plungeInStrokes(emit, rapid, x, y, zFrom, zTo, stroke = Infinity) {
  if (!rapid || !(stroke > 0) || zFrom - zTo <= stroke + 1e-9) {
    emit(x, y, zTo, FEED.PLUNGE);
    return;
  }
  let z = zFrom;
  while (z - zTo > 1e-9) {
    const next = Math.max(zTo, z - stroke);
    emit(x, y, next, FEED.PLUNGE);
    if (next <= zTo + 1e-9) return;
    // out of the hole, and back to just above where the last stroke ended
    rapid(x, y, zFrom + PECK_LIFT);
    rapid(x, y, next + PECK_CLEAR);
    z = next;
  }
}

/** Return the loop rotated so it starts at `start`, with `origin` prepended. */
function rotateLoop(loop, start, origin) {
  const n = loop.length / 2;
  const out = [origin[0], origin[1]];
  for (let k = start; k < start + n; k++) {
    const idx = ((k % n) + n) % n;
    out.push(loop[idx * 2], loop[idx * 2 + 1]);
  }
  return out;
}

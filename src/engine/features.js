// What is on the part, and the operations that would make it.
//
// A first program for a part is mostly the same few decisions: face the top, rough
// what stands open, pocket what is closed in, finish the floors and the slopes, cut
// the outline, spot and drill the holes (tap the ones that are tapping drills), break
// the edges. Nothing in them needs judgement until they are written down, and typing
// them in is where the time goes — so this reads the part and proposes them, and the
// user takes or leaves each one.
//
// The plan is for the whole part: what is ticked, cut in that order, leaves nothing
// but what no cutter gets to, and that is said. So the cutters are chosen together —
// a large one for most of the metal and a small one after it for the places the large
// one leaves, where that is quicker than the small one alone — and each pass is told
// what the ones before it did.
//
// It recognises from the *triangles*, by slicing, which is what the hole,
// pocket and contour strategies themselves do: a STEP face adds a name to a
// feature and not a different way of finding it, and an STL has no faces at all.
// So whatever is proposed here is something the strategy it names will find too,
// and the proposal is never a feature the generator cannot see.
//
// It does not set a single pick. An operation with no region picks machines
// everything it finds, which is exactly what is wanted — and a pick that went
// stale would be the other way round (see engine/regions.js).

import { computeBounds } from '../geom/mesh.js';
import { offsetLoops, loopArea, loopsBounds } from '../geom/clipper.js';
import { surfaceProbe } from '../geom/heightmap.js';
import { findHoles, fitCircle, roomAroundHole } from './strategies/drill.js';
import { tapDrillDiameter, opensHole } from './strategies/holes.js';
import { boreRadii, pitchFor } from './strategies/bore.js';
import { defaultParamsFor } from './op-defaults.js';
import { drawnChamfers, slopedFaces } from './edge-breaks.js';
import { readSpaces, been, SMALLEST, ROOM, GAP_FOR } from './spaces.js';
import { plural } from './text.js';

/** Metric coarse threads and the pitch each is tapped at. */
const METRIC = [
  [3, 0.5], [4, 0.7], [5, 0.8], [6, 1], [8, 1.25], [10, 1.5], [12, 1.75],
];
/** A hole this much off a tapping drill is not one. */
const TAP_DRILL_TOLERANCE = 0.1;
/** A spot drill is this much narrower than the way down to the hole, mm. */
const SPOT_CLEARANCE = 0.4;
/** Above this a hole is milled, not drilled. */
const BORE_FROM = 16;
/** A recess is milled from here up: below it there is no end mill that goes round in it, mm. */
const RECESS_FROM = 3;
/** How wide an end mill may be for a hole it goes round in, in diameters of the hole. */
const GOES_ROUND_IN = 2 / 3;
/** Sizes an end mill comes in, mm. */
export const MILL_SIZES = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20];
/** The end mill most of the metal comes off with, where nothing narrower is asked for, mm. */
const MAIN_CUTTER = 12;

// What the cutters are chosen by: minutes, near enough to tell a good choice from a bad
// one, taken from pockets, the corners of pockets, outlines and bores cut with ⌀2 to ⌀12
// in aluminium.
// Clearing goes by the cube of the diameter: the width of the bite and the depth of it
// go by the diameter, and so does the feed a tooth takes. Half the size is eight times
// as long, which is why a large one goes first even where a small one has to follow.

/** To clear a mm³ with a cutter 1mm across. */
const CLEARING = 0.045;
/** The same in the places another cutter left, which are narrow. */
const PICKING = 0.055;
/** And to get to each of them. */
const PLACE = 0.05;
/** To cut a mm² of wall along an outline with a cutter 1mm across, as wide as it is in the billet… */
const OUTLINING = 0.0042;
/** …which goes by this power of the diameter. */
const OUTLINING_BY = 1.3;
/** How many of its diameters a cutter goes round in a hole in a minute. */
const ROUND_A_MINUTE = 115;
/** One more tool in the program. */
const ONE_MORE_TOOL = 0.35;
/** Less metal than this is none, mm³. */
const NOTHING = 0.5;
/** What one operation fewer is worth: a shorter list to read and to check. */
const ONE_MORE_PASS = 0.15;

/** How deep a cutter goes down a corner, in its own diameters. A deeper one is left rounder. */
const STIFF = 5;
/** …and down a gap, which nothing wider fits. */
const REACH = 8;
/** The cutter for corners drawn sharp, mm: none makes them, and this one leaves them at 3mm. */
const FOR_SHARP = 6;
/** The ball that finishes slopes, mm. */
const BALL = 6;

/** Slopes shallower than this are flat and steeper than this are wall; between is a surface to finish. */
const SLOPE_FROM = 2;
const SLOPE_TO = 88;
/** Plan area, mm², below which a slope is an edge break and not a surface. */
const SLOPE_MIN_AREA = 4;
/** From here a slope is quicker gone round in rings than back and forth, degrees from level. */
const RINGS_FROM = 40;
/** …and from here level by level. */
const LEVELS_FROM = 75;
/** The leans a chamfer mill is bought in, degrees from level: 60, 90 and 120 degree cutters. */
const CHAMFER_LEANS = [60, 45, 30];
/** The widest one the point of a chamfer mill takes off in one go, mm. */
const CHAMFER_BITE = 1.5;
/** A chamfer shorter than this is a facet of something else, mm. */
const SHORTEST_CHAMFER = 5;

const round = (v, step) => Math.round(v / step) * step;
const fmt = (v) => `${Math.round(v * 100) / 100}`.replace(/\.0+$/, '');
const listed = (parts) => (parts.length > 1
  ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] ?? '');

/** A closed loop wound counter-clockwise, which is how the offsetter reads material. */
function counterClockwise(loop) {
  if (loopArea(loop) >= 0) return loop;
  const out = new Array(loop.length);
  const n = loop.length / 2;
  for (let i = 0; i < n; i++) {
    out[i * 2] = loop[(n - 1 - i) * 2];
    out[i * 2 + 1] = loop[(n - 1 - i) * 2 + 1];
  }
  return out;
}

/** The widest circle that fits inside a void, found by shrinking it until it is gone. */
export function inscribedDiameter(loop) {
  const shape = counterClockwise(loop);
  const b = loopsBounds([shape]);
  let hi = Math.min(b.max[0] - b.min[0], b.max[1] - b.min[1]) / 2;
  let lo = 0;
  if (!(hi > 0)) return 0;
  for (let i = 0; i < 14 && hi - lo > 0.02; i++) {
    const mid = (lo + hi) / 2;
    const left = offsetLoops([shape], -mid);
    if (left.length > 0 && left.some((l) => Math.abs(loopArea(l)) > 1e-6)) lo = mid; else hi = mid;
  }
  return 2 * lo;
}

/** Operations that finish a slope. */
const FINISHES_SLOPES = ['waterline', 'parallel3d', 'scallop'];
/** Operations that take the bulk of the metal off. */
const ROUGHS = ['adaptive', 'clear2d'];
/** Operations that hold an end mill: what one of them has is in the program, and costs no tool change. */
const END_MILLED = new Set(['face', 'contour2d', 'pocket', 'slot', 'bore', ...ROUGHS]);

/**
 * Whether the setup already does what a proposal would add, as a phrase for the
 * summary, or null.
 *
 * A proposal is the same as an operation when it is the same strategy with the
 * same reach: nothing restricted to picked faces counts, because it does not
 * cover the part. Holes are the case worth the care — a pocket, a clear or an
 * adaptive with a cutter narrower than a hole opens the hole as it clears, so a
 * spot and a drill proposed after one are a pair of cuts into air (see readHoles).
 */
function alreadyDone(p, existing) {
  const same = (types, also = () => true) => existing.find((e) => !e.restricted && types.includes(e.type) && also(e));
  const rest = (e) => !!e.params?.restMachining;
  const d = p.toolSpec?.diameter;
  switch (p.id) {
    case 'face': return same(['face']) && 'a facing operation';
    case 'outline': return same(['contour2d']) && 'an outline operation';
    case 'rough': return same(ROUGHS, (e) => !rest(e)) && 'a roughing operation';
    case 'pocket': return same(['pocket'], (e) => !rest(e)) && 'a pocket operation';
    // a raster over everything does the floors as well, only slower
    case 'floors': return same(['parallel3d', 'scallop'], (e) => e.params?.levelOnly || !rest(e)) && 'a pass over the floors';
    case 'slopes': return same(FINISHES_SLOPES, (e) => !e.params?.levelOnly) && 'a finishing pass over the slopes';
    case 'spot': return same(['spot']) && 'a spot operation';
    default: break;
  }
  if (p.id.startsWith('rest-') || p.id === 'rough-gaps') return same(['pocket', ...ROUGHS], rest) && 'a pass for what the large cutter leaves';
  if (p.id.startsWith('chamfer-')) return same(['chamfer']) && 'a chamfer operation';
  if (p.id.startsWith('drill-')) return same(['drill'], (e) => Math.abs((e.toolDiameter ?? -1) - d) <= 0.06) && `a ⌀${fmt(d)} drill`;
  if (p.id.startsWith('bore-')) {
    // one that names no size takes every hole it fits
    const wide = p.params.boreDiameter;
    return same(['bore'], (e) => !(e.params?.boreDiameter > 0) || Math.abs(e.params.boreDiameter - wide) <= 0.1) && `a bore of ⌀${fmt(wide)}`;
  }
  if (p.id.startsWith('tap-')) return same(['tap'], (e) => Math.abs((e.toolDiameter ?? p.toolSpec.nominal) - p.toolSpec.nominal) <= 0.1) && `a tap for M${p.toolSpec.nominal}`;
  return null;
}

/** How much sloped surface there is, and how much of it leans how far. */
function leanOf(faces) {
  let plan = 0;
  let area = 0;
  let sum = 0;
  let rings = 0;
  let levels = 0;
  for (const f of faces) {
    const surface = f.plan / Math.cos((f.angle * Math.PI) / 180);
    plan += f.plan;
    area += surface;
    sum += f.angle * f.plan;
    if (f.angle > LEVELS_FROM) levels += surface; else if (f.angle >= RINGS_FROM) rings += surface;
  }
  return {
    plan, area, angle: plan > 0 ? sum / plan : 0, rings: area > 0 ? rings / area : 0, levels: area > 0 ? levels / area : 0,
  };
}

/**
 * The one pass that finishes the slopes. One, because two of them went over the same
 * surface twice: a ball does all of it whichever way it goes, and the way that suits
 * most of it is the quick one.
 */
function finisherFor(slope) {
  if (slope.levels >= 0.5) return { opType: 'waterline', how: 'a ball nose follows them level by level' };
  if (slope.levels + slope.rings >= 0.5) return { opType: 'scallop', how: 'a ball nose goes round them in rings, evenly spaced along the surface' };
  return { opType: 'parallel3d', how: 'a ball nose goes back and forth over them' };
}

/** One size after the other, the largest first: every choice of up to three of them. */
function runsOf(sizes) {
  const all = [...sizes].sort((a, b) => b - a);
  const from = (i, n) => all.slice(i).flatMap((d, k) => [[d], ...(n > 1 ? from(i + k + 1, n - 1).map((rest) => [d, ...rest]) : [])]);
  return from(0, 3);
}

/** The billet seen from above, mm². */
function billetArea(stock) {
  if (!stock?.min || !stock?.max) return 0;
  const bar = stock.cylinder?.diameter ?? 0;
  return bar > 0 ? (Math.PI * bar * bar) / 4 : (stock.max[0] - stock.min[0]) * (stock.max[1] - stock.min[1]);
}

/** "a gap 6 mm wide and 4 inside corners" */
function placesOf(needs) {
  const gaps = needs.filter((n) => n.what === 'gap');
  const corners = needs.length - gaps.length;
  const widths = [...new Set(gaps.map((n) => fmt(round(n.width(), 0.1))))];
  return listed([
    gaps.length === 1 ? `a gap ${widths[0]} mm wide` : null,
    gaps.length > 1 ? `${gaps.length} gaps ${widths.length === 1 ? widths[0] : `from ${fmt(round(Math.min(...gaps.map((n) => n.width())), 0.1))}`} mm wide` : null,
    corners ? plural(corners, 'inside corner') : null,
  ].filter(Boolean));
}

/** How far it is round a closed loop, mm. */
function roundLoop(loop) {
  let sum = 0;
  for (let i = 0, j = loop.length - 2; i < loop.length; j = i, i += 2) sum += Math.hypot(loop[i] - loop[j], loop[i + 1] - loop[j + 1]);
  return sum;
}

/** Minutes to cut a wall of so many mm² along an outline. */
const outlining = (d, wall) => (OUTLINING * wall) / d ** OUTLINING_BY;

/** Minutes to go round in a hole from the middle of it outward, the way bore.js does. */
function goingRound(d, { diameter, depth }) {
  const { stepdown, stepover, stockToLeave } = defaultParamsFor('bore', { tool: { type: 'flat', diameter: d } });
  const r = d / 2;
  const wall = diameter / 2 - r;
  let open = 0;
  let way = 0;
  for (const radius of [...boreRadii({ finalR: wall - stockToLeave, startR: r, step: stepover * d }), wall]) {
    const width = ((radius + r) ** 2 - open ** 2) / (2 * radius);
    way += 2 * Math.PI * radius * (depth / pitchFor(stepdown, { width, radius, tool: { diameter: d } }) + 1);
    open = radius + r;
  }
  return PLACE + way / (ROUND_A_MINUTE * d);
}

/**
 * The cutters to choose from, and what they cost to use.
 *
 * @param sizes the end mills there are, `[{ diameter, reach }]`, or null for any that is
 *   sold
 */
class Cutters {
  constructor(sizes) {
    const sorted = (list) => [...new Set(list)].sort((a, b) => a - b);
    const have = (sizes ?? []).map((s) => (s > 0 ? { diameter: s, reach: Infinity } : s));
    this.sold = sorted([...MILL_SIZES, ...have.map((s) => s.diameter)]);
    this.owned = have.length ? sorted(have.map((s) => s.diameter)) : this.sold;
    // how deep the longest of each goes, where they are somebody's own
    this.reaches = new Map();
    for (const s of have) this.reaches.set(s.diameter, Math.max(this.reaches.get(s.diameter) ?? 0, s.reach));
    this.main = this.largest(MAIN_CUTTER) ?? this.owned[0];
    /** in the program whatever is chosen, so there is no change to pay for */
    this.inUse = new Set();
    this.left = new Map();
  }

  /** The largest there is, no larger than this. */
  largest(limit) {
    return this.owned.filter((d) => d <= limit + 1e-6).pop();
  }

  /** Whether there is one of this size long enough to go that deep between walls. */
  goesDown(d, depth) {
    return depth <= (this.reaches.get(d) ?? Infinity) + 1e-6;
  }

  changeTo(d) {
    return this.inUse.has(d) ? 0 : ONE_MORE_TOOL;
  }

  /** What a cutter leaves, and how stiff the one has to be that goes there: asked for by every choice. */
  #placesLeft(spaces, kind, cutter) {
    const key = `${kind} ${cutter}`;
    if (!this.left.has(key)) {
      this.left.set(key, spaces.needs(kind, cutter, this.sold)
        .map((n) => ({ ...n, stiff: n.depth / (n.what === 'gap' ? REACH : STIFF) - 1e-6 })));
    }
    return this.left.get(key);
  }

  /**
   * The passes for the places a cutter leaves: one, or a few sizes one after the other,
   * whichever is quicker of the runs in which every place meets a cutter that goes in and
   * is stiff enough to go to the bottom of it.
   *
   * @returns { passes: [{ size, needs, depth, floor }], cannot, minutes } — `depth` how deep
   *   between walls the cutter of a pass goes and `floor` to what height, `cannot` the gaps
   *   that no cutter goes down
   */
  after(cutter, spaces, kind) {
    const cannot = [];
    const wanted = [];
    const places = this.#placesLeft(spaces, kind, cutter);
    for (const need of places) {
      const long = this.owned.filter((d) => d >= need.stiff && d < cutter - 1e-6 && this.goesDown(d, need.depth));
      if (need.what === 'gap') {
        if (!need.size || need.stiff > need.size) cannot.push(need);
        // none of the user's own goes in: the size that would, so that it can be said
        else wanted.push({ ...need, size: long.filter((d) => d <= need.size + 1e-6).pop() ?? need.size });
        continue;
      }
      const aim = need.what === 'sharp' ? FOR_SHARP : need.size;
      const size = long.filter((d) => d <= aim + 1e-6).pop() ?? long[0];
      // from 6mm to 5 is not a corner anybody sees
      if (size && (need.what === 'corner' || size <= 0.75 * cutter)) wanted.push({ ...need, size });
    }
    if (!wanted.length) return { passes: [], cannot, minutes: 0 };
    const sizes = [...new Set(wanted.map((n) => n.size))];
    const smallest = Math.min(...sizes);
    const leaves = (d) => spaces.volumeLeft(kind, d * GAP_FOR, been(kind, cutter));
    const least = leaves(smallest);
    // the largest of a run that goes in and is stiff enough, or, of one that leaves nothing
    // for a smaller one to do, its last
    const forPlace = (need, run) => run.find((d) => d <= need.size + 1e-6 && d >= need.stiff)
      ?? (run.at(-1) >= need.stiff && leaves(run.at(-1)) - least < NOTHING ? run.at(-1) : null);
    let best = null;
    for (const run of runsOf([...new Set([...sizes, ...this.owned.filter((d) => d > smallest && d < cutter)])])) {
      const missed = wanted.filter((need) => forPlace(need, run) === null).length;
      if (best && missed > best.missed) continue;
      let left = spaces.volumeLeft(kind, been(kind, cutter));
      let minutes = PLACE * wanted.length;
      for (const d of run) {
        const then = Math.min(left, leaves(d));
        minutes += (PICKING * (left - then)) / d ** 3 + this.changeTo(d) + ONE_MORE_PASS;
        left = then;
      }
      if (!best || missed < best.missed || minutes < best.minutes - 1e-6) best = { run, minutes, missed };
    }
    const passes = best.run.map((size) => {
      const needs = wanted.filter((need) => forPlace(need, best.run) === size);
      // It works its way down everything that is left, so it is held to the floors it is
      // stiff enough for: one for a slot of 2.5 is not to go to the foot of a window's corners.
      const goes = places.filter((n) => size >= n.stiff && !(n.what === 'gap' && n.size < size - 1e-6));
      return {
        size, needs, depth: Math.max(...needs.map((n) => n.depth)), floor: Math.min(...goes.map((n) => n.floor)),
      };
    }).filter((p) => p.needs.length);
    return { passes, cannot, minutes: best.minutes };
  }

  /**
   * The cutters an outline may be cut with. A large one is quicker, and a smaller one
   * only worth a thought where all that it takes longer may be saved by leaving the large
   * one out of the program.
   */
  forOutline(wall, height) {
    const go = this.owned.filter((d) => d <= this.main && d >= height / REACH && this.goesDown(d, height));
    const least = outlining(go.at(-1) ?? this.main, wall);
    return go.length ? go.filter((d) => outlining(d, wall) < least + 2 * ONE_MORE_TOOL) : [this.main];
  }

  /**
   * The cutter for each of these holes that an end mill goes round in, given to it as its
   * `cutter`: the quickest, with what it takes to put it in the spindle.
   *
   * @param bores [{ diameter, depth, holes }]
   * @returns the minutes of all of them
   */
  forBores(bores) {
    let minutes = 0;
    for (const bore of [...bores].sort((a, b) => b.diameter - a.diameter)) {
      const widest = Math.min(this.main, GOES_ROUND_IN * bore.diameter) + 1e-6;
      const fits = this.owned.filter((d) => d <= widest);
      const stiff = fits.filter((d) => d >= bore.depth / REACH && this.goesDown(d, bore.depth));
      const takes = (d) => goingRound(d, bore) * bore.holes.length + this.changeTo(d);
      const [best] = (stiff.length ? stiff : fits.slice(-1)).map((d) => [takes(d), d]).sort((a, b) => a[0] - b[0]);
      // where none of the user's own goes in, the size that would, so that it can be said
      bore.cutter = best?.[1] ?? MILL_SIZES.filter((d) => d <= widest).pop() ?? MILL_SIZES[0];
      this.inUse.add(bore.cutter);
      minutes += best?.[0] ?? 0;
    }
    return minutes;
  }

  /** The cutter to pocket with, and the passes after it. */
  forPockets(spaces) {
    const whole = spaces.volume('closed');
    const least = Math.min(...this.after(this.main, spaces, 'closed').passes.map((p) => p.size), this.main);
    const deep = Math.max(...spaces.pockets.map((p) => p.depth), 0);
    let best = null;
    for (const first of this.owned.filter((d) => d <= this.main && d >= Math.max(least, deep / REACH) && this.goesDown(d, deep))) {
      const left = spaces.volumeLeft('closed', been('closed', first));
      if (left > 0.9 * whole) continue;    // next to nowhere it goes
      const then = this.after(first, spaces, 'closed');
      const minutes = (CLEARING * (whole - left)) / first ** 3 + this.changeTo(first) + then.minutes;
      if (!best || minutes < best.minutes - 1e-6) best = { first, ...then, minutes };
    }
    return best ?? { first: least, passes: [], cannot: this.after(least, spaces, 'closed').cannot, minutes: 0 };
  }
}

/**
 * The round holes, sorted into how each is made: drilled, or cut out with an end mill.
 *
 * An end mill for the ones too large to drill, for a counterbore, whose floor is flat
 * where the smaller hole goes on down through it, and for a recess: a hole no deeper than
 * it is wide with a level floor. A drill leaves a cone there, and in a recess the cone is
 * most of the hole.
 *
 * @returns { holes, small, large, opened, beneath } — `small` the drilled ones, the
 *   counterbores and the recesses, `large` the ones above the size that is drilled,
 *   `opened` how many an operation of the setup cuts out already, `beneath` how many
 *   open on the underside
 */
function readHoles({ all, covered, floorAt }, existing) {
  const holes = all.filter((h) => !existing.some((e) => !e.restricted
    && opensHole({ type: e.type, cutter: e.toolDiameter, params: e.params }, h.r * 2))).map((h) => ({ ...h }));
  for (const h of holes) {
    h.d = round(h.r * 2, 0.05);
    // the one that goes on down from its floor
    h.below = holes.find((o) => o.r < h.r - 0.05 && Math.hypot(o.cx - h.cx, o.cy - h.cy) < 0.1
      && Math.abs(o.top - h.bottom) < 0.15) ?? null;
    // a floor drawn level, which a drill leaves a cone in
    h.flat = !h.runsOn && !h.below && Math.abs(floorAt(h.cx, h.cy) - h.bottom) < 0.05;
    h.recess = h.flat && h.d >= RECESS_FROM && h.top - h.bottom <= h.d;
  }
  return {
    holes,
    small: holes.filter((h) => h.d <= BORE_FROM),
    large: holes.filter((h) => h.d > BORE_FROM),
    opened: all.length - holes.length,
    beneath: covered.filter((h) => h.roofed).length,
  };
}

/**
 * What the part looks like, which is all of the work here and depends on nothing but
 * the part. The last one is kept, because the part is read again for every operation
 * that is added by hand (see app/actions/editing.js suggestedCutter), and by what is in
 * it rather than by which object it is: a setup makes its mesh afresh for whoever asks.
 */
let reading = null;
function readingOf(mesh) {
  const print = [mesh.positions, mesh.indices].map((list) => {
    const words = new Uint32Array(list.buffer, list.byteOffset, list.length);
    let hash = 2166136261;
    for (let i = 0; i < words.length; i++) hash = Math.imul(hash ^ words[i], 16777619);
    return `${list.length}:${hash}`;
  }).join(' ');
  if (reading?.print === print) return reading;
  const bounds = computeBounds(mesh.positions);
  const covered = [];
  const all = findHoles(mesh, { topZ: bounds.max[2], bottomZ: bounds.min[2], bounds, covered });
  const leaning = slopedFaces(mesh, { from: SLOPE_FROM, to: SLOPE_TO, most: 60000 });
  const chamfers = drawnChamfers(mesh, { slopes: leaning })
    .filter((c) => c.length > SHORTEST_CHAMFER && CHAMFER_LEANS.some((lean) => Math.abs(lean - c.angle) <= 1));
  const broken = new Set(chamfers.flatMap((c) => c.faces));
  const spaces = new Map();
  reading = {
    print, bounds, all, covered, chamfers,
    floorAt: surfaceProbe(mesh, { walls: false }),
    slope: leanOf(leaning.filter((f) => !broken.has(f))),
    /** the room left in the part, with these holes filled */
    spacesWithout(holes, slopes) {
      const key = `${slopes} ${holes.map((h) => `${h.cx.toFixed(2)},${h.cy.toFixed(2)},${h.top.toFixed(2)},${h.r.toFixed(2)}`).join(' ')}`;
      if (!spaces.has(key)) spaces.set(key, readSpaces(mesh, { bounds, holes, slopes }));
      return spaces.get(key);
    },
  };
  return reading;
}

/**
 * @param mesh the part, in the setup's own space (what the strategies are given)
 * @param options.stock the setup's resolved stock `{ min, max }`
 * @param options.existing what the setup already does, `[{ type, toolDiameter, restricted,
 *   params }]` — `restricted` when the operation is limited to picked faces. Whatever is
 *   already done is left out rather than proposed again, and said so.
 * @param options.sizes the end mills there are, when only those are to be used:
 *   `[{ diameter, reach }]`, `reach` how deep each goes before its shank is wider than its
 *   cut; null for any size that is sold
 * @returns { proposals, summary, warnings } — proposals in running order, each
 *   `{ id, group, label, detail, opType, name, params, toolSpec, enabled, warnings, helper }`
 */
export function recogniseFeatures(mesh, { stock = null, existing = [], sizes = null } = {}) {
  const proposals = [];
  const warnings = [];
  if (!mesh?.positions?.length || !mesh.indices?.length) {
    return { proposals, summary: 'There is no part to read.', warnings: ['import a model first'] };
  }
  const add = (p) => proposals.push({ detail: null, params: {}, enabled: true, warnings: [], ...p });
  const part = readingOf(mesh);
  const { bounds, chamfers, slope } = part;
  const top = bounds.max[2];
  const bottom = bounds.min[2];
  const height = top - bottom;
  const summary = [];
  const left = [];

  // --- what there is --------------------------------------------------------
  const hasSlope = slope.plan >= Math.max(SLOPE_MIN_AREA, 0.005 * (bounds.max[0] - bounds.min[0]) * (bounds.max[1] - bounds.min[1]));
  const { holes, small, large, opened, beneath } = readHoles(part, existing);
  if (opened) left.push(`a pocket or clear that already opens ${plural(opened, 'hole')}`);
  // Seen in the part and not to be had from this side. Said, because the list
  // below reads as everything the part needs, and a setup that never gets made is
  // how a counterbore on the underside is found out at assembly.
  if (beneath) {
    warnings.push(`${beneath} round recess${beneath === 1 ? '' : 'es'} open${beneath === 1 ? 's' : ''} on the `
      + `underside only: turn the part over in a second setup to machine ${beneath === 1 ? 'it' : 'them'}`);
  }
  const spaces = part.spacesWithout(small, hasSlope);
  const enclosed = spaces.pockets.filter((p) => !(p.loops.length === 1 && fitCircle(p.loops[0])));
  const windows = enclosed.filter((p) => p.through);
  const pockets = enclosed.filter((p) => !p.through);
  const around = stock?.min && stock?.max ? Math.max(
    bounds.min[0] - stock.min[0], stock.max[0] - bounds.max[0],
    bounds.min[1] - stock.min[1], stock.max[1] - bounds.max[1]) : 0;
  // a round part in a square billet no larger than it has an outline to cut as well
  const outside = around > 0.05 || billetArea(stock) - spaces.outline.reduce((sum, loop) => sum + Math.abs(loopArea(loop)), 0) > SMALLEST;

  // What stands open to the side is roughed, and everything else goes with it: the
  // pockets, and the round holes too large to drill.
  const roughing = !!stock?.max && (hasSlope || spaces.steps.length > 0);
  const cutters = new Cutters(sizes);
  // …and what is too narrow for the large cutter is a gap and not a step
  const steps = spaces.floorsFor('open', cutters.main + ROOM).length;
  // what the setup holds already, and a cutter that is made up to face with
  const skim = stock?.max ? stock.max[2] - top : 0;
  for (const e of existing) if (e.toolDiameter > 0 && END_MILLED.has(e.type)) cutters.inUse.add(e.toolDiameter);
  if (skim > 0.05 && !sizes && !existing.some((e) => e.type === 'face')) cutters.inUse.add(MAIN_CUTTER);
  const drilledUpTo = small.length ? Math.max(...small.map((h) => h.d)) : 0;
  const leaveHoles = drilledUpTo > 0 ? { drilledUpTo } : {};
  // `depth` is how deep between walls it goes, and `reach` how far below the top of the
  // part, which is as deep as there can be a wall beside it. `along`: how deep it goes round
  // in a hole, with its whole length along the wall. `soft`: a size that is preferred, for
  // what is not narrower than anything.
  const endMill = (maxDiameter, {
    floor = bottom, depth = top - floor, along = 0, soft = false,
  } = {}) => ({
    family: 'flat', square: true, maxDiameter, depth, reach: top - floor, ...(along ? { along } : {}), ...(soft ? { soft } : {}),
  });
  const cannotReach = (needs) => {
    for (const n of needs) {
      warnings.push(`a gap ${fmt(round(n.width(), 0.1))} mm wide and ${fmt(round(n.depth, 0.1))} mm deep is `
        + `${n.size ? 'deeper than a cutter that goes in it reaches' : 'narrower than any end mill listed'}, and is left as it is`);
    }
  };
  const restPass = (pass, before, over) => add({
    id: `rest-${pass.size}`,
    group: 'Corners and gaps',
    label: `Clear ${placesOf(pass.needs)}`,
    name: pass.needs.every((n) => n.what === 'gap') ? 'Gaps' : pass.needs.some((n) => n.what === 'gap') ? 'Corners and gaps' : 'Corners',
    detail: `what the ⌀${fmt(before)} before it does not get into`
      + (pass.needs.some((n) => n.what === 'sharp') ? `; corners drawn sharp come out with a ${fmt(pass.size / 2)} mm radius` : ''),
    toolSpec: endMill(pass.size, pass),
    helper: true,
    ...over,
    params: {
      restMachining: true, ...(pass.floor > bottom + 0.05 ? { bottomZ: pass.floor } : {}), ...leaveHoles, ...over.params,
    },
  });

  // The holes that are made one by one, by size and by how, once a cutter this wide has
  // cleared the pockets and the round holes it gets into with them.
  const milledBy = (clearing) => large.filter((h) => h.d > clearing * 1.1);
  const groupsAfter = (clearing) => {
    const milled = milledBy(clearing);
    const groups = new Map();
    for (const h of holes) {
      if (milled.includes(h)) continue;
      const kind = h.below ? 'Counterbore' : h.recess ? 'Recess' : 'Bore';
      const bored = h.d > BORE_FROM || !!h.below || h.recess;
      const key = `${h.d} ${bored ? kind : 'drilled'}`;
      const g = groups.get(key) ?? { diameter: h.d, kind, bored, holes: [], through: 0, depth: 0, floor: Infinity };
      g.holes.push(h);
      if (h.runsOn || h.bottom <= bottom + 0.05) g.through++;
      g.depth = Math.max(g.depth, h.top - h.bottom);
      g.floor = Math.min(g.floor, h.bottom);
      groups.set(key, g);
    }
    return [...groups.values()].sort((a, b) => a.diameter - b.diameter);
  };

  // With nothing to rough, the cutters for the outline, the pockets and the holes an end
  // mill goes round in are chosen together. Each is paid for once, so what is quickest for
  // one of them depends on what the others take: a plate of 4mm is cut out with the cutter
  // its pockets were made with, and one of 20 with a large one, which does the bores too.
  const pocketed = existing.find((e) => !e.restricted && e.type === 'pocket' && !e.params?.restMachining && e.toolDiameter > 0);
  const cutOut = existing.find((e) => !e.restricted && e.type === 'contour2d' && e.toolDiameter > 0);
  const choose = (outline) => {
    let minutes = 0;
    if (outline) {
      minutes += outlining(outline, wall) + cutters.changeTo(outline);
      cutters.inUse.add(outline);
      // a small cutter that has to come after the outline anyway does the pockets' corners too
      const beside = cutters.after(outline, spaces, 'open');
      minutes += beside.minutes;
      for (const p of beside.passes) cutters.inUse.add(p.size);
    }
    const plan = !enclosed.length ? null : pocketed
      ? { first: pocketed.toolDiameter, ...cutters.after(pocketed.toolDiameter, spaces, 'closed') }
      : cutters.forPockets(spaces);
    for (const size of plan ? [plan.first, ...plan.passes.map((p) => p.size)] : []) cutters.inUse.add(size);
    const groups = groupsAfter(plan?.first ?? Infinity);
    minutes += (plan?.minutes ?? 0) + cutters.forBores(groups.filter((g) => g.bored));
    return { outline, plan, groups, minutes };
  };
  const wall = height * spaces.outline.reduce((sum, loop) => sum + (loopArea(loop) > 0 ? roundLoop(loop) : 0), 0);
  const outlines = !outside ? [null] : cutOut ? [cutOut.toolDiameter] : cutters.forOutline(wall, height);
  let chosen = null;
  for (const outline of roughing ? [] : outlines) {
    const before = new Set(cutters.inUse);
    const way = choose(outline);
    if (!chosen || way.minutes < chosen.minutes - 1e-6) chosen = { ...way, inUse: cutters.inUse };
    cutters.inUse = before;
  }
  if (chosen) cutters.inUse = chosen.inUse;

  // --- the top: face it when the billet stands above the part --------------
  if (skim > 0.05) {
    add({
      id: 'face',
      group: 'Prepare the stock',
      label: `Face the top (${fmt(skim)} mm of stock above the part)`,
      opType: 'face',
      toolSpec: { family: 'face', maxDiameter: 0, prefer: 'largest', soft: true },
    });
    summary.push('a top to face');
  }
  if (steps) summary.push(plural(steps, 'step'));
  if (pockets.length) summary.push(plural(pockets.length, 'pocket'));
  if (windows.length) summary.push(plural(windows.length, 'window'));
  if (hasSlope) summary.push(`a slope of about ${Math.round(slope.angle)}°`);

  // what has been over the open ground before the small cutter goes round it
  let after = { cutter: chosen?.outline ?? cutters.main, kind: 'open' };
  let clearing = chosen?.plan?.first ?? Infinity;       // the cutter that clears the round holes it fits as well
  if (roughing) {
    // --- rough it, then bring floors, slopes and walls to size ---------------
    const rougher = existing.find((e) => !e.restricted && ROUGHS.includes(e.type) && !e.params?.restMachining && e.toolDiameter > 0);
    const rough = rougher?.toolDiameter ?? cutters.main;
    cutters.inUse.add(rough);
    after = { cutter: rough, kind: 'all' };
    clearing = rough;
    add({
      id: 'rough',
      group: 'Roughing',
      label: 'Rough the stock down to the part',
      name: 'Rough',
      detail: `${listed([
        steps ? `${plural(steps, 'step')} open to the side` : null,
        enclosed.length ? plural(enclosed.length, 'pocket') : null, hasSlope ? 'the slopes' : null,
      ].filter(Boolean)) || 'the billet round it'}: deep, light cuts that leave 0.3 mm for the passes after`,
      opType: 'adaptive',
      params: { ...(hasSlope ? { stepUp: 0.2 } : {}), ...leaveHoles },
      toolSpec: { ...endMill(MAIN_CUTTER, { soft: true }), square: false },
    });
    // The ball goes wherever it fits, and where only it fits nothing has been before
    // it: down a gap at the full depth of the metal in it.
    const wide = hasSlope ? cutters.after(rough, spaces, 'all').passes
      .filter((p) => p.needs.some((n) => n.what === 'gap' && n.width() > BALL)) : [];
    if (wide.length) {
      restPass(wide[0], rough, {
        id: 'rough-gaps', opType: 'clear2d', name: 'Rough the gaps', group: 'Roughing',
        label: `Rough ${placesOf(wide[0].needs.filter((n) => n.what === 'gap'))}`,
        params: { stockToLeave: 0.3 },
      });
    }
    const floors = spaces.floorsFor('all', rough + ROOM);
    if (floors.length) {
      add({
        id: 'floors',
        group: 'Finishing',
        label: floors.length === 1 ? `Finish the floor at Z${fmt(floors[0])}` : `Finish the ${floors.length} floors`,
        name: 'Floors',
        detail: 'level ground, which an end mill does in wide steps, and the walls along it',
        opType: 'parallel3d',
        params: { levelOnly: true, ...leaveHoles },
        toolSpec: endMill(rough, { soft: true }),
        helper: true,
      });
    }
    if (hasSlope) {
      const { opType, how } = finisherFor(slope);
      add({
        id: 'slopes',
        group: 'Finishing',
        label: 'Finish the slopes',
        name: 'Slopes',
        detail: `${fmt(Math.round(slope.area))} mm² of them, leaning about ${Math.round(slope.angle)}°; ${how}`,
        opType,
        params: { restMachining: true, ...leaveHoles },
        toolSpec: { family: 'ball', maxDiameter: BALL },
      });
    }
  } else if (enclosed.length) {
    // --- pockets: nothing stands open, so each is entered from above ---------
    const { plan } = chosen;
    const deepest = Math.min(...pockets.map((p) => p.z));
    const narrowest = Math.min(...enclosed.map((p) => inscribedDiameter(p.loops[0])));
    const count = listed([
      pockets.length ? plural(pockets.length, 'pocket') : null, windows.length ? plural(windows.length, 'window') : null,
    ].filter(Boolean));
    add({
      id: 'pocket',
      group: 'Pockets',
      label: pockets.length
        ? `${enclosed.length === 1 ? 'Pocket' : count[0].toUpperCase() + count.slice(1)}, down to Z${fmt(deepest)}${windows.length ? ' and right through' : ''}`
        : `${enclosed.length === 1 ? 'Window' : count}, right through`,
      detail: `the narrowest is ${fmt(round(narrowest, 0.1))} mm across`,
      opType: 'pocket',
      params: { ...leaveHoles },
      toolSpec: endMill(plan.first, {
        depth: Math.max(...enclosed.map((p) => p.depth)), floor: windows.length ? bottom : deepest,
      }),
    });
    for (const pass of plan.passes) restPass(pass, plan.first, { opType: 'pocket', group: 'Pockets' });
    cannotReach(plan.cannot);
  }

  // --- the outline: when there is billet outside the part ------------------
  const milledHoles = milledBy(clearing);
  const throughWalls = roughing && (milledHoles.some((h) => h.runsOn)
    || windows.some((w) => w.ways.some((way) => inscribedDiameter(way[0]) > after.cutter + ROOM)));
  const { passes: last, cannot } = roughing || outside ? cutters.after(after.cutter, spaces, after.kind) : { passes: [], cannot: [] };
  cannotReach(cannot);
  const gaps = last.flatMap((p) => p.needs).filter((n) => n.what === 'gap');
  if (gaps.length) summary.push(placesOf(gaps));
  const cutOutline = () => {
    if (outside || throughWalls) {
      add({
        id: 'outline',
        group: 'Profile',
        ...(roughing ? {
          label: throughWalls ? 'Finish the outside, and the openings that go right through' : 'Finish the outside of the part',
          detail: 'the 0.3 mm the roughing left on the walls',
        } : {
          label: `Cut the outline${around > 0.05 ? ` (${fmt(around)} mm of billet round the part)` : ''}`,
          detail: last.length ? null : 'last: it frees the part',
        }),
        opType: 'contour2d',
        params: { ...(throughWalls ? { profile: 'all', ...leaveHoles } : {}) },
        toolSpec: endMill(after.cutter, { soft: true }),
        warnings: height < 1 ? ['the part is thin: hold it down before this cut'] : [],
      });
    }
    for (const pass of last) restPass(pass, after.cutter, { opType: 'clear2d', params: { stockToLeave: 0 } });
  };
  // Once it has been roughed the part stands clear already, and its walls are finished
  // before the small cutter goes round looking for what is left of them. Cut out of the
  // plate, the outline is what lets go of it, so it waits.
  if (roughing) cutOutline();

  // --- holes: grouped by diameter, and the ones that are tapping drills ----
  for (const pass of last) cutters.inUse.add(pass.size);
  const bySize = chosen?.groups ?? groupsAfter(clearing);
  if (!chosen) cutters.forBores(bySize.filter((g) => g.bored));
  const made = bySize.flatMap((g) => g.holes);
  // Every drill starts in a spot: at the top hole on its centre, because the ones under
  // that are under metal still. A hole that is milled needs none, unless one that is
  // drilled goes on down from it.
  const shared = made.some((h) => h.d > BORE_FROM && h.below);
  const spots = made.filter((h) => (shared || h.d <= BORE_FROM)
    && !made.some((o) => o !== h && o.top > h.top + 0.1 && Math.hypot(o.cx - h.cx, o.cy - h.cy) < 0.1));
  if (spots.length && bySize.some((g) => !g.bored)) {
    // The spot drill has to go down to the highest hole on each centre, through
    // whatever stands round it: a hole in the floor of a 5mm pocket is not spotted
    // by a ⌀6 cutter, whatever it would do to a hole on the top face.
    let room = Infinity;
    const slices = new Map();
    for (const h of spots) room = Math.min(room, roomAroundHole(mesh, h, top, slices));
    // room for any spot drill there is is no limit to speak of
    if (room > 12) room = Infinity;
    const fits = room === Infinity ? 0 : Math.max(0, room - SPOT_CLEARANCE);
    add({
      id: 'spot',
      group: 'Holes',
      label: `Spot the ${plural(spots.length, 'hole')}`,
      detail: [
        'so each drill starts where it was told',
        room < Infinity ? `the narrowest way down to one is ${fmt(room)} mm, so the spot drill is ⌀${fmt(fits)} or under` : null,
      ].filter(Boolean).join('; '),
      opType: 'spot',
      params: large.length && !shared ? { ...leaveHoles } : {},
      toolSpec: { family: 'spot', ...(room < Infinity ? { maxDiameter: fits } : {}) },
      enabled: !(fits < 1 && room < Infinity),   // no spot drill goes down it: offered, not ticked
      warnings: room < Infinity && fits < 1
        ? [`a hole is reached through ${fmt(room)} mm: no spot drill goes down it`] : [],
    });
  }
  for (const g of bySize) {
    const n = g.holes.length;
    const size = `⌀${fmt(g.diameter)}`;
    const how = g.through === n ? 'through' : g.through === 0 ? 'blind' : 'through and blind';
    const thread = METRIC.find(([m, p]) => Math.abs(tapDrillDiameter(m, p) - g.diameter) <= TAP_DRILL_TOLERANCE);
    if (g.bored) {
      add({
        id: `bore-${g.diameter}`,
        group: 'Holes',
        label: g.kind === 'Bore' ? `Bore ${n} × ${size} (${how})`
          : `${g.kind === 'Recess' ? `Mill ${n} shallow hole${n === 1 ? '' : 's'} of` : `Counterbore ${n} ×`} ${size}`,
        name: `${g.kind} ${size}`,
        detail: g.kind === 'Bore'
          ? 'too large to drill: an end mill goes down it in a helix'
          : 'an end mill goes down it in a helix, and leaves its floor flat',
        opType: 'bore',
        params: {
          boreDiameter: g.diameter, diameterTol: 0.1,
          // it takes every hole of its size, and one that is drilled can go on down
          ...(made.some((h) => h.d === g.diameter && h.bottom < g.floor - 0.05) ? { bottomZ: g.floor } : {}),
        },
        toolSpec: endMill(g.cutter, { depth: g.depth, along: g.depth, floor: g.floor }),
      });
      continue;
    }
    add({
      id: `drill-${g.diameter}`,
      group: 'Holes',
      label: `Drill ${n} × ${size} (${how})`,
      name: `Drill ${size}`,
      detail: [
        thread ? `${size} is the tapping drill for M${thread[0]}×${thread[1]}` : null,
        g.holes.some((h) => h.flat) ? 'the point of the drill leaves a cone on a flat floor' : null,
      ].filter(Boolean).join('; ') || null,
      opType: 'drill',
      // each op takes only its own size
      params: { diameterTol: 0.06 },
      toolSpec: { family: 'drill', diameter: g.diameter, reach: g.depth },
    });
    if (thread) {
      add({
        id: `tap-M${thread[0]}`,
        group: 'Holes',
        label: `Tap ${n} × M${thread[0]}×${thread[1]}`,
        name: `Tap M${thread[0]}`,
        // A 5mm hole is as likely a 5mm hole as an M6 one. Offered, not assumed.
        detail: 'off until you say they are threaded — a hole this size is also just a hole',
        opType: 'tap',
        params: { diameterTol: 0.3 },
        toolSpec: { family: 'tap', nominal: thread[0], pitch: thread[1] },
        enabled: false,
      });
    }
  }
  if (holes.length) {
    const kinds = new Set(holes.map((h) => h.d)).size;
    summary.push(`${plural(holes.length, 'hole')} in ${plural(kinds, 'size')}`);
  }

  // --- the edges that are drawn broken ----------------------------------------
  for (const c of chamfers) {
    const lean = CHAMFER_LEANS.find((l) => Math.abs(l - c.angle) <= 1);
    const width = round(c.width, 0.05);
    add({
      id: `chamfer-${fmt(c.z)}-${fmt(width)}`,
      group: 'Edges',
      label: `Chamfer the edges at Z${fmt(c.z)}: ${fmt(width)} mm at ${lean}°`,
      name: `Chamfer ${fmt(width)} mm`,
      detail: `drawn on the part, ${fmt(Math.round(c.length))} mm of it; run round once with a chamfer mill`,
      opType: 'chamfer',
      params: { topZ: c.z, bottomZ: bottom, chamferWidth: width, chamferEdges: 'drawn', chamferPasses: Math.ceil(width / CHAMFER_BITE - 1e-6) },
      toolSpec: { family: 'chamfer', tipAngle: 180 - 2 * lean, width },
    });
  }
  if (chamfers.length) summary.push(plural(chamfers.length, 'chamfer'));

  if (!roughing) cutOutline();
  if (outside) summary.push('an outline to cut');

  // Two operations that take the same size ask for the same cutter: one long enough for both.
  const sizeOf = ({ family, maxDiameter }) => (family === 'face' && !sizes ? MAIN_CUTTER
    : family === 'flat' ? MILL_SIZES.filter((d) => d <= maxDiameter + 1e-9).pop() : null);
  for (const { toolSpec } of proposals) {
    const size = sizeOf(toolSpec);
    if (!size) continue;
    const same = proposals.map((p) => p.toolSpec).filter((spec) => sizeOf(spec) === size);
    for (const far of ['reach', 'along']) {
      const most = Math.max(...same.map((spec) => spec[far] ?? 0));
      if (most > 0) toolSpec[far] = most;
    }
  }

  // --- what the setup already does -------------------------------------------
  const kept = proposals.filter((p) => {
    const why = alreadyDone(p, existing);
    if (why) left.push(why);
    return !why;
  });
  if (!kept.length && !left.length) warnings.push('nothing here to propose: no top to face, no pockets, no round holes, no billet round it');
  return {
    proposals: kept,
    summary: [
      summary.length ? `Found ${listed(summary)}.` : 'Nothing recognised.',
      left.length ? `Left out, because this setup already has ${[...new Set(left)].join(', ')}.` : '',
    ].filter(Boolean).join(' '),
    warnings,
  };
}

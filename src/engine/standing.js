// How high the metal still stands where a finishing pass starts, by what the roughing
// ahead of it could get to.
//
// A finishing pass takes the part for all there is, plus the steps a roughing leaves
// (heights.js clearOfRoughing). That holds wherever the roughing has been, and it has
// not been everywhere: a channel narrower than its cutter, or as wide as its cutter and
// not as wide as it with its allowance, stands to the top of the billet still. A hop
// just over the finished surface went into that at rapid, 6mm of it in a slot 10.5mm
// wide between two bores behind a ⌀12 rough.
//
// Worked out from the part and the cutter, as the roughing itself did, and not from its
// toolpath, which whoever plans this pass has not got.

import { createDropCutter } from '../geom/drop-cutter.js';
import { eachMove, OP, FEED } from './cl.js';
import { centreRoom } from './regions.js';
import { plural } from './text.js';
import { clearanceProfile } from './tool-geometry.js';

/** The roughing that goes over the whole part. A pocketing pass stays in the pockets. */
export const CLEARS_ALL = new Set(['adaptive', 'clear2d']);
/** Passes that leave next to nothing wherever their cutter fits. */
const TAKES_ALL_IT_FITS = new Set([...CLEARS_ALL, 'pocket', 'parallel3d', 'scallop', 'waterline']);
/** …and those that say nothing about what is left. */
const SKIMS = new Set(['face', 'spot', 'drill', 'tap', 'chamfer', 'engrave', 'vcarve', 'pencil', 'command']);

const allowanceOf = (op) => Math.max(0, op.params?.stockToLeave ?? 0);

/** What a pass leaves along a wall it has been at, mm: its allowance, and the corners of its rings. */
const skinOf = (op) => 1.5 * allowanceOf(op) + 0.1;

/**
 * Where a pass was let go: `{ known, at }`, `at` as regions.js centreRoom has it.
 *
 * A clamp keeps the roughing its own radius off and a smaller finisher only its own, so
 * there is a band round every clamp where the billet still stands and the finisher goes.
 * `known` is false where the picks came as what was picked and not as where that is.
 */
export function roomOf(op) {
  const lists = [...(op.regions?.include ?? []), ...(op.regions?.avoid ?? [])];
  if (!lists.every((loop) => Number.isFinite(loop?.[0]))) return { known: false, at: null };
  return { known: true, at: centreRoom(op.regions, { radius: op.tool.diameter / 2 }) };
}

/** `(x, y) => z`, how low the cutter of a roughing pass can have come there: ∞ where it was not let go. */
export function levelUnder(mesh, op) {
  const drop = createDropCutter(mesh, { type: 'flat', diameter: op.tool.diameter + 2 * allowanceOf(op) });
  const { at } = roomOf(op);
  return at ? (x, y) => (at(x, y) ? drop(x, y) : Infinity) : drop;
}

/** All round, 16 ways: cos and sin. */
const ROUND = Array.from({ length: 16 }, (_, k) => [Math.cos((k * Math.PI) / 8), Math.sin((k * Math.PI) / 8)]);
/** How many rings are asked between the axis and the furthest a cutter may be off it. */
const RINGS = 5;
/** Out to where a rounded cutter is held against what may stand, as shares of its radius. */
const PARTS = [1, 0.8, 0.5, 0];

/**
 * How low these passes got at a place, for a cutter of radius `r` standing there, as
 * `(x, y) => z`: −∞ beside the part, where they went all the way down, and ∞ where none
 * of them was let go.
 *
 * All of the ground under the cutter has to have been under theirs. Where theirs is the
 * wider one it is enough that it stood anywhere near enough to cover it; where it is
 * the narrower one, it has to have been all round the edge of it.
 *
 * @param slack (op) => how much under the edge of this cutter may have been missed, mm
 */
function loweredBy(mesh, r, ops, slack = () => 0) {
  const passes = ops.map((op) => ({
    spare: op.tool.diameter / 2 - r + slack(op),
    bottom: Number.isFinite(op.params?.bottomZ) ? op.params.bottomZ : -Infinity,
    drop: levelUnder(mesh, op),
  }));
  return (x, y, enough = -Infinity) => {
    let low = Infinity;
    for (const { spare, bottom, drop } of passes) {
      let here = drop(x, y);
      if (spare > 0.05) {
        for (let ring = 1; ring <= RINGS && here > enough; ring++) {
          const off = (spare * ring) / RINGS;
          for (const [dx, dy] of ROUND) {
            here = Math.min(here, drop(x + dx * off, y + dy * off));
            if (here <= enough) break;
          }
        }
      } else if (spare < -0.05) {
        for (const [dx, dy] of ROUND) here = Math.max(here, drop(x + dx * spare, y + dy * spare));
      }
      low = Math.min(low, Math.max(here, bottom));
      if (low <= enough) break;
    }
    return low;
  };
}

/**
 * @param mesh the part
 * @param tool the cutter of the pass that is being planned
 * @param earlier the passes ahead of it, `[{ type, tool, params, regions, enabled }]`, or
 *   null when they are not known; `regions` as the loops they were given
 * @param top how high the billet stands at most
 * @returns `{ at, clearAt, missed, missedOver }`:
 *   `at(x, y)` how high the metal may stand under the cutter there, the steps of a slope
 *   aside: `top` where none of them is known to have been, which is everywhere when one
 *   was held to a region nobody can place;
 *   `clearAt(x, y, enough)` how high the tip has to be there for the cutter, by its own
 *   shape, to clear all that may stand: again without the steps, and without the skin an
 *   allowance leaves along a wall, which a pass working its way down that wall is there
 *   for. Anything up to `enough` will do for an answer, and most places are asked once;
 *   `missed(x, y, z, care)` how much stands over `z` that none of them can have taken, mm,
 *   and 0 wherever that is not known for certain or is no more than `care`, which saves
 *   most of the asking. What an allowance leaves along a wall is
 *   not missed. null where nothing at all can be said of it;
 *   `missedOver(x, y, z)` the same for a point of the ground instead of a cutter over it;
 *   `held` whether a clamp or a region kept any of them off somewhere
 */
export function standingStock({ mesh, tool, earlier, top }) {
  const r = tool.diameter / 2;
  const before = (earlier ?? []).filter((op) => op.enabled !== false && op.tool?.diameter > 0);
  const roughs = before.filter((op) => CLEARS_ALL.has(op.type));
  const sure = roughs.filter((op) => roomOf(op).known);
  const lowest = sure.length ? loweredBy(mesh, r, sure) : null;
  const at = (x, y) => (lowest ? Math.min(top, lowest(x, y)) : top);
  let rings = null;
  const clearAt = (x, y, enough = -Infinity) => {
    if (!sure.length || top <= enough) return top;
    if (!rings) {
      const over = clearanceProfile(tool);
      rings = (over(r) > 0.05 ? PARTS : [1]).map((part) => ({
        rise: over(part * r), been: loweredBy(mesh, part * r, sure, skinOf),
      }));
    }
    let high = -Infinity;
    for (const { rise, been } of rings) {
      high = Math.max(high, Math.min(top, been(x, y, Math.max(high, enough) + rise)) - rise);
    }
    return high;
  };

  const accounted = roughs.length > 0 && before.every((op) => SKIMS.has(op.type) || TAKES_ALL_IT_FITS.has(op.type));
  const passes = before.filter((op) => TAKES_ALL_IT_FITS.has(op.type));
  const over = (radius, slack) => {
    let been = null;
    return (x, y, z, care = 0) => {
      if (!(top > z + care)) return 0;
      been ??= loweredBy(mesh, radius, passes, slack);
      const mm = Math.min(top, been(x, y, z + care)) - z;
      return mm > care ? mm : 0;
    };
  };
  return {
    at,
    clearAt,
    missed: accounted ? over(r, skinOf) : null,
    missedOver: accounted ? over(0, allowanceOf) : null,
    held: passes.some((op) => roomOf(op).at),
  };
}

/** How much of a cutter's radius apart the ground is asked about, to see how far a place goes. */
const ASKED = 1 / 3;
/** A place is no longer followed past this many of those. */
const MOST_ASKED = 20_000;

/**
 * The places the roughing never got into, by more than the steps a pass expects of it and
 * half the radius of its cutter.
 *
 * Places longer than the cutter is wide, that is. What stands in an inside corner is met
 * by a part of its edge for a moment, and every finishing pass does that. Whether a cutter
 * is in one is asked where it stands, to the micron: in a channel as wide as itself it has
 * three tenths of a millimetre to stand in. How far the place goes is asked of the ground,
 * a few points to the cutter, and only once there is one.
 *
 * @param standing see standingStock
 * @param options.ground (x, y) => how high the part is there, −∞ beside it
 * @param options.bottom how deep the pass goes
 * @param options.leftover the steps it expects, mm
 * @returns `{ at(x, y, z), found, why }` — `at` the place a cutter at that height is in, as
 *   `{ long, deep }`, or null; `found` the ones that were asked about so far; `why` in words
 */
export function missedPlaces(standing, {
  ground, bottom, leftover, tool,
}) {
  const found = new Set();
  const why = standing?.held ? 'its cutter does not fit there, or a clamp or a region kept it out'
    : 'its cutter does not fit there';
  if (!standing?.missed) return { at: () => null, found, why };
  const r = tool.diameter / 2;
  const most = leftover + r / 2;
  const h = r * ASKED;
  const asked = new Map();
  const nodeAt = (i, j) => {
    const key = `${i},${j}`;
    let node = asked.get(key);
    if (!node) {
      const z = Math.max(bottom, ground(i * h, j * h));
      asked.set(key, node = { i, j, over: standing.missedOver(i * h, j * h, z, most), place: null });
    }
    return node;
  };
  const placeOf = (start) => {
    if (start.place) return start.place;
    const place = { long: 0, deep: 0 };
    const box = [start.i, start.j, start.i, start.j];
    const open = [start];
    start.place = place;
    for (let n = 0; n < open.length && n < MOST_ASKED; n++) {
      const { i, j, over } = open[n];
      place.deep = Math.max(place.deep, over);
      box[0] = Math.min(box[0], i); box[1] = Math.min(box[1], j);
      box[2] = Math.max(box[2], i); box[3] = Math.max(box[3], j);
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const next = nodeAt(i + di, j + dj);
        if (next.over > 0 && !next.place) { next.place = place; open.push(next); }
      }
    }
    place.long = Math.hypot(box[2] - box[0] + 1, box[3] - box[1] + 1) * h;
    return place;
  };
  return {
    found,
    why,
    at: (x, y, z) => {
      // the ground is asked first: its answers are kept, and nearly all of them are no
      const [i, j] = [Math.round(x / h), Math.round(y / h)];
      for (const [di, dj] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const node = nodeAt(i + di, j + dj);
        if (!(node.over > 0)) continue;
        const place = placeOf(node);
        if (place.long <= tool.diameter) continue;
        if (!(standing.missed(x, y, z, most) > 0)) return null;
        found.add(place);
        return place;
      }
      return null;
    },
  };
}

/**
 * Say so when a finishing pass ran into ground the roughing never got to, which it takes
 * at its full height and the full width of its cutter — or, where the pass left such
 * ground alone (`leaves`), that somebody else has to cut it.
 *
 * @param cl the path, while it is being built
 * @param missed see missedPlaces
 */
export function noteMissed(cl, missed, { tool, leaves = false }) {
  if (!leaves) {
    // what it cuts, and not what it might have
    const every = tool.diameter / 4;
    let last = null;
    cl.flushMerged();
    eachMove({ moves: cl.data, count: cl.count }, (op, x, y, z, i, j, k, feed) => {
      if (last && op === OP.LINE && feed !== FEED.RAPID) {
        const steps = Math.max(1, Math.ceil(Math.hypot(x - last[0], y - last[1]) / every));
        for (let n = 1; n <= steps; n++) {
          const t = n / steps;
          missed.at(last[0] + (x - last[0]) * t, last[1] + (y - last[1]) * t, last[2] + (z - last[2]) * t);
        }
      }
      last = [x, y, z];
    });
  }
  const places = [...missed.found];
  if (!places.length) return;
  const one = places.length === 1;
  const where = `${plural(places.length, 'place')} of this surface`;
  const most = Math.max(...places.map((p) => p.deep)).toFixed(1);
  if (leaves) {
    cl.info(`${where} ${one ? 'is' : 'are'} left out, where the roughing before this never got in and up to `
      + `${most}mm of metal stands: that is for a clearing pass with a smaller cutter, with Rest machining on`);
    return;
  }
  cl.warn(`the roughing before this never got into ${where}, ${one ? '' : 'the longest '}`
    + `${Math.round(Math.max(...places.map((p) => p.long)))}mm long: ${missed.why}, and up to ${most}mm of `
    + 'metal is left for this pass to take in one go. Put a clearing pass with a smaller cutter ahead of it, with '
    + 'Rest machining on');
}

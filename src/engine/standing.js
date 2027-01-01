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
import { plural } from './text.js';

/** The roughing that goes over the whole part. A pocketing pass stays in the pockets. */
const CLEARS_ALL = new Set(['adaptive', 'clear2d']);
/** Passes that leave next to nothing wherever their cutter fits. */
const TAKES_ALL_IT_FITS = new Set([...CLEARS_ALL, 'pocket', 'parallel3d', 'scallop', 'waterline']);
/** …and those that say nothing about what is left. */
const SKIMS = new Set(['face', 'spot', 'drill', 'tap', 'chamfer', 'engrave', 'vcarve', 'pencil', 'command']);

const heldToAPlace = (op) => (op.regions?.include?.length ?? 0) + (op.regions?.avoid?.length ?? 0) > 0;
const allowanceOf = (op) => Math.max(0, op.params?.stockToLeave ?? 0);

/** All round, 16 ways: cos and sin. */
const ROUND = Array.from({ length: 16 }, (_, k) => [Math.cos((k * Math.PI) / 8), Math.sin((k * Math.PI) / 8)]);
/** How many rings are asked between the axis and the furthest a cutter may be off it. */
const RINGS = 5;

/**
 * How low these passes got at a place, for a cutter of radius `r` standing there, as
 * `(x, y) => z`: −∞ beside the part, where they went all the way down.
 *
 * All of the ground under the cutter has to have been under theirs. Where theirs is the
 * wider one it is enough that it stood anywhere near enough to cover it; where it is
 * the narrower one, it has to have been all round the edge of it.
 *
 * @param slack (op) => how much under the edge of this cutter may have been missed, mm
 */
function loweredBy(mesh, r, ops, slack = () => 0) {
  const passes = ops.map((op) => {
    const own = op.tool.diameter / 2;
    const q = op.params ?? {};
    return {
      spare: own - r + slack(op),
      bottom: Number.isFinite(q.bottomZ) ? q.bottomZ : -Infinity,
      drop: createDropCutter(mesh, { type: 'flat', diameter: 2 * (own + allowanceOf(op)) }),
    };
  });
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
 *   null when they are not known
 * @param top how high the billet stands at most
 * @returns `{ at, missed, leftAt }`:
 *   `at(x, y)` how high the metal may stand under the cutter there, the steps of a slope
 *   aside: `top` where none of them is known to have been, which is everywhere when one
 *   was held to a region;
 *   `missed(x, y, z)` how much stands over `z` that none of them can have taken, mm, and
 *   0 wherever that is not known for certain. What an allowance leaves along a wall is
 *   not missed;
 *   `leftAt(leftover)` the same for a pass that leaves such ground to another, as a
 *   `(x, y, z) => boolean` that may be asked everywhere: whether more stands there than
 *   the steps of `leftover` mm the pass expects
 */
export function standingStock({ mesh, tool, earlier, top }) {
  const r = tool.diameter / 2;
  const before = (earlier ?? []).filter((op) => op.enabled !== false && op.tool?.diameter > 0);
  const roughs = before.filter((op) => CLEARS_ALL.has(op.type));
  const sure = roughs.filter((op) => !heldToAPlace(op));
  const lowest = sure.length ? loweredBy(mesh, r, sure) : null;
  const at = (x, y) => (lowest ? Math.min(top, lowest(x, y)) : top);

  const accounted = roughs.length > 0 && before.every((op) => SKIMS.has(op.type) || TAKES_ALL_IT_FITS.has(op.type));
  let been = null;
  const missed = (x, y, z) => {
    if (!accounted || !(top > z)) return 0;
    been ??= loweredBy(mesh, r, before.filter((op) => TAKES_ALL_IT_FITS.has(op.type)),
      (op) => 1.5 * allowanceOf(op) + 0.1);
    return Math.max(0, Math.min(top, been(x, y, z)) - z);
  };
  const leftAt = (leftover) => {
    if (!accounted) return () => false;
    const cell = r / 6;
    const answers = new Map();
    return (x, y, z) => {
      const [i, j] = [Math.round(x / cell), Math.round(y / cell)];
      const key = `${i},${j},${Math.round(z * 100)}`;
      let answer = answers.get(key);
      if (answer === undefined) {
        answer = missed(i * cell, j * cell, z) > leftover + r / 2;
        answers.set(key, answer);
      }
      return answer;
    };
  };
  return { at, missed, leftAt };
}

/**
 * Say so when a finishing pass runs into ground the roughing never got to, which it
 * then takes at its full height and the full width of its cutter — or, where the pass
 * leaves that ground alone, that somebody else has to cut it.
 *
 * A place longer than the cutter is wide, that is. What stands in an inside corner is
 * met by a part of its edge for a moment, and every finishing pass does that.
 *
 * @param standing see standingStock
 * @param survey the surface the pass is over, see surface-passes.js surveySurface
 * @param options.finishing the mark of the nodes it cuts
 * @param options.leftover the steps it expects, mm
 * @param options.leaves (x, y) => the height of the floor where the pass left it out for
 *   that reason, and null where it did not
 */
export function noteMissed(cl, standing, survey, {
  finishing, leftover, tool, leaves = null,
}) {
  if (!standing) return;
  const { nx, ny, x0, y0, h, z, doing } = survey;
  const r = tool.diameter / 2;
  const every = Math.max(1, Math.round(r / 2 / h));
  const cols = Math.ceil(nx / every);
  const rows = Math.ceil(ny / every);
  const over = new Float32Array(cols * rows);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const k = j * every * nx + i * every;
      const [x, y] = [x0 + i * every * h, y0 + j * every * h];
      const floor = leaves ? leaves(x, y) : doing[k] === finishing ? z[k] : null;
      if (floor === null) continue;
      const mm = standing.missed(x, y, floor);
      if (mm > leftover + r / 2) over[j * cols + i] = mm;
    }
  }
  let places = 0;
  let longest = 0;
  let most = 0;
  for (let k = 0; k < over.length; k++) {
    if (!(over[k] > 0)) continue;
    let deep = 0;
    const box = [cols, rows, -1, -1];
    const open = [k];
    while (open.length) {
      const at = open.pop();
      if (!(over[at] > 0)) continue;
      deep = Math.max(deep, over[at]);
      over[at] = 0;
      const i = at % cols;
      const j = (at - i) / cols;
      box[0] = Math.min(box[0], i); box[1] = Math.min(box[1], j);
      box[2] = Math.max(box[2], i); box[3] = Math.max(box[3], j);
      if (i > 0) open.push(at - 1);
      if (i < cols - 1) open.push(at + 1);
      if (j > 0) open.push(at - cols);
      if (j < rows - 1) open.push(at + cols);
    }
    const long = Math.hypot(box[2] - box[0] + 1, box[3] - box[1] + 1) * every * h;
    if (long <= tool.diameter && !leaves) continue;
    places++;
    longest = Math.max(longest, long);
    most = Math.max(most, deep);
  }
  if (!places) return;
  const where = `${plural(places, 'place')} of this surface`;
  if (leaves) {
    cl.info(`${where} ${places === 1 ? 'is' : 'are'} left out, where the roughing before this never got in and `
      + `up to ${most.toFixed(1)}mm of metal stands: that is for a clearing pass with a smaller cutter, with Rest machining on`);
    return;
  }
  cl.warn(`the roughing before this never got into ${where}, `
    + `${places === 1 ? '' : 'the longest '}${Math.round(longest)}mm long: its cutter does not fit there, and up to `
    + `${most.toFixed(1)}mm of metal is left for this pass to take in one go. Put a clearing pass with a smaller `
    + 'cutter ahead of it, with Rest machining on');
}

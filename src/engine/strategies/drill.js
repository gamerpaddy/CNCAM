// Drilling with hole recognition.
//
// The model is sliced at a series of depths; on each slice, loops that enclose
// no material (negative area after union) and fit a circle are candidate holes.
// Matching ones become DRILL cycle moves, which posts turn into G81/G82/G83
// (LinuxCNC) or long-hand moves (GRBL).
//
// Scanning a *range* rather than a single slice under the top face is what lets
// the strategy see a hole that starts partway down — in the floor of a pocket,
// on a step, under a counterbore. A single top slice finds only holes that
// break the top surface, which is a minority of the holes on a real part, and
// the operation looked broken rather than limited.
//
// The scan also measures how deep each hole goes, so `depthMode: 'hole'` can
// drill each one to its own bottom instead of taking every hole to a single
// Bottom Z — which is either too shallow for the deep ones or drills air (and
// through the fixture) for the shallow ones.

import { CLBuilder } from '../cl.js';
import { plural, verb, allOf } from '../text.js';
import { computeBounds } from '../../geom/mesh.js';
import { surfaceProbe } from '../../geom/heightmap.js';
import { sliceMeshZ } from '../../geom/slice.js';
import { unionLoops, loopArea } from '../../geom/clipper.js';
import { distanceToLoops } from '../../geom/inside.js';
import { applyCutting } from '../cutting.js';
import { holeApproachZ } from '../heights.js';
import { regionAllowsPoint } from '../regions.js';
import { tipLengthOf, tipAngleOf } from '../tool-geometry.js';

const EPS = 1e-3;
const MAX_SLICES = 96;      // scan budget; slicing a real mesh is not free

/**
 * How deep, in drill diameters, a hole may be and still be drilled in one go
 * when no peck was asked for. Past it the chips do not get out ahead of the
 * drill: a standard drill is good for three or four diameters unaided and five
 * with coolant, and the number here is the top of that.
 */
const PLAIN_DEPTH_D = 5;

export function generateDrill({
  mesh, tool, params, regions, drawing, stock,
}) {
  const clearance = params.clearanceHeight;
  const cl = new CLBuilder();
  cl.toolChange(tool.number);
  applyCutting(cl, { params }, tool);

  // A drawing of circles is a job with no part in it — a plate of hole positions
  // imported as a DXF and nothing else — and then the billet is all there is to
  // measure the depth against. The app passes no mesh at all for such a project,
  // and reading its positions threw.
  const hasPart = !!mesh?.positions?.length;
  if (!hasPart && !(drawing && stock?.min && stock?.max)) {
    cl.warn('there is no model to find holes in — import one, or point this at a drawing of circles');
    return cl.finish();
  }
  const bounds = hasPart ? computeBounds(mesh.positions) : { min: stock.min, max: stock.max };
  const topZ = Math.min(params.topZ, bounds.max[2]);
  const bottomZ = Math.max(params.bottomZ, bounds.min[2]);
  const matchTol = Math.max(0, params.diameterTol ?? 0.5);

  // Where the holes are. A drawing wins when there is one, for the same reason
  // it does in engraving and slotting: hole positions are a thing you draw, and
  // on a plate that is *how* they arrive — a circle per hole on a DXF, which
  // until now the drill could not be pointed at. Recognition off the solid is
  // what a modelled part gives, and it stays the default.
  const drawn = drawing?.length ? holesFromDrawing(drawing) : null;
  if (drawing && drawing.length === 0) {
    cl.warn('the drawing has no lines in it — check the DXF imported what you expected');
  }
  if (drawn && drawn.length === 0) {
    cl.warn('no circles in the drawing to drill — a hole position is a circle, and '
      + 'this one has only open lines in it');
    return cl.finish();
  }
  const covered = [];
  const found = drawn ?? (hasPart ? findHoles(mesh, { topZ, bottomZ, bounds, covered }) : []);
  const fitsDrill = (h) => Math.abs(h.r * 2 - tool.diameter) <= matchTol;
  const matched = found.filter(fitsDrill);
  noteCovered(cl, covered.filter(fitsDrill));

  if (matched.length === 0) {
    if (covered.some(fitsDrill)) return cl.finish();   // said above, and there is nothing else to say
    cl.warn(found.length === 0
      ? `no round holes found between Z${topZ.toFixed(2)} and Z${bottomZ.toFixed(2)}`
      : `no ${drawn ? 'circle' : 'hole'} matches ⌀${tool.diameter}±${matchTol} — `
        + `this ${drawn ? 'drawing' : 'part'} has ${describeSizes(found)}`);
    return cl.finish();
  }

  // A hole under a clamp is still a hole, and a drill cycle is the one thing in
  // here that will happily go down through one — see engine/regions.js. The
  // radius asked about is the drill's own, because that is the material this
  // operation removes.
  const holes = matched.filter((h) => regionAllowsPoint(regions, h.cx, h.cy, {
    radius: tool.diameter / 2, tolerance: params.tolerance ?? 0.01,
  }));
  const blocked = matched.length - holes.length;
  if (holes.length === 0) {
    cl.warn(`${allOf(matched.length, 'matching hole')} `
      + `${verb(matched.length, 'is', 'are')} under a clamp or outside the `
      + 'picked regions — nothing here can be drilled');
    return cl.finish();
  }
  if (blocked > 0) {
    cl.info(`${plural(blocked, 'hole')} skipped — under a clamp or outside the picked regions`);
  }

  // Where the cycle lifts to between holes: the same gap above the job that
  // every other entry uses. It used to be read from `params.retract`, which no
  // schema ever wrote, so every program retracted to exactly 2mm whatever the
  // field said.
  // Above the billet as well as the part — see heights.js holeSurfaceZ.
  const retractZ = holeApproachZ(topZ, stock, params, 0.5);

  orderHoles(holes);
  const perHole = (params.depthMode ?? 'bottomZ') === 'hole';

  // One rapid to clearance, before the first hole and not between them. G98
  // retracts to the Z the cycle started at, so that one move is what sets the
  // return plane — while a rapid between holes only breaks the cycle, and the
  // post has to close it with a G80 and open a fresh one for every hole. Back
  // to back, the holes after the first post as bare X/Y lines, which is what a
  // canned cycle is for.
  // A drill does not leave a flat bottom, and on a hole that comes out the
  // other side that is not a detail: stopping the tip on the underside leaves a
  // cone of material the full length of the point, so the hole is not through.
  // Taking it that much further is the whole of the difference, and it is the
  // tool's own geometry rather than a number to be typed. See tool-geometry.js.
  const point = tipLengthOf(tool);
  const underside = bounds.min[2];
  let brokeThrough = 0;
  // What a drill is good for in one go, and what it is not. Both are about the
  // chips: a drill's flutes carry them out of the hole, so a hole longer than the
  // flutes cannot be cleared whatever is done about the peck, and one deeper than
  // a handful of diameters packs them in before the drill gets to the bottom.
  const flutes = tool.fluteLength > 0 ? tool.fluteLength : 0;
  const peckAsked = Math.max(0, params.peck ?? 0);
  const dwell = Math.max(0, params.dwell ?? 0);
  let autoPecked = 0;
  let pastFlutes = 0;
  let deepest = 0;
  cl.rapid(holes[0].cx, holes[0].cy, clearance);
  for (const h of holes) {
    // a blind hole modelled to its own floor should be drilled to that floor,
    // not to a Bottom Z that belongs to some other hole on the part
    let z = perHole ? Math.max(h.bottom, bottomZ) : params.bottomZ;
    if (point > 0 && h.bottom <= underside + EPS * 2 && z <= underside + EPS * 2) {
      z -= point;
      brokeThrough++;
    }
    // From where the drill meets metal: the hole's own top where it has one (a
    // hole that opens in a pocket floor), the part's top where it does not
    const depth = Math.max(0, Math.min(Number.isFinite(h.top) ? h.top : topZ, topZ) - z);
    deepest = Math.max(deepest, depth);
    if (flutes > 0 && depth > flutes + EPS) pastFlutes++;
    // A depth of 0 is "one go", and a hole this deep in one go is a drill buried
    // to its shoulder with its chips behind it: measured on a 105mm part, the
    // 6mm drill preset went down all of it in a single G81. Beyond a few
    // diameters the cycle pecks, one diameter a stroke, unless a dwell was asked
    // for — a peck cycle and a dwell do not share a control's cycle word — or a
    // depth was typed, which is taken as written.
    let peck = peckAsked;
    if (!(peck > 0) && !(dwell > 0) && depth > PLAIN_DEPTH_D * tool.diameter + EPS) {
      peck = tool.diameter;
      autoPecked++;
    }
    cl.drill(h.cx, h.cy, z, { retractZ, peck, dwell });
  }
  cl.info(`${plural(holes.length, 'hole')} at ⌀${(holes[0].r * 2).toFixed(2)}`
    + (found.length > holes.length
      ? ` — ${plural(found.length - holes.length, 'other hole')} `
        + `${verb(found.length - holes.length, 'needs', 'need')} a different drill`
      : ''));
  if (brokeThrough > 0) {
    cl.info(`${plural(brokeThrough, 'through hole')} taken ${point.toFixed(2)}mm past the `
      + `underside, so the ${tipAngleOf(tool)}° point clears it`);
  }
  if (autoPecked > 0) {
    cl.info(`${plural(autoPecked, 'hole')} deeper than ${PLAIN_DEPTH_D}x the drill's diameter `
      + `${verb(autoPecked, 'is', 'are')} pecked ${tool.diameter}mm at a time to clear the chips — `
      + 'type a Peck depth to choose another');
  }
  if (pastFlutes > 0) {
    cl.warn(`${plural(pastFlutes, 'hole')} ${verb(pastFlutes, 'is', 'are')} deeper than this `
      + `drill's ${flutes}mm of flutes (deepest ${deepest.toFixed(1)}mm, `
      + `${(deepest / tool.diameter).toFixed(1)}x its diameter) — past them the chips have no way out `
      + 'and the shank rubs the wall. Use a longer drill, or drill from both sides.');
  }
  return cl.finish();
}

/**
 * Put holes in the order they are visited, in place: the shortest route between
 * them that a cheap search finds.
 *
 * Every hole operation walked its holes sorted by Y and then X. That is a
 * raster, and a raster is the shortest route only for holes that already sit in
 * rows: on fourteen holes scattered over a plate it ran 323mm between them
 * where the nearest-neighbour route with 2-opt on top runs 196, and a Y that
 * differs in the third decimal puts two holes of one row on different "rows",
 * which sends the tool back and forth across the part between them. Each of
 * those is a rapid at clearance height, and none of it removes metal.
 *
 * It starts where the sort used to — lowest Y, then lowest X — so a plate whose
 * holes are in a grid is walked the way it always was and only a layout that
 * was being walked badly changes. An open route, not a tour: the tool does not
 * have to come back to the first hole. 2-opt is capped because it is O(n²) per
 * sweep, and a part with a few hundred holes is a pattern whose
 * nearest-neighbour order is already a good one.
 */
export function orderHoles(holes) {
  const n = holes.length;
  if (n < 3) {
    holes.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
    return holes;
  }
  const first = holes.reduce((best, h) => (
    h.cy < best.cy - 1e-9 || (Math.abs(h.cy - best.cy) <= 1e-9 && h.cx < best.cx) ? h : best));
  const left = holes.filter((h) => h !== first);
  let route = [first];
  while (left.length) {
    const at = route[route.length - 1];
    let pick = 0;
    let best = Infinity;
    for (let i = 0; i < left.length; i++) {
      const d = (left[i].cx - at.cx) ** 2 + (left[i].cy - at.cy) ** 2;
      if (d < best - 1e-12) { best = d; pick = i; }
    }
    route.push(left.splice(pick, 1)[0]);
  }
  if (n <= 200) route = twoOpt(route);
  for (let i = 0; i < n; i++) holes[i] = route[i];
  return holes;
}

/**
 * Reverse stretches of an open route while that makes it shorter. The first hole
 * stays where it is; the far end is free to move.
 */
function twoOpt(route) {
  const n = route.length;
  const d = (a, b) => Math.hypot(a.cx - b.cx, a.cy - b.cy);
  let improved = true;
  let sweeps = 0;
  while (improved && sweeps++ < 50) {
    improved = false;
    for (let i = 1; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        // reversing i..j swaps edges (i-1,i) and (j,j+1) for (i-1,j) and (i,j+1);
        // at the end of the route there is no second edge to swap
        const before = d(route[i - 1], route[i]) + (j + 1 < n ? d(route[j], route[j + 1]) : 0);
        const after = d(route[i - 1], route[j]) + (j + 1 < n ? d(route[i], route[j + 1]) : 0);
        if (after < before - 1e-9) {
          for (let a = i, b = j; a < b; a++, b--) [route[a], route[b]] = [route[b], route[a]];
          improved = true;
        }
      }
    }
  }
  return route;
}

/**
 * The circles in a drawing, as holes to drill.
 *
 * A drawn hole has a centre and a size and no depth at all, so its floor is
 * −Infinity — "no floor of its own", which leaves `depthMode: 'hole'` taking
 * Bottom Z rather than a floor the drawing does not have. Nothing else about a
 * drawn hole differs from a recognised one, which is why they meet here and not
 * further down.
 *
 * A closed path counts as a circle when every vertex is the same distance from
 * its centre. The tolerance is a share of the radius rather than an absolute: a
 * DXF circle arrives already chorded, finely for a small one and coarsely for a
 * big one, and a fixed figure would refuse one end or admit squares at the
 * other. What is left over at 2% is the chord sagitta, which is what a circle
 * chorded at all has and a square does not.
 *
 * The centre is the middle of the bounding box and **not** the average of the
 * vertices. A closed path repeats its first point at the end, and one extra
 * vertex out of sixty-four drags the average a sixty-fourth of a radius off
 * centre — which reads as a 3% spread on a circle that is exact, and refused
 * every drawn hole there was.
 */
const ROUNDNESS = 0.02;

function holesFromDrawing(paths) {
  const out = [];
  for (const { points, closed } of paths) {
    const n = points.length / 2;
    if (!closed || n < 6) continue;          // a triangle is not a hole position
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = points[i * 2];
      const y = points[i * 2 + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    let lo = Infinity;
    let hi = 0;
    for (let i = 0; i < n; i++) {
      const d = Math.hypot(points[i * 2] - cx, points[i * 2 + 1] - cy);
      if (d < lo) lo = d;
      if (d > hi) hi = d;
    }
    const r = (lo + hi) / 2;
    if (r > 1e-6 && hi - lo <= r * ROUNDNESS) out.push({ cx, cy, r, bottom: -Infinity });
  }
  return out;
}

/**
 * Every round hole in the depth range, with the depth it reaches.
 *
 * Holes are collected across slices and merged by centre: the same hole appears
 * on every slice it passes through, and what we want is one entry per hole
 * carrying its top (where it first appears) and its bottom (the last slice that
 * still shows it).
 *
 * Only the ones a tool can come down into. A slice cannot tell a hole from a
 * recess in the *underside*, which is just as round and has the part standing on
 * top of it: the ⌀30 recess under the hub of `clamp1` was bored from above,
 * through 28mm of the hub, on a pass that reported "4 bores". The groove round a
 * boss is the same mistake sideways — its outer wall is a round hole and the boss
 * is standing in it. Both are left out, and handed to `opts.covered` (an array)
 * for the caller that has something to say about them: see noteCovered.
 *
 * @param opts.centreOnly only the hole's centre has to be open, not its whole
 *   width: for spotting, which goes in at the centre and asks separately how wide
 *   the way down to it is
 */
export function findHoles(mesh, opts) {
  const holes = findRoundFeatures(mesh, { ...opts, outward: false });
  if (holes.length === 0) return holes;
  const top = surfaceProbe(mesh, { walls: false });
  return holes.filter((h) => {
    const standing = opts.centreOnly ? top(h.cx, h.cy) : highestInside(top, h);
    if (!(standing > h.bottom + STANDS_IN_A_HOLE)) return true;
    opts.covered?.push({ ...h, roofed: standing > h.top + STANDS_IN_A_HOLE });
    return false;
  });
}

/**
 * How far above a hole's floor the part has to come, inside the hole, to be
 * something standing in it: more than a scan that finds the floor to a hundredth
 * can be out, and less than any roof or boss that was modelled on purpose.
 */
const STANDS_IN_A_HOLE = 0.1;

/**
 * The highest the part comes within a hole's own circle: at the centre and on a
 * ring just inside the wall — a tenth inside it, which is how far a wall can lean
 * before the scan calls it a different hole.
 */
function highestInside(top, { cx, cy, r }) {
  let z = top(cx, cy);
  for (let i = 0; i < 12; i++) {
    const a = (i * Math.PI) / 6;
    z = Math.max(z, top(cx + 0.9 * r * Math.cos(a), cy + 0.9 * r * Math.sin(a)));
  }
  return z;
}

/**
 * Say which holes an operation left alone because the part is standing over them
 * or in them, and what would reach them.
 *
 * @param passing it was asked for no size and had other holes to do: then these were
 *   never its business, and it says in passing what it did about them
 */
export function noteCovered(cl, covered, passing = false) {
  const say = (text) => (passing ? cl.info(text) : cl.warn(text));
  const roofed = covered.filter((h) => h.roofed);
  const round = covered.filter((h) => !h.roofed);
  if (roofed.length) {
    say(`${plural(roofed.length, 'hole')} (${describeSizes(roofed)}) `
      + `${verb(roofed.length, 'opens', 'open')} on the underside only, with the part standing over `
      + `${roofed.length === 1 ? 'it' : 'them'} — cutting ${roofed.length === 1 ? 'it' : 'them'} from here `
      + 'would go through the part. Turn the part over in a second setup');
  }
  if (round.length) {
    say(`${plural(round.length, 'round opening')} (${describeSizes(round)}) `
      + `${verb(round.length, 'has', 'have')} a boss standing in ${round.length === 1 ? 'it' : 'them'} and `
      + `${verb(round.length, 'was', 'were')} left alone — a pocket goes round the boss`);
  }
}

/**
 * The same scan, asked for round *bosses* instead — a spigot, a turned pad, the
 * outside of a round part.
 *
 * A boss is the same measurement as a hole with one sign flipped: a slice's
 * loops are unioned, and the ones enclosing material have positive area where a
 * hole's enclose none. Everything after that is identical, which is why it is
 * this function with a flag rather than a second scan — external thread milling
 * used to be handed the *holes* and told to orbit outside them, which put the
 * cutter through the wall of every hole on the part.
 *
 * `bottom` is where the feature stops being its own loop, which for a boss is
 * where it meets whatever it stands on. That is its base, which is the number
 * the caller wants.
 */
export function findBosses(mesh, opts) {
  return findRoundFeatures(mesh, { ...opts, outward: true });
}

function findRoundFeatures(mesh, { topZ, bottomZ, bounds, outward = false }) {
  const hi = Math.min(topZ, bounds.max[2]) - EPS;
  const lo = Math.max(bottomZ, bounds.min[2]) + EPS;
  if (!(hi > lo)) return [];

  // Fine enough to catch a shallow hole, capped so a tall part stays quick —
  // and stepped so the *last* slice lands exactly on `lo`. Walking down from
  // `hi` by a fixed step stops wherever the arithmetic runs out: on a 20mm
  // through hole the deepest slice sat 0.25mm above the underside, so the hole
  // measured 0.25mm shallow and `depthMode: 'hole'` drilled it that far short
  // of breaking through.
  const span = hi - lo;
  const steps = Math.max(1, Math.ceil(span / Math.max(span / MAX_SLICES, 0.25)));
  const step = span / steps;
  const merged = [];

  // The round features on one slice. Kept, because the depth refinement below
  // asks about the same heights again and again, and a slice is not free.
  const seen = new Map();
  const circlesAt = (at) => {
    if (!seen.has(at)) {
      const found = [];
      for (const loop of unionLoops(sliceMeshZ(mesh, at))) {
        // a hole encloses no material and comes back negative; a boss is the
        // other sign of the same test
        if (outward ? loopArea(loop) <= 0 : loopArea(loop) >= 0) continue;
        const circle = fitCircle(loop);
        if (circle) found.push(circle);
      }
      seen.set(at, found);
    }
    return seen.get(at);
  };
  const sameFeature = (h, circle) => Math.hypot(h.cx - circle.cx, h.cy - circle.cy) < h.r * 0.5
    && Math.abs(h.r - circle.r) < Math.max(0.1, h.r * 0.1);

  for (let i = 0; i <= steps; i++) {
    const at = hi - step * i;
    for (const circle of circlesAt(at)) {
      // the same hole, seen one slice further down
      const same = merged.find((h) => sameFeature(h, circle));
      if (same) same.bottom = Math.min(same.bottom, at);
      else merged.push({ ...circle, top: at, bottom: at });
    }
  }
  // The scan is inset by EPS at both ends so the slices do not land exactly on
  // a face. A hole seen on the first or last slice runs to the end of the range
  // and is reported there, rather than a thousandth short of it — the numbers
  // downstream are depths of cut, not sample positions.
  for (const h of merged) {
    if (h.bottom <= lo + 1e-9) h.bottom = lo - EPS;
    if (h.top >= hi - 1e-9) h.top = hi + EPS;
  }
  // a "hole" seen on a single slice is a chamfer or a tessellation artefact,
  // not something to put a drill into — unless the scan was that shallow. The
  // same is true of a boss: one slice of a round pad is a fillet.
  const real = merged.filter((h) => h.top - h.bottom >= step * 1.5);
  const out = real.length ? real : merged;

  // A slice says a hole is there; it does not say where it stops. The floor of
  // a blind hole lies somewhere in the step below the last slice that saw it,
  // and the top of one that opens in a pocket floor or under a counterbore
  // somewhere in the step above the first — and on a part a hundred millimetres
  // tall a step is a millimetre. Taking the slice for the answer drilled a
  // blind hole 0.5mm short of its floor and spotted from a surface that was
  // 0.8mm lower than the real one. The ends are found by halving the step:
  // seven slices, and an answer good to a hundredth.
  //
  // A hole at the end of the scanned range is not one of these — it was seen on
  // the first or last slice, and is reported where the range stops.
  const present = (h, at) => circlesAt(at).some((c) => sameFeature(h, c));
  const REFINE = 7;
  for (const h of out) {
    if (h.bottom > lo + 1e-9) {
      let seenAt = h.bottom;
      let goneAt = h.bottom - step;
      for (let k = 0; k < REFINE; k++) {
        const mid = (seenAt + goneAt) / 2;
        if (present(h, mid)) seenAt = mid; else goneAt = mid;
      }
      h.bottom = (seenAt + goneAt) / 2;
    } else {
      // The scan ran out before the hole did — or the hole ran out exactly there.
      // Whether it goes on is what a tap needs to know (a thread in a blind hole
      // stops short of the floor, in a through one it goes beyond the underside),
      // and the underside of the part answers it without another slice.
      const below = Math.max(bounds.min[2] + EPS, lo - Math.max(step, 0.5));
      h.runsOn = lo - EPS <= bounds.min[2] + 2 * EPS || (below < lo - EPS && present(h, below));
    }
    if (h.top < hi - 1e-9) {
      let seenAt = h.top;
      let goneAt = h.top + step;
      for (let k = 0; k < REFINE; k++) {
        const mid = (seenAt + goneAt) / 2;
        if (present(h, mid)) seenAt = mid; else goneAt = mid;
      }
      h.top = (seenAt + goneAt) / 2;
    }
  }
  return out;
}

/** "⌀5.00 ×2, ⌀8.20" — what sizes are actually there, so a drill can be picked. */
function describeSizes(holes) {
  const counts = new Map();
  for (const h of holes) {
    const key = (h.r * 2).toFixed(2);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([d, n]) => `⌀${d}${n > 1 ? ` ×${n}` : ''}`)
    .join(', ');
}

/**
 * Least-squares (Kåsa) circle fit on a closed loop; null unless the loop is
 * convincingly circular. Exact for points on a circle regardless of how
 * unevenly the tessellation distributed them.
 */
export function fitCircle(loop) {
  const n = loop.length / 2;
  if (n < 6) return null;

  // solve x² + y² = A·x + B·y + C  (normal equations, 3×3)
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
  for (let i = 0; i < n; i++) {
    const x = loop[i * 2], y = loop[i * 2 + 1];
    const z = x * x + y * y;
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
    sxz += x * z; syz += y * z; sz += z;
  }
  const sol = solve3([
    [sxx, sxy, sx, sxz],
    [sxy, syy, sy, syz],
    [sx, sy, n, sz],
  ]);
  if (!sol) return null;
  const [A, B, C] = sol;
  const cx = A / 2, cy = B / 2;
  const r2 = C + cx * cx + cy * cy;
  if (r2 <= 0) return null;
  const r = Math.sqrt(r2);

  const tol = Math.max(0.05, r * 0.03); // tessellation-tolerant roundness check
  for (let i = 0; i < n; i++) {
    const d = Math.hypot(loop[i * 2] - cx, loop[i * 2 + 1] - cy);
    if (Math.abs(d - r) > tol) return null;
  }
  return facetedAllRound(loop, cx, cy) ? { cx, cy, r } : null;
}

/** The longest side a circle is drawn with, as the angle it is seen under: a hexagon's. */
const LONGEST_SIDE = (62 * Math.PI) / 180;
/** Sides shorter than this make a circle whatever the others are like. */
const FINE_SIDE = (12 * Math.PI) / 180;

/**
 * Whether the sides between the points go round as the points do.
 *
 * Points on a circle are not a circle. A pocket near enough square with its corners
 * rounded has points only in its corners, and all of those are as far from the middle
 * as each other: a 55×50 with 5mm corners passed for a ⌀69 hole. What gives it away is
 * the straight runs between: a circle's sides are all about as long as each other,
 * and a rounded square has four long ones and a great many short.
 */
function facetedAllRound(loop, cx, cy) {
  const n = loop.length / 2;
  const sides = [];        // the angle each straight run is seen under from the middle
  let runX = 0;
  let runY = 0;
  let seen = 0;
  const turn = (i, j) => {
    const ax = loop[i * 2] - cx, ay = loop[i * 2 + 1] - cy;
    const bx = loop[j * 2] - cx, by = loop[j * 2 + 1] - cy;
    return Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
  };
  // where one facet of a wall is two triangles, the slice has a point in the middle of
  // a side: a run goes on for as long as the direction does
  const carriesOn = (dx, dy) => Math.abs(runX * dy - runY * dx) < 0.02 * Math.hypot(runX, runY) * Math.hypot(dx, dy);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const dx = loop[j * 2] - loop[i * 2];
    const dy = loop[j * 2 + 1] - loop[i * 2 + 1];
    if (seen > 0 && carriesOn(dx, dy)) { seen += turn(i, j); runX += dx; runY += dy; continue; }
    if (seen > 0) sides.push(seen);
    seen = turn(i, j);
    runX = dx;
    runY = dy;
  }
  sides.push(seen);
  const longest = Math.max(...sides);
  if (longest <= FINE_SIDE) return true;
  if (longest > LONGEST_SIDE) return false;
  const alike = sides.reduce((sum, a) => sum + (a >= longest / 2 ? a : 0), 0);
  return alike > 1.5 * Math.PI;
}

/** Gaussian elimination on a 3×4 augmented matrix. */
function solve3(m) {
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(m[row][col]) > Math.abs(m[pivot][col])) pivot = row;
    }
    if (Math.abs(m[pivot][col]) < 1e-12) return null;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    for (let row = 0; row < 3; row++) {
      if (row === col) continue;
      const f = m[row][col] / m[col][col];
      for (let k = col; k < 4; k++) m[row][k] -= f * m[col][k];
    }
  }
  return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
}

/**
 * How wide a cutter can be and still go down to a hole: twice the distance from
 * the hole's centre to the nearest wall standing above it, or Infinity when the
 * hole opens at the top of the part and nothing stands over it.
 *
 * A hole at the bottom of a pocket is reached through the pocket. A ⌀6 spot
 * drill over a hole in a 5mm pocket is not a spot drill that cuts the hole's
 * centre, it is one that stops on the pocket's rim with its point in the air —
 * and a simulation that only removes stock under the point shows the spot made.
 * Shared by the proposal that picks the spot drill and the spot operation that
 * warns, so that the two cannot disagree about what fits.
 *
 * @param hole `{ cx, cy, top }` as findHoles gives it
 * @param partTop the Z of the top of the part
 * @param cache optional Map shared between calls, so holes at one height share one slice
 */
export function roomAroundHole(mesh, hole, partTop, cache = new Map()) {
  const z = hole.top + 0.3;
  if (!(z < partTop - 0.05)) return Infinity;
  const zKey = Math.round(z * 1000);
  let loops = cache.get(zKey);
  if (!loops) { loops = unionLoops(sliceMeshZ(mesh, z)); cache.set(zKey, loops); }
  if (loops.length === 0) return Infinity;
  const d = distanceToLoops(loops, hole.cx, hole.cy);
  return Number.isFinite(d) ? 2 * d : Infinity;
}

// Adaptive clearing: roughing that holds the radial bite to a set width.
//
// Z-level clearing walks concentric offsets of the region and takes whatever
// bite the geometry hands it — a comfortable one along a straight wall, a
// full-diameter slot where two offsets meet in an inside corner. That spike is
// what limits how deep and how fast a roughing pass can run, because the cut has
// to be tame enough for its worst moment.
//
// Adaptive inverts that. The bite is the parameter, so the cutter can go the
// full flute depth at a feed the spike would never have allowed:
//
//   * The billet is taken in slabs as deep as the stepdown, each from its floor
//     up: the deep ground first, straight from the top, and then the shelves and
//     slopes over it, every level cutting only what the ones under it could not
//     reach. Where the ground over a level is thinner than a stepdown the bite
//     is wider for it. See adaptive-plan.js.
//   * A level is peeled away from ground that is already open — the edge of the
//     billet, what the level under it cut, what an earlier operation cleared —
//     in steps of one bite, so every cut meets material on one side and cleared
//     space on the other. See adaptive-wave.js.
//   * Material is tracked in a raster (geom/coverage.js), which says what a pass
//     would really take, and where nothing is left to take.
//   * What the front has no way into — a pocket the part walls off — is opened
//     from the inside: down at the most sheltered spot, then rings spiralling
//     outward to that region's own walls. Same peel, run the other way round, so
//     the bite is bounded there too.
//   * Moves between passes stay at depth: fed when they are short, and at rapid
//     half a millimetre over the floor when they are not, round whatever stands
//     in the way.
//   * A wall pass at the end takes off the ≤ one bite the peel could not reach,
//     which leaves an even, predictable allowance for the finishing tool.
//   * What is too narrow for any of that — a gap hardly wider than the cutter —
//     is taken in thin slices from the top, where the operation has levels close
//     enough together for one.
//
// Entry is the one motion the bite limit does not govern: a ramp descends
// through material by angle, not by width, and the pass that takes off the wedge
// it leaves is as wide as the cutter however light the rest of the cut is. That
// is what `rampAngle` is for, and why there are hardly any: a level begins
// beside the billet, coming down through air, and goes on from where it has
// been. Those moves are emitted as leads, so what the bite limit does and does
// not cover stays visible downstream.

import { CLBuilder, FEED } from '../cl.js';
import { biteAt, planSlabs } from './adaptive-plan.js';
import { Wave, joinedPaths } from './adaptive-wave.js';
import { plural } from '../text.js';
import {
  offsetLoops, offsetNormalized, diffLoops, clipOpenPaths, loopToOpenPath,
  loopsBounds, loopArea, intersectLoops, unionWithHoles,
} from '../../geom/clipper.js';
import { pointInLoops, segmentInLoops } from '../../geom/inside.js';
import {
  ClearingMap, engagementFraction, makeGrid, rasterizeLoops, reachMask, cellLoops,
} from '../../geom/coverage.js';
import { SilhouetteStack } from '../../geom/silhouette.js';
import { surfaceProbe } from '../../geom/heightmap.js';
import { depthLevelsFor, depthRefusal, stockOutline, stockReach } from '../stock.js';
import { applyRegionsToArea, clearedEdgeAt, regionRefusal } from '../regions.js';
import { orientLoop } from '../leads.js';
import { cutSpanWithRamp, rampSlopeFor, RAMP_WARN_DEG } from '../linking.js';
import { applyCutting, effectiveCutting } from '../cutting.js';
import { entryPlane, crossingPlane, goHome } from '../heights.js';
import { chipThinningFactor } from '../../doc/materials.js';
import { TYPICAL_MACHINE } from '../motion.js';
import { mergeTolerance } from '../simplify.js';
import { fluteLengthOf, profileTable } from '../tool-geometry.js';

const MAX_RINGS = 4000;
const MAX_SEEDS = 24;
// How many spans the scheduler keeps in front of it. Enough that a corner can
// be followed several rings deep before the tool has to move on, small enough
// that choosing between them stays cheap.
const LOOKAHEAD = 12;
// At most this many engagement probes per span when deciding whether to cut it.
const PROBES = 12;
/**
 * The shortest move a roughing pass writes, in mm, before the user says
 * otherwise.
 *
 * A tenth of a millimetre is two orders below the finishing allowance the pass
 * leaves standing and one below anything a roughing cut can be said to hold, so
 * nothing is lost that was ever going to reach the part. What is gained is the
 * blocks: the difference between describing a corner fillet with four hundred
 * chords and with twenty.
 */
const DEFAULT_RESOLUTION = 0.1;

/**
 * How much faster than the table's feed a cut `ae` diameters wide may run.
 *
 * Under half the diameter wide, a tooth leaves the cut before its chip has grown
 * to the feed per tooth: at 0.15xD it is seven tenths of it. The tool rubs, and
 * the pass takes 1.4 times as long as the cutter was sold for. Raising the feed
 * until the chip is as thick as the table says is what every table for this kind
 * of roughing assumes has been done.
 *
 * Capped well short of what the formula gives for a skim. Left alone where the
 * operation states a feed of its own, which is a feed for this cut and not for
 * the cutter; and in a program saved before this existed, which asks for nothing.
 */
function chipThinning(params, ae) {
  if (!params.chipThinning || params.feedCut > 0) return 1;
  const faster = Math.min(MOST_THINNING, chipThinningFactor(ae));
  // a few per cent is not worth a word in the program every time it changes
  return faster > 1.05 ? faster : 1;
}

/** The most the feed is raised for a thin chip. */
const MOST_THINNING = 1.5;

/** Tuple comparison, first difference wins. */
function lexLess(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

/**
 * Points spread evenly *along* a span, no further apart than `step` and no more
 * than `maxCount` of them, both ends included.
 *
 * By distance, not by index, and both halves of that matter. The spans used to
 * arrive resampled to a fixed step, so every nth point was also every nth
 * millimetre; they now arrive as the geometry the offsetter produced, where a
 * straight wall is two points and a fillet is forty. An index stride over that
 * would put eleven of its twelve probes inside the fillet and one along the
 * whole wall — and a fixed count would probe a 3mm leftover span at its two
 * ends only, which is how a pass that removes material in the middle of a short
 * span comes to be dropped as removing nothing.
 */
function samplePath(pts, step, maxCount = PROBES) {
  const cumulative = [0];
  for (let i = 1; i < pts.length; i++) {
    cumulative.push(cumulative[i - 1]
      + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const total = cumulative[cumulative.length - 1];
  if (!(total > 0)) return [pts[0]];
  // as many as the step asks for, up to the cap: a 200mm ring gets the cap
  // spread over it, a 3mm leftover gets one every step and not two at its ends
  const count = Math.max(2, Math.min(maxCount, Math.ceil(total / Math.max(step, 1e-6)) + 1));
  const out = [];
  let at = 0;
  for (let k = 0; k < count; k++) {
    const want = (k / (count - 1)) * total;
    while (at < cumulative.length - 1 && cumulative[at + 1] < want) at++;
    const span = cumulative[at + 1] - cumulative[at];
    const f = span > 0 ? (want - cumulative[at]) / span : 0;
    const a = pts[at];
    const b = pts[Math.min(at + 1, pts.length - 1)];
    out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
  }
  return out;
}

export function generateAdaptive({
  mesh, tool, params, stock, regions, fixtures,
}) {
  const r = tool.diameter / 2;
  const flank = profileTable(tool).edge;
  const stockToLeave = params.stockToLeave ?? 0;
  const tolerance = params.tolerance ?? 0.01;
  const clearance = params.clearanceHeight;
  const direction = params.direction ?? 'climb';
  const rampAngle = params.rampAngle ?? 0;
  // the parameter of the whole strategy: how wide a bite the cutter may take
  const target = Math.min(Math.max(params.engagement ?? 0.2, 0.01), 1);
  const bite = Math.max(0.05, target * tool.diameter);
  // fine enough that the raster's one-cell safety bias stays small next to the bite
  const cellSize = Math.min(Math.max(bite / 3, 0.1), r / 2, 1);
  // The shortest move worth writing out. A roughing pass leaves a finishing
  // allowance standing, so describing its path to a hundredth of a millimetre
  // is describing a surface that is going to be cut away — at a cost of tens of
  // thousands of blocks. Capped against the bite so that a resolution set
  // larger than the cut itself cannot square off the shape of it.
  const minSegment = Math.min(
    Math.max(params.resolution ?? DEFAULT_RESOLUTION, 0), bite, r / 2);

  const cl = new CLBuilder().simplify(mergeTolerance(tolerance)).setResolution(minSegment);
  cl.toolChange(tool.number);
  applyCutting(cl, { params }, tool);

  // The height a link may cross the part at — see engine/heights.js. Null when
  // a clamp could be standing in it, and then the links go home.
  const stockPlane = crossingPlane(params, stock, fixtures);

  const outer = stockOutline(stock, r);
  // Where the tool may go with the part left out of it: the billet less the
  // keep-outs, which are a clamp's footprint and any face picked to avoid. The
  // part's own allowance is a wall of stock a link may stray into by a tenth of
  // a millimetre or three (see linkSlack), and a clamp is not stock — a link
  // that strays into one is the tool in the jaw. Null when there is nothing to
  // keep out of.
  const firm = (regions?.avoid ?? []).length > 0
    ? applyRegionsToArea(outer, { include: [], avoid: regions.avoid }, { radius: r, tolerance })
    : null;
  const bounds = loopsBounds(outer);
  const spread = Math.hypot(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1]);
  const silhouette = new SilhouetteStack(mesh, { tolerance });

  const report = {
    peak: 0, entries: 0, links: 0, hops: 0, steepest: 0, seeds: 0, opened: 0, unopened: 0,
    leftAbove: 0, plunges: 0, plungeDepth: 0, pecked: false, widest: 0, fastest: 1,
  };
  // where the metal stands at the first entry — see engine/toolpath.js ENTERS_AT_STOCK_TOP
  let zEntry = params.entryTopZ ?? params.topZ;
  let cutAnything = false;
  // How high the stock still stands, cell by cell, on the raster every level's
  // map shares — see `unreachedAbove`. Null until a level has cut; a cell no
  // level has cut stands at the top of the billet.
  let standing = null;
  // The same, only where the whole of a cell went — see ClearingMap.clearAt.
  let sure = null;
  // …and where a cutter with a nose left the floor of it — see ClearingMap.works.
  let floored = null;
  // And the lowest level each cell of the same raster was stock at: the depth at
  // which the part takes over from the billet there. What `standing` stands above
  // that is stock nothing reached — see `strandedStock`.
  let lowestStock = null;
  let rasterGrid = null;

  const levels = depthLevelsFor(params, mesh, tool);
  const fine = stepUpLevels(params, mesh, tool, levels);
  // What the part leaves of each level, worked out once and from the top down,
  // which is the only way round a silhouette can be asked: the levels are then
  // cut in another order — see adaptive-plan.js.
  const ground = new Map();
  for (const z of fine) {
    // the part as it stands the allowance below the tip: the skin left on is as
    // thick upward as it is outward — see the note in clear2d.js
    const shadow = silhouette.down(z - Math.max(0, stockToLeave));
    // where the centre may go
    const allowed = applyRegionsToArea(
      diffLoops(outer, offsetLoops(shadow, r + stockToLeave, tolerance)),
      // depth-aware: see the note in clear2d.js and engine/rest.js
      // a bite's worth: cleared ground narrower than that saves no cutting
      regions, { radius: r, tolerance, z, minClearedWidth: bite },
    );
    ground.set(z, { shadow, allowed, area: allowed.reduce((sum, loop) => sum + loopArea(loop), 0) });
  }
  // how far from its axis the cutter leaves a floor
  const floorRadius = floorRadiusOf(tool, stockToLeave);
  const bites = {
    bite,
    stepdown: Math.max(0.05, params.stepdown ?? 1),
    widest: Math.min(Math.max(bite, (params.widestBite ?? 0) * tool.diameter), floorRadius),
  };
  const slabs = planSlabs({
    levels: fine, topZ: params.topZ, areaAt: (z) => ground.get(z).area, bites,
  });
  const steps = [];
  for (const slab of slabs) {
    slab.levels.forEach((z, i) => steps.push({
      z, slab, floor: i === 0, below: i > 0 ? slab.levels[i - 1] : null,
    }));
  }
  // where the metal stands over the slab being cut, and where it will once the
  // floor of this one is down
  let zFloor = zEntry;
  let handoff = null;
  // What a slab leaves that its cutter could reach — see `slice` below: the cells
  // of it, and the deepest level it was left at.
  let missed = null;
  let missedTo = Infinity;
  const between = new Set();
  // The last level of a slab is where its loose ends are picked up.
  const finishSlab = (index) => {
    const { slab, slice } = steps[index];
    if (steps[index + 1]?.slab === slab) return;
    if (missed && !slice) {
      // Taken again a thin slice at a time, from the top down, as every level but
      // this strategy's own is. A gap hardly wider than the cutter is a slot
      // whichever way it is cut, and one two diameters deep is not to be asked of
      // it; a quarter of a diameter deep it is lighter work than the peel beside
      // it. Only where the operation has levels that close together.
      const over = [...slab.levels].reverse().filter((z) => z >= missedTo - 1e-9);
      let top = slab.top;
      const thin = [];
      for (const z of over) {
        if ((top - z) * tool.diameter > WALL_LOAD * bites.bite * bites.stepdown) break;
        thin.push({ z, slab, floor: false, below: null, slice: { top } });
        top = z;
      }
      if (thin.length > 0) { steps.splice(index + 1, 0, ...thin); return; }
    }
    missed = null;
    missedTo = Infinity;
    if (handoff) { handoff.lift(); handoff = null; }
  };
  const base = zEntry;
  for (let index = 0; index < steps.length; index++) {
    const {
      z, floor, below, slab, slice,
    } = steps[index];
    if (floor) zEntry = zFloor;
    // Slices go down, and nothing is known of the floor of one from the floor of
    // the one over it: where the tool has stood is a cut above solid stock.
    if (slice && handoff) { handoff.lift(); handoff = null; }
    // a slice begins where the one over it ended
    if (slice) zEntry = slab.top === params.topZ && slice.top === slab.top ? base : slice.top;
    const { shadow } = ground.get(z);
    let { allowed } = ground.get(z);
    // the ground the levels under this one in the slab have cut, and this one
    // with it: they took everything over it
    let reached = below === null ? [] : ground.get(below).allowed;
    if (slice) {
      const patch = offsetLoops(cellLoops(missed, rasterGrid), r, tolerance);
      reached = diffLoops(allowed, patch);
      allowed = intersectLoops(allowed, patch);
    }
    if (allowed.length === 0 || (reached.length > 0 && !slice && !opensGround(allowed, reached))) {
      finishSlab(index);
      continue;
    }
    const kept = offsetLoops(shadow, stockToLeave, tolerance);
    const billet = stockOutline(stock, 0);
    const material = diffLoops(billet, kept);
    // What earlier operations cleared of this level, as the ground the cutter
    // may stand on and as the ground that is gone.
    const cleared = clearedEdgeAt(regions, { radius: r, tolerance, z, minClearedWidth: bite });
    // This level's stock on the raster every level's map shares, undilated: the
    // cells that really are stock here, which `standing` is only asked about.
    const grid = makeGrid(bounds, cellSize, r + 4 * cellSize);
    const stockHere = rasterizeLoops(material, grid);
    lowestStock ??= new Float64Array(stockHere.length).fill(Infinity);
    rasterGrid ??= grid;
    for (let k = 0; k < stockHere.length; k++) {
      if (stockHere[k] && z < lowestStock[k]) lowestStock[k] = z;
    }
    if (standing) {
      // Stock a level above could not reach and this one could. Where taking it
      // here would be a cut deeper than a stepdown and a quarter, or deeper than
      // the flutes, it is kept out of this level's reach; anything shorter is cut
      // here, with the entries over it raised to clear it — see `topAt`.
      const above = unreachedAbove({
        standing, z, stockHere, allowed, radius: r, grid, tolerance, topZ: params.topZ,
        flutes: fluteLengthOf(tool),
        deepest: DEPTH_OVER_STEPDOWN * Math.max(0.05, params.stepdown ?? 1),
      });
      if (above) {
        report.leftAbove = Math.max(report.leftAbove, above.height);
        allowed = diffLoops(allowed, above.keepout);
        if (allowed.length === 0) { finishSlab(index); continue; }
      }
    }
    // How wide a bite this level takes: as wide as its depth leaves room for.
    const width = biteAt(zEntry - z, bites);

    const map = new ClearingMap({
      material, allowed, radius: r, floorRadius, cellSize, bounds,
      // The billet's edge where it has material inside it — see ClearingMap.
      // Measured a tolerance clear of the part, because where the part runs
      // out to the edge of the billet the two lie on one line, and which side
      // of it the clipper puts a stretch of that line is a coin toss.
      edges: clipOpenPaths(billet.map(loopToOpenPath),
        offsetLoops(shadow, stockToLeave + tolerance, tolerance), 'difference'),
    });
    // …less what the levels under this one took on their way, and what was gone
    // before the operation began
    if (cleared.length > 0) {
      const gone = rasterizeLoops(offsetLoops(cleared, r, tolerance), grid);
      standing ??= new Float64Array(gone.length).fill(stock.max[2]);
      sure ??= standing.slice();
      floored ??= standing.slice();
      for (let k = 0; k < gone.length; k++) {
        if (!gone[k]) continue;
        standing[k] = Math.min(standing[k], z);
        sure[k] = Math.min(sure[k], z);
        floored[k] = Math.min(floored[k], z);
      }
    }
    if (standing) {
      for (let k = 0; k < map.uncut.length; k++) if (standing[k] <= z + 1e-9) map.uncut[k] = 0;
      for (let k = 0; k < map.doubt.length; k++) if (sure[k] <= z + 1e-9) map.doubt[k] = 0;
      if (map.low) for (let k = 0; k < map.low.length; k++) if (floored[k] <= z + 1e-9) map.low[k] = 0;
    }
    // the stock at this level before any of it was cut — see `standing`
    const before = map.uncut.slice();
    const level = new LevelCutter({
      cl, map, z, zEntry, clearance, rampAngle, bite: width, tolerance, standing, stockHere,
      from: handoff, flank,
      thinning: chipThinning(params, width / tool.diameter),
      // what the cut may weigh: depth times width, as the operation set it
      load: bites.bite * bites.stepdown,
      feeds: effectiveCutting({ params }, tool),
      // the outline a cutter beside the billet has its centre on
      beside: outer,
      // A level's swath edge is the cutter's own flank: a bull or ball nose leaves
      // a ridge up to the height of that flank above the level, and an entry gap
      // smaller than it rapids into the ridge — 0.5mm into the bull's 1.5mm
      // corner on the step plate, at the entry of a walled-off pocket.
      feedPlane: entryPlane(params, zEntry + flank, z),
      stockPlane,
      direction, allowed, firm, report, minSegment,
      // how far a link may stray outside `allowed` and still not reach the
      // part: the allowance, less the tolerance — see canStayDown.
      //
      // Only while the flutes are long enough to be what strays. The allowance
      // is a wall of stock standing as tall as the part beside it, and a link
      // taken into it deeper than the flutes reach below the top of the billet
      // cuts it with the shank: on the sloped part, a 76mm link at the bottom
      // level ran 0.2mm into a 31mm wall with 11mm of plain shank above a 20mm
      // flute. There a link keeps to the region like everything else.
      linkSlack: stock.max[2] - z > fluteLengthOf(tool) + 1e-9
        ? tolerance
        : Math.max(tolerance, stockToLeave - tolerance),
    });

    // The stock boundary marched inward one bite at a time, starting one bite
    // in — every front then peels off the band the one before it cleared, and
    // the first one peels off the band beside the billet edge.
    //
    // It used to start *on* `outer`, described as "the first cuts are half in
    // air". They are not half in air: `outer` is the stock outline grown by the
    // whole radius, which is the locus where the cutter touches the billet
    // without entering it, so that front removes exactly nothing — and it is
    // where the level's entry ramp descends, so on a 12mm level the ramp spent
    // six laps of the billet perimeter cutting air before the peel began.
    // Starting at one bite gives the ramp material to descend into and drops
    // 239mm of the 1845mm cut on a 40mm part, with the finished surface
    // unchanged to a thousandth of a millimetre.
    //
    // On a level that comes after others in its slab the ground they cut is open
    // as well, and so is what an earlier operation cleared; the front marches
    // away from those exactly as it does from the edge of the billet.
    const open = [...reached, ...cleared];
    const wave = new Wave({
      outer, allowed, open, tolerance, neck: bite,
    });
    level.peel(() => wave.advance(width));

    // The places walled off from it that are opened along their edge — see edgeFirst —
    // and then, where there is an island in the middle, peeled towards that.
    const asCut = (loop) => level.thin(loopToOpenPath(orientLoop(loop, direction, loopArea(loop) < 0)));
    const edged = edgeFirst(allowed, { r, depth: zEntry - z, tolerance })
      .filter(({ outer: edge }) => !level.touchesCleared(asCut(edge)));
    for (const { outer: edge, holes } of edged) {
      report.seeds++;
      level.cutSpans([asCut(edge)], { requireContact: false, entry: true });
      if (holes.length === 0) continue;
      const inward = new Wave({ outer: [edge], allowed: [edge, ...holes], tolerance });
      level.peel(() => inward.advance(width));
    }

    // whatever that could not reach, opened from the inside
    let stalled = 0;      // material still standing when seeding could go no further
    for (let attempt = 0; attempt < MAX_SEEDS; attempt++) {
      const seed = map.findSeed();
      if (!seed) break;
      const standing = map.remainingArea();
      report.seeds++;
      // How wide a circle the peel opens a walled-off region with.
      //
      // Small, and it has to be. Opening at a circle the ramp could take in one
      // lap would cut the number of little entry rings — which is what "it
      // makes six circles and then starts cutting from each outwards" is a
      // picture of — but it also breaks the one promise the strategy makes: a
      // seed wider than a bite meets material on both sides of itself, and the
      // measured peak bite goes from 0.15xD to over 0.4xD. The circles stay.
      //
      // And no wider than the region it is opening. A front is a *path*, not an
      // area: clipped to the region, a circle that does not fit inside it comes
      // back empty — not trimmed, empty, because none of it is in there. So a
      // walled-off region narrower than the opening circle was found, peeled at,
      // and left exactly as it was; `findSeed` is deterministic, so the next
      // attempt found the same spot, and the level spent its whole seed budget
      // on it and gave up. Measured on a plate with a ⌀8 hole and a ⌀6 cutter:
      // 47 of 48 seed attempts at one point, every one of them emitting nothing,
      // and the hole left full of stock while the pass reported success.
      // The room at the seed is the inradius there, which is exactly what has to
      // fit — see ClearingMap.roomAt.
      const seedR = Math.min(width, r / 2, map.roomAt(seed[0], seed[1]));
      const start = openingLoop(seed, seedR, { allowed, r, tolerance });
      // A patch the front has been over already is stock it left on purpose, or
      // could not take: it is put back, or nothing would grow from here. And one
      // in a place too narrow for the front has a front of its own.
      const roomy = pointInLoops(wave.allowed, ...seed);
      const grow = roomy ? wave : new Wave({ outer, allowed, tolerance });
      if (!roomy || !pointInLoops(wave.rest, ...seed)) {
        const patch = new Uint8Array(map.uncut.length);
        for (let k = 0; k < patch.length; k++) patch[k] = map.uncut[k] & map.allowed[k];
        const loops = offsetLoops(cellLoops(patch, map.grid), map.grid.cellSize, tolerance);
        if (roomy) grow.close(loops); else grow.only(loops);
      }
      grow.open([start]);
      let radius = seedR;
      level.peel(
        (k) => {
          if (k === 0) return [reversed(loopToOpenPath(start))];
          // Spiralling out of a hole, the rim of the cutter travels further than
          // its centre and a step of one bite is a cut of more than one: twice
          // as much while the ring is no wider than the cutter. The step is
          // what makes it one, down to half a bite, under which the laps cost
          // more than they spare.
          const step = width * Math.max(0.5, Math.min(1, radius / (radius + r) + width / (4 * r)));
          radius += step;
          return grow.advance(step);
        },
        {
          maxRings: Math.ceil((2 * spread) / width) + 2,
          hole: true,
          openWith: true,
          // A ring tighter than the cutter itself is still the entry, whatever
          // the bite is set to: spiralling out of a hole barely wider than a
          // chip, the tool is buried on every side until the ring it is tracing
          // is wider than the tool is. That is boring, and boring is governed by
          // the ramp angle, so these are emitted as leads — same as the wedge a
          // ramp leaves. Calling them ordinary cutting would report a bite the
          // limit does not govern and cannot honour.
          entry: () => radius < r,
        },
      );
      // An attempt that took nothing off leaves the map exactly as it was, and
      // the next `findSeed` answers the same question with the same numbers —
      // so it is the same seed, and every attempt after it is a rehearsal of
      // this one. Stopping here is not giving up early: it is the only other
      // outcome, said once instead of MAX_SEEDS times.
      if (map.remainingArea() >= standing - 1e-9) { stalled = standing; break; }
    }

    // wall pass: the ≤ one bite the peel left standing against the part
    //
    // Against the part, and not round the rest of the region's edge: only where
    // there is stock within the cutter's reach. Where the cutter touches the
    // billet from outside it cuts nothing, and run there first it struck a strip
    // of billet a third of a millimetre wide off the raster — every cell of it is
    // within a radius — and the strip stood until a level near the bottom took
    // it, 19mm deep.
    //
    // Nor where a level under this one, or an operation before it, or the way in has
    // been along the same wall. That is read off the outlines and not off the raster:
    // what the peel leaves beside a wall is anything up to a bite, and less than a
    // cell of it is stock the raster does not have. Asked, it called a strip
    // half a millimetre thick and ten tall air, all down one side of a block.
    const along = clipOpenPaths(allowed.map((loop) => loopToOpenPath(
      orientLoop(loop, direction, loopArea(loop) < 0))),
    offsetLoops(material, r - 2 * tolerance, tolerance), 'intersect');
    const done = [
      ...(open.length > 0 ? offsetLoops(open, NEW_GROUND, tolerance) : []),
      ...edged.flatMap(({ outer: edge }) => diffLoops(
        offsetLoops([edge], NEW_GROUND, tolerance), offsetLoops([edge], -NEW_GROUND, tolerance))),
    ];
    const walls = done.length > 0 ? clipOpenPaths(along, done, 'difference') : along;
    level.cutSpans(joinedPaths(walls).map((path) => level.thin(path)), { sure: true });

    handoff = level.handoff(handoff);
    // Counted here rather than where the seeding gave up, because the wall pass
    // comes after it and may well take the piece off: what makes this worth
    // saying is material still standing when the level is *over*.
    if (stalled > 0 && map.remainingArea() >= stalled - 1e-9) report.unopened++;
    // …and what of it a cutter in the region could have cut, for the slices
    if (!slice && (stalled > 0 || level.refused)) {
      const reach = reachMask(rasterizeLoops(allowed, grid), grid, r);
      let cells = 0;
      const left = new Uint8Array(reach.length);
      for (let k = 0; k < left.length; k++) {
        if (reach[k] && stockHere[k] && map.uncut[k]) { left[k] = 1; cells++; }
      }
      if (cells * map.cellArea > WORTH_SLICING * r * r) {
        missed ??= new Uint8Array(left.length);
        for (let k = 0; k < left.length; k++) if (left[k]) missed[k] = 1;
        missedTo = Math.min(missedTo, z);
      }
    }
    // What this level took down to its own depth. Every level's map is laid on
    // the same raster, so the cells line up from one level to the next.
    standing ??= new Float64Array(before.length).fill(stock.max[2]);
    sure ??= standing.slice();
    floored ??= standing.slice();
    const low = map.low ?? map.uncut;
    for (let k = 0; k < before.length; k++) {
      if (before[k] && !map.uncut[k] && z < standing[k]) standing[k] = z;
      if (before[k] && !map.doubt[k] && z < sure[k]) sure[k] = z;
      if (before[k] && !low[k] && z < floored[k]) floored[k] = z;
    }
    // Only a level that cut something has taken the surface down to itself. A
    // level that found nothing to do leaves the material where it was, and the
    // pass below has to enter through *that*, not through a plane no cutter
    // ever reached.
    if (level.cut) {
      cutAnything = true;
      report.widest = Math.max(report.widest, width);
      report.fastest = Math.max(report.fastest, level.thinning);
      if (floor) zFloor = z;
      if (!levels.includes(z)) between.add(z);
    }
    finishSlab(index);
  }

  goHome(cl, clearance);
  const extra = (between.size ? `, ${plural(between.size, 'level')} between the deep ones `
      + 'to take the steps off the slopes' : '')
    + (report.widest > bite * 1.05 ? `, bite widened to ${(report.widest / tool.diameter).toFixed(2)}xD `
      + 'where a level is too shallow to need it narrow' : '')
    + (report.fastest > 1 ? `, fed at up to ${report.fastest.toFixed(1)}x the feed of the tool `
      + 'where the bite thins the chip' : '');
  if (cutAnything) cl.info(summary(report, tool, target, cl.merger, extra));
  if (report.leftAbove > 0) {
    cl.warn(`stock up to ${report.leftAbove.toFixed(1)}mm tall was left standing where a `
      + 'level above could not reach it — cutting it lower down would take it deeper than '
      + 'the stepdown or the flutes allow. It is next to a clamp, a keep-out or the part in '
      + 'a gap narrower than this cutter can work; take it with a smaller cutter or a rest pass.', 'left standing');
  }
  // Measured over the billet, so only said when the billet was the job. A picked
  // region and ground an earlier pass cleared leave stock standing on purpose,
  // and a keep-out does too, a cutter's radius out from its edge — those cells
  // are left out of the count rather than the whole of it.
  const afterRough = (regions?.cleared ?? []).some((slice) => !(slice.z >= levels[0] - 1e-6));
  let stranded = null;
  if (!afterRough && !(regions?.include?.length > 0)) {
    const keepOut = regions?.avoid?.length > 0 && rasterGrid
      ? rasterizeLoops(offsetLoops(regions.avoid, r + 2 * cellSize, tolerance), rasterGrid) : null;
    stranded = strandedStock({
      lowest: lowestStock, standing, skip: keepOut, grid: rasterGrid, billet: stockOutline(stock, 0), mesh, bottom: params.bottomZ,
    });
  }
  if (stranded && stranded.share >= STRANDED_SHARE) {
    cl.warn(`${(stranded.share * 100).toFixed(stranded.share < 0.1 ? 1 : 0)}% of the stock's footprint `
      + `is left standing, up to ${stranded.tallest.toFixed(1)}mm above the part, where this `
      + `⌀${tool.diameter} cutter could not get at it — gaps and inside corners narrower than it. `
      + 'A smaller cutter, or a rest pass after this one, takes it off.', 'left standing');
  }
  if (report.plunges > 0) {
    // Said apart from the entries' summary because it is a different kind of
    // news: the summary counts how the pass got in, and this is the one way it
    // got in that asks something of the cutter. 10 of the 12 real parts this was
    // measured on had at least one, and the summary did not mention any.
    cl.warn(`${plural(report.plunges, 'entry', 'entries')} `
      + `${report.plunges === 1 ? 'goes' : 'go'} next to straight down into solid, up to `
      + `${report.plungeDepth.toFixed(1)}mm — less than ${(CENTRE * 2 * r).toFixed(1)}mm to go along or round, `
      + 'which is no room to ramp or helix. '
      + (report.pecked ? `The deeper ones are pecked, backing out every ${(2 * r).toFixed(1)}mm. ` : '')
      + 'That needs a cutter that cuts at its centre; if this one does not, pre-drill '
      + 'those spots or open them with a smaller cutter first.');
  }
  if (!cutAnything) {
    // Naming the heights when a picked face is the reason sends the user to the
    // one tab that is not the problem — see engine/regions.js regionRefusal.
    // And naming the regions when the part leaves the cutter nowhere to stand sends
    // them to that tab for nothing.
    const billet = stockReach(stock, r, tolerance);
    const room = fine.some((z) => (
      diffLoops(billet, offsetLoops(ground.get(z).shadow, r + stockToLeave, tolerance)).length > 0));
    const why = (room ? regionRefusal(regions, r, tolerance) : null) ?? depthRefusal(params, levels)
      ?? (room ? null : `a ⌀${tool.diameter} cutter does not fit beside the part anywhere between Top Z and `
        + 'Bottom Z: a smaller one may, or the heights are not where the metal is');
    cl.warn(why
      ? `adaptive cleared nothing — ${why}`
      : 'adaptive cleared nothing — check the heights and the stock size');
  }
  return cl.finish();
}

/** One depth level's worth of cutting, with the material map that goes with it. */
class LevelCutter {
  constructor(options) {
    Object.assign(this, options);
    // The shortest move worth writing. Spans arrive as the geometry the
    // offsetter produced — chorded to the operation's tolerance, which on a
    // curve is a point every few hundredths of a millimetre — and a roughing
    // pass has no use for that resolution. See `resolution` in the params.
    this.minSegment = Math.max(0, this.minSegment ?? 0);
    // How finely a span is *asked about* — which is a different question from
    // how finely it is written out, and was the same number until the two were
    // separated. The decisions below (is there material under this span, does
    // it meet anything already cleared) have to be answered about the whole of
    // it, and a straight wall is two points.
    this.probeStep = Math.max(this.map.grid.cellSize, Math.min(this.bite, this.map.radius / 2));
    // the bite the *raster* reports for a cut of exactly one bite — see
    // touchesCleared, and geom/coverage.js for where the cell comes from
    this.contactLimit = engagementFraction(this.map.radius,
      Math.min(2 * this.map.radius, this.bite + this.map.grid.cellSize));
    // What counts as driving into a wall rather than taking a bite — see
    // splitAtWall. In millimetres of radial width, which is what the strategy
    // promises and what `widthAt` measures. Twice the bite, not the bite
    // itself: a span reading a hair over is the raster's own bias and the
    // ordinary business of a peel, and trimming those fragments the peel into
    // pieces, which costs an entry each and measurably *raises* the bite.
    this.wallWidth = Math.min(2 * this.map.radius, 2 * this.bite + this.map.grid.cellSize);
    // And what counts however short it is: the cutter buried past three
    // quarters of its width has material on both sides of itself and in front,
    // which no ring running beside its neighbour ever produces. That is the
    // second half of the test, and it is the one that catches an *island* — a
    // patch the peel left standing between two rings, a few millimetres across,
    // which the ring after them runs straight through at full width for the
    // whole depth of the level. Measured on the sloped part with a ⌀6 at a
    // 0.15xD bite: 1.00xD taken, 10.3mm deep, in one 7.8mm move.
    //
    // That is about the load, so where the level is shallow enough for a buried
    // cutter to be lighter work than the bite the pass was set to, it is no wall.
    const lightEnough = (WALL_LOAD * this.load) / Math.max(1e-3, this.zEntry - this.z);
    this.wallWidth = Math.max(this.wallWidth, lightEnough);
    this.buriedWidth = Math.max(1.5 * this.map.radius, lightEnough);
    // What a ring whose neighbour is still standing reads: it would take two
    // bites at once — see chooseSpan.
    this.twoBites = 1.5 * this.bite + 0.5 * this.map.grid.cellSize;
    // The length that goes with it is one bite, and it has to be short: what
    // the cutter meets going into an island is over in the distance its leading
    // edge takes to cross the island's own edge, so an island a couple of
    // millimetres across is a couple of millimetres of full-width cutting and
    // no more. Nothing is shattered by it because the width has to reach three
    // quarters of the diameter first, and a peel running beside its last ring
    // reads one bite.
    this.minBuried = Math.min(this.bite, this.map.radius / 2);
    this.thin = (path) => thinPath(path, this.minSegment);
    // Whether the levels above left anything standing on this level's stock at
    // all, which on nearly every level they did not — and then nothing that
    // asks `topAt` has to look.
    this.anyLeft = false;
    if (this.standing && this.stockHere) {
      for (let c = 0; c < this.standing.length; c++) {
        if (this.stockHere[c] && this.standing[c] > this.zEntry + 1e-6) { this.anyLeft = true; break; }
      }
    }
    this.px = 0;
    this.py = 0;
    this.pz = NaN;         // and how high, so a move can tell whether it began at depth
    this.trail = [];       // [x0, y0, x1, y1] for every move made at depth — see stoodAt
    // Whether any part of a front was left standing on this level. Until then a
    // front is known to have the last one's ground beside it, whatever the
    // raster makes of it.
    this.refused = false;
    this.cursor = null;    // where the tool sits at depth, null when retracted
    if (this.from) {
      ({ px: this.px, py: this.py, pz: this.pz } = this.from);
      this.trail = [...this.from.trail];
      this.cursor = [this.px, this.py];
    }
    this.cut = false;
    // How far a stay-down link may run: the vertical travel it saves, there and
    // back. See canStayDown.
    // How much room a rapid over the floor keeps from what stands beside it.
    this.berth = 0.25 * this.map.grid.cellSize;
    // How far apart two points have to be before lifting off the floor and
    // crossing at rapid beats feeding along it: the hop costs about half a
    // second whatever its length, most of it stopping and starting.
    // and it is made over the ridge a shaped cutter leaves at the edge of a swath
    this.hopHeight = Math.max(LOW_HOP, this.flank ?? 0);
    this.hopWorth = Math.max(2 * this.map.radius, HOP_SECONDS * (this.feeds?.feedCut || 600) / 60);
    this.linkLimit = Math.max(4 * this.map.radius, 2 * Math.abs(this.clearance - this.z));
  }

  /**
   * Every move goes through here, so the material map never falls behind.
   *
   * Only moves at the level's own depth clear it. A ramp descending through
   * material has taken nothing off the floor it is heading for, and crediting it
   * would tell the map a span was clear while the pass that follows still has to
   * cut it.
   */
  emit = (x, y, z, feed = FEED.CUT, slow = 1) => {
    const atDepth = z <= this.z + 1e-9;
    // Only ordinary cutting is held to the bite limit; plunges and leads are the
    // entry, which the ramp angle governs.
    //
    // Read *along* the move, not at the point it arrives at. A bite is a
    // property of the cut and must not depend on how finely the path happens to
    // be written: taking one reading per emitted point reported 0.16xD for a
    // pass the replay measures at 0.22, because a straight wall is now one move
    // and the single reading at its far end is taken with the whole wall
    // already behind the cutter. Same hazard, opposite direction, as the one
    // adaptive.test.js documents.
    let widest = 0;
    if (atDepth && feed === FEED.CUT) {
      const length = Math.hypot(x - this.px, y - this.py);
      const steps = Math.max(1, Math.min(64, Math.ceil(length / this.probeStep)));
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        widest = Math.max(widest, this.map.widthAt(
          this.px + (x - this.px) * t, this.py + (y - this.py) * t,
          x - this.px, y - this.py));
      }
      // read against the bite this level was given, which is the promise there is
      // to keep: 0.4xD on a level half a millimetre deep is not a heavy cut
      this.report.peak = Math.max(this.report.peak, widest / this.bite);
    }
    this.feedFor(feed, widest, slow);
    this.cl.cut(x, y, z, feed);
    if (atDepth) {
      this.map.sweep(this.px, this.py, x, y);
      // Where the cutter has stood at this depth: the whole of the move if it
      // began there, and only where it ends if it came down on the way. See
      // openDescent.
      const level = this.pz <= this.z + 1e-9;
      this.trail.push(level ? this.px : x, level ? this.py : y, x, y);
    }
    this.pz = z;
    this.px = x; this.py = y;
    this.cut = true;
  };

  /**
   * The cutting feed this move is to run at, stated when it is not the one in
   * force: the feed of the table for whatever the cutter may be buried in — an
   * entry, a step onto the next ring — and that feed raised for the thin chip of
   * a narrow bite while it is in one. A move that takes more than its bite — the
   * inside of a corner, the end of a pocket — is not in a narrow one, and is not
   * hurried. See chipThinning.
   */
  feedFor(feedClass, width, slow) {
    if (!(this.thinning > 1) && slow === 1 && this.report.feed === undefined) return;
    // The share is of the feed this level is cut at, so that what comes off per
    // minute is what comes off anywhere else on it; and a cut that wide has no
    // thin chip to be hurried for, so it never runs over the feed of the table.
    const raised = feedClass === FEED.CUT ? this.thinning : 1;
    const thin = feedClass === FEED.CUT && slow === 1 && width <= this.twoBites + this.map.grid.cellSize;
    const cut = Math.round(this.feeds.feedCut * (thin ? raised : Math.min(1, raised * slow)));
    if (cut === this.report.feed) return;
    this.report.feed = cut;
    this.cl.event('feeds', { cut, plunge: this.feeds.feedPlunge });
  }

  rapidTo(x, y, z) {
    this.cl.rapid(x, y, z);
    this.px = x; this.py = y; this.pz = z;
  }

  /**
   * The top of what stands under a cutter at (x, y): the floor of the level
   * above, or higher where that level left stock it could not reach.
   *
   * Everything this level does from above — the rapid down to the feed plane,
   * the crossing at it, the ramp down from it — was worked out from the level
   * above's floor, on the promise that it had cut its ground down to itself.
   * Where it had not, a rapid to a gap above that floor ran into what it left:
   * 9.3mm deep beside a vise jaw on the sloped part. Only stock still standing
   * at this level counts; ground this level has already cut is empty down to it.
   */
  topAt(x, y) {
    if (!this.anyLeft) return this.zEntry;
    const { min, cellSize, width, height } = this.map.grid;
    const ci = Math.round((x - min[0]) / cellSize);
    const cj = Math.round((y - min[1]) / cellSize);
    // The cells under the cutter's own disc, measured from the point itself and
    // not from the cell it rounds to: the cell is up to most of a cell off, and
    // that is how far into an inside corner a disc about it reaches — into stock
    // no round cutter gets to, which stands at the top of the billet on every
    // level. A cell on the rim is the cutter touching, not entering.
    const k = this.map.disc;
    const reach = this.map.radius - RIM;
    let top = this.zEntry;
    for (let n = 0; n < k.length; n += 2) {
      const i = ci + k[n];
      const j = cj + k[n + 1];
      if (i < 0 || j < 0 || i >= width || j >= height) continue;
      const c = j * width + i;
      // stock of this level that this level has not yet cut
      if (!this.stockHere[c] || !this.map.uncut[c] || !(this.standing[c] > top)) continue;
      if (Math.hypot(min[0] + i * cellSize - x, min[1] + j * cellSize - y) > reach) continue;
      top = this.standing[c];
    }
    return top;
  }

  /**
   * How high the feed plane has to be over (x, y): its own gap over what stands
   * there, and never less than OVER_STANDING over stock a level above left.
   */
  dropHeight(x, y) {
    const hop = this.feedPlane;
    if (hop == null) return null;
    const top = this.topAt(x, y);
    if (!(top > this.zEntry + 1e-6)) return hop;
    return Math.max(hop, top + Math.max(hop - this.zEntry, OVER_STANDING));
  }

  /**
   * Walk a family of fronts, cutting each as it comes.
   *
   * @param frontAt k => open paths inside the region, one bite further along
   *   than the last — see adaptive-wave.js — or nothing when there is no more
   * @param openWith whether the first front is an entry, and so exempt from
   *   needing cleared space beside it
   * @param entry () => whether the front just handed out is still part of the
   *   way in
   */
  peel(frontAt, {
    maxRings = MAX_RINGS, hole = false, openWith = false, entry = () => false,
  } = {}) {
    const pool = [];
    let ring = 0;
    let more = true;

    // Rings are pulled in as the pool drains rather than all at once: the
    // scheduler wants a few to choose between, and the filters that decide
    // whether a span may be cut yet only give the right answer against the
    // material as it stands at that moment.
    // Leftovers do not count toward the window. They are pieces of rings
    // already pulled in, waiting for the ring outside them to be cut, and
    // letting them fill the window stops fresh rings from arriving at all —
    // which ends the peel with the level half cleared.
    const fresh = () => pool.reduce((n, item) => n + (item.leftover ? 0 : 1), 0);
    const topUp = () => {
      while (more && fresh() < LOOKAHEAD && ring < maxRings) {
        const front = frontAt(ring);
        if (!front || front.length === 0) { more = false; break; }
        const isEntry = entry();
        for (const path of front) {
          const span = this.thin(this.direction === 'conventional' ? path : reversed(path));
          if (span.length < 2) continue;
          pool.push({
            span, ring, opener: ring === 0 && openWith, entry: isEntry, wave: true,
            // see trimToMaterial
            seeded: hole,
          });
        }
        ring++;
      }
      if (ring >= maxRings) more = false;
    };

    for (;;) {
      topUp();
      if (pool.length === 0) break;
      const pick = this.chooseSpan(pool);
      // Nothing in the window may be cut yet, and nothing further in ever
      // unblocks something further out — the fronts are nested. Whatever is
      // left here belongs to a region this peel cannot reach, and a seeded peel
      // will open it from the inside.
      if (pick.index < 0) break;
      this.takeSpan(pool, pick);
    }
  }

  /**
   * One family of spans with no ring structure — the wall pass, or a leftover.
   * Asked whether they remove anything along the whole of each: see
   * removesMaterial.
   */
  cutSpans(spans, {
    requireContact = true, trim = false, sure = false, entry = false,
  } = {}) {
    const pool = spans.filter((s) => s.length >= 2)
      .flatMap((span) => (trim ? this.trimToMaterial(this.startClear(span)) : [span]))
      .map((span) => ({ span, ring: 0, opener: !requireContact, whole: true, sure, entry }));
    for (;;) {
      const pick = this.chooseSpan(pool);
      if (pick.index < 0) break;
      this.takeSpan(pool, pick);
    }
  }

  /**
   * Which span to cut next, and the answer to "why does it wander".
   *
   * A span is reversed to shorten a hop only when the operation says either
   * direction will do: its direction is otherwise what makes the cut climb
   * rather than conventional, and that is worth more than the hop. So the
   * freedom is usually just the order, and it is spent in this priority:
   *
   *   1. a span the tool can reach without leaving the cut,
   *   2. the ring nearest the outside, so the peel stays a peel,
   *   3. the shortest hop.
   *
   * Putting the link first is what keeps the tool in one place. Cutting strictly
   * ring by ring means a front the part has broken into five pieces is five
   * separate visits, and the next ring is five more — the tool crosses the
   * billet and comes back for every one of them. Preferring what is reachable
   * finishes a corner through as many rings as it can before moving on, and
   * `touchesCleared` is what makes that safe: a span whose neighbour is still
   * standing is not offered whatever order we are in.
   *
   * `opener` marks the first ring of a seeded peel, which is an entry and so
   * exempt from needing cleared space beside it. Everything else must meet
   * something already cut, which is what stops an offset of the stock boundary
   * from reappearing inside a pocket and slotting into its wall at full width.
   *
   * @returns { index, reverse } — an index into `pool`, or -1 when nothing
   *   there may be cut
   */
  chooseSpan(pool) {
    // anything with no material left under it is finished business
    for (let i = pool.length - 1; i >= 0; i--) {
      if (!pool[i].sure && !this.removesMaterial(pool[i].span, pool[i].whole)) pool.splice(i, 1);
    }
    const bothWays = this.direction === 'both';
    const offers = [];
    for (let i = 0; i < pool.length; i++) {
      const { span, ring, opener } = pool[i];
      if (!opener && (!pool[i].wave || this.refused) && !pool[i].sure && !this.touchesCleared(span)) continue;
      const ends = bothWays ? [[span[0], false], [span[span.length - 1], true]]
        : [[span[0], false]];
      for (const [entry, reverse] of ends) {
        const hop = this.cursor
          ? Math.hypot(entry[0] - this.cursor[0], entry[1] - this.cursor[1])
          : 0;
        const linked = this.cursor
          ? this.canStayDown(this.cursor, entry) || this.floorWay(entry) !== null : true;
        offers.push({ index: i, reverse, key: [linked ? 0 : 1, ring, hop] });
      }
    }
    offers.sort((a, b) => (lexLess(a.key, b.key) ? -1 : lexLess(b.key, a.key) ? 1 : 0));
    // The first of them whose neighbour is out of the way. A ring is one bite of
    // stock only once the ring outside it has been cut; chosen for being near
    // before that, it is two, for its whole length. Where every one of them
    // reads heavy the outermost goes first, which is the one with nothing left
    // to wait for.
    // A pass that is nowhere yet starts from the outside whatever it reads.
    if (!this.cursor && offers.length > 0) return offers[0];
    for (const offer of offers) {
      if (pool[offer.index].opener || !this.doubled(pool[offer.index].span)) return offer;
    }
    let first = null;
    for (const offer of offers) {
      if (!first || pool[offer.index].ring < pool[first.index].ring) first = offer;
    }
    return first ?? { index: -1, reverse: false };
  }

  /**
   * Would this span take two bites at once, along more of it than a corner?
   *
   * Read over three probes together. One of them is a cell out either way, which
   * at a narrow bite is most of the difference between one ring and two.
   */
  doubled(span) {
    const pts = samplePath(span, this.probeStep);
    const width = pts.map(([x, y], i) => {
      const [ax, ay] = pts[Math.max(0, i - 1)];
      const [bx, by] = pts[Math.min(pts.length - 1, i + 1)];
      return this.map.widthAt(x, y, bx - ax, by - ay);
    });
    const together = Math.min(3, width.length);
    let sum = 0;
    for (let i = 0; i < width.length; i++) {
      sum += width[i] - (i >= together ? width[i - together] : 0);
      if (i >= together - 1 && sum > this.twoBites * together) return true;
    }
    return false;
  }

  /**
   * The way back over the floor to where a span begins, or null where there is
   * none worth taking: up by a hair, across at rapid, down again.
   *
   * A pass that only climbs ends at one wall and starts the next ring from the
   * other, so half of what the tool travels at depth is the way back, over
   * ground it has just emptied. Fed, that was a sixth of the time of a roughing
   * pass on the sloped part. Lifted out of a slab two diameters deep it is two
   * long climbs, and there were two hundred of them on the clamp.
   *
   * It is asked more of than a link is: the whole disc over cleared ground all
   * the way — a link may meet the bite it is on its way to — and the centre a
   * cell inside the region, because a rapid is no place to find out that a
   * straight line cut a corner.
   *
   * Where the part stands in the straight way, the way the tool came is still
   * open: back along its own trail, cutting across wherever that is clear.
   *
   * @returns [[x, y], …], the points to go through: the first is stepped to at
   *   feed, and the last is beside the start of the span
   */
  floorWay(to) {
    if (!this.cursor || this.pz > this.z + 1e-9) return null;
    const [cx, cy] = this.cursor;
    const direct = Math.hypot(to[0] - cx, to[1] - cy);
    if (direct < this.hopWorth) return null;
    // Not from where the last pass ended nor to where the next is touched: the
    // stock of the ring in hand stands against the cutter all the way back, and a
    // rapid that brushes it is a rapid in metal. The way is a ring further out,
    // which it steps to at feed.
    const off = this.stoodAt(cx, cy, 2.5 * this.map.radius, this.berth)
      .find((at) => this.canStayDown(this.cursor, at));
    if (!off) return null;
    const ends = this.stoodAt(to[0], to[1], 2.5 * this.map.radius, this.berth)
      .filter((at) => this.canStayDown(at, to));
    for (const at of ends) if (this.clearWay(off, at)) return [off, at];
    if (ends.length === 0) return null;
    // Longer than this and lifting is quicker: two climbs, and a straight line.
    const home = this.stockPlane ?? this.clearance;
    const lift = 2 * rapidTime(home - this.z, RAPID_Z) + rapidTime(direct, RAPID_XY);
    const room = (lift - 2 * rapidTime(this.hopHeight, RAPID_Z)) * RAPID_XY.speed;
    if (!(room > direct)) return null;
    const round = this.wayRound(off, ends[0], room);
    if (!round) return null;
    // every corner on the way costs something of the speed it is taken at
    let [ax, ay] = off;
    let time = 2 * rapidTime(this.hopHeight, RAPID_Z);
    for (const [x, y] of round) {
      time += CORNER_SECONDS + Math.hypot(x - ax, y - ay) / RAPID_XY.speed;
      [ax, ay] = [x, y];
    }
    return time < lift ? [off, ...round] : null;
  }

  /**
   * A way over the cleared floor round whatever stands between two places, no
   * longer than `limit`: the shortest over a coarse grid, straightened.
   */
  wayRound(from, to, limit) {
    const step = Math.max(2 * this.map.grid.cellSize, this.map.radius / 3);
    const reach = Math.ceil((limit / step + 1) / 2) + 1;
    const mid = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
    const side = 2 * reach + 1;
    if (side * side > 40000) return null;
    // the grid is laid through `from`, and the far end is reached from the first
    // node there is a clear line from
    const oi = Math.round((from[0] - mid[0]) / step) + reach;
    const oj = Math.round((from[1] - mid[1]) / step) + reach;
    const at = (k) => [from[0] + ((k % side) - oi) * step, from[1] + (Math.floor(k / side) - oj) * step];
    const open = new Int8Array(side * side);      // 1 clear, −1 not, 0 not asked
    const clear = (k) => {
      if (open[k] === 0) {
        const [x, y] = at(k);
        open[k] = this.map.allowedAt(x, y) && this.map.clearAt(x, y, this.berth) ? 1 : -1;
      }
      return open[k] === 1;
    };
    const cost = new Float64Array(side * side).fill(Infinity);
    const came = new Int32Array(side * side).fill(-1);
    const start = oj * side + oi;
    const heap = new Heap();
    const left = (k) => { const [x, y] = at(k); return Math.hypot(x - to[0], y - to[1]); };
    cost[start] = 0;
    heap.push(start, left(start));
    let end = -1;
    while (heap.size > 0) {
      const k = heap.pop();
      if (open[k] === 2) continue;
      if (k !== start) open[k] = 2;
      if (left(k) < 1.5 * step && this.clearWay(at(k), to)) { end = k; break; }
      const i = k % side;
      const j = Math.floor(k / side);
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if ((di === 0 && dj === 0) || i + di < 0 || j + dj < 0 || i + di >= side || j + dj >= side) continue;
          const q = (j + dj) * side + i + di;
          const c = cost[k] + step * (di !== 0 && dj !== 0 ? Math.SQRT2 : 1);
          if (c >= cost[q] || open[q] === 2 || !clear(q)) continue;
          const whole = c + left(q);
          if (whole > limit) continue;
          cost[q] = c;
          came[q] = k;
          heap.push(q, whole);
        }
      }
    }
    if (end < 0) return null;
    const points = [to];
    for (let k = end; k >= 0; k = came[k]) points.push(at(k));
    points.reverse();
    points[0] = from;
    const way = [];
    for (let i = 0; i < points.length - 1;) {
      // The farthest there is a clear line to. Which points can be seen is not
      // in order — round a bump and past it — so they are asked from the far
      // end, a tenth of the way at a time and then one at a time.
      let far = points.length - 1;
      const stride = Math.max(1, Math.floor((far - i) / 10));
      while (far > i + 1 && !this.clearWay(points[i], points[far])) far = Math.max(i + 1, far - stride);
      if (far === i + 1 && !this.clearWay(points[i], points[far])) return null;
      while (stride > 1 && far + 1 < points.length && this.clearWay(points[i], points[far + 1])) far++;
      way.push(points[far]);
      i = far;
    }
    return way;
  }

  clearWay(from, to) {
    const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const steps = Math.max(2, Math.ceil(dist / this.map.grid.cellSize));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = from[0] + (to[0] - from[0]) * t;
      const y = from[1] + (to[1] - from[1]) * t;
      if (!this.map.allowedAt(x, y)) return false;
      if (!this.map.clearAt(x, y, this.berth)) return false;
    }
    return this.lineAllowed(from, to);
  }

  /**
   * Which parts of a span have cleared space beside them, and which stand
   * against untouched material.
   *
   * `touchesCleared` asks whether *any* of it does, and a span that answers yes
   * is then cut from end to end. On a level where the peel reaches a ring from
   * one side only, that is a ring whose near edge takes the bite it was asked
   * for and whose far edge is driven into standing billet at full width, for the
   * whole depth of the level — measured on the sloped test part, a 6mm cut
   * 10.7mm deep from a cutter asked for 0.9mm. That is "it plunged straight into
   * a wall", and the strategy's own summary reported it: *peak bite 1.00xD,
   * heavier than the 0.15xD asked for*.
   *
   * So a span is cut where it may be, and the rest is handed back to be offered
   * again once the ring outside it has been taken. What no ring ever reaches is
   * left standing, which is not a loss: `findSeed` picks it up after the peel
   * and opens it from the inside with a bored entry, which is exactly what
   * adaptive does with walled-off material and what should have happened here.
   *
   * @returns { run, rest } — the longest part that may be cut now, and the
   *   pieces that may not
   */
  splitAtWall(span, nested = false) {
    // A cell, not `probeStep`. This is the one question asked *along* a span
    // rather than about it as a whole, and an island is a couple of cells wide:
    // probed every bite instead, the samples straddle it and the run that comes
    // back is too short to be anything.
    const pts = densify(span, this.map.grid.cellSize);
    // read along the direction the cut will travel — see ClearingMap.widthAt
    const width = pts.map(([x, y], i) => {
      const [nx, ny] = pts[Math.min(i + 1, pts.length - 1)];
      const [px, py] = pts[Math.max(i - 1, 0)];
      return this.map.widthAt(x, y, nx - px, ny - py);
    });
    // A wall is a stretch at least as long as the cutter is wide.
    //
    // The raster reading crosses the limit and comes back from one cell to the
    // next, all along a ring running beside its neighbour, and splitting on
    // that shatters the ring into hundreds of pieces a bite long. Measured:
    // the tool nibbling alternately at two rings 0.9mm apart, every piece a
    // full-width cut because both its sides were still standing — worse than
    // the fault being fixed, and it passed every test in the suite except the
    // one that reads the bite back off the program.
    //
    // That length is what let an island through, so there is a second reading
    // beside it: buried past three quarters of the diameter counts at half the
    // length. See `buriedLimit`.
    const walls = [
      ...(nested ? [] : runsOf(width.map((w) => w > this.wallWidth), true))
        .filter(([a, b]) => pathLength(pts.slice(a, b)) >= 2 * this.map.radius),
      ...runsOf(width.map((w) => w > this.buriedWidth), true)
        .filter(([a, b]) => pathLength(pts.slice(a, b)) >= (nested ? this.map.radius : this.minBuried)),
    ];
    if (walls.length === 0) return { run: span, rest: [] };
    this.refused = true;

    const blocked = new Uint8Array(pts.length);
    for (const [a, b] of walls) for (let i = a; i < b; i++) blocked[i] = 1;
    const pieces = runsOf(blocked, 0)
      .map(([a, b]) => pts.slice(a, b))
      .filter((p) => p.length >= 2);
    let run = null;
    for (const p of pieces) if (!run || pathLength(p) > pathLength(run)) run = p;
    if (!run) return { run: null, rest: [] };
    // The other free pieces go back to be cut on a later turn. The walls do
    // not, and that is the whole point: offering a wall again gets it chosen
    // again, split again, and shaved by one bite from its end — the tool
    // nibbling alternately at two rings 0.9mm apart, every nibble a full-width
    // cut because both its sides are still standing. Left alone, the material
    // is still there when the peel finishes, `findSeed` picks it up, and a
    // seeded peel opens it from the inside with a bored entry and spirals
    // outward — which is what adaptive already does with anything the peel
    // cannot reach, and what should have happened to this from the start.
    return { run, rest: pieces.filter((p) => p !== run) };
  }

  /** Take one span out of the pool and cut it, either way round. */
  takeSpan(pool, pick) {
    const [item] = pool.splice(pick.index, 1);
    const span = pick.reverse ? [...item.span].reverse() : item.span;
    // An opener is the entry that starts a seeded peel; it is allowed to meet
    // material on every side, which is what boring a hole is.
    if (!item.opener) {
      const { run, rest } = this.splitAtWall(span, item.wave && !this.refused);
      // Nothing here may be cut after all — leave it standing rather than
      // pushing a piece back that would be offered again on the same terms.
      if (!run) return;
      for (const piece of rest) {
        if (pathLength(piece) > this.map.grid.cellSize) {
          pool.push({ ...item, span: piece, opener: false, leftover: true });
        }
      }
      // Re-entering each ring at the vertex nearest the tool was tried here and
      // reverted — see the note below, which applies to this path too.
      for (const part of item.entry || !item.seeded ? [run] : this.trimToMaterial(run)) {
        this.cutSpan(part, item.entry);
      }
      return;
    }
    // Re-entering each ring at the vertex nearest the tool was tried here and
    // reverted. It is free geometrically — a ring is a cycle — but it changes
    // which span the scheduler picks next, and the replayed peak bite on a
    // 0.10xD pass went to 0.137xD because a ring came up while the one outside
    // it was still standing. It also bought nothing worth having: the traverses
    // it was aimed at are arcs clipped out of the rings, not closed rings, and
    // the crossing planes in cutSpan took 3408mm of clearance travel down to
    // 117mm on the same job by themselves.
    this.cutSpan(span, item.entry);
  }

  /**
   * The stretches of a span that have material under them, and nothing of the
   * rest.
   *
   * `removesMaterial` decides whether a span is worth cutting at all, and a span
   * with *one* probe over stock is then cut from end to end. That is right for a
   * ring running beside its neighbour — all of it is cutting — and wrong for the
   * ring of a seeded peel, which is a circle about a point and is clipped to the
   * whole piece the seed is in: it arrives over ground the outer peel cleared,
   * with a short arc of stock somewhere along it, and the tool drove the whole
   * circle for that arc. Measured on the sloped part, 2915mm of a level's seeded
   * rings against 98mm that cut anything: a quarter of the program's cutting
   * distance, at the cutting feed, in air.
   *
   * So only the stretches that meet stock are cut, each a little longer than the
   * stock (a probe is one cell, and the raster's mask is a cell generous besides),
   * and gaps shorter than a cutter's width are cut through because crossing them
   * costs less than leaving and coming back. The pieces keep the span's order and
   * direction, so a climb cut stays one. Whatever they leave out had no stock
   * under the cutter by the same reading that kept the rest.
   *
   * @returns an array of spans — the span itself when all of it is stock
   */
  trimToMaterial(span) {
    const length = pathLength(span);
    const step = this.probeStep;
    if (!(length > 4 * step)) return [span];
    const n = Math.ceil(length / step);
    const along = [0];
    for (let i = 1; i < span.length; i++) {
      along.push(along[i - 1] + Math.hypot(span[i][0] - span[i - 1][0], span[i][1] - span[i - 1][1]));
    }
    // the point at distance s along the span
    const at = (s) => {
      // the first vertex at or beyond s, by bisection
      let lo = 1;
      let hi = span.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (along[mid] < s) lo = mid + 1; else hi = mid;
      }
      const seg = lo;
      const span0 = along[seg] - along[seg - 1];
      const t = span0 > 1e-12 ? Math.min(1, Math.max(0, (s - along[seg - 1]) / span0)) : 0;
      return [span[seg - 1][0] + (span[seg][0] - span[seg - 1][0]) * t,
        span[seg - 1][1] + (span[seg][1] - span[seg - 1][1]) * t];
    };
    const flags = new Uint8Array(n + 1);
    let stock = 0;
    for (let k = 0; k <= n; k++) {
      const [x, y] = at((k / n) * length);
      if (this.map.works(x, y)) { flags[k] = 1; stock++; }
    }
    if (stock === n + 1) return [span];
    if (stock === 0) return [];
    const spacing = length / n;
    // Past the end of the stock by a probe, and by how far round the cutter's
    // nose falls away over one cell: a pass that stops where the raster says the
    // stock does leaves a wedge behind the curve of its own end, which in a strip
    // thinner than a cell is stock no reading will ever show again.
    const margin = Math.ceil(1 + Math.sqrt(2 * this.map.radius * this.map.grid.cellSize) / spacing);
    const joinGap = Math.max(1, Math.floor(2 * this.map.radius / spacing));
    // the runs of stock, widened by the margin, and merged across short gaps
    const runs = [];
    for (let k = 0; k <= n; k++) {
      if (!flags[k]) continue;
      const a = Math.max(0, k - margin);
      let b = k;
      while (b + 1 <= n && flags[b + 1]) b++;
      const last = runs[runs.length - 1];
      const end = Math.min(n, b + margin);
      if (last && a - last[1] <= joinGap) last[1] = end;
      else runs.push([a, end]);
      k = b;
    }
    if (runs.length === 1 && runs[0][0] === 0 && runs[0][1] === n) return [span];
    return runs.map(([a, b]) => {
      const s0 = (a / n) * length;
      const s1 = (b / n) * length;
      const piece = [at(s0)];
      for (let i = 1; i < span.length - 1; i++) {
        if (along[i] > s0 + 1e-9 && along[i] < s1 - 1e-9) piece.push(span[i]);
      }
      piece.push(at(s1));
      return piece;
    }).filter((piece) => piece.length >= 2 && pathLength(piece) > 1e-6);
  }

  /**
   * A closed span begun somewhere it has nothing to cut, if there is such a
   * place: cut into its stretches of stock from anywhere else, the stretch the
   * seam falls in comes out as two, and the second of them is an entry.
   */
  startClear(span) {
    if (!isClosed(span) || span.length < 5) return span;
    const n = span.length - 1;
    for (let i = 0; i < n; i++) {
      if (this.map.works(span[i][0], span[i][1])) continue;
      return i === 0 ? span : [...span.slice(i, n), ...span.slice(0, i + 1)];
    }
    return span;
  }

  /**
   * Would this span remove anything, or is it tracing air the peel already
   * passed? Sampled rather than walked: these run once per candidate per pick,
   * and the question is about whether a whole pass is worth making.
   *
   * Except where the pass is the last thing to come this way. The wall pass is
   * one span per boundary of the level, hundreds of millimetres of it, and
   * twelve probes along 450mm are 37mm apart: what the peel left standing
   * beside the wall in a patch shorter than that was never seen, the whole
   * wall pass was dropped as removing nothing, and the patch stood until a
   * level low enough took it in one cut — 22.7mm deep past the end of the
   * flutes, on the sloped part between vise jaws. So `whole` walks all of it.
   */
  removesMaterial(span, whole = false) {
    for (const [x, y] of samplePath(span, this.probeStep, whole ? Infinity : PROBES)) {
      if (this.map.works(x, y)) return true;
    }
    return false;
  }

  /**
   * Does the span meet cleared space anywhere, or is it all fresh material?
   *
   * The limit has one cell of the raster added to it, and that cell is the
   * difference between a peel that keeps going and one that stops.
   *
   * A ring one bite outside the last one is, by construction, standing in
   * exactly one bite of material: the tool covers the band the previous ring
   * did not reach, and that band is a bite wide because that is what the ring
   * spacing *is*. So this test asks whether a number is at most the value it
   * was designed to equal — and the number is a raster reading whose material
   * mask is deliberately dilated by a cell so a sliver of stock is never
   * mistaken for air (see geom/coverage.js). The bias only goes one way. Every
   * ring therefore reads a hair over, every span is refused, the peel stops
   * after two rings, and the level is opened again three millimetres from the
   * hole it just opened — which is "it drills six holes instead of milling out
   * from one" seen from the outside.
   *
   * A cell is the exact size of that bias, and it is not slack for its own
   * sake: half a bite was tried instead and the replayed peak went from 0.11xD
   * to 0.21xD on a pass asked for 0.1. adaptive.test.js measures the emitted
   * program rather than this bookkeeping, which is why that attempt did not
   * survive and this one has to be no bigger than the error it corrects.
   */
  touchesCleared(span) {
    for (const [x, y] of samplePath(span, this.probeStep)) {
      if (this.map.engagementAt(x, y) <= this.contactLimit) return true;
    }
    return false;
  }

  /**
   * Somewhere near the start of this span where the tool can go straight down
   * to the level without cutting anything.
   *
   * Every span the peel offers has cleared space beside it — that is what
   * `touchesCleared` is — and cleared space at this level is *empty down to the
   * level*, so the tool can be lowered into it at rapid and walk in at depth.
   * The alternative is what adaptive did with every entry: ramp along the span
   * itself, which at the strategy's own defaults is a 2° descent through a two
   * diameter stepdown, i.e. three hundred millimetres of path at plunge feed
   * before the cut proper begins. Measured on the sloped test part, entry moves
   * were 84% of everything the program did at a feed rate.
   *
   * Ground the cutter has itself stood on at this level is the only ground that
   * is *known* to be empty. Everything else is the raster's reading of it, and a
   * raster of cells a millimetre across cannot see a strip of billet narrower
   * than a cell — which is how a rapid down through "open" ground came to be
   * 1.5mm deep in the stock a tight margin leaves beside a vise jaw. So a spot
   * the tool has been at is looked for first, and a descent there is `certain`
   * and goes down at rapid; one only the raster vouches for is fed down, as
   * every descent was.
   *
   * @returns { at: [x, y], certain } or null when nothing beside the span is
   *   open yet — the first entry of a level, or a region being opened from the
   *   inside
   */
  openDescent(span) {
    const [sx, sy] = span[0];
    const r = this.map.radius;
    for (const at of this.stoodAt(sx, sy, 2.5 * r)) {
      if (this.canStayDown(at, span[0])) return { at, certain: true };
    }
    const outside = this.besideBillet(span[0]);
    if (outside) return { at: outside, certain: false };
    // A corner the last fronts met in is a span a millimetre long with stock on
    // three sides, which no link is let near. Coming down on it is a plunge into
    // solid the depth of the slab; stepping into it from ground the cutter has
    // stood on is a few tenths of a second buried, as every step from one ring
    // to the next is.
    for (const at of this.stoodAt(sx, sy, Math.max(2 * this.bite, r))) {
      if (this.withinRegion(at, span[0])) return { at, certain: true };
    }
    // the direction the span runs, so the search starts to either side of it
    const [nx, ny] = span.length > 1
      ? [span[1][0] - sx, span[1][1] - sy] : [1, 0];
    const len = Math.hypot(nx, ny) || 1;
    const along = [nx / len, ny / len];
    for (const reach of [r + this.bite, 1.5 * r, 2.5 * r]) {
      for (let k = 0; k < 12; k++) {
        // alternate sides, widening away from the span's own direction
        const turn = (k % 2 === 0 ? 1 : -1) * (Math.PI / 2 + Math.floor(k / 2) * 0.3);
        const dx = along[0] * Math.cos(turn) - along[1] * Math.sin(turn);
        const dy = along[0] * Math.sin(turn) + along[1] * Math.cos(turn);
        const x = sx + dx * reach;
        const y = sy + dy * reach;
        if (!this.map.insideAt(x, y)) continue;
        // nothing under the cutter here, so going down is going down through air
        if (this.map.engagementAt(x, y) > 0) continue;
        if (!this.canStayDown([x, y], span[0])) continue;
        return { at: [x, y], certain: false };
      }
    }
    return null;
  }

  /**
   * A place just off the billet to come down at, for a span that begins near its
   * edge: the first front of a level always does. There is nothing there to ramp
   * into, and the way in is a step sideways of one bite.
   *
   * On the outline the centre stays in when the cutter touches the billet, and
   * the least bit outside that, because a saw does not cut to the drawing. With
   * a clamp or a face to keep off it stays on the outline itself, which is where
   * the keep-outs are known to have been taken out of.
   */
  besideBillet([x, y]) {
    let best = null;
    for (const loop of this.beside) {
      const n = loop.length / 2;
      for (let i = 0, k = n - 1; i < n; k = i++) {
        const ax = loop[k * 2];
        const ay = loop[k * 2 + 1];
        const dx = loop[i * 2] - ax;
        const dy = loop[i * 2 + 1] - ay;
        const lenSq = dx * dx + dy * dy;
        let u = lenSq > 0 ? ((x - ax) * dx + (y - ay) * dy) / lenSq : 0;
        u = u < 0 ? 0 : u > 1 ? 1 : u;
        const px = ax + dx * u;
        const py = ay + dy * u;
        const d = Math.hypot(px - x, py - y);
        if (!best || d < best.d) best = { d, px, py };
      }
    }
    // no farther than the first front lies, or a cutter's radius where that is
    // more: a short step sideways through solid is still kinder than a plunge
    if (!best || best.d > Math.max(1.5 * this.bite, this.map.radius)) return null;
    if (best.d > 1e-6
      && !this.lineAllowed([best.px, best.py], [x, y])) return null;
    const off = best.d > 1e-6 && !this.firm ? BESIDE / best.d : 0;
    return [best.px + (best.px - x) * off, best.py + (best.py - y) * off];
  }

  /**
   * The few places nearest (x, y), within `within`, where the cutter has stood
   * at this level's depth — nearest first, as [x, y].
   *
   * Along a move the cutter was there for the whole of it, so the nearest point
   * of the *segment* counts and not only its ends: the disc about any of them
   * lies inside what the move swept, and that was cut down to the level.
   *
   * @param berth only places with nothing standing within this of the cutter
   */
  stoodAt(x, y, within, berth = null) {
    const t = this.trail;
    const limit = within * within;
    const best = [];
    for (let n = 0; n < t.length; n += 4) {
      const ax = t[n];
      const ay = t[n + 1];
      const dx = t[n + 2] - ax;
      const dy = t[n + 3] - ay;
      const lenSq = dx * dx + dy * dy;
      let u = lenSq > 0 ? ((x - ax) * dx + (y - ay) * dy) / lenSq : 0;
      u = u < 0 ? 0 : u > 1 ? 1 : u;
      const px = ax + dx * u;
      const py = ay + dy * u;
      const d = (px - x) * (px - x) + (py - y) * (py - y);
      if (d > limit || (best.length >= STOOD_TRIES && d >= best[best.length - 1][0])) continue;
      if (berth !== null && !(this.map.allowedAt(px, py) && this.map.clearAt(px, py, berth))) continue;
      best.push([d, px, py]);
      best.sort((p, q) => p[0] - q[0]);
      if (best.length > STOOD_TRIES) best.pop();
    }
    return best.map(([, px, py]) => [px, py]);
  }

  /**
   * From where the tool stands on the floor onto a span and along it, at no more
   * than the load the pass was set to.
   *
   * The peel spaces its rings to one bite, and holds it along most of them. Not
   * everywhere: the step onto a ring is a slot as long as the bite, a ring that
   * ends at a wall drives into the wedge behind it, and one that turns tightly
   * takes more than its spacing. Each is a millimetre or three, and in a slab two
   * diameters deep that is enough to break the tool: full width and 12mm deep,
   * from a ⌀6 set to 0.9 by 12.
   *
   * There is no going round such a place, but there is a way down it. Behind it
   * the floor is open, so the tool rises there, takes the stretch in a few level
   * passes, and is down on the floor again at the end of the last. What is over
   * the load by less than that is fed slower by as much as it is over.
   */
  follow(span, feed) {
    const onto = pathLength([[this.px, this.py], span[0]]) > 1e-9;
    const path = onto ? [[this.px, this.py], ...span] : span;
    const feedAt = (move) => (onto && move === 0 ? FEED.LEAD : feed);
    const heavy = this.loadAlong(path, onto);
    if (!heavy) {
      for (let i = 1; i < path.length; i++) this.emit(path[i][0], path[i][1], this.z, feedAt(i - 1));
      return;
    }
    const { pts, move, over, stretches } = heavy;
    const depth = this.zEntry - this.z;
    // pieces a to b, those of one move and one feed written as one
    const run = (a, b, z, laps) => {
      for (let i = a; i < b; i++) {
        const slow = slowdown(over[i] / laps);
        while (i + 1 < b && move[i + 1] === move[i] && slowdown(over[i + 1] / laps) === slow) i++;
        this.emit(pts[i + 1][0], pts[i + 1][1], z, feedAt(move[i]), slow);
      }
    };
    let at = 0;
    for (const { a, b, laps } of stretches) {
      run(at, a, this.z, 1);
      for (let lap = laps - 1; lap >= 0; lap--) {
        const z = this.z + (lap * depth) / laps;
        // over ground it has just come from, empty to the floor
        this.rapidTo(pts[a][0], pts[a][1], z);
        run(a, b, z, laps);
        if (lap > 0) for (let i = b - 1; i >= a; i--) this.emit(pts[i][0], pts[i][1], z, FEED.LEAD);
      }
      at = b;
    }
    run(at, pts.length - 1, this.z, 1);
  }

  /**
   * How many times the load of the pass each piece of a path takes, and which
   * stretches of it are too much to take in one go.
   *
   * @returns { pts, move, over, stretches } — the path in short pieces, the move
   *   of the path each is part of, its share of the load, and { a, b, laps } from
   *   one point to another; or null where nothing on the path is over
   */
  loadAlong(path, onto) {
    const depth = this.zEntry - this.z;
    const wide = 2 * this.map.radius;
    // Not where the whole cutter buried is no deeper than half its width: that is
    // how a Z-level pass cuts all day.
    if (!(depth > this.map.radius) || !(depth * wide > LOAD_SLACK * this.load)) return null;
    const pts = [path[0]];
    const move = [];
    for (let i = 1; i < path.length; i++) {
      const [ax, ay] = path[i - 1];
      const [bx, by] = path[i];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / LOAD_PIECE));
      for (let s = 1; s <= n; s++) {
        pts.push(s === n ? path[i] : [ax + ((bx - ax) * s) / n, ay + ((by - ay) * s) / n]);
        move.push(i - 1);
      }
    }
    const area = this.map.trial(pts, this.stockHere);
    const n = area.length;
    // distance and area up to each point, for reading over a window: a piece is a
    // handful of cells, and one of them either way is a fifth of a narrow bite
    const far = new Float64Array(n + 1);
    const cut = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      far[i + 1] = far[i] + Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
      cut[i + 1] = cut[i] + area[i];
    }
    const over = new Float64Array(n);
    let any = false;
    for (let i = 0, lo = 0, hi = 0; i < n; i++) {
      const mid = (far[i] + far[i + 1]) / 2;
      while (hi < n && far[hi] < mid + LOAD_WINDOW / 2) hi++;
      while (lo < i && far[lo + 1] <= mid - LOAD_WINDOW / 2) lo++;
      const width = Math.min(wide, (cut[hi] - cut[lo]) / Math.max(1e-6, far[hi] - far[lo]));
      over[i] = (width * depth) / this.load;
      if (over[i] > LOAD_SLACK) any = true; else over[i] = 1;
    }
    if (!any) return null;
    // A slot deeper than half the cutter is wide, wherever it is; and in ordinary
    // cutting anything well over the load.
    const slot = (SLOT * wide * depth) / this.load;
    const tooMuch = (i) => over[i] > (onto && move[i] === 0 ? slot : Math.min(slot, LAYERED));
    const stretches = [];
    for (let i = 0; i < n; i++) {
      if (!tooMuch(i)) continue;
      let end = i;
      let peak = over[i];
      for (let k = i + 1; k < n && far[k] - far[end + 1] < LOAD_WINDOW; k++) {
        if (tooMuch(k)) { end = k; peak = Math.max(peak, over[k]); }
      }
      const laps = Math.max(2, Math.ceil(peak / LAYERED),
        peak > slot ? Math.ceil(depth / this.map.radius - 1e-9) : 0);
      stretches.push({ a: i, b: end + 1, laps });
      i = end;
    }
    return { pts, move, over, stretches };
  }

  cutSpan(span, entry = false) {
    const [sx, sy] = span[0];
    const feed = entry ? FEED.LEAD : FEED.CUT;
    const way = this.floorWay(span[0]);
    if (way) {
      this.report.links++;
      const [ox, oy] = way.shift();
      this.emit(ox, oy, this.z, FEED.LEAD);
      const up = this.z + this.hopHeight;
      this.rapidTo(this.px, this.py, up);
      for (const [x, y] of way) this.rapidTo(x, y, up);
      this.emit(this.px, this.py, this.z, FEED.PLUNGE);
      this.follow(span, feed);
      this.cursor = span[span.length - 1];
      return;
    }
    if (this.cursor && this.canStayDown(this.cursor, span[0])) {
      this.report.links++;
      // up from the level under this one, through what it has just emptied
      if (this.pz < this.z - 1e-9) this.rapidTo(this.px, this.py, this.z);
      this.follow(span, feed);
      this.cursor = span[span.length - 1];
      return;
    }
    // Between staying down and going home there is a third move, and it is the
    // one nearly every relink wants: lift to the feed plane, cross, and come
    // back down. Measured on a 20mm pocket, the retracts that were left after
    // canStayDown had done its work climbed 21mm to clearance and back to move
    // the tool **2.3mm** across — forty-two millimetres of vertical travel to
    // cover two horizontal ones, and one of those per relink.
    //
    // What makes it safe is what already makes the *descent* to the feed plane
    // safe: inside this level's allowed region nothing stands higher than the
    // level above left it, which is what `feedPlane` is a gap above. The line
    // has to stay inside that region for the whole way — outside it is the part
    // and the tool has no business crossing that below clearance.
    const hop = this.feedPlane;
    // The link that has to leave the region — around a boss, from the outside
    // of a block to a pocket in the middle of it — can still cross below
    // clearance, just not as low. Above the *stock* nothing of the job can be
    // in the way, because the part is inside the stock by definition. What can
    // be is a clamp, which stands proud of the stock and is a keep-out for the
    // whole column above its footprint (see engine/fixtures.js), and adaptive
    // is not given enough to route around one — so with fixtures in the setup
    // this falls back to clearance, which is what clearance is for.
    // Go down where the level is already open, if anywhere near here is, and
    // walk in at depth. See openDescent.
    const open = entry ? null : this.openDescent(span);
    const [dx, dy] = open ? open.at : [sx, sy];
    // the feed plane over this spot, raised over anything left standing — see topAt
    const drop = this.dropHeight(dx, dy);
    const cross = this.cursor && hop != null && this.canHop(this.cursor, [dx, dy])
      ? hop
      : this.stockPlane;
    if (this.cursor && cross != null) {
      this.report.hops++;
      this.rapidTo(this.px, this.py, cross);
      this.rapidTo(dx, dy, cross);
      if (drop != null && drop < cross - 1e-9) this.rapidTo(dx, dy, drop);
    } else {
      // Including the first entry of a level, which has no cursor: "the tool is
      // somewhere else on this job" is the same claim whether the somewhere
      // else was a span or the level above, and the crossing plane answers it.
      const home = this.stockPlane ?? this.clearance;
      if (this.cursor) this.rapidTo(this.px, this.py, home);
      this.rapidTo(dx, dy, home);
      // drop to the feed plane at rapid; with hundreds of entries per level, the
      // air above the material is where a clearing program spends its time
      if (drop != null && drop > this.zEntry + 1e-9) this.rapidTo(dx, dy, drop);
    }
    this.report.entries++;
    if (open) {
      // straight down through the space the peel has already emptied, then in.
      // Where the cutter has stood it is empty to the level — see openDescent — so
      // all of it but the last hair is rapid: the plunge feed is for metal, and
      // this was coming down a whole stepdown of nothing at it. On the NEMA 23
      // mount that is 25mm at 350mm/min, four seconds an entry, for every one of
      // them. Where only the raster says so, it is fed down as it always was.
      this.report.opened++;
      const hair = this.z + OPEN_HAIR;
      if (open.certain && (drop == null || drop > hair + 1e-9)) this.rapidTo(dx, dy, hair);
      this.px = dx; this.py = dy;
      this.emit(dx, dy, this.z, FEED.PLUNGE);
      this.follow(span, feed);
      this.cursor = span[span.length - 1];
      return;
    }
    // A ramp starts from the top of what it enters, which is the level above
    // unless that left something standing here — see topAt.
    const zTop = Math.max(this.zEntry, this.topAt(sx, sy));
    // An entry's passes are leads, not cuts: they open the hole the rest of the
    // peel starts from. But only its *passes*. Every move of an entry used to be
    // written as a lead, the way down included, and a lead runs at the cutting
    // feed — so the one move that most needs the plunge feed, the descent into
    // solid, was posted at five times it.
    const sink = entry
      ? (x, y, z, feed = FEED.CUT) => this.emit(x, y, z, feed === FEED.CUT ? FEED.LEAD : feed)
      : this.emit;
    if (this.rampAngle > 0 && zTop > this.z + 1e-9 && isClosed(span)) {
      const lap = pathLength(span);
      // With stock on both sides a turn cuts as deep as it comes down, and round a long
      // way that is a slot deeper than is asked of the cutter anywhere else.
      const deepest = Math.min(this.map.radius, (WALL_LOAD * this.load) / (2 * this.map.radius));
      const angle = entry
        ? Math.min(this.rampAngle, (Math.atan(deepest / lap) * 180) / Math.PI) : this.rampAngle;
      const down = rampSlopeFor(zTop - this.z, lap, angle, HELIX_LAPS);
      if (!down.steepened || down.slope <= Math.tan((RAMP_WARN_DEG * Math.PI) / 180)) {
        this.cursor = this.helixDown(span, zTop, sink, down);
        return;
      }
    }
    this.cursor = cutSpanWithRamp(
      sink,
      span, zTop, this.z, this.rampAngle,
      {
        // going back and forth over less than the middle of the cutter is a plunge
        // by another name
        minLength: CENTRE * 2 * this.map.radius,
        onSteepen: (deg) => {
          this.report.steepest = Math.max(this.report.steepest, deg);
        },
        // …and so it is plunged, which is held to a stroke of one cutter
        // diameter and counted, because what it asks of the cutter is not the
        // ramp angle it was set to
        maxPlunge: 2 * this.map.radius,
        rapid: (x, y, z) => this.rapidTo(x, y, z),
        onPlunge: (depth) => {
          this.notePlunge(depth);
          if (depth > 2 * this.map.radius + 1e-9) this.report.pecked = true;
        },
      },
    );
  }

  /** Count an entry with no room to ramp, when it goes deep enough to matter. */
  notePlunge(depth) {
    if (depth <= PLUNGE_WORTH_SAYING * 2 * this.map.radius) return;
    this.report.plunges++;
    this.report.plungeDepth = Math.max(this.report.plungeDepth, depth);
  }

  /**
   * Down into solid round a closed path, most often the opening circle of a seeded
   * peel: a helix.
   *
   * The circle that opens a walled-off region — a pocket, a hole the peel from
   * outside cannot reach — is deliberately small, no wider than a bite, and so
   * its whole circumference is shorter than the cutter is wide. The open-span
   * ramp reads that as "too short to ramp" and plunges, which is right for an
   * arc that goes nowhere and wrong for a circle: going round it *is* somewhere
   * to go. It plunged a flat end mill 6.7mm straight down into a closed pocket,
   * and a flat end mill does not cut at its centre. So is going round the walls of a
   * place no peel was ever seeded in, a hole a millimetre wider than the cutter: that
   * was pecked, 19mm into solid. Round less than CENTRE the middle stays under the
   * cutter all the same, and that is counted as the plunge it is.
   *
   * So the tool goes round the circle on its way down, at the ramp angle, and
   * takes one more lap at depth to flatten what the last turn left. More laps
   * are allowed than a zig-zag is given: a lap here is a few millimetres, and
   * steepening the helix to save them is the wrong trade.
   *
   * @param down the slope of it, from rampSlopeFor
   * @returns the [x, y] the tool finishes on
   */
  helixDown(span, zTop, emit, { slope, steepened }) {
    const ring = span.slice(0, -1);
    const n = ring.length;
    const across = Math.max(...ring.map(([x, y]) => Math.hypot(x - ring[0][0], y - ring[0][1])));
    if (across < CENTRE * 2 * this.map.radius) this.notePlunge(zTop - this.z);
    if (steepened) {
      this.report.steepest = Math.max(this.report.steepest, (Math.atan(slope) * 180) / Math.PI);
    }
    this.report.helixes = (this.report.helixes ?? 0) + 1;
    emit(ring[0][0], ring[0][1], zTop, FEED.PLUNGE);     // through air to the top of the metal
    let z = zTop;
    let i = 0;
    for (let guard = n * (HELIX_LAPS + 2); guard > 0 && z > this.z + 1e-9; guard--) {
      const a = ring[i % n];
      const b = ring[(i + 1) % n];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const dz = len * slope;
      i++;
      if (dz <= 1e-12) continue;
      if (z - dz <= this.z + 1e-9) {
        const f = (z - this.z) / dz;
        emit(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, this.z, FEED.RAMP);
        z = this.z;
        emit(b[0], b[1], this.z, FEED.LEAD);
        break;
      }
      z -= dz;
      emit(b[0], b[1], z, FEED.RAMP);
    }
    if (z > this.z + 1e-9) emit(ring[i % n][0], ring[i % n][1], this.z, FEED.PLUNGE);   // a degenerate ring
    // once round at depth
    for (let k = 1; k <= n; k++) {
      const q = ring[(i + k) % n];
      emit(q[0], q[1], this.z, FEED.LEAD);
    }
    return ring[i % n];
  }

  /**
   * May the tool travel between two points without lifting? Only if the whole
   * way is inside the allowed region and already cleared — anything less and a
   * "link" is a cut nobody asked for.
   *
   * "Cleared" cannot mean *nothing under the cutter*, because the far end of the
   * link is where the next pass starts and so is standing in material by
   * definition — the last stretch of any link is the tool meeting that material.
   * What it means is that the link never takes a bigger bite than the cut it is
   * travelling to, so nothing is ploughed on the way.
   *
   * Length is the other half of it. Staying down is only worth doing while it is
   * *quicker* than getting out of the way, and the cost of getting out of the way
   * is the lift and the descent back — so a link is worth feeding across up to
   * about that far, and beyond it the tool should lift and rapid like anything
   * else. Without the limit, clearing a part with two pockets feeds the whole way
   * between them at cutting feed for no reason.
   */
  /**
   * May the tool cross at the feed plane rather than at clearance?
   *
   * The same walk as canStayDown with the engagement test dropped, because at
   * the feed plane the tool is *above* the material rather than in it — what it
   * may not do is leave the region, where the part stands at its own height and
   * the feed plane means nothing. There is no length limit: crossing at the
   * feed plane costs the same per millimetre as crossing at clearance, so the
   * saving is the two vertical moves and it does not shrink with distance.
   */
  canHop(from, to) {
    const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const steps = Math.max(2, Math.ceil(dist / this.map.grid.cellSize));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = from[0] + (to[0] - from[0]) * t;
      const y = from[1] + (to[1] - from[1]) * t;
      // The two ends are span endpoints, which sit exactly on the region
      // boundary by construction and need the dilated reading. Everything
      // between them needs the eroded one — a "yes" there has to be a yes for
      // the real polygon, because the thing the crossing plane is above is one
      // level of stock and the thing it is *beside* is the part, standing its
      // full height. One cell of slack in the middle of a traverse is the tool
      // grazing a boss corner 0.25mm deep with 8mm of it above the cutter.
      const inside = i === 0 || i === steps
        ? this.map.insideAt(x, y) : this.map.allowedAt(x, y);
      if (!inside) return false;
      // …and nothing a level above left standing up into the plane on the way
      if (this.feedPlane != null && this.anyLeft) {
        const top = this.topAt(x, y);
        if (top > this.zEntry + 1e-6 && top > this.feedPlane - OVER_STANDING) return false;
      }
    }
    return true;
  }

  /** The line itself against the region as it really is — see canStayDown. */
  lineAllowed(from, to) {
    return segmentInLoops(this.allowed, from[0], from[1], to[0], to[1], this.linkSlack)
      && (!this.firm || segmentInLoops(this.firm, from[0], from[1], to[0], to[1], this.tolerance));
  }

  /** Is the straight way between two points inside the region, whatever stands on it? */
  withinRegion(from, to) {
    const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const steps = Math.max(2, Math.ceil(dist / this.map.grid.cellSize));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (!this.map.insideAt(from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t)) return false;
    }
    return this.lineAllowed(from, to);
  }

  canStayDown(from, to) {
    const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
    if (dist > this.linkLimit) return false;
    const steps = Math.max(2, Math.ceil(dist / this.map.grid.cellSize));
    for (let i = 0; i < steps; i++) {
      const t = i / steps;
      const x = from[0] + (to[0] - from[0]) * t;
      const y = from[1] + (to[1] - from[1]) * t;
      // `insideAt`, not `allowedAt`: both ends of a link are span endpoints, and
      // a span endpoint sits exactly on the region boundary by construction —
      // which the eroded mask reads as out of bounds. See geom/coverage.js.
      if (!this.map.insideAt(x, y)) return false;
      // `contactLimit`, not `biteLimit` — the same one cell of raster bias that
      // `touchesCleared` corrects for, and for exactly the same reason.
      //
      // A link runs from the end of one ring to the start of the next, one bite
      // inward: by construction it crosses ground standing in about one bite of
      // material, and the material mask is dilated by a cell so a sliver of
      // stock is never mistaken for air. So the reading came back a hair over
      // the number it was designed to equal — 0.095 against a limit of 0.094 —
      // and the link was refused. Measured on the sloped test part: 80 of 180
      // entries were caused by this, and an entry is not cheap here. At a 2xD
      // stepdown a 2° ramp descends over 300mm of path at plunge feed, so those
      // refusals turned a three-level clearing pass into 27 metres of ramping
      // and 140 minutes of machine time, most of it re-entering rings the tool
      // was already standing next to.
      if (this.map.engagementAt(x, y) > this.contactLimit) return false;
    }
    // And the line itself, against the region as it really is. The reading
    // above is a cell generous so that a link may set off from the boundary it
    // starts on, and a cell is also how far a straight link can cut across a
    // bend in the boundary without the raster noticing. The region has the
    // finishing allowance built into it, which is what was meant to make that
    // harmless, and at an allowance of zero it is not: on clamp1 a link across
    // the chord of a boss's keep-out, at full depth, took 0.3mm off the boss
    // wall. Refusing every link the eroded mask doubts instead cost twice the
    // cutting — each refusal is an entry — so it is asked exactly, last, of the
    // few links that got this far, and asked only what matters: whether the
    // line reaches the *part*. Straying into the allowance is what the cell of
    // slack always allowed, and refusing that too cost a fifth more cutting on
    // parts that were never touched.
    return this.lineAllowed(from, to);
  }

  /**
   * Where the tool is and has been, for the next level of the same slab.
   *
   * That level is higher and begins beside the ground this one opened, so there
   * is nothing to go home for: the tool rises to it and carries on, and may come
   * down again wherever it has stood, because what is empty to this depth is
   * empty to a lesser one.
   *
   * @param before what this level was handed, passed on if it cut nothing
   */
  handoff(before) {
    this.cl.flushMerged();
    if (!this.cursor) return before;
    return {
      px: this.px,
      py: this.py,
      pz: this.pz,
      trail: this.trail,
      // The end of a slab is a transition like any other: the next one starts
      // somewhere else on the same job, and the crossing plane clears the job.
      lift: () => {
        this.rapidTo(this.px, this.py, this.stockPlane ?? this.clearance);
        this.cl.flushMerged();
      },
    };
  }
}

/**
 * Stock the levels above left standing, within reach of this one — as a keep-out
 * for this level's cutter centre, and how far above the level it stands.
 *
 * A level cuts its stock down to itself, and every level below enters on that
 * promise: it rapids down to a feed plane a gap above the level before, and it
 * cuts one level's depth. The promise is only as good as the level before was
 * at reaching everything, and adaptive does not always: a gap between a clamp's
 * keep-out and the part's narrower than a bite gets no front at all, and the
 * wall pass will not drive along it with stock on both sides. Measured on the
 * sloped part in a vise: a band beside the part left at the top of the billet,
 * the next level rapiding 9.3mm into it at its feed plane and then cutting it
 * 20.7mm deep — past the end of the flutes.
 *
 * Kept out rather than cut, because cutting it now is cutting two levels at
 * once, which is exactly the load the level structure exists to prevent. Only
 * what this level could actually reach: the stock a round cutter can never get
 * into, in an inside corner, stands above every level and harms none of them.
 *
 * And only what this level cannot take. Most of what a level leaves is short —
 * the corner a thin flat level did not quite get round, a few millimetres a
 * walled-off patch stood above its floor — and cutting it here costs a slightly
 * deeper cut and nothing else, as long as nothing comes down onto it at rapid
 * (see LevelCutter.topAt). Keeping all of it out left stock on the part that the
 * finishing pass after it would meet unannounced. So only what would take this
 * level deeper than `deepest` is kept out, a stepdown and a quarter, or deeper than
 * the flutes.
 *
 * The depth is counted from Top Z where the billet stands higher. What is over Top Z
 * no level was going to take by itself, so the first to get to a place takes it with
 * its own; counted in full, every shelf in the first slab of such a billet was one that
 * "a level above could not reach", and was left standing to the top.
 *
 * @returns { keepout, height } — height above *this* level — or null when
 *   nothing like that is within reach
 */
function unreachedAbove({
  standing, z, stockHere, allowed, radius, grid, tolerance, topZ, flutes, deepest,
}) {
  if (grid.width * grid.height !== standing.length) return null;
  // exactly the cells a cutter centred anywhere this level allows can touch —
  // see geom/coverage.js reachMask
  const reach = reachMask(rasterizeLoops(allowed, grid), grid, radius);
  const left = new Uint8Array(stockHere.length);
  let height = 0;
  for (let k = 0; k < left.length; k++) {
    if (!stockHere[k] || !reach[k]) continue;
    // a hair of slack, so a cell cut exactly to the limit is not over it
    if (!(Math.min(standing[k], topZ) - z > deepest + 1e-4) && !(standing[k] - z > flutes + 1e-4)) continue;
    left[k] = 1;
    height = Math.max(height, standing[k] - z);
  }
  if (!left.some((v) => v)) return null;
  return {
    keepout: offsetLoops(cellLoops(left, grid), radius + grid.cellSize, tolerance),
    height,
  };
}

/** How much deeper than its stepdown one level may cut, taking what the levels above left. */
const DEPTH_OVER_STEPDOWN = 1.25;

/** How far over what still stands a rapid has to stop, as a floor under the feed plane's own gap. */
const OVER_STANDING = 0.5;

/** How far over the level an open descent stops rapiding and starts feeding, in mm. */
const OPEN_HAIR = 0.5;

/** How many of the places the cutter has stood nearest a span an open descent tries before the raster's. */
const STOOD_TRIES = 4;

/** How far off the floor a crossing over ground this level has cut is made, in mm. */
const LOW_HOP = 0.5;

/** How far off the side of the billet the cutter comes down beside it, in mm. */
const BESIDE = 0.2;

/** How far over the load a cut may read before anything is done about it: what the raster is good to. */
const LOAD_SLACK = 1.2;

/** How many times the load is taken in layers rather than slowed down for. */
const LAYERED = 1.6;

/** How much of the cutter's width makes a slot. */
const SLOT = 0.75;

/** The slowest a heavy cut is fed, as a share of the tool's own feed. */
const SLOWEST = 0.3;

/** The share of the feed left to a cut `over` times the load, in tenths. */
function slowdown(over) {
  return over > LOAD_SLACK ? Math.max(SLOWEST, Math.floor(10 / over + 0.25) / 10) : 1;
}

/** The pieces a path's load is worked out in, and the length it is read over, in mm. */
const LOAD_PIECE = 0.4;
const LOAD_WINDOW = 1.2;

/** What one corner of a way round costs, in seconds: slowing for it and getting back to speed. */
const CORNER_SECONDS = 0.1;

/** What such a crossing costs over its own length, in seconds — see hopWorth. */
const HOP_SECONDS = 0.6;

/** How much stock has to be left within reach before the slab is gone over again, in cutter radii squared. */
const WORTH_SLICING = 0.25;

/** How many times the load the pass was set to a cut has to be before it is a wall — see buriedWidth. */
const WALL_LOAD = 2;

/** How much taller than the part stock has to stand to count as left, in mm. */
const STRANDED_HEIGHT = 5;

/** And how much of the billet's footprint it has to cover before it is worth a word. */
const STRANDED_SHARE = 0.005;

/**
 * The stock no level reached, as { share, tallest }: how much of the billet's
 * footprint still stands more than STRANDED_HEIGHT over the part, and the tallest
 * of it.
 *
 * The cutter's centre cannot go where the part is, and a round cutter cannot get
 * into a gap narrower than itself or the corner of a wall, so there is stock that
 * stands at the top of the billet on every level and is cut by none of them.
 * Nothing said so: 2.5% of the footprint of one motor mount and 7.8% of another
 * went on standing 5mm and more above the part, and the operation read "done".
 *
 * Measured from the part and not from the lowest level: a slot too narrow for the
 * cutter gets no level at its floor, and one 21mm deep was said to stand 10.7mm.
 *
 * @param lowest the lowest level each cell was stock at, on the raster `grid` that
 *   every level's map shares
 * @param standing the lowest it was cut to: the top of the billet where no level cut it
 * @param skip the cells not to count, or null
 * @param bottom how far down the operation goes at all
 */
function strandedStock({ lowest, standing, skip, grid, billet, mesh, bottom }) {
  if (!lowest || !standing) return null;
  const inBillet = rasterizeLoops(billet, grid);
  let part = null;
  let whole = 0;
  let left = 0;
  let tallest = 0;
  for (let k = 0; k < lowest.length; k++) {
    if (!inBillet[k] || (skip && skip[k])) continue;
    whole++;
    if (!(standing[k] > lowest[k] + 1e-6)) continue;
    part ??= surfaceProbe(mesh);
    const over = standing[k] - Math.max(bottom, part(
      grid.min[0] + (k % grid.width) * grid.cellSize, grid.min[1] + Math.floor(k / grid.width) * grid.cellSize));
    if (over > STRANDED_HEIGHT) {
      left++;
      if (over > tallest) tallest = over;
    }
  }
  return left > 0 ? { share: left / whole, tallest } : null;
}

/** How close to the rim of the cutter a cell has to be before it counts as touched rather than entered. */
const RIM = 0.01;

/**
 * How fast a rapid runs when a choice has to be made between two of them, in
 * mm/s and mm/s²: a mill of the size this is mostly used with, see
 * engine/motion.js.
 */
const RAPID_XY = { speed: TYPICAL_MACHINE.xy / 60, accel: TYPICAL_MACHINE.accel };
const RAPID_Z = { speed: TYPICAL_MACHINE.z / 60, accel: TYPICAL_MACHINE.accelZ };

/** Seconds from rest to rest over `distance`. */
function rapidTime(distance, { speed, accel }) {
  return distance > (speed * speed) / accel
    ? distance / speed + speed / accel : 2 * Math.sqrt(Math.max(0, distance) / accel);
}

/** The smallest first: what the search for a way round takes its next step from. */
class Heap {
  constructor() { this.keys = []; this.items = []; }

  get size() { return this.items.length; }

  push(item, key) {
    const { keys, items } = this;
    let i = items.length;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (keys[up] <= key) break;
      keys[i] = keys[up]; items[i] = items[up];
      i = up;
    }
    keys[i] = key; items[i] = item;
  }

  pop() {
    const { keys, items } = this;
    const top = items[0];
    const key = keys.pop();
    const item = items.pop();
    const n = items.length;
    if (n === 0) return top;
    let i = 0;
    for (;;) {
      let next = 2 * i + 1;
      if (next >= n) break;
      if (next + 1 < n && keys[next + 1] < keys[next]) next++;
      if (keys[next] >= key) break;
      keys[i] = keys[next]; items[i] = items[next];
      i = next;
    }
    keys[i] = key; items[i] = item;
    return top;
  }
}

/** Index ranges [start, end) over which `flags` is truthy (or falsy), in order. */
function runsOf(flags, value) {
  const want = Boolean(value);
  const out = [];
  let from = -1;
  for (let i = 0; i <= flags.length; i++) {
    if (i < flags.length && Boolean(flags[i]) === want) { if (from < 0) from = i; continue; }
    if (from >= 0) out.push([from, i]);
    from = -1;
  }
  return out;
}

/** A flat path the other way round. */
function reversed(path) {
  const out = new Array(path.length);
  for (let i = 0; i < path.length; i += 2) {
    out[path.length - 2 - i] = path[i];
    out[path.length - 1 - i] = path[i + 1];
  }
  return out;
}

/** How far a [[x, y], …] path runs. */
function pathLength(pts) {
  let sum = 0;
  for (let i = 1; i < pts.length; i++) {
    sum += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return sum;
}

/**
 * The same path with a point at least every `step`, its own vertices kept.
 *
 * Asked for by splitAtWall, which has to know *where* along a span the material
 * beside it stops being cleared. The span's own vertices are no guide to that:
 * a straight wall is two points and the change can be anywhere along it.
 */
function densify(pts, step) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / Math.max(step, 1e-6)));
    for (let s = 1; s <= n; s++) {
      const t = s / n;
      out.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
    }
  }
  return out;
}

/**
 * The levels between the levels: what a deep pass leaves on anything that is
 * not a vertical wall.
 *
 * Adaptive takes the whole depth of the flutes at a narrow bite, which is the
 * right trade on a wall and leaves a staircase on a slope — a step as tall as
 * the stepdown at every level. On the dome sample, two diameters deep, that was
 * stock up to 16mm thick (5mm on average) standing where the pass said it left
 * 0.3, for a finishing cutter to find.
 *
 * So there are levels between the deep ones, a fraction of a diameter apart.
 * They used to be a second program, a Z-level rough of what the deep levels had
 * left, run from the top down afterwards: slices a millimetre and a half thick,
 * each cutting the full width of the step, at the light load of a finishing cut.
 * Cut from the bottom of the slab up instead — see adaptive-plan.js — each takes
 * a strip as wide as the slope goes back in one step and as tall as the slab
 * above it, so the same steps come off in a fraction of the path. On a part with
 * no slopes they open no ground and cost nothing.
 *
 * `params.stepUp` is the spacing in diameters; absent or zero leaves them off,
 * which is what a program saved before this existed asks for.
 *
 * @returns every level, the strategy's own included, from the top down
 */
function stepUpLevels(params, mesh, tool, levels) {
  const step = Math.round(Math.max(0, params.stepUp ?? 0) * tool.diameter * 1000) / 1000;
  if (!(step > 0.05)) return levels;
  let widest = 0;
  for (let i = 1; i < levels.length; i++) widest = Math.max(widest, levels[i - 1] - levels[i]);
  if (levels.length) widest = Math.max(widest, (params.topZ ?? 0) - levels[0]);
  if (!(widest > step * 1.5)) return levels;
  const merged = [...levels, ...depthLevelsFor({ ...params, stepdown: step }, mesh, tool)]
    .sort((a, b) => b - a);
  return merged.filter((z, i) => i === 0 || merged[i - 1] - z > 1e-6);
}

/**
 * Does a level reach anywhere the ones under it in its slab did not? A sliver
 * along a wall that both reach is two booleans disagreeing about one line.
 */
function opensGround(allowed, reached) {
  const fresh = diffLoops(allowed, reached);
  return fresh.length > 0 && offsetNormalized(fresh, -NEW_GROUND / 2, NEW_GROUND / 4).length > 0;
}

/** How wide a strip of new ground has to be before a level goes back for it, in mm. */
const NEW_GROUND = 0.05;

/**
 * How far from its axis this cutter still cuts a floor, in mm: to the edge of a
 * square end, and on a ball or a bull nose to where the nose has risen by half
 * the allowance — nothing, next to what the pass leaves standing.
 *
 * Passes no farther apart than that leave no ridge taller, wherever two fronts
 * meet; so it is also as wide as a bite is ever widened to.
 */
function floorRadiusOf(tool, stockToLeave) {
  const { table, samples, radius, flat } = profileTable(tool);
  if (flat) return radius;
  const ridge = Math.max(LEAST_RIDGE, stockToLeave / 2);
  let at = 0;
  while (at < samples && table[at + 1] <= ridge) at++;
  return Math.max(radius / 10, (radius * at) / samples);
}

/** The ridge a shaped cutter may leave on a floor where no allowance is asked for, in mm. */
const LEAST_RIDGE = 0.05;

/** The most turns a helical entry takes before it is steepened instead. */
const HELIX_LAPS = 40;

/**
 * How much of an end mill that does not cut at its centre is the hole in the middle of
 * it, in diameters: what it has to go round to get down at all.
 */
const CENTRE = 0.2;

/** How much room a place has where going round its edge cuts all there is in it, in diameters. */
const ALL_EDGE = 1;

/** And how much one with an island in it may have and still be more of a slot than a pocket. */
const RING = 2;

/** How deep a slot may be and still get rid of its chips, in diameters. */
const CHIPS_OUT = 1.5;

/**
 * The walled-off places that are opened by going down round their edge and not by a
 * small circle in the middle.
 *
 * Opened in the middle, a place is peeled from there outward, and that wants room: in a
 * groove not much wider than the cutter every ring of the peel is an arc from wall to
 * wall a few millimetres long, each with a way back to the next, and the cutter buried
 * in both ends of it. A ⌀12 took four minutes over a ring-shaped groove 16mm wide, at
 * more than twice the load it was set to, and did not open one 13mm wide at all, which
 * is less than the raster can see into. Down round the edge, each turn a slot as deep as
 * the turn comes down, the first takes one minute at less than twice the load.
 *
 * With an island in the middle what the slot leaves is peeled towards the island in
 * whole turns, and so a wider place is opened the same way as long as the slot is not
 * too deep to get rid of its chips. Without one it is not: peeled from the edge in, the
 * last of the stock is a thin wall standing free in the middle.
 *
 * @returns [{ outer, holes }]
 */
function edgeFirst(allowed, { r, depth, tolerance }) {
  return unionWithHoles(allowed).filter(({ outer, holes }) => {
    if (holes.length > 0 && depth <= CHIPS_OUT * 2 * r) return true;
    const room = holes.length > 0 ? RING : ALL_EDGE;
    return offsetLoops([outer, ...holes], -room * r, tolerance).length === 0;
  });
}

/**
 * How deep a straight-down entry has to go, in cutter diameters, before it is
 * counted and reported: a millimetre or two into solid is the last step of a
 * ramp, not a plunge anyone needs to hear about.
 */
const PLUNGE_WORTH_SAYING = 0.25;

/** Does a span of [x, y] points end where it began? */
function isClosed(span) {
  if (span.length < 4) return false;
  const a = span[0];
  const b = span[span.length - 1];
  return Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6;
}

/**
 * The way round that a place is opened by from the inside: a circle about its middle,
 * of the radius there is room for. Where that is too small for the cutter to clear its
 * own middle by going round it, the longest way there is within half a cutter of it: a
 * place a millimetre or two wider than the cutter may still be long.
 */
function openingLoop(seed, radius, { allowed, r, tolerance }) {
  const circle = circleLoop(seed, radius, tolerance);
  if (radius >= CENTRE * r) return circle;
  const near = intersectLoops(offsetLoops(allowed, -tolerance, tolerance), [circleLoop(seed, r / 2, tolerance)]);
  const along = near.find((loop) => loopArea(loop) > 0 && pointInLoops([loop], ...seed));
  if (!along) return circle;
  const { min, max } = loopsBounds([along]);
  return Math.hypot(max[0] - min[0], max[1] - min[1]) > 4 * radius ? along : circle;
}

/** A closed CCW circle, as a flat loop. */
function circleLoop([cx, cy], radius, tolerance) {
  const segments = arcSegments(radius, tolerance);
  const loop = new Array(segments * 2);
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    loop[i * 2] = cx + radius * Math.cos(a);
    loop[i * 2 + 1] = cy + radius * Math.sin(a);
  }
  return loop;
}

/** Segments for a full circle whose chords stay within `tolerance` of it. */
function arcSegments(radius, tolerance) {
  const ratio = Math.max(1e-6, Math.min(1, tolerance / Math.max(radius, 1e-6)));
  const step = 2 * Math.acos(1 - ratio);
  return Math.max(8, Math.min(180, Math.ceil((2 * Math.PI) / step)));
}

/**
 * Flat path → [x, y] points, with anything closer together than `minSegment`
 * folded into its neighbour.
 *
 * The offsetter chords a curve to the operation's tolerance, which is a
 * *finishing* number: at 0.01mm a fillet on a roughing pass arrives as a point
 * every few hundredths of a millimetre, and every one of them is a block the
 * control has to read for a pass whose whole promise is that it leaves 0.3mm
 * standing. Dropping the points closer together than the resolution is the one
 * simplification the collinear filter downstream cannot make, because those
 * points are not collinear — they are a genuine curve, described far more
 * finely than the cut needs.
 *
 * The path can move by at most `minSegment` from doing this, and only across
 * gaps that short, so the error is bounded by the number the user set.
 */
function thinPath(path, minSegment) {
  const pts = [];
  const n = path.length / 2;
  if (n === 0) return pts;
  pts.push([path[0], path[1]]);
  for (let i = 1; i < n; i++) {
    const [ax, ay] = pts[pts.length - 1];
    const bx = path[i * 2];
    const by = path[i * 2 + 1];
    // the last point of a span is where the next pass links from, so it is
    // never the one dropped
    if (i < n - 1 && Math.hypot(bx - ax, by - ay) < minSegment) continue;
    pts.push([bx, by]);
  }
  return pts;
}

/**
 * What the pass actually did, in the units the parameter was set in — and a word
 * when the geometry beat the limit, since a bite half again as wide as asked is
 * the difference between a cut that runs at the feed you set and one that does not.
 */
function summary({
  peak, entries, links, hops, steepest, seeds, opened, unopened,
}, tool, target, merger, extra = '') {
  // `peak` is in bites, each level's own — see LevelCutter.emit
  const peakBite = peak * target;
  const over = peakBite > target * 1.5
    ? ` — heavier than the ${target.toFixed(2)}xD asked for; try a smaller cutter here`
    : '';
  const seen = merger?.seen ?? 0;
  const dropped = seen > 0 ? Math.round(((seen - merger.kept) / seen) * 100) : 0;
  // Steepening is not a detail: the ramp angle is a limit on how hard the tool
  // is asked to plunge, and somewhere in this program it was not honoured.
  const steep = steepest > 0
    ? `, one or more entries ramped at up to ${steepest.toFixed(1)}° — the span was `
      + 'too short for the angle set'
    : '';
  // `seeds` counts regions, not entries — it is how many places the peel could
  // not reach and had to be opened from the inside — so it cannot be written as
  // a share of the entries. It was, and on the plate that exposed the seeding
  // bug it read "17 entries (48 of them opening a walled-off region)".
  //
  // Which is also why the clause sits *after* the count of descents rather than
  // between it and the entries it counts: written the other way round, "them"
  // reached back to the regions instead of to the entries and the sentence read
  // "20 walled-off regions opened from the inside (29 of them straight down)" —
  // a share bigger than the whole it claims to be a share of.
  const walled = seeds > 0
    ? `, ${plural(seeds, 'walled-off region')} opened from the inside` : '';
  const left = unopened > 0
    ? `, ${plural(unopened, 'region')} too narrow for this cutter to open — `
      + 'material is left standing there'
    : '';
  return `adaptive: peak bite ${peakBite.toFixed(2)}xD, `
    + `${plural(entries, 'entry', 'entries')} `
    + `(${opened} of them straight down into space the pass had already cleared)`
    + `${walled}, `
    + `${plural(links, 'stay-down link')}, `
    + `${hops} crossing at the feed plane rather than at clearance, `
    + `${dropped}% of the sampled points merged away${steep}${extra}${left}${over}`;
}

// Waterline (Z-level) finishing: follow the part's own contour at each depth.
//
// The complement of parallel finishing. A raster leaves its best finish on
// steep walls and its worst on flat ground; waterline is the reverse — it walks
// the silhouette at each Z, so vertical and near-vertical faces come out with
// an even cusp while flats get nothing. Most parts want both.
//
// Unlike contour, which offsets the *outer* profile to size, waterline machines
// every loop the part presents at that level, including pocket walls and the
// sides of bosses.
//
// Three things decide what it is worth:
//
//   Where the loops are. geom/level-contours.js: the line along which the cutter
//   itself, its shape and all, would stand exactly this high on the triangles.
//
//   Which heights. A ball stepping down a wall leaves a cusp that depends on the
//   slope: a quarter of a millimetre of Z is 0.003mm of cusp on a wall and 0.013 on
//   a 27 degree ramp. So one even stepdown is five times too fine for the walls or
//   too coarse for the ramp, and the walls are most of the length. `planLevels`
//   spaces the full laps for the steepest ground and puts levels between them, a
//   half, a quarter, an eighth of the way, which are cut only along the stretches
//   that need them (`stretches`): the ramp gets its cusp, the walls beside it are
//   not cut again for it.
//
//   In what order. By *feature*, not by level: the loops are chained from level to
//   level into columns — the outer profile's rings, one bore's rings, the next
//   bore's — and each is cut from its top ring to its bottom one, staying down
//   between them. Cutting level by level instead means the tool visits every
//   feature at every depth: on the first part this was measured on, four loops a
//   level and a hundred and sixteen levels was four hundred and sixty-four climbs
//   to the crossing plane.
//
// It is a finishing operation, so descending one feature at a time is safe in
// the way it would not be for roughing: the material either side of the wall
// has already been cleared, and each ring only takes the cusp its neighbour
// above left.

import { CLBuilder, FEED, lastXY, lastZ } from '../cl.js';
import { plural } from '../text.js';
import { mergeTolerance } from '../simplify.js';
import { offsetLoops, unionLoops, loopArea } from '../../geom/clipper.js';
import { pointInLoops, segmentInLoops, wayWithin } from '../../geom/inside.js';
import { createLevelContours, grownTool } from '../../geom/level-contours.js';
import { createDropCutter } from '../../geom/drop-cutter.js';
import { SilhouetteStack } from '../../geom/silhouette.js';
import { computeBounds, flatLevels } from '../../geom/mesh.js';
import { depthLevelsFor, depthPasses, MAX_DEPTH_PASSES } from '../stock.js';
import { applyRegionsToPaths, regionRefusal } from '../regions.js';
import { cutLoopPass } from './contour.js';
import { roomOutside } from '../leads.js';
import { startNearest, zLevelLinker } from '../linking.js';
import {
  crossingPlane, goHome, entryGapOf, clearOfRoughing, roughingNote,
} from '../heights.js';
import { applyCutting } from '../cutting.js';
import {
  CLEARS_ALL, levelUnder, roomOf, standingStock,
} from '../standing.js';
import { tipLengthOf, cuttingPoints, cuttingRadiusOf } from '../tool-geometry.js';

/**
 * The heights a shaped cutter has to be asked about, and how wide it is by then.
 *
 * Offsetting the level's silhouette by the tool's radius asks one question —
 * "where would a cylinder of this diameter foul what stands above this Z" —
 * and that is the right question for a flat end mill and the wrong one for
 * every other shape. A ball nose is a point at its tip and only reaches full
 * width a radius further up, so on anything that is not a vertical wall it may
 * sit closer in than its radius. Asking the cylinder's question of it held the
 * ball a full radius off a surface it touches with its nose, and left a step
 * there: a ⌀6 ball, a ⌀6 bull nose and a ⌀6 flat produced *byte-identical*
 * programs, which is the tell — the only thing being read off the tool was its
 * diameter.
 *
 * Two things keep it cheap and keep it safe:
 *
 *   The heights land on the pass grid. `down(z)` is an accumulator walked once
 *   from the top, and asking it about heights between the levels would double
 *   or treble the silhouettes a pass builds — the expensive half of the
 *   operation. Every height here is a whole number of stepdowns, so `z + dz` is
 *   a level that is being computed anyway.
 *
 *   Each band carries the radius the cutter has by the *top* of it, which is
 *   the direction that cannot gouge. A band spans heights [dz, dz + band), and
 *   material anywhere in it must clear the widest the cutter is anywhere in it
 *   — so the standoff is the radius at `dz + band`, not the one at `dz`.
 *
 *   Getting that the other way round is a gouge, not a rounding: taking the
 *   radius at the bottom of each band held a ⌀6 ball 0.375mm from a face
 *   0.24mm above the pass, where it needs 1.2mm, and its flank cut 0.33mm into
 *   the finished surface. Erring the other way leaves at most the cusp the
 *   stepdown leaves anyway, on ground too near horizontal for waterline to be
 *   finishing in the first place.
 *
 * A flat cutter has no tip length and comes back as the single question it
 * always was — unchanged, to the byte.
 *
 * @returns [{ dz, radius }] with dz measured up from the tip
 */
export function profileSteps(tool, spacing, maxBands = 12) {
  const r = Math.max(0.05, tool.diameter / 2);
  const tip = tipLengthOf(tool);
  if (!(tip > 1e-6) || !(spacing > 0)) return [{ dz: 0, radius: r }];

  // the profile as [radius, height], densely enough to read either way
  const points = cuttingPoints(tool, 48).filter(([, z]) => z <= tip + 1e-9);
  /**
   * The widest the cutter is anywhere at or below `h` — read along the profile,
   * not off its corner points. A cone is two of them (the tip and the shoulder),
   * and asking only the points at or below `h` made it a needle until the very
   * top: a 90° chamfer mill was planned at its own tip radius, band after band,
   * and stood on the wall it should have stood 5mm off.
   */
  const radiusBelow = (h) => {
    let widest = 0;
    for (let i = 0; i < points.length; i++) {
      const [pr, pz] = points[i];
      if (pz <= h + 1e-9 && pr > widest) widest = pr;
      if (i === 0) continue;
      const [qr, qz] = points[i - 1];
      if (qz < h - 1e-9 && pz > h + 1e-9) {
        widest = Math.max(widest, qr + ((pr - qr) * (h - qz)) / (pz - qz));
      }
    }
    return Math.min(r, widest);
  };

  // One band per pass level, so every height asked about is a level `down()` is
  // computing anyway — coarsened when the tip is taller than that many levels.
  const levels = Math.max(1, Math.ceil(tip / spacing - 1e-9));
  const band = Math.max(1, Math.ceil(levels / maxBands)) * spacing;
  const steps = [];
  for (let k = 0; k * band < tip - 1e-9; k++) {
    steps.push({ dz: k * band, radius: radiusBelow(Math.min((k + 1) * band, tip)) });
  }
  // anything higher than the tip is the full width, which the last band above
  // already carries — but a cutter whose tip is shorter than one band has no
  // bands at all, and that one still needs the question asking
  if (steps.length === 0) steps.push({ dz: 0, radius: r });
  return steps;
}

/** How far outside the finished surface the loops are drawn: the chords between their points cut inside it. */
const SKIN = 0.002;

/**
 * Ground flatter than this is not what a waterline is for: its rings run away
 * from each other there as fast as the ground flattens, and holding the cusp takes
 * more of them than a raster takes lines. It is stepped down as finely as a
 * waterline ever was before it had a cusp to hold, and no finer.
 */
const SHALLOW = (10 * Math.PI) / 180;
/** …and that is this, mm. Also what a cutter with no rounding on it gets on a slope, where it leaves stairs. */
const EVEN_STEP = 0.25;
/** Steeper than this is a wall to a cutter that is a cylinder. */
const WALL = (88 * Math.PI) / 180;
/** With nothing roughed ahead of it a level is a full bite, so it is held to this, in cutter diameters. */
const UNROUGHED_STEP_D = 0.05;
/** How many times a full step may be halved. */
const HALVINGS = 5;

/** The passes that leave a wall with nothing but an allowance on it. */
const ROUGHS = new Set(['adaptive', 'clear2d', 'pocket']);

/** The radius of the cutter's rounding, which is what leaves a cusp; 0 when it has none. */
function roundingOf(tool) {
  if (tool.type === 'ball') return tool.diameter / 2;
  if (tool.type === 'bull') return Math.min(tool.cornerRadius ?? 0, tool.diameter / 2);
  return 0;
}

/**
 * The step in Z that leaves a cusp of `cusp` on ground at `slope`, or Infinity
 * where a step leaves none.
 *
 * Between two passes s apart along the surface a radius R leaves s²/8R, and a
 * step in Z is s times the sine of the slope. Near the vertical there is less to
 * leave: the flutes above the rounding run straight up, so what the pass below
 * leaves standing over its rounding is only the draft of the wall, and on a wall
 * with no draft it is nothing — every lap cleans the whole of the wall above it.
 */
export function stepFor(slope, rounding, cusp) {
  if (!(rounding > 0)) return slope >= WALL ? Infinity : EVEN_STEP;
  if (slope < SHALLOW) return EVEN_STEP;
  const draft = Math.cos(slope);
  if (draft < 1e-4) return Infinity;
  const chord = Math.sqrt(8 * rounding * cusp);
  return Math.max(chord, chord / 2 + cusp / draft) * Math.sin(slope);
}

/**
 * The heights to cut at: full laps no more than `most` apart, and the ones between
 * them that only some of the ground needs.
 *
 * A full lap at each floor, because the foot of a wall is as deep as the last lap
 * beside it: between two floors the depth is shared out evenly. How many laps that
 * is, is chosen for the part — halving is coarse, and a ramp that needs 0.22 steps
 * should be under laps 0.88 apart and not 1.0, which would halve to 0.125 there. So
 * every number of laps up to twice the fewest is tried against the rings there are at
 * a few heights, with everything that makes them step down lighter. Weighed by the
 * slope of the ground alone it did not know of the stairs a roughing pass leaves, and
 * a cone at a cusp of 0.02 took two thirds longer than at 0.015: the best step for the
 * slope, halved for the stairs, came out a hair over what they need and was halved again.
 *
 * @param light the step for ground the roughing did not get to, and
 * @param thickAt (z) => whether a full lap at z meets any
 * @param lengthAt (z) => (over) => how long the rings at that height are together, mm, as
 *   far as their ground needs a finer step than `over`
 * @returns [{ z, over }] highest first; `over` is how coarse a step the ground has
 *   to need finer than to be cut at this height — Infinity for a full lap
 */
function planLevels({
  mesh, tool, topZ, floorZ, most, cusp, lift, light, thickAt, lengthAt,
}) {
  const rounding = roundingOf(tool);
  const r = cuttingRadiusOf(tool);
  const floors = flatLevels(mesh)
    .filter(({ area }) => area > 0.5 * Math.PI * r * r)
    .map(({ z }) => z + lift)
    .filter((z) => z < topZ - 1e-6 && z > floorZ + 0.05);
  const stops = [topZ];
  for (const z of [...floors, floorZ]) if (stops[stops.length - 1] - z > 0.05 || z === floorZ) stops.push(z);

  const ground = slopesOf(mesh, rounding, cusp);
  const levels = [];
  for (let i = 1; i < stops.length; i++) {
    const top = stops[i - 1];
    const bottom = stops[i];
    const height = top - bottom;
    const here = [];
    let finest = Infinity;
    for (const g of ground) {
      const share = Math.min(top, g.hi) - Math.max(bottom, g.lo);
      if (!(share > 0) && !(g.hi - g.lo < 1e-9 && g.lo <= top && g.lo >= bottom)) continue;
      here.push(g);
      if (g.step < finest) finest = g.step;
    }
    const fewest = Math.max(1, Math.ceil(height / most - 1e-9));
    if (!(fewest <= MAX_DEPTH_PASSES)) depthPasses(top, bottom, most);   // which says why not
    const count = lapsFor(height, fewest, Math.min(finest, light), sampled(top, bottom, most).map(lengthAt));
    const step = height / count;
    // what is the finest anything needs near each height, so that a level nothing
    // needs is not worked out at all
    const bins = Math.max(1, Math.min(4000, Math.ceil(height / 0.05)));
    const needed = new Float64Array(bins).fill(Infinity);
    for (const g of here) {
      const from = Math.max(0, Math.floor(((g.lo - bottom) / height) * bins) - 1);
      const to = Math.min(bins - 1, Math.floor(((g.hi - bottom) / height) * bins) + 1);
      for (let b = from; b <= to; b++) if (g.step < needed[b]) needed[b] = g.step;
    }
    // …and what a lap would meet that the roughing left standing
    for (let k = 1; step > light * 1.001 && k <= count; k++) {
      if (!thickAt(k === count ? bottom : top - k * step)) continue;
      finest = Math.min(finest, light);
      const from = Math.max(0, Math.floor((1 - k / count) * bins));
      const to = Math.min(bins - 1, Math.ceil((1 - (k - 1) / count) * bins));
      for (let b = from; b <= to; b++) if (light < needed[b]) needed[b] = light;
    }
    let depth = 0;
    while (depth < HALVINGS && step / 2 ** depth > finest * 1.001) depth++;
    const parts = 2 ** depth;
    for (let k = 1; k <= count * parts; k++) {
      const z = k === count * parts ? bottom : top - (k * step) / parts;
      if (k % parts === 0) { levels.push({ z, over: Infinity }); continue; }
      let share = 1;                        // of the parts: which halving this height comes in at
      while (k % (share * 2) === 0) share *= 2;
      const over = (step * share * 2) / parts;   // what the one before it left
      const b = Math.min(bins - 1, Math.max(0, Math.floor(((z - bottom) / height) * bins)));
      if (needed[b] * 1.001 < over) levels.push({ z, over });
    }
  }
  return levels;
}

/** At how many heights, at most, the rings between two floors are looked at to plan their laps. */
const LOOKS = 24;

/** Heights to look at between two floors: one for each full lap there has to be, as far as LOOKS go. */
function sampled(top, bottom, most) {
  const n = Math.max(1, Math.min(LOOKS, Math.ceil((top - bottom) / most)));
  return Array.from({ length: n }, (_, i) => top - ((i + 0.5) * (top - bottom)) / n);
}

/**
 * How many full laps to go down `height` in, for the least to cut: from the fewest to
 * twice as many, which is what halving comes to.
 *
 * @param finest no ground needs a finer step than this
 * @param rings what `lengthAt` says at each height looked at
 */
function lapsFor(height, fewest, finest, rings) {
  let count = fewest;
  let least = Infinity;
  for (let n = fewest; n <= Math.max(fewest, Math.min(2 * fewest, 2000)); n++) {
    const step = height / n;
    let length = 0;
    for (const needing of rings) {
      length += needing(Infinity) / step;
      let over = step;
      for (let k = 0; k < HALVINGS && over > finest * 1.001; k++, over /= 2) length += needing(over) / over;
    }
    if (length < least - 1e-9) { least = length; count = n; }
  }
  return count;
}

/**
 * The ground a waterline is answerable for: per triangle, the heights the tip is
 * at when the cutter is on it and the step it needs.
 */
function slopesOf({ positions: p, indices }, rounding, cusp) {
  const out = [];
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3; const b = indices[t + 1] * 3; const c = indices[t + 2] * 3;
    const ux = p[b] - p[a]; const uy = p[b + 1] - p[a + 1]; const uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a]; const vy = p[c + 1] - p[a + 1]; const vz = p[c + 2] - p[a + 2];
    const nx = uy * vz - uz * vy; const ny = uz * vx - ux * vz; const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (!(len > 1e-9)) continue;
    const flat = Math.abs(nz) / len;          // the cosine of its slope
    if (flat > 0.9998) continue;              // a floor: within a degree of level
    const below = rounding * (1 - flat);      // from the tip up to where it touches
    out.push({
      lo: Math.min(p[a + 2], p[b + 2], p[c + 2]) - below,
      hi: Math.max(p[a + 2], p[b + 2], p[c + 2]) - below,
      step: stepFor(Math.acos(Math.min(1, flat)), rounding, cusp),
    });
  }
  return out;
}

export function generateWaterline({
  mesh, tool, params: given, regions, stock, fixtures, earlier = null,
}) {
  // clear of the steps the roughing ahead of this leaves — see heights.js
  const clear = clearOfRoughing(given, earlier);
  const { params } = clear;
  const r = tool.diameter / 2;
  const stockToLeave = Math.max(0, params.stockToLeave ?? 0);
  const clearance = params.clearanceHeight;
  const tolerance = params.tolerance ?? 0.01;
  const direction = params.direction ?? 'climb';
  const lead = { type: params.leadType ?? 'none', radius: params.leadRadius ?? 0 };
  const stepdown = Math.max(0.05, params.stepdown ?? 0.5);
  const cusp = params.cuspHeight > 0 ? params.cuspHeight : 0;
  // how high a pass has to go to reach the next one — see engine/heights.js
  const crossAt = crossingPlane(params, stock, fixtures);
  // null when there is something in the way nothing here can see over: then
  // nothing below clearance may be trusted at all
  const ceiling = crossAt != null ? Math.min(crossAt, clearance) : clearance;

  const cl = new CLBuilder().simplify(mergeTolerance(tolerance));
  cl.toolChange(tool.number);
  applyCutting(cl, { params }, tool);
  roughingNote(cl, clear, tool);

  // Never cut *at* the mesh's own bottom face. It is a flat horizontal cap,
  // and STL exporters routinely tessellate flat faces with a few very large
  // triangles — so at exact-bottom Z the "contour" is those triangles' chords
  // rather than the part's true side wall. Lifting the deepest pass by a
  // tolerance clears the cap and puts us on the wall geometry, which is what
  // finishing is actually meant to trace.
  const meshBottom = computeBounds(mesh.positions).min[2];
  const floorZ = Math.max(params.bottomZ, meshBottom + tolerance);

  const contours = remembered(contoursFor(mesh, tool, { stockToLeave, tolerance }));

  // a level with nothing roughed ahead of it is a slot down the side of the part
  const light = Math.max(EVEN_STEP, UNROUGHED_STEP_D * tool.diameter);
  const thick = standingBeside(mesh, tool, earlier);
  const roughed = (earlier ?? []).some((op) => op.enabled !== false && ROUGHS.has(op.type));
  const rounding = roundingOf(tool);
  // how far a stretch nobody needs may be cut anyway, rather than lifted over: as
  // far as the cutter gets in the time the lift takes, most of which is feeding
  // back down through the entry gap
  const feeds = {
    cut: params.feedCut || tool.feedCut || 600, plunge: params.feedPlunge || tool.feedPlunge || 200,
  };
  const worthLifting = Math.max(2, (HOP_SECONDS + (entryGapOf(params) * 60) / feeds.plunge) * (feeds.cut / 60));
  const ground = {
    needs: (slope) => stepFor(slope, rounding, cusp), chord: Math.sqrt(8 * rounding * cusp), rounding, contours, thick, light,
  };
  // the rings of a level, and each of them as the pieces the regions leave of it
  const ringsAt = (z) => {
    const loops = contours.at(z);
    return loops.map((loop) => {
      const { closed, open } = applyRegionsToPaths([loop], regions, { radius: r, tolerance, z });
      return {
        loop,
        pieces: [
          ...closed.map((path) => ({ path, closed: true })),
          ...open.map((path) => ({ path: metalOnLeft(path, loops), closed: false })),
        ],
      };
    });
  };
  const plan = cusp > 0
    ? planLevels({
      mesh, tool, cusp, topZ: params.topZ, floorZ,
      most: roughed ? stepdown : Math.min(stepdown, light),
      light,
      thickAt: (z) => contours.at(z).some((loop) => anyPoint(loop, (x, y, nx, ny) => thick(x, y, nx, ny, z))),
      lengthAt: (z) => {
        const rings = ringsAt(z).flatMap(({ pieces }) => pieces).map((piece) => stepsAlong(piece, z, Infinity, ground, 1.5));
        return (over) => rings.reduce((sum, ring) => sum + lengthNeeding(ring, over, worthLifting), 0);
      },
      // the least a cutter may stand over a floor and have the floor not hold it up
      lift: stockToLeave + SKIN + 0.001,
    })
    : depthPasses(params.topZ, floorZ, stepdown).map((z) => ({ z, over: Infinity }));

  const levels = [];
  for (const { z, over } of plan) {
    const rings = ringsAt(z).map(({ loop, pieces }) => ({
      z, loop, box: boxOf(loop),
      pieces: over < Infinity ? pieces.flatMap((piece) => stretches(stepsAlong(piece, z, over, ground), over, worthLifting)) : pieces,
    }));
    if (rings.length) levels.push({ z, region: rings.map(({ loop }) => loop), rings });
  }

  // Leads left off because they would have swung into the part or a clamp — see
  // leads.js leadRoomFor. A waterline ring's lead swings off the wall into
  // what the roughing left, and the next feature of the part may be in the way.
  // Or the billet may, where the roughing has not been (`standing`).
  const leadNotes = { gouged: 0, standing: 0 };
  const leading = lead.type !== 'none' && lead.radius > 0;
  const rooms = new Map();   // a level's keepout → its lead room, built when asked
  const leadRoomAt = (z) => {
    if (!rooms.has(z)) {
      const { region } = levels.find((l) => l.z === z);
      rooms.set(z, roomOutside(region, { stock, regions, radius: r, tolerance, notes: leadNotes }));
    }
    return rooms.get(z);
  };

  const gap = entryGapOf(params);
  const way = new Way(cl, {
    contours, levels, ceiling, regions, radius: r, tolerance, roughed, gap,
    // what the roughing leaves standing beside a wall, which a rapid keeps off
    skirt: Math.max(0.3, clear.leftover > 0 ? 0.5 : 0),
    // and what it never got to: all of the billet, for want of any roughing
    standing: standingStock({ mesh, tool, earlier, top: stock?.max?.[2] ?? params.topZ }),
    // as much of the gap as is not for its steps may be found standing and no harm done
    spare: Math.max(0, gap - clear.leftover - 0.1),
    mesh, tool,
    feeds,
  });
  let cutAnything = false;
  for (const column of orderColumns(columnsOf(levels), way)) {
    for (const strands of strandsOf(column.rings, r)) {
      while (strands.length) {
        const [strand] = strands.splice(nearestPiece(strands.map(([first]) => first), way.at()), 1);
        for (const { path, closed, z } of strand) {
          const swings = closed && leading && way.clearBeside(path, z, lead.radius);
          if (closed && leading && !swings) leadNotes.standing++;
          if (swings) {
            if (cutLoopPass(cl, path, z, z, {
              clearance, direction, lead, params, leadRoom: leadRoomAt(z),
              crossAt: ceiling, exitAt: z, link: (p, q) => way.over(p, q, z),
            })) cutAnything = true;
            continue;
          }
          if (closed) way.lap(direction === 'climb' ? reversed(path) : path, z);
          else way.span(path, z, direction === 'climb');
          cutAnything = true;
        }
      }
    }
  }

  if (leadNotes.gouged > 0 && cutAnything) {
    cl.info(`the ${lead.type} lead is left off ${plural(leadNotes.gouged, 'pass', 'passes')} `
      + 'where it would have swung into the part or a clamp — a smaller lead radius keeps it.');
  }
  if (leadNotes.standing > 0 && cutAnything) {
    cl.info(`the ${lead.type} lead is left off ${plural(leadNotes.standing, 'pass', 'passes')}: it would have gone `
      + `through metal beside the wall that ${roughed ? 'the roughing before this has not cleared' : 'nothing before this has cleared'}.`);
  }
  if (!cutAnything) {
    // see engine/regions.js regionRefusal — a picked face that leaves the
    // cutter nowhere to go is not a heights problem
    const why = regionRefusal(regions, r, tolerance);
    cl.warn(why
      ? `waterline produced no passes — ${why}`
      : 'waterline produced no passes — check Top Z and Bottom Z');
  }
  goHome(cl, clearance);
  return cl.finish();
}

/**
 * What the strategy asks about the part: where the cutter's centre may not go at
 * a height, and how high the cutter is held at a point.
 *
 * `at(z)` for a cutter with a shape is geom/level-contours.js. For a flat one the
 * silhouette offset by its radius is the same thing exactly and with true arcs, and
 * for one the exact drop cutter cannot answer for — an undercut form — it is the
 * silhouettes above, each offset by as wide as the cutter is by then.
 */
function contoursFor(mesh, tool, { stockToLeave, tolerance }) {
  const r = tool.diameter / 2;
  const shaped = tipLengthOf(tool) > 1e-6;
  if (shaped) {
    const exact = createLevelContours(mesh, tool, { skin: SKIN + stockToLeave });
    if (exact) return exact;
  }
  const silhouette = new SilhouetteStack(mesh, { tolerance });
  const offsets = new Map();     // silhouette -> what it offsets to
  const offsetOf = (shadow, radius) => {
    // `down` hands back the very array it gave last time until something new comes
    // into the band, and down a plain wall that is every level
    const key = offsets.get(shadow) ?? new Map();
    offsets.set(shadow, key);
    if (!key.has(radius)) key.set(radius, offsetLoops(shadow, radius + stockToLeave, tolerance));
    return key.get(radius);
  };
  const copyOf = (loops) => loops.map((loop) => loop.slice());
  if (!shaped) {
    const drop = createDropCutter(mesh, tool);
    return { at: (z) => copyOf(offsetOf(silhouette.down(z), r)), drop, height: drop, sink: 0 };
  }
  const steps = profileSteps(tool, 0.25);
  // `down` accumulates from the top and answers only a z below the last one, so a
  // height above the level is asked of a stack of its own, a step further up
  const stacks = steps.map(() => new SilhouetteStack(mesh, { tolerance }));
  return {
    at: (z) => {
      const pieces = [];
      steps.forEach((step, k) => {
        const shadow = stacks[k].down(z + step.dz);
        if (shadow.length) pieces.push(...offsetOf(shadow, step.radius));
      });
      return pieces.length ? unionLoops(pieces) : [];
    },
    drop: null,
  };
}

/** The same answer for the same height: the plan looks at the full laps before they are cut. */
function remembered(contours) {
  const seen = new Map();
  return {
    ...contours,
    at: (z) => {
      if (!seen.has(z)) seen.set(z, contours.at(z));
      return seen.get(z);
    },
  };
}

/**
 * (x, y, nx, ny, z) => whether more than a skin stands beside a wall where the cutter
 * comes past it at tip height z — n the way into the metal.
 *
 * A lap down a wall is as deep as it is because the roughing left three tenths of a
 * millimetre there. Where its cutter did not fit — a channel its own width, an inside
 * corner, between two bosses — it left everything, and on a stepped flank it left
 * stairs; taken a full lap at a time those were three or four times the bite they had
 * been. So its cutter, allowance and all, is stood against the wall at the same place,
 * as near as it goes at this height: where it cannot stand within its own radius of
 * here it was never here, and where what it stands on is a slope within a stair of
 * this height, what is left of the stair is.
 */
function standingBeside(mesh, tool, earlier) {
  const r = tool.diameter / 2;
  const roughs = [];
  for (const op of earlier ?? []) {
    if (op.enabled === false || !CLEARS_ALL.has(op.type) || !(op.tool?.diameter > 0)) continue;
    // held to a region, or kept off one, and nobody says where that is: nor where it has been
    if (!roomOf(op).known) continue;
    const q = op.params ?? {};
    const allowance = Math.max(0, q.stockToLeave ?? 0);
    const reach = op.tool.diameter / 2 + allowance;
    const drop = levelUnder(mesh, op);
    let stairs = q.stepdown ?? 0;
    if (op.type === 'adaptive' && q.stepUp > 0) stairs = Math.min(stairs, q.stepUp * op.tool.diameter);
    roughs.push({
      drop, reach: reach + 0.05, bottom: q.bottomZ ?? -Infinity, stairs, allowance,
      levels: q.topZ > q.bottomZ && q.stepdown > 0 ? depthLevelsFor(q, mesh, op.tool) : [],
    });
  }
  return (x, y, nx, ny, z) => roughs.every(({
    drop, reach, bottom, stairs, allowance, levels,
  }) => {
    if (z < bottom - 0.05) return true;
    // From beside a sheer wall out to where this cutter is all but over its edge —
    // and a little to either side, since next to an inside corner the way straight
    // off one wall runs along the skin on the other.
    const aside = allowance + 0.2;
    for (let out = reach - r; out <= reach + 1e-9; out += r / 6) {
      let px = x - nx * out;
      let py = y - ny * out;
      let held = drop(px, py);
      for (const s of [aside, -aside]) {
        if (!(held > z + 0.05)) break;
        px = x - nx * out - ny * s;
        py = y - ny * out + nx * s;
        held = drop(px, py);
      }
      if (held > z + 0.05) continue;
      if (!(held + stairs > z + 0.05)) return false;
      // on a floor it went down to it left its allowance and no stair, but not
      // every floor is given a level: the treads of a stair are left to the next
      return !levels.some((level) => level > held - 0.05 && level < held + allowance + 0.05)
        || Math.abs(drop(px - nx * 0.2, py - ny * 0.2) - held) > 0.01;
    }
    return true;
  });
}

/** Whether `ask(x, y, nx, ny)` is so anywhere round a loop, looked at about every `every` mm; n is to its left. */
function anyPoint(loop, ask, every = 1) {
  const pts = dense(loop, true);
  const n = pts.length / 2;
  let since = Infinity;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const dx = pts[j * 2] - pts[i * 2];
    const dy = pts[j * 2 + 1] - pts[i * 2 + 1];
    const len = Math.hypot(dx, dy);
    since += len;
    if (since < every || !(len > 1e-6)) continue;
    since = 0;
    if (ask(pts[i * 2], pts[i * 2 + 1], -dy / len, dx / len)) return true;
  }
  return false;
}

/** What a lift, a crossing and a drop come to when there is hardly any way to go, seconds. */
const HOP_SECONDS = 0.6;

/**
 * How fine a step the ground needs all along a ring at `z`, as `{ pts, closed, along, step }`:
 * for each point how far along the ring it is and the step there, Infinity where any will do.
 *
 * What the cutter stands on is asked of the drop cutter, at the ring and a pass's
 * width up the slope from it, and what counts is how far the *touch* moves between
 * the two. On a plane it moves as far as the cutter does. Rolling over the sharp top
 * edge of a wall the cutter goes through every slope there is and the touch does not
 * move at all: that edge is as finished after one pass as after ten, and stepping
 * down it finely was four fifths of a clamp part's program. Over a fillet it is in
 * between, and the arithmetic of two circles says how: the cusp between passes is
 * less by exactly the share the touch moves of what the cutter does, so the step may
 * be more by the root of it — and less in a hollow, where the touch moves further.
 *
 * @param over nobody asks about a step coarser than this, so it is not worked out further
 * @param every looked at this far apart, mm, and no nearer
 */
function stepsAlong({ path, closed }, z, over, {
  needs, chord, rounding, contours, thick, light,
}, every = 0) {
  const pts = dense(path, closed);
  const n = pts.length / 2;
  const { height, sink } = contours;
  const along = new Float64Array(n + 1);
  const steps = new Float64Array(n).fill(height ? Infinity : 0);
  let last = -Infinity;
  for (let i = 0; i < n; i++) {
    const j = i + 1 < n ? i + 1 : 0;
    const x = pts[i * 2];
    const y = pts[i * 2 + 1];
    along[i + 1] = along[i] + Math.hypot(pts[j * 2] - x, pts[j * 2 + 1] - y);
    if (!height || n < 2) continue;
    if (along[i] - last < every) { steps[i] = steps[i - 1]; continue; }
    last = along[i];
    const a = closed ? (i + n - 1) % n : Math.max(0, i - 1);
    const b = closed ? j : Math.min(n - 1, i + 1);
    const tx = pts[b * 2] - pts[a * 2];
    const ty = pts[b * 2 + 1] - pts[a * 2 + 1];
    const len = Math.hypot(tx, ty) || 1;
    const nx = -ty / len;                    // into the metal, which is on the left
    const ny = tx / len;
    const slopeAt = (e) => {
      const low = height(x + nx * (e - 0.02), y + ny * (e - 0.02));
      const high = height(x + nx * (e + 0.02), y + ny * (e + 0.02));
      return [Math.atan((high - low) / 0.04), (high + low) / 2];
    };
    const [slope, z0] = slopeAt(0.03);
    if (!(z0 > z - sink - 0.02)) continue;
    let step = needs(slope);
    if (step * 1.001 < over && rounding > 0) {
      const e = Math.max(0.05, chord * Math.cos(slope));
      const [up, z1] = slopeAt(0.03 + e);
      const cut = Math.hypot(e, z1 - z0);
      const moved = Math.hypot(e + rounding * (Math.sin(up) - Math.sin(slope)),
        z1 - z0 - rounding * (Math.cos(up) - Math.cos(slope)));
      step /= Math.sqrt(Math.max(1e-6, moved / cut));
    }
    if (step > light && over > light * 1.001 && thick(x, y, nx, ny, z)) step = light;
    steps[i] = step;
  }
  return { pts, closed, along, steps };
}

/** The stretches of a ring where a step of `over` is too coarse. */
function stretches({ pts, closed, along, steps }, over, worthLifting) {
  const n = steps.length;
  if (n < 2) return [];
  return runsOf(steps, over, along, closed, worthLifting).map((run) => {
    if (run === null) return { path: pts, closed };
    const out = [];
    for (let i = run[0]; i <= run[1]; i++) out.push(pts[(i % n) * 2], pts[(i % n) * 2 + 1]);
    return { path: out, closed: false };
  });
}

/** How long those stretches are together, mm. Getting to each is next to nothing: they lie one under another. */
function lengthNeeding({ closed, along, steps }, over, worthLifting) {
  const n = steps.length;
  const whole = along[closed ? n : n - 1];
  if (over === Infinity || n < 2) return whole;
  const at = (i) => along[i % n] + (i >= n ? along[n] : 0);
  return runsOf(steps, over, along, closed, worthLifting)
    .reduce((sum, run) => sum + (run === null ? whole : at(run[1]) - at(run[0])), 0);
}

/** A stretch shorter than this is a stray point and not ground, mm. */
const SHORTEST = 1;

/**
 * Runs of the points that need a finer step than `over` as [first, last] — `last` past
 * the end where one goes round the start of a ring — with the gaps not worth a lift
 * closed; [null] when that is the whole ring.
 */
function runsOf(steps, over, along, closed, gapWorth) {
  const n = steps.length;
  const wanted = steps.map((step) => (step * 1.001 < over ? 1 : 0));
  const total = along[n];
  const at = (i) => along[i % n] + (i >= n ? total : 0);
  let start = 0;
  if (closed) {
    while (start < n && wanted[start]) start++;
    if (start === n) return [null];
  }
  const runs = [];
  for (let k = 0; k < n; k++) {
    const i = start + k;
    if (!wanted[i % n]) continue;
    const last = runs[runs.length - 1];
    if (last && last[1] === i - 1) last[1] = i; else runs.push([i, i]);
  }
  const merged = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && at(run[0]) - at(last[1]) < gapWorth) last[1] = run[1]; else merged.push(run);
  }
  if (closed && merged.length) {
    const first = merged[0];
    const last = merged[merged.length - 1];
    if (total - (at(last[1]) - at(first[0])) < gapWorth) {
      if (merged.length === 1) return [null];
      merged.shift();
      last[1] = first[1] + n;
    }
  }
  return merged.filter(([a, b]) => at(b) - at(a) >= SHORTEST);
}

/** A path with no two points further apart than half a millimetre. */
function dense(path, closed) {
  const n = path.length / 2;
  const out = [];
  for (let i = 0; i < n; i++) {
    const x = path[i * 2];
    const y = path[i * 2 + 1];
    out.push(x, y);
    if (!closed && i === n - 1) break;
    const j = (i + 1) % n;
    const dx = path[j * 2] - x;
    const dy = path[j * 2 + 1] - y;
    const parts = Math.ceil(Math.hypot(dx, dy) / 0.5);
    for (let k = 1; k < parts; k++) out.push(x + (dx * k) / parts, y + (dy * k) / parts);
  }
  return out;
}

/** A span the region clipper cut out of a ring, turned to run with the metal on its left as the ring does. */
function metalOnLeft(path, loops) {
  const k = Math.max(0, Math.floor(path.length / 4) - 1) * 2;
  const dx = path[k + 2] - path[k];
  const dy = path[k + 3] - path[k + 1];
  const len = Math.hypot(dx, dy) || 1;
  const x = (path[k] + path[k + 2]) / 2 - (dy / len) * 0.02;
  const y = (path[k + 1] + path[k + 3]) / 2 + (dx / len) * 0.02;
  return pointInLoops(loops, x, y) ? path : reversed(path);
}

function reversed(path) {
  const out = new Array(path.length);
  for (let i = 0, j = path.length - 2; j >= 0; i += 2, j -= 2) { out[i] = path[j]; out[i + 1] = path[j + 1]; }
  return out;
}

function boxOf(loop) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (let i = 0; i < loop.length; i += 2) {
    if (loop[i] < x0) x0 = loop[i];
    if (loop[i] > x1) x1 = loop[i];
    if (loop[i + 1] < y0) y0 = loop[i + 1];
    if (loop[i + 1] > y1) y1 = loop[i + 1];
  }
  return [x0, y0, x1, y1];
}

/**
 * Chain each level's rings into columns: the same feature's ring at one depth
 * after another, top to bottom.
 *
 * The keepout only grows on the way down, so which ring is under which is not a
 * guess: round the outside of something the ring above lies inside the ring below,
 * and in a pocket the other way about. Where one ring runs into one ring it is the
 * same column. Where two run together, or one comes apart, the feature has changed:
 * a new column starts there, and waits for the ones it came from — cut before them
 * it would meet what they have not taken off yet.
 *
 * @returns [{ rings, after }] — `after` the columns that have to be cut first
 */
function columnsOf(levels) {
  const columns = [];
  let above = [];
  for (const { rings } of levels) {
    for (const ring of rings) {
      ring.hole = loopArea(ring.loop) < 0;
      ring.from = above.filter((up) => up.hole === ring.hole
        && (ring.hole ? inside(ring, up) : inside(up, ring)));
      for (const up of ring.from) up.into = (up.into ?? 0) + 1;
    }
    for (const ring of rings) {
      const [up] = ring.from;
      if (ring.from.length === 1 && up.into === 1) {
        ring.column = up.column;
      } else {
        ring.column = { rings: [], after: new Set(ring.from.map((u) => u.column)) };
        columns.push(ring.column);
      }
      ring.column.rings.push(ring);
    }
    above = rings;
  }
  return columns;
}

/** Whether ring `a` lies inside ring `b`. The two may touch — a wall is the same line at every height. */
function inside(a, b) {
  const slack = 0.05;
  if (a.box[0] < b.box[0] - slack || a.box[1] < b.box[1] - slack
    || a.box[2] > b.box[2] + slack || a.box[3] > b.box[3] + slack) return false;
  // most of a few points of it, since any one of them may be on the line they share
  const n = a.loop.length / 2;
  let within = 0;
  let asked = 0;
  for (let k = 0; k < 9; k++) {
    const i = Math.floor((k * n) / 9) * 2;
    const x = a.loop[i];
    const y = a.loop[i + 1];
    asked++;
    if (pointInLoops([b.loop], x, y) || onLine(b.loop, x, y, slack)) within++;
  }
  return within * 2 > asked;
}

function onLine(loop, x, y, slack) {
  const n = loop.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = loop[i * 2]; const ay = loop[i * 2 + 1];
    const dx = loop[j * 2] - ax; const dy = loop[j * 2 + 1] - ay;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq > 0 ? ((x - ax) * dx + (y - ay) * dy) / lenSq : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    if (Math.abs(ax + dx * t - x) <= slack && Math.abs(ay + dy * t - y) <= slack) return true;
  }
  return false;
}

/**
 * A column's pieces in batches that have to be cut one after the other, each batch
 * as strands that need not be: the stretches of the levels between two full laps, one
 * below another. A ring with a ramp on one side and a dome on the other has a stretch
 * on each at every such level, and taken level by level the tool crosses the part twice
 * for each of them.
 */
function* strandsOf(rings, radius) {
  let strands = [];
  for (const { z, pieces } of rings) {
    const here = pieces.map((piece) => ({ ...piece, z, box: boxOf(piece.path) }));
    const under = here.map((piece) => strands.filter((strand) => (
      nearEachOther(strand[strand.length - 1], piece, 2 * radius))));
    const plain = here.every(({ closed }) => !closed)
      && under.every((found) => found.length < 2)
      && new Set(under.flat()).size === under.flat().length;
    // a full lap, or stretches running together or coming apart: what is above it first
    if (!plain && strands.length) { yield strands; strands = []; }
    here.forEach((piece, i) => {
      const [strand] = plain ? under[i] : [];
      if (strand) strand.push(piece); else strands.push([piece]);
    });
    if (here.some(({ closed }) => closed)) { yield strands; strands = []; }
  }
  if (strands.length) yield strands;
}

/** Whether two paths come within `reach` of each other. */
function nearEachOther(a, b, reach) {
  if (a.box[0] > b.box[2] + reach || b.box[0] > a.box[2] + reach
    || a.box[1] > b.box[3] + reach || b.box[1] > a.box[3] + reach) return false;
  const stride = (path) => Math.max(1, Math.floor(path.length / 2 / 60)) * 2;
  for (let i = 0; i < a.path.length; i += stride(a.path)) {
    for (let j = 0; j < b.path.length; j += stride(b.path)) {
      if (Math.hypot(a.path[i] - b.path[j], a.path[i + 1] - b.path[j + 1]) < reach) return true;
    }
  }
  return false;
}

/** The columns, whichever is nearest the tool next, none before the ones it came out of. */
function* orderColumns(columns, way) {
  const left = new Set(columns);
  const cutting = (column) => column.rings.find((ring) => ring.pieces.length > 0);
  // one with nothing to cut holds nothing up
  while (left.size) {
    let best = null;
    let bestD = Infinity;
    const at = way.at();
    for (const column of left) {
      if ([...column.after].some((c) => left.has(c))) continue;
      const first = cutting(column);
      if (!first) { best = column; break; }
      const d = at ? Math.min(...first.pieces.map(({ path }) => distanceTo(path, at))) : 0;
      if (d < bestD) { bestD = d; best = column; }
    }
    left.delete(best);
    yield best;
  }
}

function distanceTo(path, [x, y]) {
  let best = Infinity;
  for (let i = 0; i < path.length; i += 2) best = Math.min(best, (path[i] - x) ** 2 + (path[i + 1] - y) ** 2);
  return Math.sqrt(best);
}

function nearestPiece(pieces, at) {
  if (!at || pieces.length < 2) return 0;
  let best = 0;
  let bestD = Infinity;
  pieces.forEach(({ path, closed }, i) => {
    const d = closed ? distanceTo(path, at) : Math.min(
      Math.hypot(path[0] - at[0], path[1] - at[1]),
      Math.hypot(path[path.length - 2] - at[0], path[path.length - 1] - at[1]));
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

/**
 * The tool on its way round: every ring and stretch is handed to this, and it finds
 * how to get there from wherever the last one ended.
 *
 * Down the surface where that is the quicker way and the part is not in it, which
 * from one ring to the next below it is nearly always; up, across and back down
 * otherwise, at the height the part and what the roughing left on it make it.
 */
class Way {
  constructor(cl, given) {
    this.cl = cl;
    Object.assign(this, given);
    const { contours, mesh, tool, skirt } = given;
    this.drop = contours.drop;
    // a rapid stands off a wall by what may still be standing on it
    this.wide = this.drop ? createDropCutter(mesh, grownTool(tool, skirt).tool) : null;
    // And from ring to ring it may come as near the surface as they do, which is by their
    // chords nearer than it can stand. Held to the cutter itself the very place a ring
    // ended at was inside a sheer wall, and every step to the next one went over the top.
    const { tool: slim, up } = thinned(tool, contours.sink > 0 ? 2 * SKIN : given.tolerance);
    const near = this.drop ? createDropCutter(mesh, slim) : null;
    this.near = near && ((x, y) => near(x, y) - up);
    this.linker = this.drop ? null : zLevelLinker(given.levels, {
      entryGap: given.gap, ceiling: given.ceiling, probeStep: Math.max(given.tolerance * 4, given.radius / 2, 0.05),
    });
    const avoid = given.regions?.avoid?.length ? offsetLoops(given.regions.avoid, given.radius, given.tolerance) : [];
    // everywhere the tool may go: all there is but the clamps and the regions to be left alone
    this.allowed = avoid.length ? [[-FAR, -FAR, FAR, -FAR, FAR, FAR, -FAR, FAR], ...avoid] : null;
  }

  at() {
    return this.cl.count > 0 ? lastXY(this.cl) : null;
  }

  /** Once round a closed loop at `z`, from the point of it nearest the tool. */
  lap(loop, z) {
    const { cl } = this;
    const path = startNearest(loop, this.at());
    const n = path.length / 2;
    const down = this.stepDown(path[0], path[1], z);
    if (!(down > 0)) {
      for (let i = 1; i <= n; i++) cl.cut(path[(i % n) * 2], path[(i % n) * 2 + 1], z);
      return;
    }
    // Standing over the loop and `down` above it: on a wall there is no slope to
    // come down, so the first stretch of the lap is one, and is cut again at the end.
    const run = Math.min(RAMP_RUN * down, lengthOf(path) / 4);
    let gone = 0;
    let i = 0;
    let x = path[0];
    let y = path[1];
    for (; gone < run - 1e-9; i++) {
      const bx = path[((i + 1) % n) * 2];
      const by = path[((i + 1) % n) * 2 + 1];
      const len = Math.hypot(bx - x, by - y);
      if (gone + len >= run) {
        const t = (run - gone) / len;
        x += (bx - x) * t;
        y += (by - y) * t;
        gone = run;
        break;
      }
      gone += len;
      x = bx; y = by;
      cl.cut(x, y, z + down * (1 - gone / run), FEED.RAMP);
    }
    cl.cut(x, y, z, FEED.RAMP);
    for (let k = 1; k <= n; k++) {
      const j = ((i + k) % n) * 2;
      cl.cut(path[j], path[j + 1], z);
    }
    cl.cut(x, y, z);
  }

  /** Along an open stretch at `z`, from whichever end is nearer. */
  span(path, z, backwards) {
    const at = this.at();
    const last = path.length - 2;
    const toHead = at ? Math.hypot(path[0] - at[0], path[1] - at[1]) : backwards ? 1 : 0;
    const toTail = at ? Math.hypot(path[last] - at[0], path[last + 1] - at[1]) : backwards ? 0 : 1;
    const way = toTail < toHead ? reversed(path) : path;
    const down = this.stepDown(way[0], way[1], z);
    if (down > 0) this.cl.cut(way[0], way[1], z, FEED.PLUNGE);
    for (let i = 2; i < way.length; i += 2) this.cl.cut(way[i], way[i + 1], z);
  }

  /**
   * Bring the tool to (x, y) at `z`, or to straight above it.
   * @returns how far above it was left — 0 when it is there
   */
  stepDown(x, y, z) {
    const { cl } = this;
    const from = this.at();
    const here = lastZ(cl);
    if (from && this.staysDown(from, here, x, y, z)) {
      const round = this.wayRound(from[0], from[1], x, y, here);
      if (round.length) {
        for (const [px, py] of round) cl.cut(px, py, here, FEED.LEAD);
        cl.cut(x, y, here, FEED.LEAD);
        return here - z;
      }
      const across = Math.hypot(x - from[0], y - from[1]);
      const fall = here - z;
      // a slope is come down; a wall has to be ramped down by whoever asked
      if (across >= fall || fall <= 1e-9) {
        if (this.clearLine(from[0], from[1], here, x, y, z)) {
          cl.cut(x, y, z, FEED.LEAD);
          return 0;
        }
      }
      if (across > 1e-9) cl.cut(x, y, here, FEED.LEAD);
      return fall;
    }
    const over = from ? this.over(from, [x, y], z) : this.ceiling;
    if (from && here < over - 1e-9) cl.rapid(from[0], from[1], over);
    cl.rapid(x, y, Math.max(over, from ? here : over));
    // where nothing has roughed the billet may stand over this, and the way down
    // through it is fed
    const fast = (this.metalAt(x, y, z) ?? z) + this.gap;
    if (fast < over - 1e-9) cl.rapid(x, y, fast);
    cl.cut(x, y, z, FEED.PLUNGE);
    return 0;
  }

  /** Whether the next pass is reached sooner with the tool down, and can be. */
  staysDown(from, here, x, y, z) {
    // (a height comes back from the program rounded to what a 32-bit number holds)
    if (!this.drop || here < z - 1e-5 || here - z > 4 * this.radius) return false;
    const way = this.wayRound(from[0], from[1], x, y, here);
    if (!way) return false;
    const stops = [from, ...way, [x, y]];
    let across = 0;
    for (let k = 1; k < stops.length; k++) across += Math.hypot(stops[k][0] - stops[k - 1][0], stops[k][1] - stops[k - 1][1]);
    // through metal nobody has roughed only as far as the ring it came off reaches
    if (across > this.radius && stops.some((stop, k) => k > 0 && this.metalBetween(stops[k - 1], stop, here) !== null)) return false;
    return across / (this.feeds.cut / 60) <= this.liftTakes(Math.hypot(x - from[0], y - from[1]));
  }

  /** What going up, over and back down takes, seconds. */
  liftTakes(across) {
    return HOP_SECONDS + this.gap / (this.feeds.plunge / 60) + across / 60;
  }

  /**
   * The points to go by to get from one place to another at height `z`, or null: none
   * where the straight line is clear, one to the side of it where that takes the tool
   * round a corner of the part, and along the edge of it where a clamp is in the way.
   *
   * Every ring a clamp stands on ends at the edge of it, and so does the next one down:
   * from one to the other is a step along that edge. Taken for a way across the clamp it
   * was a climb at every level.
   */
  wayRound(ax, ay, bx, by, z) {
    if (this.crossesAvoided(ax, ay, bx, by)) {
      const most = this.liftTakes(Math.hypot(bx - ax, by - ay)) * (this.feeds.cut / 60);
      const way = wayWithin(this.allowed, ax, ay, bx, by, most);
      if (!way) return null;
      const stops = [[ax, ay], ...way, [bx, by]];
      return stops.every(([x, y], k) => k === 0 || this.clearLine(...stops[k - 1], z, x, y, z)) ? way : null;
    }
    if (this.clearLine(ax, ay, z, bx, by, z)) return [];
    for (const aside of [0.25, -0.25, 0.6, -0.6]) {
      const x = (ax + bx) / 2 - (by - ay) * aside;
      const y = (ay + by) / 2 + (bx - ax) * aside;
      if (this.crossesAvoided(ax, ay, x, y) || this.crossesAvoided(x, y, bx, by)) continue;
      if (this.clearLine(ax, ay, z, x, y, z) && this.clearLine(x, y, z, bx, by, z)) return [[x, y]];
    }
    return null;
  }

  /**
   * Whether the part leaves the straight line from one point to the other clear: no
   * deeper in it anywhere than the tool is where it stands, which on a slope may be a few
   * microns, a level being where it is to the tolerance and no closer.
   */
  clearLine(ax, ay, az, bx, by, bz) {
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.1));
    const most = Math.min(this.tolerance, Math.max(SKIN, this.near(ax, ay) - az)) + 1e-6;
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      if (this.near(ax + (bx - ax) * t, ay + (by - ay) * t) > az + (bz - az) * t + most) return false;
    }
    return true;
  }

  crossesAvoided(ax, ay, bx, by) {
    return !!this.allowed && !segmentInLoops(this.allowed, ax, ay, bx, by, this.tolerance);
  }

  /** How high to travel from `a` to `b`, which is entered at `z`. */
  over(a, b, z) {
    if (!this.roughed || this.crossesAvoided(a[0], a[1], b[0], b[1])) return this.ceiling;
    const here = lastZ(this.cl) ?? z;
    const metal = this.metalBetween(a, b, z) ?? -Infinity;
    if (!this.drop) return Math.min(this.ceiling, Math.max(this.linker([...a, here], [...b, z]), metal + this.gap));
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.ceil(length / 0.4));
    let need = Math.min(here, z);
    for (let k = 0; k <= steps; k++) {
      const x = a[0] + ((b[0] - a[0]) * k) / steps;
      const y = a[1] + ((b[1] - a[1]) * k) / steps;
      // beside its own two walls the tool has been, or is about to come down
      const away = Math.min(k, steps - k) * (length / steps);
      const h = away > 1 ? this.wide(x, y) : this.near(x, y);
      if (h > need) need = h;
    }
    return Math.min(this.ceiling, Math.max(need, metal, z) + this.gap);
  }

  /** How high the tip has to be there to clear metal the roughing never got to, or null where at `z` it does. */
  metalAt(x, y, z) {
    const enough = z + this.spare;
    const high = this.standing.clearAt(x, y, enough);
    return high > enough ? high : null;
  }

  /** The same for the way from one place the tool has cut at to another. */
  metalBetween([ax, ay], [bx, by], z) {
    const steps = Math.max(1, Math.ceil((2 * Math.hypot(bx - ax, by - ay)) / this.radius));
    let high = null;
    for (let k = 1; k <= steps; k++) {
      high = this.metalAt(ax + ((bx - ax) * k) / steps, ay + ((by - ay) * k) / steps, high ?? z) ?? high;
    }
    return high;
  }

  /** Whether the ground out to `reach` beside a ring at `z` is known to be clear, all the way round. */
  clearBeside(path, z, reach) {
    return !anyPoint(path, (x, y, nx, ny) => [0, 0.5, 1].some((share) => (
      this.metalAt(x - nx * reach * share, y - ny * reach * share, z) !== null)), this.radius / 2);
  }
}

/** The same cutter `by` thinner all round, and how much higher its tip is for it. */
function thinned(tool, by) {
  if (tool.type === 'flat') return { tool: { ...tool, diameter: tool.diameter - 2 * by }, up: 0 };
  const rounding = roundingOf(tool);
  if (!(rounding > 2 * by)) return { tool, up: 0 };
  return {
    tool: { ...tool, diameter: tool.diameter - 2 * by, ...(tool.type === 'bull' ? { cornerRadius: rounding - by } : {}) }, up: by,
  };
}

/** How far along a wall the tool ramps down for each millimetre it comes down: fifteen degrees. */
const RAMP_RUN = 4;
/** Past the end of any table, mm. */
const FAR = 1e5;

function lengthOf(loop) {
  const n = loop.length / 2;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    total += Math.hypot(loop[j * 2] - loop[i * 2], loop[j * 2 + 1] - loop[i * 2 + 1]);
  }
  return total;
}

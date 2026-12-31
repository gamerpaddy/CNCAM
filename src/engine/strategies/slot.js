// Slotting: cut a channel along a line.
//
// Every other 2.5D strategy in here is told a *region* and works out where the
// cutter may go. A slot is the other way round: the line is given — a keyway, a
// cable channel, a T-slot, a groove for a seal — and what has to be worked out
// is how to get down it without breaking the cutter.
//
// Three things make that different from tracing the line at depth, and all
// three are why slotting has its own strategy rather than being a contour with
// no offset:
//
//   * **It is a full-width cut.** A cutter in a slot is engaged on both sides
//     at once, all the way round its nose, with nowhere for the chip to go.
//     That is the heaviest thing a milling cutter ever does, and it is why the
//     depth is taken in passes and why the entry is a ramp rather than a plunge
//     — a slotting operation that plunges is an operation that breaks drills
//     disguised as end mills.
//   * **The slot may be wider than the cutter.** A 10mm slot with a 6mm cutter
//     is three lanes: down the middle, then out to each wall. Cutting the
//     middle first is what turns the two wall passes into ordinary side cuts
//     with somewhere for the chip to go.
//   * **The finished width is the point.** The outer lanes land exactly on the
//     wall, so the slot comes out the width that was asked for rather than the
//     width the stepover happened to reach.
//
// The line comes from an imported DXF where there is one — a slot centreline is
// a thing you draw, not a thing the solid has an outline of — and from the
// part's own boundaries where there is not.

import { CLBuilder, FEED, lastXY, lastZ } from '../cl.js';
import { plural, pluralEs } from '../text.js';
import { offsetLoops, clipOpenPaths, loopToOpenPath } from '../../geom/clipper.js';
import { segmentInLoops } from '../../geom/inside.js';
import { silhouetteAbove } from '../../geom/silhouette.js';
import { depthPasses, stockReach } from '../stock.js';
import {
  orderByProximity, startNearest, rampSlopeFor, cutLoopWithRamp, cutSpanWithRamp, SteepRamps,
} from '../linking.js';
import { orientLoop } from '../leads.js';
import { applyRegionsToPaths, regionsActive } from '../regions.js';
import { entryPlane, crossingPlane, goHome, EntrySurface } from '../heights.js';
import { applyCutting } from '../cutting.js';
import { mergeTolerance } from '../simplify.js';
import { splitBoundaries } from './chamfer.js';

export function generateSlot({
  mesh, tool, params, regions, drawing, stock, fixtures,
}) {
  const clearanceZ = params.clearanceHeight;
  const tolerance = params.tolerance ?? 0.01;
  const direction = params.direction ?? 'climb';
  const rampAngle = params.rampAngle ?? 0;
  const diameter = Math.max(0.01, tool.diameter);
  const r = diameter / 2;

  // Stock to leave, which a slot has two places to put and the panel offers as
  // one number — the same number every other strategy here means by it, so it
  // is the same distance from the finished surface in both: the floor stops
  // that far above Bottom Z, and the outermost lane stops that far short of
  // each wall. Slotting read neither, so an operation asked to rough a channel
  // out and leave 0.3mm all round cut it to size and left the finishing pass
  // nothing to do.
  //
  // A slot no wider than the cutter has no wall allowance available — the cut
  // is full width by definition — so there the number applies to the floor
  // alone rather than being quietly rounded up into a slot 0.6mm narrow.
  const allowance = Math.max(0, params.stockToLeave ?? 0);
  const floorZ = params.bottomZ + allowance;

  // how high a pass has to go to reach the next one — see engine/heights.js
  const crossAt = crossingPlane(params, stock, fixtures);

  // The centrelines come off the same silhouette contouring uses, at the same
  // tolerance, so they carry the same crowd of near-collinear points. Every
  // other strategy that traces them collapses that on the way out; this one did
  // not, and posted seven G1s where a contour of the identical loop posted one.
  const cl = new CLBuilder().simplify(mergeTolerance(tolerance));
  cl.toolChange(tool.number);
  applyCutting(cl, { params }, tool);

  const asked = Math.max(0, params.slotWidth ?? 0);
  const width = asked > 0 ? asked : diameter;
  if (width < diameter - 1e-6) {
    cl.warn(`a ${width}mm slot cannot be cut with a ⌀${diameter} cutter — the slot is `
      + 'never narrower than the tool that makes it');
    return cl.finish();
  }
  if (!(params.topZ > params.bottomZ + 1e-6)) {
    cl.warn('the slot has no depth — Top Z is the surface and Bottom Z is its floor');
    return cl.finish();
  }
  if (allowance > 0 && !(params.topZ > floorZ + 1e-6)) {
    cl.warn(`${allowance}mm to leave is the whole depth of the slot — there is `
      + 'nothing left for this pass to cut');
    return cl.finish();
  }
  if (rampAngle <= 0) {
    cl.warn('ramp angle is 0, so every pass enters by plunging into a full-width '
      + 'cut — set a few degrees unless the cutter is centre-cutting and you mean it');
  }

  const drawnPaths = drawing?.length ? drawing : null;
  if (drawing && drawing.length === 0) {
    cl.warn('the drawing has no lines in it — check the DXF imported what you expected');
    return cl.finish();
  }

  // Every lane is an offset of the whole line, so a lane count is paid for in
  // full, and the width has no upper limit in the panel: a slot typed with a few
  // zeros too many asked for tens of thousands of lanes and ran the worker out
  // of memory — which in a browser can take the tab and the session with it.
  // No lane further out than the billet reaches can cut anything, so none is
  // made past that, and the width that was asked for is said to be too much.
  let reach = Math.max(0, (width - diameter) / 2 - allowance);
  const span = stock ? Math.hypot(stock.max[0] - stock.min[0], stock.max[1] - stock.min[1]) : Infinity;
  if (reach > span) {
    cl.warn(`a ${width}mm slot is wider than the billet is across — the passes stop `
      + `${Math.round(span)}mm either side of the line, where the billet ends`);
    reach = span;
  }
  const lanes = laneOffsets(reach, Math.max(0.05, (params.stepover ?? 0.5) * diameter));
  // One line for the whole cut, read at the bottom of it — not the outline as
  // it stands at each depth.
  //
  // A slot is a channel along a line, and a line that moves as you go down is
  // not one channel. Re-reading the part's boundary at every level meant that
  // the moment the cross-section changed, the pass was following a line nothing
  // had ever cut: on the step plate the outline jumps from the 60×40 boss to
  // the 100×70 plate at Z12, and that pass rapided down to a feed plane 11mm
  // inside solid billet and then took a **13.5mm-deep full-width cut** with a
  // ⌀6 cutter. On the sloped part the line crept outward at every level and did
  // it 473 times, up to 20.8mm deep. Both reported themselves as "16 depth
  // pass(es)", one stepdown each.
  //
  // The shadow at the floor of the cut is the outline that covers all of it, so
  // every level runs down the same line and each pass takes exactly the
  // stepdown — which is what the number means and what makes the cut safe. It
  // is the same choice contour makes by default, for the same reason.
  const centres = drawnPaths
    ? drawnPaths.map(({ points, closed }) => ({ points, closed }))
    : boundaryCentres(silhouetteAbove(mesh, floorZ, { tolerance }));
  const levels = [...depthPasses(params.topZ, floorZ, params.stepdown)];

  let cutAnything = false;
  // Ramps that had to come down steeper than the angle set — see SteepRamps.
  const ramps = new SteepRamps();
  // The line is fixed now, so a pass normally enters through what the level
  // above cut. This still tracks it, because the *regions* can clip a line
  // differently at different depths — a picked face, a clamp — and a span that
  // appears when a keep-out ends is untouched ground like any other.
  // See engine/heights.js EntrySurface.

  // Where the cutter centre can touch the billet at all (stockReach). A lane
  // outside it removes nothing, and with a slot wider than the cutter that is
  // most of them whenever the line runs near an edge — a 12mm slot with a ⌀3
  // cutter laid along a 40mm plate cut 224m of program, nearly all of it in the
  // air on either side. The lines are the same at every depth, so each lane is
  // made and clipped once.
  const billet = stock ? stockReach(stock, r, tolerance) : null;
  // One line at a time, all the way down, and then the next. It used to be one
  // *level* at a time across every line in the drawing: fifteen marks and
  // sixteen depths was 240 separate descents from the crossing plane, and 11m
  // of rapid to cut 13.6m of slot. A slot is finished by going down it, and the
  // only thing between one depth and the next is the stepdown — so the tool
  // stays in the slot it is cutting (see cutOne) and crosses the plate once per
  // line rather than once per line per depth.
  const orderedCentres = orderByProximity(centres.map((c) => c.points), null)
    .map((points) => centres.find((c) => c.points === points));
  for (const centre of orderedCentres) {
  const surface = new EntrySurface(params.entryTopZ ?? params.topZ, r);
  const lanePaths = lanes.map((lane) => {
    const paths = [];
    for (const shifted of shiftPath(centre.points, centre.closed, lane, tolerance)) {
      paths.push(...withinBillet(shifted, centre.closed, billet, tolerance));
    }
    return paths;
  });
  // A ring nothing clips is one cut from the top to the bottom of it — see
  // spiralDown. Lane by lane: the middle one to the floor, and the walls down
  // beside it.
  const whole = ({ points, closed }) => closed && (!regionsActive(regions) || levels.every((z) => {
    const kept = applyRegionsToPaths([points], regions, { radius: r, tolerance, z });
    return kept.closed.length === 1 && kept.open.length === 0;
  }));
  if (rampAngle > 0 && lanePaths.flat().every(whole)) {
    for (const paths of lanePaths) {
      for (const points of orderByProximity(paths.map((p) => p.points), cl.count > 0 ? lastXY(cl) : null)) {
        if (spiralDown(cl, points, {
          top: params.entryTopZ ?? params.topZ, floor: floorZ, stepdown: params.stepdown, clearanceZ,
          crossAt, rampAngle, params, direction, onSteepen: (degrees) => ramps.note(degrees),
        })) cutAnything = true;
      }
    }
    continue;
  }
  for (const z of levels) {
    surface.beginLevel();
    for (const paths of lanePaths) {
      // nearest first: a plate with six slots in it is six entries, and the
      // order the geometry came out in is not where they are
      const ordered = orderByProximity(paths.map((p) => p.points),
        cl.count > 0 ? lastXY(cl) : null);
      const byPoints = new Map(paths.map((p) => [p.points, p]));

      for (const points of ordered) {
        const { closed } = byPoints.get(points);
        // Asked at the depth this level cuts to. Without one the cleared ground
        // is read at its deepest slice, and after a facing pass that is the one
        // at the faced plane — the whole billet, cleared down to a depth the slot
        // is nowhere near finished at — so every line was clipped away as "already
        // cleared" and a slot after a face cut nothing at all, at the default
        // Top Z.
        const { closed: keptLoops, open: keptOpen } = applyRegionsToPaths(
          [points], regions, { radius: r, tolerance, z });
        // A clipped loop is not a loop any more. `applyRegionsToPaths` hands
        // the surviving spans back as open polylines — and whenever any region
        // is active it returns *everything* that way, with `closed` empty — so
        // taking only `closed` for a closed input threw the whole path away.
        // What that looked like: a slot following the part's own boundary cut
        // nothing at all the moment the setup had a clamp in it, anywhere,
        // even 500mm clear of the work, and blamed the part for having no
        // outline. Contour and engrave both cut the two lists; this cuts them
        // too.
        const pieces = [
          ...keptLoops.map((path) => ({ path, closed })),
          ...keptOpen.map((path) => ({ path, closed: false })),
        ];
        for (const piece of pieces) {
          // Where this piece's material actually starts, and how many passes it
          // takes to get down to this level from there.
          //
          // Normally one: the line was cut at the level above and the stepdown is
          // the whole of what is left. But a line that appears when the
          // cross-section changes has never been cut at all, and taking it in one
          // pass is a full-width cut as deep as the tool has been asked to go —
          // 13.5mm with a ⌀6 cutter on the step plate, 24.7mm on the sloped one,
          // both reported in the summary as "16 depth pass(es)". A slot is the
          // heaviest cut a mill makes; the depth per pass is the one promise it
          // has to keep.
          //
          // Asked of the piece that is cut, not of the line it came from: a
          // clamp's keep-out takes a bite out of the line, the level above only
          // covered the rest, and asking about the whole line read the bite as
          // ground nobody had been near — so every level came down from the top
          // of the billet again (13.7m of slot where 2.0m would do).
          const top = surface.entryFor(piece.path, piece.closed);
          let from = top;
          for (const zz of depthPasses(top, z, params.stepdown)) {
            const pass = {
              z: zz, zEntry: from, clearanceZ, crossAt, rampAngle,
              feedPlane: entryPlane(params, from, zz), direction,
              onSteepen: (degrees) => ramps.note(degrees),
            };
            from = zz;
            if (cutOne(cl, piece.path, piece.closed, pass)) {
              cutAnything = true;
              surface.covered(piece.path, piece.closed);
            }
          }
        }
      }
    }
    surface.endLevel(z);
  }
  }

  if (!cutAnything) {
    cl.warn(drawnPaths
      ? 'slotting cut nothing — every line was clipped away by the picked regions or lies off the billet'
      : 'slotting found no lines — with no drawing to follow it uses the part\'s '
        + 'own boundary at Top Z, and there is none here');
    return cl.finish();
  }
  // the passes are allowed below clearance, so the last one has to put the tool
  // back before the next operation or tool change assumes it is there
  goHome(cl, clearanceZ);
  ramps.report(cl, rampAngle);
  const wallLeft = Math.min(allowance, Math.max(0, (width - diameter) / 2));
  cl.info(`${width.toFixed(2)}mm slot with a ⌀${diameter} cutter — `
    + `${plural(lanes.length, 'lane')} × ${pluralEs(levels.length, 'depth pass')}, `
    + `${(params.topZ - floorZ).toFixed(2)}mm deep`
    + (allowance > 0
      ? `, leaving ${allowance}mm on the floor and ${wallLeft.toFixed(2)}mm on each wall`
      : ''));
  return cl.finish();
}

/**
 * Where the cutter centre runs, to leave a slot `reach` wider than itself on
 * each side.
 *
 * The middle first, then out to alternating walls. Cutting the middle first is
 * what makes the wall passes ordinary side cuts instead of two more full-width
 * ones, and landing the outermost lane *exactly* on the wall is what makes the
 * finished slot the width that was asked for rather than the width the stepover
 * happened to reach.
 */
export function laneOffsets(reach, stepover) {
  if (!(reach > 1e-6)) return [0];
  const n = Math.max(1, Math.ceil(reach / stepover));
  const out = [0];
  for (let k = 1; k <= n; k++) {
    const d = (reach * k) / n;
    out.push(-d, d);
  }
  return out;
}

/** The part's own boundaries at a level, as centrelines to run down. */
function boundaryCentres(shadow) {
  const { outers, holes } = splitBoundaries(shadow, 'all');
  return [...outers, ...holes]
    .filter(({ loop }) => loop.length / 2 >= 3)
    .map(({ loop }) => ({ points: loop, closed: true }));
}

/**
 * The part of a path that is over the billet, as `{ points, closed }` pieces.
 *
 * A path wholly over it comes back as itself, closed loops still closed; one
 * that leaves it is cut into the spans that stay.
 */
function withinBillet(points, closed, billet, tolerance) {
  if (!billet) return [{ points, closed }];
  const n = points.length / 2;
  let whole = true;
  for (let i = 0; i + 1 < n && whole; i++) {
    whole = segmentInLoops(billet, points[i * 2], points[i * 2 + 1],
      points[i * 2 + 2], points[i * 2 + 3], tolerance);
  }
  if (whole && closed && n > 2) {
    whole = segmentInLoops(billet, points[n * 2 - 2], points[n * 2 - 1], points[0], points[1], tolerance);
  }
  if (whole) return [{ points, closed }];
  return clipOpenPaths([closed ? loopToOpenPath(points) : points], billet, 'intersect')
    .map((piece) => ({ points: piece, closed: false }));
}

/**
 * The same path, moved sideways by `d`.
 *
 * Closed loops go through the offsetter, which is exact and handles a corner
 * turning into an arc or a loop vanishing. An open polyline has no inside for
 * the offsetter to work from, so it is moved along its own vertex normals —
 * good to a fraction of a millimetre for the offsets a slot uses, which are at
 * most half the difference between the slot and the cutter, and never asked to
 * survive a corner tighter than the cutter can cut anyway.
 */
function shiftPath(points, closed, d, tolerance) {
  if (Math.abs(d) < 1e-9) return [points];
  if (closed) return offsetLoops([points], d, tolerance);
  const n = points.length / 2;
  if (n < 2) return [];
  const out = new Array(points.length);
  for (let i = 0; i < n; i++) {
    const [ax, ay] = [points[Math.max(0, i - 1) * 2], points[Math.max(0, i - 1) * 2 + 1]];
    const [bx, by] = [points[Math.min(n - 1, i + 1) * 2], points[Math.min(n - 1, i + 1) * 2 + 1]];
    let nx = by - ay;
    let ny = -(bx - ax);
    const len = Math.hypot(nx, ny);
    if (len < 1e-9) { nx = 0; ny = 0; } else { nx /= len; ny /= len; }
    out[i * 2] = points[i * 2] + nx * d;
    out[i * 2 + 1] = points[i * 2 + 1] + ny * d;
  }
  return [out];
}

/** The height the tool travels at on its way to a pass at `z`. */
function homeOver(z, crossAt, clearanceZ) {
  return crossAt != null && crossAt > z + 1e-9 ? Math.min(crossAt, clearanceZ) : clearanceZ;
}

/** Straight up out of wherever the tool is, and across to (x, y). */
function travelTo(cl, x, y, home) {
  if (cl.count > 0 && lastZ(cl) < home - 1e-9) cl.rapid(...lastXY(cl), home);
  cl.rapid(x, y, home);
}

/**
 * A closed lane from the top of the metal to the floor of the slot in one go.
 *
 * A ring cut a depth at a time ramps down over the first part of a lap, goes
 * all the way round at depth, and has then been over the length of the ramp
 * twice; and because the lap ends where the ramp did and not where the ring
 * begins, the next depth climbed out of the slot and came back in for the
 * start of it. Round a small hole the ramp is longer than the hole: on the hole
 * plate and the clamp a quarter of the cutting was ramps under laps that cut
 * the same ground again, and there were 56 and 72 climbs out of the slot.
 *
 * Going down all the time costs neither. A turn drops a stepdown at the most,
 * so the metal in front of the cutter is never deeper than a depth pass takes,
 * and no more than the ramp angle allows; the lap at the bottom takes the last
 * turn's slope out of the floor.
 */
function spiralDown(cl, path, {
  top, floor, stepdown, clearanceZ, crossAt, rampAngle, params, direction, onSteepen,
}) {
  if (path.length < 6 || !(top > floor + 1e-9)) return false;
  let loop = orientLoop(path, direction, false);
  if (cl.count > 0) loop = startNearest(loop, lastXY(cl));
  const n = loop.length / 2;
  const at = (i) => [loop[(i % n) * 2], loop[(i % n) * 2 + 1]];
  let perimeter = 0;
  for (let i = 0; i < n; i++) perimeter += Math.hypot(at(i + 1)[0] - at(i)[0], at(i + 1)[1] - at(i)[1]);
  if (!(perimeter > 1e-6)) return false;
  // the depth shared out as the depth passes share it
  const turn = (top - floor) / Math.max(1, Math.ceil((top - floor) / Math.max(stepdown, 1e-6) - 1e-9));
  const ramp = rampSlopeFor(turn, perimeter, rampAngle);
  if (ramp.steepened) onSteepen?.((Math.atan(ramp.slope) * 180) / Math.PI);
  const slope = Math.min(ramp.slope, turn / perimeter);

  const [x0, y0] = at(0);
  const home = homeOver(floor, crossAt, clearanceZ);
  travelTo(cl, x0, y0, home);
  const plane = entryPlane(params, top, floor);
  if (plane != null && plane < home - 1e-9) cl.rapid(x0, y0, plane);
  cl.cut(x0, y0, top, FEED.PLUNGE);
  let z = top;
  for (let i = 0; ; i++) {
    const [ax, ay] = at(i);
    const [bx, by] = at(i + 1);
    const drop = Math.hypot(bx - ax, by - ay) * slope;
    if (drop <= 1e-12) continue;
    if (z - drop > floor + 1e-9) {
      z -= drop;
      cl.cut(bx, by, z, FEED.RAMP);
      continue;
    }
    // the floor, part way along this side, and once round at it
    const f = (z - floor) / drop;
    const fx = ax + (bx - ax) * f;
    const fy = ay + (by - ay) * f;
    cl.cut(fx, fy, floor, FEED.RAMP);
    for (let k = 1; k <= n; k++) cl.cut(...at(i + k), floor);
    cl.cut(fx, fy, floor);
    return true;
  }
}

/**
 * An open lane at one depth, entered at the end the tool is at and left at the
 * other.
 *
 * The usual ramp into an open path (linking.js cutSpanWithRamp) goes on to the
 * far end and comes all the way back, which takes the wedge under the ramp out
 * and cuts the whole of the lane twice. Where the lane is longer than two ramps
 * it is quicker to turn round at the bottom of the ramp, take the wedge out,
 * and go once along — which also leaves the tool at the end the next depth can
 * start from.
 */
function cutOpen(cl, pts, zEntry, z, rampAngle, onSteepen) {
  const emit = (x, y, zz, feed = FEED.CUT) => cl.cut(x, y, zz, feed);
  let length = 0;
  for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  const run = rampAngle > 0 ? (zEntry - z) / Math.tan((rampAngle * Math.PI) / 180) : 0;
  if (!(run > 1e-9) || length < 2 * run) {
    cutSpanWithRamp(emit, pts, zEntry, z, rampAngle, { onSteepen });
    return;
  }
  emit(...pts[0], zEntry, FEED.PLUNGE);
  const ramped = [pts[0]];
  let gone = 0;
  for (let i = 1; gone < run - 1e-9; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const side = Math.hypot(bx - ax, by - ay);
    const t = Math.min(1, (run - gone) / Math.max(side, 1e-12));
    gone += side * t;
    ramped.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
    emit(...ramped[ramped.length - 1], Math.max(z, zEntry - ((zEntry - z) * gone) / run), FEED.RAMP);
  }
  for (let i = ramped.length - 2; i >= 0; i--) emit(...ramped[i], z, FEED.LEAD);
  for (let i = 1; i < pts.length; i++) emit(...pts[i], z);
}

/**
 * One lane of one path at one depth. @returns whether anything was emitted
 *
 * A slot is the deepest thing in this app — ten passes down a 30mm channel is
 * ordinary — and it used to arrive at and leave from full clearance every one
 * of them. Measured on the sample part that was 82 climbs and 2.6m of vertical
 * rapid to cut 4.8m of slot. `crossAt` is the plane a gap above the stock,
 * which clears the whole job by construction; the passes travel at that instead
 * and `goHome` puts the tool back at the end. Fixtures in the setup take it
 * away again, because nothing here can route around a clamp.
 */
function cutOne(cl, path, closed,
  { z, zEntry, clearanceZ, crossAt, rampAngle, feedPlane, direction, onSteepen = null }) {
  const n = path.length / 2;
  const home = homeOver(z, crossAt, clearanceZ);
  // Is the tool already standing in this slot, at the depth the pass above it
  // left, over the point this one starts from? Then there is nothing to lift
  // out for: the next pass begins where the last one ended. Every pass used to
  // end with a climb to the crossing plane and begin with the same descent.
  const standingAt = (x, y) => {
    if (!(cl.count > 0)) return false;
    const [lx, ly] = lastXY(cl);
    const lz = lastZ(cl);
    return Math.hypot(lx - x, ly - y) < 1e-6 && lz <= zEntry + 1e-6 && lz >= z - 1e-6;
  };
  if (closed) {
    if (n < 3) return false;
    const loop = orientLoop(path, direction, false);
    if (!standingAt(loop[0], loop[1])) travelTo(cl, loop[0], loop[1], home);
    cutLoopWithRamp(cl, loop, zEntry, z, rampAngle, { feedPlane, onSteepen });
    return true;
  }
  if (n < 2) return false;
  let pts = [];
  for (let i = 0; i < n; i++) pts.push([path[i * 2], path[i * 2 + 1]]);
  // an open line is cut from whichever end the tool is at
  if (standingAt(pts[n - 1][0], pts[n - 1][1])) pts = pts.reverse();
  if (!standingAt(pts[0][0], pts[0][1])) {
    travelTo(cl, pts[0][0], pts[0][1], home);
    if (feedPlane != null && feedPlane > z + 1e-9) cl.rapid(pts[0][0], pts[0][1], feedPlane);
  }
  cutOpen(cl, pts, zEntry, z, rampAngle, onSteepen);
  return true;
}

// 3D finishing: ride the tool over the surface, dropping it onto the triangles so
// it follows whatever the model does — the strategy that actually finishes
// curved and sloped faces, where the Z-level ops can only leave steps.
//
// Three patterns:
//   zigzag / oneway — straight passes at one angle, typed or worked out. Simple
//     and predictable, but one direction meets every slope at a different angle,
//     so the finish varies across the part and faces crossed square to the slope
//     get a wide effective stepover. Where the rows go, where they stop and in
//     what order they are cut is surface-passes.js.
//   flow            — passes follow the surface's steepest-descent direction.
//     The tool runs down the slope rather than across it, which is how a slope
//     wants to be cut: the cusp stays even and the scallops line up with the
//     form instead of cutting across it.
//
// Points where the tool would sit above topZ or below bottomZ are treated as
// off-surface: the pass breaks there and the tool retracts rather than dragging
// through air at cutting feed.

import { CLBuilder, FEED, lastXY } from '../cl.js';
import { mergeTolerance } from '../simplify.js';
import {
  buildHeightmap, buildToolKernel, dropCutter, downhillAt, surfaceProbe,
} from '../../geom/heightmap.js';
import { createDropCutter, TOUCH } from '../../geom/drop-cutter.js';
import {
  DOING, walkLine, surveySurface, marginOf, bridgesOf, slopesOf, edgesOf, quickestAngle, spareRows, wallFeet, inFields, laidOver, straightened,
} from './surface-passes.js';
import { stockOutline } from '../stock.js';
import {
  loopsBounds, offsetLoops, intersectLoops, unionWithHoles,
} from '../../geom/clipper.js';
import { silhouetteAbove } from '../../geom/silhouette.js';
import { flatLevels } from '../../geom/mesh.js';
import {
  applyRegionsToArea, regionsActive, regionRefusal, clearedProbe,
} from '../regions.js';
import { pointInLoops, segmentInLoops, wayWithin } from '../../geom/inside.js';
import { applyCutting } from '../cutting.js';
import { standingStock, missedPlaces, noteMissed } from '../standing.js';
import {
  approach, entryPlane, entryGapOf, clearOfRoughing, roughingNote,
} from '../heights.js';

/**
 * Where a finishing pass may cut, and what it may cut at each place.
 *
 * Both finishing strategies ask the same two questions of the same part — how
 * far past it the pass may run, and whether a given (x, y) is somewhere the
 * cutter is allowed to be — and answering them twice is how two strategies come
 * to disagree about a region someone excluded. So it is answered here, once.
 *
 * @param options.radius the cutter's radius, which grows the boundary
 * @param options.heightAware the ground earlier passes cleared is *not* taken
 *   out of the window, because the caller asks about it point by point, at the
 *   height it is about to cut there — see `prepareFinish` `skipFinished`
 * @param options.edgeKnown the caller's own surface already ends where the part
 *   does: nothing is under the cutter past a radius from it, and what is under it
 *   there lies below Bottom Z. The outline says nothing more, and on a dense mesh
 *   working it out is most of the pass — 19 seconds of 24 on 131,000 triangles.
 * @param options.overhang how far past the billet the axis may go, mm. An upright cutter
 *   needs its radius there, to finish the foot of a slope that falls away to the edge, or a
 *   shelf along it narrower than that radius: held to the footprint itself, a part as large
 *   as its billet was left with up to 4mm standing along its lower edges. One that stands
 *   square to the surface has its tip on it all the way out, and would only roll over the
 *   edge, swinging the table round as it did
 * @returns null when no area is left after the region filter, else
 *   `{ area, boundary, limit, limited, box, insideArea, probeWith }` —
 *   `probeWith(surfaceAt)` is the `[x, y, z|null, offLimits]` probe over
 *   whatever drop-cutter surface the caller supplies (vertical for this
 *   strategy, the same for the 5-axis one)
 */
export function finishingWindow({
  mesh, stock, regions: given, params, radius: r, tolerance, heightAware = false, edgeKnown = false, overhang = 0,
}) {
  // What an earlier pass cleared is a fact about a *level*, and a window is flat.
  // Taken out of it as it stands, it asks the deepest level — the one that
  // claims the least after a roughing pass and the most after a facing pass,
  // where it is the whole billet and the window comes back empty (see
  // regions.js clearedProbe). A plain list of loops has no levels to ask about
  // and keeps the old meaning.
  const regions = heightAware && given?.cleared?.[0]?.loops
    ? { ...given, cleared: [] } : given;
  const boundary = params.parallelBoundary ?? 'part';
  const extra = Math.max(0, params.boundaryExtra ?? 0);
  // Machining area: the stock footprint, narrowed by any picked regions, and the
  // overhang all round it.
  const area = applyRegionsToArea(stockOutline(stock, boundary === 'stock' ? 0 : overhang), regions,
    { radius: r, tolerance });
  if (area.length === 0) return null;
  /**
   * How far past the part the pass is allowed to run.
   *
   * A drop-cutter raster follows whatever is under the tool and clamps to
   * Bottom Z where there is nothing — so on the *outside* of a part it walks
   * down the wall and then ploughs a lap round the base at Bottom Z. On inside
   * geometry that behaviour is exactly right: the tool cannot reach the corner,
   * so it goes as deep as it can and leaves the fillet, and stopping early
   * there would leave a step in the middle of a surface. Outside, there is
   * nothing under it at all — the roughing pass took that ground away — and the
   * lap is a groove cut in air that costs minutes and looks like damage.
   *
   * So the limit is a boundary rather than a depth: the part's own shadow at
   * Bottom Z, grown by the tool radius so the wall itself is still finished to
   * the bottom, plus whatever extra the user asks for.
   *
   *   part  — stay within a radius of the part (the default)
   *   stock — the old behaviour: the whole area, down to Bottom Z everywhere
   */
  let limit = null;
  let extent = null;
  if (boundary !== 'stock' && edgeKnown) {
    extent = reachOver(mesh, params.bottomZ, r + extra);
  } else if (boundary !== 'stock' && mesh?.positions?.length) {
    const shadow = silhouetteAbove(mesh, params.bottomZ, { tolerance });
    // The **outer** boundaries only, holes discarded. A pocket is a hole in the
    // shadow, and keeping it would exclude the pocket floor from the pass that
    // is there to finish it — measured: the floor of a 12mm-deep pocket stopped
    // being cut at all. What this limit is for is the ground *outside* the
    // part, and a part's outline is what says where that is.
    const outers = shadow.length ? unionWithHoles(shadow).map((region) => region.outer) : [];
    if (outers.length) limit = offsetLoops(outers, r + extra, tolerance);
  }

  const limited = regionsActive(regions);
  const box = loopsBounds(limit?.length ? intersectLoops(area, limit) : area);
  if (extent) {
    for (const k of [0, 1]) {
      box.min[k] = Math.max(box.min[k], extent.min[k]);
      box.max[k] = Math.min(box.max[k], extent.max[k]);
    }
  }

  /**
   * The same area, with its own edge counted as inside it.
   *
   * `pointInLoops` answers false for a point sitting exactly on a boundary, and
   * the raster puts points there by construction: `box` is the bounds of this
   * very area, so the first and last sample of every row land precisely on its
   * edge. Read through `area` that came back as "a region excluded this point",
   * which forbids the tool from crossing and forces a full retract — so every
   * row began and ended with a climb to clearance the moment the setup held any
   * region at all. Measured on the sample part, a clamp declared 500mm clear of
   * the work took this pass from 418mm of rapid to 7174mm.
   *
   * A hair's growth makes the edge belong to the area it is the edge of. It
   * costs an avoided island the same hair, which is nothing beside the tool
   * radius already standing off it.
   */
  const insideArea = limited ? offsetLoops(area, Math.max(tolerance, 1e-3), tolerance) : area;


  /**
   * The probe over a drop-cutter surface: `surfaceAt(x, y)` is the lowest the
   * tip may go there, −Infinity where there is nothing, and what comes back is
   * [x, y, z, offLimits] with `z === null` where there is nothing this pass may
   * cut.
   *
   * `offLimits` separates the two reasons a point can be refused, because they
   * are not equally crossable. A point with no material at it is empty air the
   * tool may drive over; a point the *region filter* rejected is part of the
   * job somebody said not to machine, and driving over it at cutting depth
   * would cut a groove across the face they excluded — with the link test
   * happily reporting that nothing was in the way.
   */
  const probeWith = (surfaceAt) => (x, y) => {
    if (limited && !pointInLoops(insideArea, x, y)) return [x, y, null, true];
    // Outside the part's own boundary there is nothing to finish. Reported as
    // *empty*, not off-limits, and the difference matters: off-limits means
    // "somebody said not to machine here", which stops the tool crossing at
    // depth. This is air. The tool may sail over it — it simply must not be
    // asked to descend to Bottom Z and cut a lap round the outside, which is
    // all this limit prevents. Marking it off-limits instead turned every gap
    // in a raster into a full retract.
    if (limit && !pointInLoops(limit, x, y)) return [x, y, null, false];
    const surface = surfaceAt(x, y);
    if (!Number.isFinite(surface) || surface > params.topZ + 1e-9) return [x, y, null, false];
    // What to do where the surface is below Bottom Z, which is the other half
    // of the same complaint. Flattening it to Bottom Z draws a plateau in mid
    // air across the middle of every pocket and a lap round the base of every
    // wall — the tool at cutting depth, in ground that is not there. Stopping
    // is what a finishing pass with a Z window means: below this, not my job.
    if (surface < params.bottomZ) {
      return boundary === 'stock' ? [x, y, params.bottomZ, false] : [x, y, null, false];
    }
    return [x, y, surface, false];
  };

  return { area, boundary, limit, limited, box, insideArea, probeWith };
}

/**
 * Everything a heightmap finishing pass needs before it chooses its paths: the
 * surface, the cutter's kernel over it, the window it may cut in, and how a
 * link between two paths is judged.
 *
 * Shared by the parallel, pencil and scallop passes. They differ in *where the
 * tool goes* and agree about *what is under it*, and a second copy of that is
 * how two finishers come to disagree about a surface. See the note in
 * geom/heightmap.js.
 *
 * @param stepOf (tool, params) => the spacing the pass will use, mm — it sizes
 *   the grid, so it is asked before the surface is built
 * @param skipFinished leave out the ground that is already at its finished
 *   height — see `sample` below. Asked by the passes that cover a whole face
 *   with path (the raster and the scallop), where re-tracing a faced top or a
 *   floor the roughing took to size is most of the program; the pencil pass
 *   follows creases and has none of that to leave out.
 * @returns the working set, or `{ cl, empty: true }` when the region filter
 *   leaves nothing to machine
 */
export function prepareFinish({
  mesh, tool, params: given, stock, regions, earlier = null,
  stepOf = (t, p) => Math.max(0.05, (p.stepover ?? 0.25) * t.diameter),
  label = 'parallel finishing', skipFinished = false,
}) {
  // clear of the steps the roughing ahead of this leaves — see heights.js
  const clear = clearOfRoughing(given, earlier);
  const { params } = clear;
  const r = tool.diameter / 2;
  const step = stepOf(tool, params);
  const tolerance = params.tolerance ?? 0.01;
  const clearance = params.clearanceHeight;
  const stockToLeave = params.stockToLeave ?? 0;
  const feedPlane = entryPlane(params, params.entryTopZ ?? params.topZ, params.bottomZ);

  const cl = new CLBuilder().simplify(mergeTolerance(tolerance));
  cl.toolChange(tool.number);
  applyCutting(cl, { params }, tool);
  roughingNote(cl, clear, params.levelOnly ? null : tool);

  // The surface is asked of the triangles (geom/drop-cutter.js). It used to be a
  // raster of them, a cell of which is what a finishing pass left on a ramp, and
  // still is for the one silhouette that is not convex: a thread mill.
  //
  // `map` is a raster all the same, for the strategies that want the lie of the
  // land rather than a height to cut at, and only built when one of them asks.
  let raster = null;
  const mapOf = () => {
    if (raster) return raster;
    const cellSize = Math.max(tolerance, Math.min(step / 8, r / 8, 0.3));
    const meshBox = boundsOf(mesh.positions);
    raster = buildHeightmap(mesh, {
      cellSize,
      bounds: {
        min: [meshBox.min[0] - r - cellSize, meshBox.min[1] - r - cellSize, meshBox.min[2]],
        max: [meshBox.max[0] + r + cellSize, meshBox.max[1] + r + cellSize, meshBox.max[2]],
      },
      floor: -Infinity,
    });
    return raster;
  };
  const exact = createDropCutter(mesh, tool);
  let kernel = null;
  const drop = exact ?? ((x, y) => {
    const map = mapOf();
    kernel ??= buildToolKernel(tool, map.cellSize, { segment: 17 });
    return dropCutter(map, kernel, x, y);
  });

  // machining area: the stock footprint, narrowed by any picked regions, and the
  // part's own boundary — shared with the 5-axis finish, see finishingWindow
  const scope = finishingWindow({
    mesh, stock, regions, params, radius: r, tolerance, heightAware: skipFinished, edgeKnown: !!exact,
    overhang: r + Math.max(0, params.boundaryExtra ?? 0),
  });
  if (!scope) {
    cl.warn(`${label} has nothing left to machine after the region filter`);
    return { cl, empty: true };
  }
  const {
    area, boundary, limit, limited, box, insideArea,
  } = scope;

  /**
   * How high the tool would have to be to pass over (x, y) without touching the
   * part — the drop-cutter surface with no Z window and no region filter on it.
   *
   * `dropCutter` already answers for the whole cutter rather than for a point,
   * so this *is* the non-gouging height and the link test below needs no fudge
   * factor on top of it. Nothing there at all reads as −∞, which is what makes
   * the empty ground either side of a part free to cross.
   */
  const surfaceAt = (x, y) => {
    const z = drop(x, y);
    return Number.isFinite(z) ? z + stockToLeave : -Infinity;
  };

  const probe = scope.probeWith(surfaceAt);

  /**
   * The ground the passes before this one have already left at the height this
   * one would cut it at — or null where there is none, which is every pass that
   * did not ask, and every first operation.
   *
   * Whether to cut a place is a question about its *height*, so it is asked here,
   * where the height is known, and not of the machining area up front, where it
   * is not. See regions.js clearedProbe for what the answer rests on.
   */
  const finished = skipFinished
    ? clearedProbe(regions, { radius: r, tolerance, bounds: box }) : null;

  /**
   * `probe`, less what is already at its finished height.
   *
   * Reported as *empty*, not off-limits: nothing is wrong with crossing it, the
   * cutter simply has nothing to take there — so a gap in the raster that this
   * leaves is crossed at the surface when it is short, and is a retract when it
   * is long, the same as every other gap in the surface.
   *
   * With the height it stands at behind it, because it may be the head of a wall:
   * left out without a word, a faced top hid the walls under it from the lap along
   * their feet, and what the roughing left on them stayed there.
   */
  const probeCut = finished
    ? (x, y) => {
      const p = probe(x, y);
      return p[2] !== null && finished(x, y, p[2]) ? [x, y, null, false, p[2]] : p;
    }
    : probe;

  /**
   * `probeCut`, and what the cutter is doing there, left in `visit.doing`.
   *
   * On the head of a wall, or against the wall below it, with nothing of the part
   * under its own axis for as far down as it could see, the cutter is passing the
   * surface and not finishing it — see surface-passes.js.
   */
  let under = null;
  const visitorOver = (ask) => {
    const visit = (x, y) => {
      visit.doing = DOING.NOTHING;
      // the window's own bounds, which `ask` only knows of where a region is set
      if (x < box.min[0] - 1e-6 || y < box.min[1] - 1e-6 || x > box.max[0] + 1e-6 || y > box.max[1] + 1e-6) return [x, y, null, false];
      const p = ask(x, y);
      if (p[2] === null) return p;
      visit.doing = DOING.FINISHING;
      if (exact && exact.touch === TOUCH.CLIFF) {
        under ??= surfaceProbe(mesh);
        const ground = Math.max(under(x, y) + stockToLeave, params.bottomZ);
        if (p[2] - ground > 1e-3) visit.doing = DOING.PASSING;
      }
      return p;
    };
    visit.doing = DOING.NOTHING;
    return visit;
  };
  const visit = visitorOver(probeCut);
  // the same over the whole surface, what is finished already among it
  const visitAll = finished ? visitorOver(probe) : visit;

  const sample = (x, y) => {
    const p = probeCut(x, y);
    return p[2] === null ? null : p;
  };

  /**
   * How much of what this pass could reach is already finished, as a share of it
   * and in mm² — asked once the pass is made, to say what it left out. A grid of
   * samples over the window rather than a count from the raster, because the
   * raster is walked coarsely and refined where the surface does something, so
   * what it happens to visit is no measure of area.
   *
   * @returns { share, area } or null when nothing was left out
   */
  const leftOut = () => {
    if (!finished) return null;
    const width = box.max[0] - box.min[0];
    const depth = box.max[1] - box.min[1];
    // about ten thousand samples, whatever the size of the part
    const pitch = Math.max(0.05, Math.sqrt((width * depth) / 10_000));
    let reachable = 0;
    let done = 0;
    for (let y = box.min[1] + pitch / 2; y < box.max[1]; y += pitch) {
      for (let x = box.min[0] + pitch / 2; x < box.max[0]; x += pitch) {
        const p = probe(x, y);
        if (p[2] === null) continue;
        reachable++;
        if (finished(x, y, p[2])) done++;
      }
    }
    return done > 0 ? { share: done / reachable, area: done * pitch * pitch } : null;
  };

  /**
   * When the tool may cross a gap instead of retracting out of it.
   *
   * A finishing raster over anything but a solid block breaks constantly — a
   * bore, a step, the air either side of the part — and every break used to be
   * a retract to clearance and a plunge back in. On a part with a few features
   * that is hundreds of them, and most cross ground the cutter is already
   * above: there is a hole in the part and the tool is asked to climb 30mm to
   * go round the outside of it.
   *
   * So a gap is crossed at cutting feed when the highest thing under it is
   * below both ends — the tool is already clear of it, and passing over costs
   * one move. `maxDistance` is what keeps that from being a slow way to cross a
   * whole part: beyond it a retract and a rapid really is quicker, and the
   * threshold is in tool diameters because that is what "just round the corner"
   * scales with.
   */
  const top = Math.min(stock?.max?.[2] ?? Infinity, params.entryTopZ ?? params.topZ);
  const standing = Number.isFinite(top) && Number.isFinite(stock?.max?.[2])
    ? standingStock({ mesh, tool, earlier, top }) : null;
  const link = {
    surfaceAt,
    maxDistance: Math.max(0, params.linkDistance ?? tool.diameter * 3),
    probeStep: Math.max(Math.min(step / 8, r / 8, 0.3), tolerance * 2),
    tolerance,
    entryGap: entryGapOf(params),
    reach: r,
    // What a hop has to go over besides the part. Where nothing was roughed the
    // billet is still standing beside the ground this pass has cut, and a hop a gap
    // above the part is a rapid through it: 22mm deep on clamp1.
    standingAt: standing?.at,
    standsTo: standing ? top : -Infinity,
    /**
     * How far a link may cut into the surface on the way across before it
     * stops counting as clear of it.
     *
     * Zero is too strict to be useful: two points on the same face have the
     * surface between them bowed above the straight line by the sagitta over
     * the gap, which is a micron on anything a finishing pass meets, and a
     * link refused for a micron is a link that lifts a millimetre. The pass is
     * already chorded to `tolerance`, so a link that stays inside it cuts
     * nothing the toolpath was not allowed to cut anyway.
     *
     * It is a margin on the *straight* link, not a licence: anything that dips
     * further is not cut through but ridden over — see planLink.
     */
    sag: tolerance / 2,
    // Where the tool may be at all below clearance: what the clamps and the regions to be
    // left alone leave of the window, or null where there are none.
    allowed: limited ? insideArea : null,
    /**
     * The height this pass may cut at a place, or null where it may not cut at
     * all — the same question `probe` answers for the pass itself.
     *
     * What makes riding a link across the surface safe. `surfaceAt` knows only
     * where the material is; it does not know that this operation has a Z
     * window, a boundary and possibly a region filter, and a link that followed
     * *it* would happily cut below Bottom Z or across a face somebody excluded.
     */
    cuttableAt: (x, y) => probe(x, y)[2],
  };

  return {
    cl, clear, params, r, step, tolerance, clearance, stockToLeave, feedPlane,
    get map() { return mapOf(); },
    drop, visit, visitAll, scope, area, clearOfWall: allowanceOf(earlier), boundary, limit, limited, box, insideArea,
    surfaceAt, probe, probeCut, sample, link, leftOut, standing,
  };
}

/**
 * Say what a pass left out because the passes before it had already finished it
 * — and, where that is all of it, say that instead of "produced no passes",
 * which sends somebody to Top Z and Bottom Z for a pass that is working exactly
 * as asked.
 *
 * Nothing is said for a sliver. A pass that skips 1% of its surface has not
 * changed in any way worth a line in the operation's notes.
 *
 * @param left what `prepareFinish` `leftOut()` returned
 * @param cutAnything whether the pass has any motion at all
 * @param what the pass's name, for the sentence: "parallel finishing"
 * @param most how much of the surface has to be finished for that to be why the
 *   pass cut nothing: most of it, not some of it. One that cut nothing for another
 *   reason and happens to have skipped a corner is not out of work, it is broken
 * @returns true when it said the pass has nothing to do — the caller then has
 *   no other reason to give
 */
export function noteLeftOut(cl, left, { cutAnything, what, most = 0.5 }) {
  if (!left) return false;
  const area = Math.round(left.area);
  const share = Math.round(left.share * 100);
  if (!cutAnything) {
    if (left.share < most) return false;
    cl.warn(`${what} has nothing left to cut — the passes before it already leave `
      + `the surface it could reach (${area}mm²) at its finished height`);
    return true;
  }
  if (left.share >= 0.02) {
    cl.info(`${share}% of the surface (${area}mm²) is left out: the passes before this one `
      + 'already leave it at its finished height');
  }
  return false;
}

/** A ring well inside a cutter's edge, in its radii: what a slope touches is the edge itself. */
const TOWARDS_THE_RIM = Array.from({ length: 12 }, (_, k) => [
  0.9 * Math.cos((k * Math.PI) / 6), 0.9 * Math.sin((k * Math.PI) / 6),
]);

export function generateParallel3d({
  mesh, tool, params: given, stock, regions, earlier = null,
}) {
  const prepared = prepareFinish({
    mesh, tool, params: given, stock, regions, earlier, skipFinished: true,
  });
  if (prepared.empty) return prepared.cl.finish();
  const {
    cl, clear, params, r, step, tolerance, clearance, feedPlane, box, leftOut,
  } = prepared;
  // A pass over the floors alone, and the walls standing on them: the slopes are
  // left to a cutter that suits them. See `onlyLevel`.
  const levelOnly = params.levelOnly === true;
  let ground = null;
  const level = (x, y, z) => Math.abs(ground(x, y) + prepared.stockToLeave - z) < 1e-3;
  // Under the axis, or, on a shelf narrower than half the cutter, out towards the rim
  // of it: the wall behind keeps the axis off the shelf altogether.
  // Nothing is level at a height where the part has no level face, which is most of a
  // slope and is answered without asking what is under the cutter.
  let floors = null;
  const levelAt = (x, y, z) => {
    floors ??= new Set(flatLevels(mesh).flatMap((f) => [-2, -1, 0, 1, 2].map((d) => Math.round(f.z * 1000) + d)));
    if (!floors.has(Math.round((z - prepared.stockToLeave) * 1000))) return false;
    ground ??= surfaceProbe(mesh);
    return level(x, y, z) || TOWARDS_THE_RIM.some(([dx, dy]) => level(x + dx * r, y + dy * r, z)
      && prepared.surfaceAt(x + dx * r, y + dy * r) > z + 1e-3);
  };
  // where the roughing never was: a pass over the floors leaves that alone, and any
  // other runs into it
  const missed = missedPlaces(prepared.standing, {
    tool, leftover: clear.leftover, bottom: params.bottomZ, ground: (x, y) => (ground ??= surfaceProbe(mesh))(x, y),
  });
  const { visit, link } = levelOnly ? onlyLevel(prepared, levelAt, missed) : prepared;
  const pattern = params.pattern ?? 'zigzag';
  const oneWay = pattern === 'oneway';
  const angle = ((params.angleDeg ?? 0) * Math.PI) / 180;   // flow's, where the ground is level

  // what to say once the passes are down: what was left out as already finished,
  // or why there are none
  const wrapUp = (what) => {
    const spared = leftOut();
    noteMissed(cl, missed, { tool, leaves: levelOnly });
    if (cl.count > 0) {
      noteLeftOut(cl, spared, { cutAnything: true, what });
    } else if (!noteLeftOut(cl, spared, { cutAnything: false, what, most: levelOnly ? 0.01 : 0.5 })) {
      // see engine/regions.js regionRefusal
      const why = regionRefusal(regions, r, tolerance);
      if (why) cl.warn(`${what} produced no passes — ${why}`);
      else if (levelOnly) {
        cl.warn(`${what} found no level ground between Top Z and Bottom Z that a `
          + `⌀${tool.diameter}mm cutter fits on — a smaller one may, and with Level ground only `
          + 'off it finishes the slopes as well');
      } else cl.warn(`${what} produced no passes — check Top Z and Bottom Z`);
    }
    return cl.finish();
  };

  const survey = surveySurface({ visit, box, step });
  const edges = edgesOf(survey);
  const feet = wallFeet({ visit, survey, radius: r, tolerance });
  const context = { clearance, feedPlane, link };

  if (pattern === 'flow') {
    const state = { cutting: false, at: null, gap: false };
    emitFlowPasses(cl, {
      map: prepared.map, box, step, context, state,
      walk: { coarse: Math.min(step, r / 2), fine: Math.max(0.02, tolerance), tolerance },
      // where the cutter is finishing, and not on its way past: straight down a
      // wall is the steepest way there is
      sample: (x, y) => { const p = visit(x, y); return visit.doing === DOING.FINISHING ? p : null; },
      // where there is no slope there is nothing to follow, so flats fall back
      // to straight passes at the nominal raster angle
      flatHeading: [Math.cos(angle), Math.sin(angle)],
    });
    emitLaps(cl, feet, state, context, { visit, r });
    if (state.cutting) cl.rapid(...lastXY(cl), clearance);
    return wrapUp('follow-slope finishing');
  }

  const slopes = slopesOf(survey);
  let degrees = params.angleDeg ?? 0;
  if (params.angleAuto) {
    // A round corner leaves a cusp as tall as the rows are far apart *along the
    // surface*, and a square one a stair as tall as the ground climbs between
    // them. Either may be out by the tolerance; past that the row counts as two,
    // four or eight, and steeper than that it is a wall.
    const rounding = tool.type === 'ball' ? r : tool.type === 'bull' ? Math.min(tool.cornerRadius || 0, r) : 0;
    const round = rounding > step / 2;
    const most = round ? rowSpacing(rounding, cuspOf(rounding, step) + tolerance) : 2 * tolerance;
    const rowsFor = (climb) => {
      const wide = round ? step * Math.sqrt(1 + climb * climb) : step * climb;
      return wide <= most ? 1 : wide <= 2 * most ? 2 : wide <= 4 * most ? 4 : 8;
    };
    degrees = quickestAngle({
      survey, slopes, edges, step, rowsFor, feedCut: tool.feedCut, feedPlunge: tool.feedPlunge,
    });
  }
  const heading = (degrees * Math.PI) / 180;

  const clearOfWall = Math.min(step, prepared.clearOfWall);

  // How many rows a level floor can go without. Only behind a roughing pass that
  // left it no deeper than this cutter's radius (heights.js stepsTooTallFor says
  // what comes of more): what is wide is also what is heavy.
  const flat = prepared.drop.form?.flat ?? 0;
  const wide = Math.min((params.stepoverFlat ?? 0) * tool.diameter, 1.6 * flat);
  const roughed = clear.leftover > 0 && clear.leftover <= r;
  const every = roughed ? 2 * Math.floor(wide / step / 2 + 1e-9) : 0;
  const spare = every >= 2 ? spareRows({ survey, slopes, step, every, heading, levelAt }) : null;
  const rows = rasterRows({
    survey, visit, link, step, heading, r, tolerance, clearOfWall,
    round: !((prepared.drop.form?.flat ?? r) > r / 2), spare,
  });
  const cos = Math.cos(heading); const sin = Math.sin(heading);
  const paths = inFields(rows, {
    // to the row beside this one, not to the far end of it
    reach: Math.max(r, 4 * step, 1.5 * every * step), skip: Math.max(1, every), oneWay, along: (p) => p[0] * cos + p[1] * sin,
  });
  if (params.angleAuto && paths.length) cl.info(`the raster runs at ${degrees}\u00b0: the quickest way over this surface`);
  // On to the row beside is the raster itself and no break in it: told to come up at
  // every break, it still turns round at the end of a row with the cutter down.
  context.link = { ...link, maxDistance: Math.max(link.maxDistance, 1.5 * Math.max(1, every) * step) };
  const state = { cutting: false, at: null, gap: false };
  for (const path of paths) {
    // the first row of a field, where it starts beside a wall
    const fresh = !state.at || Math.hypot(path[0][0] - state.at[0], path[0][1] - state.at[1]) > 1.5 * step;
    const from = fresh ? besideWall(path, clearOfWall, context, visit, r) : null;
    emitPath(cl, from ? [from, ...path] : path, state, context);
  }
  emitLaps(cl, feet, state, context, { visit, r });
  if (state.cutting) cl.rapid(...lastXY(cl), clearance);
  return wrapUp('parallel finishing');
}

/**
 * The same surface with only its level ground in it: anywhere else the cutter is on
 * its way past, so the rows end at the foot of a slope as they do at a wall, and the
 * lap along the feet of the walls goes along the foot of the slope as well.
 *
 * Nor does a link ride over what is not level. What the roughing left on a slope is
 * a staircase, and a flat cutter following the slope across a gap would plough
 * through it: 12mm wide and 3mm deep behind the default rough.
 *
 * And what the roughing never got into is left alone, level or not. It stands to the
 * top of the billet, a slot as wide as the cutter and all of its depth, and a pass for
 * light cuts on floors went down it in one.
 *
 * @param missed where that is so: see standing.js missedPlaces
 */
function onlyLevel({ visit: whole, link }, levelAt, missed) {
  const visit = (x, y) => {
    const p = whole(x, y);
    visit.doing = whole.doing;
    if (p[2] === null) return p;
    const isLevel = levelAt(x, y, p[2]);
    // nothing to do there, and not a wall: a lap along the foot of one would go in
    if (isLevel && missed.at(x, y, p[2])) { visit.doing = DOING.NOTHING; return [x, y, null, false]; }
    if (visit.doing === DOING.FINISHING && !isLevel) visit.doing = DOING.PASSING;
    return p;
  };
  visit.doing = DOING.NOTHING;
  return {
    visit,
    link: {
      ...link,
      // over the top of what was left alone, and not through it
      surfaceAt: (x, y) => {
        const z = link.surfaceAt(x, y);
        return Number.isFinite(z) && levelAt(x, y, z) && missed.at(x, y, z) ? Math.max(z, link.standsTo) : z;
      },
      cuttableAt: (x, y) => { const p = visit(x, y); return visit.doing === DOING.FINISHING ? p[2] : null; },
    },
  };
}

/** The cusp a cutter of rounding radius `radius` leaves between rows `s` apart. */
function cuspOf(radius, s) {
  return radius - Math.sqrt(Math.max(0, radius * radius - (s * s) / 4));
}

/** …and the spacing that leaves a cusp of `h`. */
function rowSpacing(radius, h) {
  const k = Math.min(h, radius);
  return 2 * Math.sqrt(2 * radius * k - k * k);
}

/**
 * The rows of a raster over a surface, broken where there is nothing to finish.
 *
 * The stepover is a distance in plan, so where the rows cross a slope the cusp
 * between them is taller than on a floor. Putting further rows between them there,
 * so that no cusp came out taller than the one asked for, was tried: on test-slope
 * it brought another 1.3% of the surface within 0.02mm for 22% more time. Turning
 * the raster gets most of that for nothing (quickestAngle), and a pass that is to
 * leave one cusp everywhere is what scallop.js is.
 *
 * @param clearOfWall how far short of a wall a row stops when it runs into one.
 *   What the roughing left on the wall is as tall as the wall, and a row that runs
 *   into it square takes it over 2.6mm of its width at once with a ⌀6 cutter and
 *   0.3mm left: 26mm² of chip against the 1mm² of the row. The lap along the foot
 *   takes the same metal from the side.
 */
function rasterRows({ survey, visit, link, step, heading, r, tolerance, clearOfWall, round, spare }) {
  const { nx, ny, x0, y0, h, doing } = survey;
  const cos = Math.cos(heading); const sin = Math.sin(heading);
  const margin = marginOf(survey, Math.max(h, step / 2));
  // Holes too narrow to go into are gone over for the skin on them, and at the
  // depth of a skin a round cutter is a good deal wider than a stepover.
  const bridges = round ? bridgesOf(survey, r) : null;
  const skin = Math.min(r, Math.max(0.1, clearOfWall));
  const bridgeEvery = Math.max(1, Math.floor((1.6 * Math.sqrt(2 * r * skin - skin * skin)) / step));
  const nodeAt = (x, y) => {
    const i = Math.round((x - x0) / h);
    const j = Math.round((y - y0) / h);
    return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : j * nx + i;
  };

  /**
   * The stride a row is walked at before anything is looked at closely: half a
   * radius, since the surface a cutter rides has no feature narrower than the
   * cutter that made it, and at most a stepover, since a sliver narrower than that
   * is missed by the next row anyway. `fine` is how closely an edge is closed in on.
   */
  const walk = { coarse: Math.min(step, r / 2), fine: Math.max(0.02, tolerance), tolerance };
  // a gap this short in a row is driven over where the way is clear, rather than
  // ending the row and starting a field on the far side of it
  const across = Math.min(link.maxDistance, 2 * r);

  // the raster turned, and only as wide as what there is to finish
  let uMin = Infinity; let uMax = -Infinity; let vMin = Infinity; let vMax = -Infinity;
  for (let k = 0; k < doing.length; k++) {
    if (doing[k] !== DOING.FINISHING) continue;
    const x = x0 + (k % nx) * h; const y = y0 + Math.floor(k / nx) * h;
    const u = x * cos + y * sin; const v = -x * sin + y * cos;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  if (!(uMax >= uMin)) return [];
  // a node either way: the edge may be anywhere up to the next one
  uMin -= h; uMax += h; vMin -= h; vMax += h;

  const rows = [];
  const row = (v, line) => {
    const probeAt = (s) => {
      const u = uMin + s;
      const x = u * cos - v * sin;
      const y = u * sin + v * cos;
      const p = visit(x, y);
      if (p[2] === null) return p;
      const k = nodeAt(x, y);
      if (visit.doing === DOING.FINISHING || (k >= 0 && Math.abs(p[2] - margin[k]) <= step / 2)) {
        return spare?.(x, y, line) ? [x, y, null, false] : p;
      }
      if (k >= 0 && line % bridgeEvery === 0 && bridges?.[k] >= p[2] - step) return [x, y, Math.max(p[2], bridges[k]), false];
      return [x, y, null, false, p[2]];     // the height of what it has run into
    };
    const runs = [];
    let run = [];
    let barred = false;       // did the gap before this run hold ground nobody may cross
    let before = null;        // the break just before it
    const isWall = (gap, p) => clearOfWall > 0 && gap?.[4] > p[2] + 2 * clearOfWall;
    const close = (after) => {
      const path = shortened(run, isWall(before, run[0]) ? clearOfWall : 0,
        isWall(after, run[run.length - 1]) ? clearOfWall : 0);
      if (path.length > 1) { runs.push({ path, barred }); barred = false; }
      run = [];
    };
    walkLine(probeAt, uMax - uMin, walk, (p) => {
      if (p[2] !== null) { run.push(p); return; }
      if (run.length) close(p);
      if (p[3]) barred = true;
      before = p;
    });
    if (run.length) close(null);
    // over a hole or a slot straight on, where the straight line is clear of it all
    let last = null;
    for (const { path, barred: cutOff } of runs) {
      if (last && !cutOff) {
        const a = last.path[last.path.length - 1];
        const b = path[0];
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= across && planLink(a, b, link, Infinity)?.kind === 'cut') {
          last.path = last.path.concat(path);
          continue;
        }
      }
      last = { line, path };
      rows.push(last);
    }
  };

  const count = Math.max(0, Math.floor((vMax - vMin) / step + 1e-9));
  // the slack split between the two sides
  const first = vMin + (vMax - vMin - count * step) / 2;
  for (let n = 0; n <= count; n++) row(first + n * step, n);
  return rows;
}

/** A path less so much of it at each end; empty when nothing is left. */
function shortened(path, atStart, atEnd) {
  const trim = (points, by) => {
    let left = by;
    for (let n = 1; n < points.length; n++) {
      const [ax, ay, az] = points[n - 1];
      const [bx, by2, bz] = points[n];
      const d = Math.hypot(bx - ax, by2 - ay);
      if (d > left) {
        const t = left / d;
        return [[ax + (bx - ax) * t, ay + (by2 - ay) * t, az + (bz - az) * t], ...points.slice(n)];
      }
      left -= d;
    }
    return [];
  };
  let out = atStart > 0 ? trim(path, atStart) : path;
  if (atEnd > 0 && out.length > 1) out = trim(out.slice().reverse(), atEnd).reverse();
  return out;
}

const ROUGHING = new Set(['clear2d', 'adaptive', 'pocket']);

/** What the last roughing pass before this one was told to leave on the walls, mm. */
function allowanceOf(earlier) {
  const roughs = (earlier ?? []).filter((e) => e.enabled !== false && ROUGHING.has(e.type));
  const last = roughs[roughs.length - 1];
  return last ? Math.max(0, last.params?.stockToLeave ?? 0) * 1.2 : 0;
}

/** One path after another, the way to each of them judged as a gap — see planLink. */
export function emitPath(cl, path, state, context) {
  if (state.cutting) state.gap = true;
  for (const point of path) emitPoint(cl, point, state, context);
}

/**
 * Where to come from, or go to, at a place `p` beside a wall: out on the floor and
 * back along the wall, so that the cutter comes to it at a slant and what stands
 * on it is met a little at a time. Straight at it, 0.3mm left on a 10mm wall is
 * 26mm² of chip at once. Shorter where there is no room; null where there is none.
 *
 * @param a,b two points in the direction of travel, the wall on the right of them
 * @param way 1 to come from, −1 to go to
 */
function slant(p, a, b, way, context, visit, r, side = 1) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const tx = (b[0] - a[0]) / len; const ty = (b[1] - a[1]) / len;
  for (const back of [r, r / 2, r / 4, 0]) {
    const x = p[0] - tx * back * way - ty * (r / 4) * side;
    const y = p[1] - ty * back * way + tx * (r / 4) * side;
    const q = visit(x, y);
    if (q[2] === null || visit.doing !== DOING.FINISHING) continue;
    if (planLink(q, p, context.link, Infinity)?.kind === 'cut') return q;
  }
  return null;
}

/** The slant a row wants when it starts with a wall close along one side of it. */
function besideWall(path, close, context, visit, r) {
  if (!(close > 0) || path.length < 2) return null;
  const [p, q] = path;
  const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
  if (len < 1e-6) return null;
  for (const side of [1, -1]) {
    const w = visit(p[0] + ((q[1] - p[1]) / len) * close * side, p[1] - ((q[0] - p[0]) / len) * close * side);
    const stands = w[2] === null ? w[4] : visit.doing === DOING.PASSING ? w[2] : -Infinity;
    if (stands > p[2] + 2 * close) {
      return slant(p, p, q, 1, context, visit, r, side);
    }
  }
  return null;
}

/**
 * Laps round the feet of the walls, nearest first, each come at from the floor.
 *
 * A closed lap may start anywhere, so it starts where the tool already is; and it
 * is entered and left from a little way out on the floor, because coming down at
 * its foot is a plunge against the whole height of the wall.
 */
export function emitLaps(cl, laps, state, context, { visit, r }) {
  const left = laps.slice();
  const off = (p, a, b, way) => slant(p, a, b, way, context, visit, r);
  // where a lap may start: half way along a side with room for the slant, or at a
  // corner where it has no such side
  const starts = ({ points, closed }) => {
    if (!closed) return [[points[0], 0, 0]];
    const out = [];
    for (const room of [2 * r, r / 2, 0]) {
      for (let k = 1; k < points.length; k++) {
        const [a, b] = [points[k - 1], points[k]];
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) < room) continue;
        out.push([[(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], k, 1]);
      }
      if (out.length) break;
    }
    return out;
  };
  for (const lap of left) lap.starts = starts(lap);
  while (left.length) {
    let best = 0;
    let start = null;
    let nearest = Infinity;
    left.forEach((lap, n) => {
      for (const spot of lap.starts) {
        const d = state.at ? Math.hypot(spot[0][0] - state.at[0], spot[0][1] - state.at[1]) : 0;
        if (d < nearest) { nearest = d; best = n; start = spot; }
      }
    });
    const [{ points, closed }] = left.splice(best, 1);
    let path = points;
    if (closed) path = [start[0], ...points.slice(start[1]), ...points.slice(1, start[1]), start[0]];
    const n = path.length;
    const from = off(path[0], path[0], path[1], 1);
    const to = off(path[n - 1], path[n - 2], path[n - 1], -1);
    emitPath(cl, [...(from ? [from] : []), ...path, ...(to ? [to] : [])], state, context);
  }
}

/**
 * Slope-following passes: evenly spaced streamlines of steepest descent.
 *
 * Each pass runs *along* the slope rather than cutting across it at whatever
 * angle a fixed raster happens to make. The hard part is spacing: seeding on a
 * lattice and discarding seeds that a previous streamline already passed leaves
 * gaps far wider than the stepover, because one streamline invalidates seeds
 * across its whole length. That is a coverage hole in a *finishing* pass —
 * uncut material, not just uneven cusps.
 *
 * So seeds are placed the way Jobard & Lefer place evenly-spaced streamlines:
 * every accepted streamline offers new seeds one stepover off each flank, and a
 * streamline stops when it comes closer than half a stepover to a different
 * one. Spacing then holds across the whole surface instead of depending on
 * where the lattice happened to fall.
 */
function emitFlowPasses(cl, {
  map, box, step, sample, walk, context, state, flatHeading = [1, 0],
}) {
  const { cellSize } = map;
  const dSep = step;                       // target spacing between passes
  const dTest = step * 0.5;                // how close a pass may come to another
  const stride = Math.max(cellSize, step / 3);
  const maxSteps = Math.ceil(
    (Math.hypot(box.max[0] - box.min[0], box.max[1] - box.min[1]) / stride) * 3,
  );

  const placed = new PointIndex(dSep);
  // A queue read through an index rather than shifted: pruning at push time
  // still leaves tens of thousands of seeds on a real surface, and `shift`
  // copies the whole array every time.
  const queue = latticeSeeds(box, dSep * 2, sample);
  let head = 0;

  /**
   * How much path this pass may lay down before it is called pathological.
   *
   * Covering the area at the asked spacing takes area/dSep of path, and no
   * sane streamline field takes many times that. It is a backstop, not a
   * budget: it says so when it fires, because the alternative is what the old
   * one did — a fixed count of *queue pops*, hit long before the surface was
   * covered, which stopped the pass with a third of the part still standing
   * and nothing anywhere to say so.
   */
  const boxArea = Math.max(1, (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]));
  const lengthBudget = (boxArea / dSep) * 6;
  let laid = 0;

  const paths = [];
  while (head < queue.length && laid < lengthBudget) {
    const seed = queue[head++];
    if (placed.hasWithin(seed[0], seed[1], dSep * 0.9)) continue;

    // a streamline runs both ways from its seed: downhill to the valley and
    // uphill to the ridge, which is one continuous pass over the form
    const down = integrate(seed, 1);
    const up = integrate(seed, -1);
    const path = [...up.slice(1).reverse(), ...down];
    if (path.length < 2) continue;

    for (const [x, y] of path) placed.add(x, y);
    laid += (path.length - 1) * stride;
    paths.push(path);

    // Fresh seeds a stepover off each flank of what was just cut, tested
    // before they go on the queue as well as after they come off it. Offering
    // two per point put a quarter of a million seeds on the queue for one
    // surface, nearly all of them inside ground already cut; a stepover apart
    // is as finely as they can differ and still be separate passes.
    const seedEvery = Math.max(1, Math.round(dSep / stride));
    for (let n = 0; n < path.length; n += seedEvery) {
      const a = path[n];
      const b = path[Math.min(n + 1, path.length - 1)];
      const tx = b[0] - a[0], ty = b[1] - a[1];
      const len = Math.hypot(tx, ty);
      if (len < 1e-9) continue;
      const nx = -ty / len, ny = tx / len;
      for (const side of [1, -1]) {
        const cx = a[0] + nx * dSep * side;
        const cy = a[1] + ny * dSep * side;
        if (placed.hasWithin(cx, cy, dSep * 0.9)) continue;
        const candidate = sample(cx, cy);
        if (candidate) queue.push(candidate);
      }
    }
  }
  if (laid >= lengthBudget) {
    cl.warn('follow-slope finishing stopped at its path budget — some of the surface '
      + 'is not covered; a larger stepover or a smaller area will finish it');
  }

  const heightAt = (x, y) => sample(x, y) ?? [x, y, null, false];
  // the field was followed a third of a stepover at a time, and between two of
  // those the surface may do something
  const draped = paths.flatMap((path) => laidOver(straightened(path, Math.min(0.02, step / 20)), heightAt, walk));
  emitOrdered(cl, draped, context, state);

  function integrate(seed, sign) {
    const path = [];
    let [x, y] = seed;
    let heading = null;
    for (let n = 0; n < maxSteps; n++) {
      const point = sample(x, y);
      if (!point) break;
      // keep clear of streamlines already cut, but not of our own first steps
      if (n > 2 && placed.hasWithin(x, y, dTest)) break;
      path.push(point);

      const i = Math.round((x - map.min[0]) / cellSize);
      const j = Math.round((y - map.min[1]) / cellSize);
      const slope = downhillAt(map, i, j);
      // A flat has no downhill, but stopping dead there leaves bare patches
      // wherever a slope runs out onto a plateau; carrying the heading straight
      // on crosses the flat and picks the slope up on the far side.
      if (slope) {
        const next = [slope[0] * sign, slope[1] * sign];
        // Downhill that points back the way we came is the bottom of the slope
        // being followed, and there is nothing beyond it to follow.
        //
        // Without this the pass turned round and walked back over itself. It
        // happens wherever a plateau meets a descent — the flat carries the
        // heading straight on, the tool crosses onto the skirt of the dome, and
        // steepest descent there points radially *outward*, which is where it
        // has just come from. Measured on the slope part: one pass 823mm long
        // on a part 116mm across the diagonal, and 2.2x the raster's cutting
        // distance laid down over *less* of the surface than the raster covered.
        if (heading && next[0] * heading[0] + next[1] * heading[1] <= 0) break;
        heading = next;
      // Starting on a flat is not a reason to give up — a plateau still needs
      // finishing, and with no gradient to follow a straight pass is what it
      // wants. Without this, flat areas are simply left uncut.
      } else if (!heading) heading = [flatHeading[0] * sign, flatHeading[1] * sign];
      x += heading[0] * stride;
      y += heading[1] * stride;
    }
    return path;
  }
}

/**
 * Emit streamlines nearest-first, keeping the tool down between them where it
 * can stay down.
 *
 * Two things the old emitter did not do, both of them the raster's own
 * behaviour applied here. Each pass got a fresh emitter state and a retract to
 * clearance after it, so a surface needing 900 streamlines got 900 full
 * retract-and-plunge cycles — on the slope part, 59m of rapid and 13m at plunge
 * feed, about half the cycle time, to cut 48m. And the passes came out in seed
 * order, which is the order a lattice sorted by height happens to fall in, so
 * consecutive passes were a median of 24mm apart with nothing linkable between
 * them.
 *
 * Ordered end-to-end, most links are a stepover long and `planLink` keeps the
 * tool in the cut across them, exactly as it does between raster lines.
 * Reversing a pass to put its near end first is free: a finishing pass over a
 * form has no preferred direction, which is why the raster zig-zags.
 */
export function emitOrdered(cl, paths, { clearance, feedPlane, link }, carried = null) {
  if (paths.length === 0) return;
  const used = new Uint8Array(paths.length);
  // a caller with more to cut afterwards carries the state on itself
  const state = carried ?? { cutting: false, at: null, gap: false };
  let at = null;

  for (let emitted = 0; emitted < paths.length; emitted++) {
    let best = -1;
    let bestDistance = Infinity;
    let flip = false;
    for (let i = 0; i < paths.length; i++) {
      if (used[i]) continue;
      if (!at) { best = i; flip = false; break; }
      const path = paths[i];
      const head = path[0];
      const tail = path[path.length - 1];
      const dh = (head[0] - at[0]) ** 2 + (head[1] - at[1]) ** 2;
      const dt = (tail[0] - at[0]) ** 2 + (tail[1] - at[1]) ** 2;
      const d = Math.min(dh, dt);
      if (d < bestDistance) { bestDistance = d; best = i; flip = dt < dh; }
    }
    if (best < 0) break;
    used[best] = 1;
    const path = flip ? [...paths[best]].reverse() : paths[best];
    emitPath(cl, path, state, { clearance, feedPlane, link });
    at = path[path.length - 1];
  }
  if (!carried && state.cutting) cl.rapid(...lastXY(cl), clearance);
}

/** Coarse starting seeds, highest first so passes begin on ridges. */
function latticeSeeds(box, spacing, sample) {
  const seeds = [];
  for (let y = box.min[1]; y <= box.max[1] + 1e-9; y += spacing) {
    for (let x = box.min[0]; x <= box.max[0] + 1e-9; x += spacing) {
      const point = sample(x, y);
      if (point) seeds.push(point);
    }
  }
  return seeds.sort((a, b) => b[2] - a[2]);
}

/** Bucketed 2D points, for "is anything already within d of here?". */
class PointIndex {
  constructor(cell) {
    this.cell = cell;
    this.buckets = new Map();
  }

  add(x, y) {
    const key = Math.floor(x / this.cell) * 2097152 + Math.floor(y / this.cell);
    let bucket = this.buckets.get(key);
    if (!bucket) { bucket = []; this.buckets.set(key, bucket); }
    bucket.push(x, y);
  }

  hasWithin(x, y, distance) {
    const gi = Math.floor(x / this.cell);
    const gj = Math.floor(y / this.cell);
    const limit = distance * distance;
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const bucket = this.buckets.get((gi + di) * 2097152 + gj + dj);
        if (!bucket) continue;
        for (let n = 0; n < bucket.length; n += 2) {
          const dx = bucket[n] - x;
          const dy = bucket[n + 1] - y;
          if (dx * dx + dy * dy < limit) return true;
        }
      }
    }
    return false;
  }
}

/**
 * Take the raster one sample at a time, keeping the tool down wherever it can
 * stay down.
 *
 * `state` is { cutting, at, gap }: whether the tool is in the cut, the last
 * point it actually cut, and whether anything has been skipped since. It is
 * carried across raster lines on purpose — see the note at the call site.
 *
 * @param p [x, y, z] with `z === null` where there is nothing to cut
 */
function emitPoint(cl, p, state, { clearance, feedPlane = null, link = null }) {
  if (p[2] === null) {
    if (state.cutting) {
      state.gap = true;
      if (p[3]) state.gapOffLimits = true;
    }
    return;
  }
  // A raster follows the surface, and where the surface is a wall, following it
  // is a plunge. Every other strategy says so by emitting FEED.RAMP, which is
  // how `feedRate` knows to hold the *vertical* component to the plunge feed;
  // a raster emitted every sample as a plain cut, so a ball nose went down a
  // 9mm pocket wall at the full 800mm/min against a plunge feed of 250. The
  // class costs nothing where the descent is shallow — feedRate hands a
  // near-level ramp the cutting feed back — so it is asked of every sample
  // rather than of a threshold nobody would know how to set.
  const follow = (x, y, z) => {
    cl.cut(x, y, z, z < state.at[2] - 1e-9 ? FEED.RAMP : FEED.CUT);
    state.at = [x, y, z];
  };
  if (!state.cutting) {
    approach(cl, p[0], p[1], p[2], { clearance, feedPlane });
  } else if (!state.gap) {
    follow(p[0], p[1], p[2]);
  } else {
    const plan = state.gapOffLimits ? null : planLink(state.at, p, link, clearance);
    if (plan?.kind === 'cut') {
      // straight over: the whole cutter clears everything between, so the move
      // gouges nothing and the tool never leaves the cut
      follow(p[0], p[1], p[2]);
    } else if (plan?.kind === 'ride') {
      // over the surface itself rather than over the top of it — the ground
      // between is the same face this pass is finishing, so the tool stays in
      // the cut and finishes it on the way past
      for (const q of plan.points) follow(q[0], q[1], q[2]);
      follow(p[0], p[1], p[2]);
    } else if (plan?.kind === 'hop') {
      // just over whatever is in the way, and no further
      cl.rapid(state.at[0], state.at[1], plan.z);
      for (const [x, y] of plan.via) cl.rapid(x, y, plan.z);
      cl.rapid(p[0], p[1], plan.z);
      cl.cut(p[0], p[1], p[2], FEED.PLUNGE);
    } else {
      cl.rapid(...lastXY(cl), clearance);
      approach(cl, p[0], p[1], p[2], { clearance, feedPlane });
    }
  }
  state.cutting = true;
  state.at = p;
  state.gap = false;
  state.gapOffLimits = false;
}

/**
 * How to get from one point to the next across a break in the surface:
 * straight over it, a hop just clear of it, or out to clearance.
 *
 * The ground is measured **along the move itself**, not at the samples that
 * were skipped: those lie on the raster lines and the link cuts the corner
 * between two of them, so it passes over ground none of them stands on.
 * Checking the wrong ground is worse than not checking — it would be a gouge
 * with a test in front of it. `surfaceAt` gives the height the whole cutter
 * needs at a place, so the comparison is the non-gouging condition itself.
 *
 * Three outcomes rather than two, and the middle one is the one that matters.
 * A pass-or-retract test has to be answered by the single highest point under
 * the link, and at a break the link runs *along the edge of the part*, where
 * the surface wobbles above the straight line between the two ends by microns.
 * So the answer was almost always "retract", and the tool climbed thirty
 * millimetres to clear a bump it could have stepped over. Lifting to just above
 * whatever is actually in the way costs one entry gap and keeps the shape of
 * the link honest: it is exactly as high as it needs to be.
 *
 * The fourth outcome, and on a slope-following pass the commonest one, is to
 * *ride* the surface across. Two passes that end a stepover apart at different
 * heights have nothing standing between them — the ground under the link is
 * below both ends — and yet the straight line from one to the other cuts the
 * corner off the slope they are both on, by a tenth of a millimetre on the test
 * part. That is a gouge, so the link was lifted over it: 351 hops, each one a
 * rapid up, a rapid across and a plunge back in, to cross three quarters of a
 * millimetre of the face the pass is finishing anyway. Following the surface
 * instead costs a handful of cutting moves, cuts nothing that is not being
 * finished, and never leaves the material.
 *
 * None of it may be over a clamp or a region to be left alone. The rows that meet one
 * stop at its edge, and where the edge bends the straight line from the end of one row
 * to the start of the next cuts the corner off it: 3.8mm into a clamp, at rapid, on a
 * coarse raster beside one. The way is then along the edge, where that is a short way
 * round, and over the top at clearance where it is not.
 *
 * @returns { kind: 'cut' } | { kind: 'ride', points } | { kind: 'hop', z, via }
 *   | null to retract
 */
function planLink(from, to, link, clearance) {
  if (!link || !from || !(link.maxDistance > 0)) return null;
  const distance = Math.hypot(to[0] - from[0], to[1] - from[1]);
  if (!(distance <= link.maxDistance)) return null;
  let via = [];
  if (link.allowed && distance > 1e-9
    && !segmentInLoops(link.allowed, from[0], from[1], to[0], to[1], link.tolerance)) {
    via = wayWithin(link.allowed, from[0], from[1], to[0], to[1], link.maxDistance);
    if (!via) return null;
  }
  const legs = legsOf(from, via, to);
  const length = legs.reduce((sum, leg) => sum + leg.length, 0);

  let peak = -Infinity;      // highest ground under the link, absolutely
  let clears = true;         // …and does the straight move stay above all of it
  // …to within what the path is chorded to anyway — see `sag` at the call site
  const sag = Math.max(1e-6, link.sag ?? 0);
  // as close together on the way down a wall as along a floor
  const steps = Math.max(2, Math.ceil(length / link.probeStep), Math.min(400, Math.ceil(Math.abs(to[2] - from[2]) / 0.1)));
  for (const leg of legs) {
    const count = Math.max(1, Math.ceil(length > 0 ? (steps * leg.length) / length : steps));
    for (let i = 0; i <= count; i++) {
      const t = i / count;
      const under = link.surfaceAt(leg.a[0] + (leg.b[0] - leg.a[0]) * t, leg.a[1] + (leg.b[1] - leg.a[1]) * t);
      if (under > peak) peak = under;
      if (under > leg.a[2] + (leg.b[2] - leg.a[2]) * t + sag) clears = false;
    }
  }
  if (clears || !Number.isFinite(peak)) {
    return via.length ? { kind: 'ride', points: legs.slice(1).map((leg) => leg.a) } : { kind: 'cut' };
  }

  // Nothing between the two ends stands above the higher of them, so the tool
  // does not have to come out of the cut to get across — it only has to stop
  // pretending the surface is a straight line.
  if (peak <= Math.max(from[2], to[2]) + sag) {
    const points = ridePath(legs, link, length / steps);
    if (points) return { kind: 'ride', points };
  }

  const z = Math.max(peak, standingOver(legs, peak, link)) + link.entryGap;
  // above clearance there is nothing to be gained: that *is* the retract
  return z < clearance - 1e-9 ? { kind: 'hop', z, via } : null;
}

/** The straight pieces of a way, its height going evenly from the one end to the other. */
function legsOf(from, via, to) {
  const plan = [from, ...via, to];
  const so = [0];
  for (let n = 1; n < plan.length; n++) so.push(so[n - 1] + Math.hypot(plan[n][0] - plan[n - 1][0], plan[n][1] - plan[n - 1][1]));
  const whole = so[so.length - 1];
  const at = (n) => [plan[n][0], plan[n][1], n === 0 || !(whole > 0) ? from[2] : from[2] + ((to[2] - from[2]) * so[n]) / whole];
  const legs = [];
  for (let n = 1; n < plan.length; n++) {
    legs.push({ a: at(n - 1), b: n === plan.length - 1 ? to : at(n), length: so[n] - so[n - 1] });
  }
  return legs;
}

/** How high the metal stands anywhere under the cutter on the way across, if over `peak`. */
function standingOver(legs, peak, { standingAt, standsTo = -Infinity, reach }) {
  if (!(standsTo > peak)) return peak;
  let most = peak;
  for (const { a, b, length } of legs) {
    const steps = Math.max(1, Math.ceil(length / (reach / 2)));
    for (let i = 0; i <= steps && most < standsTo; i++) {
      const t = i / steps;
      most = Math.max(most, standingAt(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t));
    }
  }
  return most;
}

/**
 * The surface between two points, as points this pass is allowed to cut — or
 * null where any of it is not, in which case the tool has to go over the top
 * after all.
 *
 * Asked of `cuttableAt` rather than of `surfaceAt`, and that is the whole
 * safety of it: below Bottom Z, outside the part's own boundary and inside an
 * avoided region all come back null, so a ride never wanders off the ground the
 * pass itself would cut.
 */
function ridePath(legs, link, stride) {
  if (!link.cuttableAt) return null;
  const points = [];
  let blocked = false;
  for (const { a, b, length } of legs) {
    if (length < 1e-9) continue;
    const before = points.length;
    walkLine((s) => {
      const x = a[0] + ((b[0] - a[0]) * s) / length;
      const y = a[1] + ((b[1] - a[1]) * s) / length;
      return [x, y, link.cuttableAt(x, y), false];
    }, length, { coarse: Math.max(link.probeStep, stride), fine: Math.max(0.02, link.tolerance), tolerance: link.tolerance },
    (p) => { if (p[2] === null) blocked = true; else points.push(p); });
    if (blocked) return null;
    // a leg starts where the one before it ended
    if (before > 0 && points.length > before) points.splice(before, 1);
  }
  // the two ends are the caller's own
  return points.slice(1, -1);
}

/** The plan bounds of every triangle that comes above `z`, grown by `by`. */
function reachOver({ positions: p, indices }, z, by) {
  const min = [Infinity, Infinity];
  const max = [-Infinity, -Infinity];
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3; const b = indices[t + 1] * 3; const c = indices[t + 2] * 3;
    if (!(Math.max(p[a + 2], p[b + 2], p[c + 2]) > z)) continue;
    for (let k = 0; k < 2; k++) {
      min[k] = Math.min(min[k], p[a + k], p[b + k], p[c + k]);
      max[k] = Math.max(max[k], p[a + k], p[b + k], p[c + k]);
    }
  }
  return { min: min.map((v) => v - by), max: max.map((v) => v + by) };
}

function boundsOf(positions) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = positions[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  return { min, max };
}

// Z-level clearing (roughing / pocket): at each depth, clear the region
// between the stock footprint and the part slice with concentric offset
// passes. This is the "remove everything that isn't part" roughing op for
// box stock — also acts as a pocket cut where the part has pockets, since
// enclosed regions of stock-minus-part get cleared too.
//
// How the levels are cut, pass by pass, is clear-levels.js, which a pocket shares.

import { CLBuilder, lastXY, lastZ } from '../cl.js';
import { plural, pluralEs } from '../text.js';
import { SteepRamps } from '../linking.js';
import { mergeTolerance } from '../simplify.js';
import { offsetLoops, diffLoops, loopArea } from '../../geom/clipper.js';
import { SilhouetteStack, silhouetteAbove } from '../../geom/silhouette.js';
import { depthLevelsFor, depthRefusal, stockOutline } from '../stock.js';
import { applyRegionsToArea, regionRefusal } from '../regions.js';
import { loopBorderedBy, distanceToLoops } from '../../geom/inside.js';
import { cutLoopPass, finishLaps } from './contour.js';
import { cutLevels, standingTop, besideRough } from './clear-levels.js';
import { roomAround, frameRound } from './clear-chain.js';
import { roomOutside } from '../leads.js';
import { applyCutting } from '../cutting.js';
import { crossingPlane, goHome } from '../heights.js';
import { Ground } from '../ground.js';
import { fluteLengthOf } from '../tool-geometry.js';

export function generateClear({
  mesh, tool, params, stock, regions, fixtures,
}) {
  const r = tool.diameter / 2;
  // At most the cutter's radius between rings, whatever was asked.
  //
  // Concentric rings further apart than that do not meet where one bends away
  // from the next — round the part where it comes close to the billet edge, in
  // the corner the two make — and a spine of stock is left standing there at
  // every level. The level below then enters over it the way it enters over
  // ground the level above has cleared: rapid to a gap above the floor, which
  // on the spine is a rapid through metal. Measured over eight parts at three
  // rotations, a 0.7×D stepover put 121 rapids through stock, the deepest
  // 11.5mm; at 0.6×D there were still some; at half the cutter, none.
  const asked = Math.max(0.1, (params.stepover ?? 0.5) * tool.diameter);
  const step = Math.min(asked, Math.max(0.1, r));
  const clearance = params.clearanceHeight;
  const tolerance = params.tolerance ?? 0.01;
  const direction = params.direction ?? 'climb';
  const lead = { type: params.leadType ?? 'none', radius: params.leadRadius ?? 0 };
  // how high a ring has to go to reach the next one — see engine/heights.js
  const crossAt = crossingPlane(params, stock, fixtures);

  // Allowed tool-centre region outer boundary: the stock footprint grown by the
  // radius, so the cutter fully clears the stock edges.
  //
  // Grown the way the part's keep-out is grown — round joins — and not as a
  // rectangle with square corners. The two are subtracted from one another
  // below, so where the part's own footprint reaches the edge of the billet
  // they have to cancel *exactly*; a square corner against a round offset
  // leaves a hairline of region behind along the whole edge, 0.03mm wide and
  // 66mm long on the test plate. That is not stock, it is the difference
  // between two ways of drawing the same boundary — and it was cut: the sliver
  // came back as a ring of its own, took a lead-in arc, and the arc plunged the
  // cutter 2mm inside the finished edge of the part and 7mm deep.
  //
  // Rounding costs nothing in reach. A centre on the quarter-circle round a
  // stock corner puts the cutter exactly on that corner; the square version
  // takes it out to the diagonal, √2·r away, where it clears no more billet and
  // only travels further through air.
  const outer = r > 0
    ? offsetLoops(stockOutline(stock, 0), r, tolerance)
    : stockOutline(stock, 0);
  const stockEdge = boundsOf(outer);

  /**
   * Which side of a ring the metal is on — the answer climb milling and the
   * lead-in arc both swing off, and one this loop cannot be asked for itself.
   *
   * Clearing is stock minus part, so the shapes are the other way round from a
   * pocket: the holes in the region are the *part*, and metal is what they
   * enclose, exactly as round a boss. The outer boundary is the stock edge,
   * with nothing but air beyond it — unless the part encloses a patch of stock,
   * which comes back as its own outer boundary sitting inside the billet with
   * walls all round it, and that one is a pocket.
   *
   * **Rest machining adds a third kind of outer boundary, and it is neither.**
   * Deducting what an earlier pass already took (see engine/rest.js) leaves the
   * remaining ribbon with an outer edge that is not the stock edge and not an
   * enclosed patch of stock: it is the rim of the hole that pass emptied, with
   * nothing beyond it but the air it left. "Not the stock edge" called that a
   * pocket wall, so the ring took a lead-in arc off the wrong side and cut
   * **1.9mm into the boss it had been sent in to clear round** — against 0.3mm
   * with rest machining off, same part, same cutter.
   *
   * So an outer that carries a lead has to show the part on the far side of it.
   * Asked only of the ring the lead is on, because that is the only one a wrong
   * answer can gouge with — the inner rings cut stock and take no lead.
   */
  const ringSide = (loop, base, keepout = null) => {
    const outerSide = loopArea(loop) > 0 && !reaches(boundsOf([loop]), stockEdge);
    if (outerSide && (base?.type ?? 'none') !== 'none' && (base?.radius ?? 0) > 0
      && !loopBorderedBy(loop, keepout, Math.max(0.05, tolerance * 2))) {
      return { ...base, materialOutside: false };
    }
    return { ...base, materialOutside: outerSide };
  };

  const cl = new CLBuilder().simplify(mergeTolerance(tolerance));
  cl.toolChange(tool.number);
  applyCutting(cl, { params }, tool);

  // keepout grows monotonically as we descend: the cutter is blocked by the
  // part at this depth *and* by everything above it
  const silhouette = new SilhouetteStack(mesh, { tolerance });

  // the region a cutter centre may occupy at this depth, leaving `allowance` mm
  // of stock standing on the part
  const regionAt = (shadow, allowance, z) => applyRegionsToArea(
    diffLoops(outer, offsetLoops(shadow, r + allowance, tolerance)),
    // `z` because what an earlier pass has already cleared depends on how deep
    // you ask: it has emptied the whole billet at the top and only the margin
    // outside the part at the bottom. See engine/rest.js.
    regions, { radius: r, tolerance, z, minClearedWidth: step },
  );

  // The height the material actually stands at where the next pass enters.
  //
  // Not "the level above", which is what it was: a level that cleared *nothing*
  // took the entry height down with it anyway, so the pass under it rapided to
  // a feed plane inside solid billet and then ramped one stepdown through
  // material standing several. Only a level that cut something has lowered the
  // surface the next one comes in through. See engine/heights.js entryPlane.
  // the height the metal stands at where the first pass comes in: the top of the
  // billet where it stands over Top Z — see engine/toolpath.js ENTERS_AT_STOCK_TOP
  let zEntry = params.entryTopZ ?? params.topZ;
  let cutAnything = false;
  let finalShadow = null;
  let finalRegion = [];
  let finalZ = params.bottomZ;
  const allowance = Math.max(0, params.stockToLeave ?? 0);
  // What each level cleared, for where the finish passes may come down — see
  // engine/ground.js.
  const ground = new Ground({ stock, topZ: params.entryTopZ ?? params.topZ });
  // Leads left off because they would have swung into the part or a clamp —
  // see contour.js leadRoomFor. A wall ring's lead swings out over the ground
  // the level has cleared, or off the billet, and nowhere else.
  const leadNotes = { gouged: 0 };
  const roomFor = (keepout) => roomOutside(keepout, { stock, regions, radius: r, tolerance, notes: leadNotes });
  const leading = (lead.type ?? 'none') !== 'none' && lead.radius > 0;
  // Ramps that had to come down steeper than the angle set — see SteepRamps.
  const ramps = new SteepRamps();
  const onSteepen = (degrees) => ramps.note(degrees);
  const ceiling = crossAt != null ? Math.min(crossAt, clearance) : clearance;

  // Every level first, with the area its cutter may stand in: which of them are
  // cut whole, and which only where the level below leaves something, is a
  // question about all of them together — see clear-plan.js.
  const depths = depthLevelsFor(params, mesh, tool);
  const levels = [];
  for (const z of depths) {
    // The part as it stands the allowance *below* the cutter, not level with
    // it. Stock to leave is a skin over the part, and a skin has a thickness
    // upward as well as outward: measured level with the tip it was only ever
    // sideways, so on a wall leaning 30 degrees off the flat a pass asked to leave
    // 0.3mm left 0.15mm, and on anything nearly flat between two levels it left
    // nothing — the corner of the cutter came down to the finished surface.
    // Flat floors were already right (their levels sit the allowance above
    // them, see depthLevelsFor); this is the same promise on a slope. The
    // silhouette starts a hair above what it is asked for, so a floor exactly
    // the allowance below a level is still the floor and not an obstacle.
    finalShadow = silhouette.down(z - allowance);
    finalZ = z;
    // What the part occupies at this level, as the cutter sees it. The region
    // is bounded by exactly this wherever the part bounds it, so a boundary
    // lying against it is a wall and one that is not is an edge the earlier
    // pass left — see ringSide.
    const keepout = offsetLoops(finalShadow, r + allowance, tolerance);
    const region = regionAt(finalShadow, allowance, z);
    finalRegion = region;
    if (region.length) levels.push({ z, keepout, region });
  }
  // Where the tool centre may be outside the billet, clamps taken out.
  const frame = frameRound(outer);
  const avoid = regions?.avoid?.length ? offsetLoops(regions.avoid, r, tolerance) : [];
  // How high the metal stands where the first level comes in: the top of the
  // billet, unless an earlier pass has been over the whole of it.
  if (levels.length) {
    const [first] = levels;
    zEntry = standingTop(regions, first.region, first.keepout, r, first.z, zEntry);
  }
  cutAnything = cutLevels(cl, levels, {
    tool, params, stock, regions, tolerance, direction, clearance, crossAt,
    top: zEntry,
    outer,
    step,
    stay: (level) => roomAround(level.keepout, avoid, frame),
    // only the last ring is a finished wall, so leads are wasted motion on
    // the interior passes
    side: (loop, pass, level) => ringSide(loop,
      pass.k === 0 && pass.closed ? lead : { type: 'none', radius: 0 }, level.keepout),
    leadRoom: (level) => (leading ? roomFor(level.keepout) : null),
    onSteepen,
  });
  for (const level of levels) if (level.cut) ground.cut(offsetLoops(level.region, r, tolerance), level.z + level.ridge);
  // The links above may have left the tool standing low, and what follows —
  // finish passes, then whatever the next operation is — arrives from clearance
  // or the crossing plane and knows nothing of the ground this level emptied.
  if (cutAnything && cl.count > 0 && (lastZ(cl) ?? ceiling) < ceiling - 1e-9) {
    cl.rapid(...lastXY(cl), ceiling);
  }

  // Finish passes: walk the wall again at final depth with progressively less
  // stock left on. Roughing leaves the allowance standing everywhere; these
  // peel it back with a cutter that is no longer buried, which is the whole
  // point of asking for stock to leave in the first place. Only the boundary
  // ring is re-cut — the interior is floor, and it is already down to size.
  // A finishing pass peels off the allowance a roughing pass left. With no
  // allowance there is nothing for it to peel, so it does nothing at all — and
  // did so silently, which reads as a setting that is broken rather than one
  // that has nothing to do. Say it.
  const finishPasses = Math.max(0, Math.round(params.finishPasses ?? 0));
  if (finishPasses > 0 && !((params.stockToLeave ?? 0) > 0)) {
    cl.warn(`${pluralEs(finishPasses, 'finish pass')} asked for with no stock to leave — `
      + 'they would re-cut the wall the roughing passes already left to size. '
      + 'Set a stock allowance for them to take off.');
  }
  if (finishPasses > 0 && (params.stockToLeave ?? 0) > 0 && finalShadow) {
    // Each takes what the pass before it left, standing the whole height of the
    // wall, so it comes down beside the wall rather than onto it — onto it was a
    // rapid 9mm down the allowance on the boss — and takes it in laps the
    // flutes reach. The same pass as a contour's finish: see contour.js.
    const entry = { ground, radius: r, limit: 1.25 * Math.max(0.05, params.stepdown ?? 1), dropped: 0 };
    const each = params.stockToLeave / finishPasses;
    const laps = finishLaps(params.topZ, params.bottomZ, fluteLengthOf(tool));
    for (let i = 1; i <= finishPasses; i++) {
      const remaining = params.stockToLeave * (1 - i / finishPasses);
      // the same skin, thinner: the part as it stands `remaining` below the
      // last level, which for the final pass is the part itself
      const shadow = remaining < allowance - 1e-9
        ? silhouetteAbove(mesh, finalZ - remaining, { tolerance }) : finalShadow;
      const keepout = offsetLoops(shadow, r + remaining, tolerance);
      const leadRoom = leading ? roomFor(keepout) : null;
      const area = besideRough(regionAt(shadow, remaining), finalRegion, allowance - remaining, tolerance);
      for (const loop of area) {
        // The region's boundary is the part on one side and the stock edge on
        // the other, and only one of them is a wall. Re-cutting the stock edge
        // is a lap of the billet perimeter with the cutter tangent to it —
        // 209mm of cutting feed per finish pass on a 46mm billet, taking off
        // nothing. The allowance stands against the part; peel it there.
        if (onStockEdge(loop, outer)) continue;
        for (const zz of laps) {
          if (cutLoopPass(cl, loop, zz, zz, {
            clearance, direction, params, lead: ringSide(loop, lead, keepout), crossAt,
            entry, stepIn: each, leadRoom,
          })) cutAnything = true;
        }
      }
    }
  }

  if (leadNotes.gouged > 0 && cutAnything) {
    cl.info(`the ${lead.type} lead is left off ${plural(leadNotes.gouged, 'pass', 'passes')} `
      + 'where it would have swung into the part or a clamp — a smaller lead radius keeps it.');
  }
  if (cutAnything) ramps.report(cl, params.rampAngle ?? 0);
  if (!cutAnything) {
    // see engine/regions.js regionRefusal: a picked face that leaves the cutter
    // nowhere to go is not a heights problem, and saying it is wastes the user's
    // time in the wrong tab
    const why = regionRefusal(regions, r, tolerance) ?? depthRefusal(params, depths);
    cl.warn(why
      ? `Z-level clearing removed nothing — ${why}`
      : 'Z-level clearing removed nothing — the stock may already match the part, '
        + 'or Top Z is below the stock top');
  }
  if (cutAnything && asked > step + 1e-9) {
    cl.info(`stepped ${(step / tool.diameter).toFixed(2)}×D rather than the `
      + `${(asked / tool.diameter).toFixed(2)}×D asked for: concentric rings further apart `
      + 'than the cutter\'s radius leave a spine of stock where they bend apart, and the '
      + 'next level would drop onto it at rapid. Adaptive clearing takes wide, light bites safely.');
  }
  goHome(cl, clearance);
  return cl.finish();
}

/**
 * Is the whole of this boundary the stock edge, with air on the far side of all
 * of it?
 *
 * The finish passes' question: a loop that is nothing but the stock edge has no
 * allowance standing against it to peel, so re-cutting it is a lap of the
 * billet perimeter taking off nothing.
 */
function onStockEdge(loop, outer, eps = 1e-4) {
  for (let i = 0; i < loop.length; i += 2) {
    if (distanceToLoops(outer, loop[i], loop[i + 1]) > eps) return false;
  }
  return true;
}

/** [minX, minY, maxX, maxY] of a set of flat loops. */
function boundsOf(loops) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i += 2) {
      b[0] = Math.min(b[0], loop[i]); b[1] = Math.min(b[1], loop[i + 1]);
      b[2] = Math.max(b[2], loop[i]); b[3] = Math.max(b[3], loop[i + 1]);
    }
  }
  return b;
}

/** Does `inner` run out to `outer` on every side? Then it is the stock edge. */
function reaches(inner, outer, eps = 1e-6) {
  return inner[0] <= outer[0] + eps && inner[1] <= outer[1] + eps
    && inner[2] >= outer[2] - eps && inner[3] >= outer[3] - eps;
}

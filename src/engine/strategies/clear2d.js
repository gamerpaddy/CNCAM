// Z-level clearing (roughing / pocket): at each depth, clear the region
// between the stock footprint and the part slice with concentric offset
// passes. This is the "remove everything that isn't part" roughing op for
// box stock — also acts as a pocket cut where the part has pockets, since
// enclosed regions of stock-minus-part get cleared too.
//
// Pass order per depth: see `orderRings`. It is the whole difference between a
// pass that takes the stepover it was set and one that slots at full width.

import { CLBuilder, lastXY, lastZ } from '../cl.js';
import { plural, pluralEs } from '../text.js';
import { concentricRings, spinesOf } from '../rings.js';
import { SteepRamps } from '../linking.js';
import { mergeTolerance } from '../simplify.js';
import {
  offsetLoops, diffLoops, intersectLoops, cleanLoops, loopArea, unionWithHoles,
} from '../../geom/clipper.js';
import { SilhouetteStack, silhouetteAbove } from '../../geom/silhouette.js';
import { depthLevelsFor, depthRefusal, stockOutline } from '../stock.js';
import {
  applyRegionsToArea, clearedEdgeAt, clearedLoopsAt, regionRefusal, standingTopAt,
} from '../regions.js';
import {
  loopBorderedBy, pointInLoops, distanceToLoops,
} from '../../geom/inside.js';
import { cutLoopPass, finishLaps } from './contour.js';
import {
  planLevels, orderPieces, thinRims, touching,
} from './clear-plan.js';
import { PieceChain, roomAround, frameRound } from './clear-chain.js';
import { roomOutside } from '../leads.js';
import { applyCutting } from '../cutting.js';
import { crossingPlane, goHome, entryGapOf } from '../heights.js';
import { Ground } from '../ground.js';
import { fluteLengthOf, radiusAt } from '../tool-geometry.js';

/** The widest bite a shallow level is taken at, in cutter diameters. */
const WIDEST_BITE = 0.75;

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
  const gap = entryGapOf(params);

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
    if (region.length) levels.push({ z, keepout, region });
  }
  // How high the metal stands where the first level comes in: the top of the
  // billet, unless an earlier pass has been over the whole of it.
  if (levels.length) {
    const [first] = levels;
    zEntry = standingTop(regions, first.region, first.keepout, r, first.z, zEntry);
  }
  // How far apart the passes of a piece `depth` deep may be. A skim off the top of
  // the billet, 0.7mm where the operation is set to 3, was ringed as closely as a
  // full level and carried a quarter of its chip. So the bite widens as the depth
  // shrinks and the chip stays the one asked for, up to three quarters of the
  // cutter: past that a pass is as good as a slot, whatever it weighs. What rings
  // that far apart leave between them is spinesOf's business — see `step` above.
  const chip = step * Math.max(0, params.stepdown ?? 0);
  const tip = Math.min(r, radiusAt(tool, 0));
  const widest = Math.max(step, Math.min(WIDEST_BITE * tool.diameter, 1.9 * tip));
  const biteAt = (depth) => (params.evenLoad && depth > 1e-6
    ? Math.max(step, Math.min(widest, chip / depth)) : step);
  const { stages, nested } = planLevels(levels, {
    top: zEntry, stepdown: Math.max(params.stepdown ?? 0, 0), radius: r, tolerance, step,
  });

  // Where the tool centre may be outside the billet, clamps taken out: the side
  // every piece that has one is entered from, and the way round the job.
  const frame = frameRound(outer);
  const avoid = regions?.avoid?.length ? offsetLoops(regions.avoid, r, tolerance) : [];
  const air = diffLoops([frame], stockOutline(stock, 0));

  // One entry per connected piece of ground to cut at one level. Kept apart
  // because the order its passes are cut in is a property of the piece —
  // whether there is air outside it or the part — and offsetting them all
  // together loses that.
  const pieceOf = (index, metal) => {
    const level = levels[index];
    // the line the cutter runs along the outside of this level's metal: the
    // billet's edge, or the edge of what the level below has left standing
    const edge = metal ? touching(metal, outer, r, tolerance) : outer;
    const region = metal ? intersectLoops(level.region, edge) : level.region;
    return unionWithHoles(region).map((piece) => ({
      level, edge, metal, below: metal ? levels[index + 1] : null,
      outer: piece.outer, loops: [piece.outer, ...piece.holes],
    }));
  };
  const flown = new Map();        // what a level cleared, as ground to fly over
  const flyOver = (level) => {
    if (crossAt == null || !level) return null;
    if (!flown.has(level)) {
      flown.set(level, diffLoops(
        [...offsetLoops(level.region, 1e-3, tolerance), ...diffLoops([frame], outer)], avoid));
    }
    return { loops: flown.get(level), z: Math.min(ceiling, level.z + gap) };
  };
  let lastCut = null;             // the last whole level that cut anything
  let running = null;
  const pieces = orderPieces(stages, nested, pieceOf);
  const skipped = params.evenLoad && nested ? thinRims(pieces, {
    top: zEntry, radius: r, step, tolerance, stock,
    chip,
    deepest: Math.min(2 * tool.diameter, fluteLengthOf(tool)),
  }) : new Set();
  for (const piece of pieces) {
    if (skipped.has(piece)) continue;
    const { level, loops, edge } = piece;
    const { z, keepout } = level;
    // The height the metal really stands at over this piece: the level above
    // that cut it. A level that cleared nothing has not lowered anything, so it
    // is passed over — taking its word for it rapided the pass under it to a
    // feed plane inside solid billet. See engine/heights.js entryPlane.
    let above = piece.parent;
    while (above && !above.cut) above = above.parent;
    let over = above?.level ?? null;
    if (!nested) {
      if (running && running !== level) lastCut = running.cut ? running : lastCut;
      running = level;
      over = lastCut;
    }
    const zAbove = over ? over.z : zEntry;
    const bite = biteAt(zAbove - z);
    // Spaced to divide the band rather than stepped off its edges — see
    // engine/rings.js for what the remainder costs when they are not.
    const rings = concentricRings(loops, bite, tolerance, r);
    const spines = bite > r + 1e-9 ? spinesOf(rings, r, tolerance) : null;
    // A rest pass's region is bounded by what earlier passes cleared as well as
    // by the part and the billet, and the outermost ring along *that* edge is
    // tangent to the stock — a lap that cuts nothing, like the one along the
    // billet's edge (see orderRings). Measured on the sloped part, half of
    // adaptive's step-up levels was exactly that lap, round the dome and the
    // ramp, at every level.
    const clearedEdge = clearedEdgeAt(regions, { radius: r, tolerance, z, minClearedWidth: step });
    // Where this piece's stock actually starts. A rest pass is told what the
    // levels above it cleared, and the ground it is about to cut may have been
    // cleared down to most of the way here: entering from the top of the billet
    // ramps through all of that air. Measured on the clamp, 61% of a rest pass
    // was a ramp from the top of the stock through air at every deep level.
    const zStart = standingTop(regions, rings[0] ?? loops, keepout, r, z, zAbove);
    // The two sides named by the geometry they came from, not by how the
    // region's loops happen to nest: `edge` is the locus where the cutter
    // touches the metal from outside and `keepout` is where it touches the
    // part, and a ring point belongs to whichever of them it is nearer. Reading
    // them off the piece instead — outer boundary is air, holes are part — is
    // right only while the part sits wholly inside the billet. Where it runs out
    // to an edge, the piece has no holes at all, so every ring came back "all
    // air" and the march had nothing to turn round at.
    const ordered = orderRings(rings, loops.some((loop) => touchesStockEdge(loop, edge)),
      { air: edge, part: keepout }, step, spines);
    const trimmed = clearedEdge.length === 0 ? ordered : ordered.flatMap((pass) => {
      if (pass.k !== 0) return [pass];
      return offEdgeRuns(pass.loop, pass.closed, clearedEdge)
        .map((run) => ({ ...pass, loop: run.path, closed: run.closed }));
    });
    if (trimmed.length === 0) continue;
    const chain = new PieceChain(cl, {
      z,
      top: zStart,
      radius: r,
      floor: tip,
      step: bite,
      tolerance,
      params,
      direction,
      clearance,
      ceiling,
      gap,
      onSteepen,
      air: edge,
      area: loops,
      stay: roomAround(keepout, avoid, frame),
      // ground already down to here before the piece is begun: outside the
      // billet, where the level below was cut first, and what a pass before
      // this operation cleared
      open: [air, piece.below ? offsetLoops(piece.below.region, r, tolerance) : [],
        clearedLoopsAt(regions, z)],
      fly: flyOver(over),
      leadRoom: leading ? roomFor(keepout) : null,
    });
    // only the last ring is a finished wall, so leads are wasted motion on
    // the interior passes
    if (chain.cut(trimmed.map((pass) => ({
      ...pass,
      lead: ringSide(pass.loop, pass.k === 0 && pass.closed ? lead : { type: 'none', radius: 0 }, keepout),
    })))) {
      cutAnything = true;
      piece.cut = true;
      level.cut = true;
    }
  }
  for (const level of levels) if (level.cut) ground.cut(offsetLoops(level.region, r, tolerance), level.z);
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
      for (const loop of regionAt(shadow, remaining)) {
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
 * Which order to cut one piece's concentric rings in.
 *
 * A ring family is the piece eroded by one stepover at a time, so ring k's
 * boundary is everywhere k stepovers inside the piece — and that boundary has
 * two halves with nothing in common but the number: the part that came in from
 * the piece's *outer* edge, and the part that grew out of a hole. Cutting the
 * whole of ring k, then the whole of ring k−1, walks up and down the band
 * instead of across it.
 *
 * Where the piece is a band between the stock edge and the part — which is what
 * roughing box stock mostly is — the innermost ring is the band's medial axis,
 * the one place with material on *both* sides. Starting there is a full-width
 * slot the depth of the level, whatever stepover was set: measured on a 100×70
 * plate with a ⌀6 at a 0.5×D stepover, 1.7 metres of cutting at more than three
 * quarters of the cutter's width and a 70mm run of it unbroken.
 *
 * So a piece with air outside it is cut *across*: in from the stock edge one
 * stepover at a time, then out from the medial axis to the part, finishing on
 * the wall. Every pass then has the pass before it on one side and the stepover
 * is the stepover.
 *
 * Which half a ring belongs to used to be read off the sign of its area — a
 * loop that grew out of a hole runs the other way round. That holds only while
 * the two halves stay separate loops, and they do not: erode far enough and an
 * island's hole **merges** with the outer boundary, giving one positive loop
 * that is stock edge along one stretch and wraps the island along another.
 * Cut whole and ascending, its island stretch marches the wrong way and arrives
 * with material on both sides. Measured on the slope part with a ⌀6: one
 * complete ring around the dome, 198 of its 220 steps past three quarters of
 * the diameter, at every level.
 *
 * So the question is asked of the ring itself rather than of its winding: every
 * point of a ring eroded k stepovers sits k stepovers from whichever boundary
 * it came from, so the boundary it is *nearest* to is the boundary it came
 * from. A ring that is wholly air-side marches in with the rest of them; one
 * that touches the part at all joins the family that marches back out, where
 * its island stretch has the previous ring cleared beside it — and so does its
 * stock-edge stretch, which is one ring further in and cut one pass earlier.
 *
 * A piece walled in on every side has no air edge to start from, and one pass
 * has to be full width wherever it begins. Innermost first keeps that pass the
 * short one — the core rather than the wall — which is what it has always done.
 *
 * @param rings [k] => loops of the piece eroded by k stepovers
 * @param airOutside whether the piece's outer boundary is the stock edge
 * @param sides { air, part } — the boundaries the piece was eroded from
 * @param step the stepover, as the resolution the sides are told apart at
 * @param spines [k] => loops to cut between ring k and k + 1, or null — see
 *   engine/rings.js spinesOf
 */
function orderRings(rings, airOutside, sides, step, spines = null) {
  const out = [];
  if (!airOutside) {
    for (let k = rings.length - 1; k >= 0; k--) {
      for (const loop of spines?.[k] ?? []) out.push({ loop, k: k + 0.5, closed: true });
      for (const loop of rings[k]) out.push({ loop, k, closed: true });
    }
    return out;
  }
  const air = [];
  const part = [];
  // Which of two boundaries is nearer is not a question for their every facet:
  // it is asked at a point a stepover along every ring, of the whole outline of
  // the part, and was most of what ordering the rings cost.
  const near = { air: cleanLoops(sides.air, 0.02), part: cleanLoops(sides.part, 0.02) };
  for (let k = 0; k < rings.length; k++) {
    for (const loop of rings[k]) {
      for (const run of splitBySide(loop, near, step)) {
        (run.air ? air : part).push({ loop: run.path, k, closed: run.closed });
      }
    }
  }
  // A spine stands between two rings and goes when both have been: on the way
  // back out, just before the ring round it.
  spines?.forEach((loops, k) => {
    for (const loop of loops) part.push({ loop, k: k + 0.5, closed: true });
  });
  // in from the stock edge, starting one ring in.
  //
  // Ring 0 on the air side *is* the stock edge — the region's outer boundary is
  // `stockOutline(stock, r)`, which is the locus where the cutter touches the
  // billet and does not enter it. A pass there is exactly tangent: it removes
  // nothing, at cutting feed, once per level. Ring 1 sits one spacing inside it
  // and sweeps from the stock edge inward, so everything ring 0 could have
  // reached it reaches too. Measured on a 40mm part in a 46mm billet: 3173mm of
  // cutting became 2108mm and the finished surface was identical to a thousandth
  // of a millimetre.
  //
  // Only where air is outside, which is what this branch is: the same ring 0 on
  // the *part* side is the wall, and it is the one pass that must not be missed.
  // A piece bounded entirely by the stock edge always has something further in —
  // a region no wider than the cutter would need a billet narrower than nothing.
  //
  // …and only where it *is* the stock edge. A ring is called air-side when it
  // is nearer the stock edge than the part, and a ring that is mostly one side
  // is taken whole, so the outermost one runs for a stretch along a clamp's
  // keep-out, or a keep-out or the edge of a pick — inside the billet, with a
  // strip of stock beyond it that no other ring reaches. Dropped as "tangent to
  // the stock", that strip stood at every level, and the level where the part
  // came out close enough for a wall ring to reach it cut it in one pass the
  // whole height of the billet: 24mm deep at the full width of a ⌀6, on the
  // clamp part in a pair of vise jaws, and 12mm beside a single toe clamp six
  // millimetres long on a stepped block. The stretches off the edge are cut, and
  // cut last, with the walls: by then the rings inside them have gone and they
  // take the strip and a stepover.
  const outermost = air.length > 0 ? Math.min(...air.map((pass) => pass.k)) : -1;
  const nothingElse = part.length === 0 && air.every((pass) => pass.k === outermost);
  for (const pass of air) {
    if (nothingElse || pass.k > outermost) { out.push(pass); continue; }
    for (const run of offEdgeRuns(pass.loop, pass.closed, sides.air)) {
      part.push({ loop: run.path, k: pass.k, closed: run.closed });
    }
  }
  // …then back out to the part, finishing on the wall it leaves to size
  part.sort((a, b) => b.k - a.k);
  for (const pass of part) out.push(pass);
  return out;
}

/**
 * The same path with a point in the middle of every side that leaves the edge and
 * comes back to it between two points that are on it.
 *
 * A straight wall is its two corners. Where a rest pass comes up to one, the edge
 * of what is already cleared meets the wall at both of them, and asked of its
 * points the whole wall was cleared ground: 28mm of a pocket's side, standing the
 * full depth of it, that the pass sent in to finish the corners went past.
 */
function withMiddles(path, closed, edge, eps) {
  const n = path.length / 2;
  const out = [];
  for (let i = 0; i < n; i++) {
    const x = path[i * 2];
    const y = path[i * 2 + 1];
    out.push(x, y);
    if (i === n - 1 && !closed) break;
    const k = (i + 1) % n;
    const mx = (x + path[k * 2]) / 2;
    const my = (y + path[k * 2 + 1]) / 2;
    if (!isOnLoops(edge, mx, my, eps) && isOnLoops(edge, x, y, eps)
      && isOnLoops(edge, path[k * 2], path[k * 2 + 1], eps)) out.push(mx, my);
  }
  return out;
}

/**
 * The stretches of a path that are not on the stock edge.
 *
 * The region's boundary runs exactly along the billet's edge wherever the
 * billet bounds it — the region is cut from `stockOutline` grown by the
 * cutter, and the clipper keeps its coordinates to 10nm — so the test is a
 * distance of next to nothing. Each stretch keeps the on-edge point at either
 * end of it, so that it reaches the edge instead of stopping a segment short.
 *
 * @returns [{ path, closed }] — the whole path when none of it is the edge,
 *   nothing when all of it is
 */
/**
 * The height to enter a piece of a rest pass from: the highest the stock stands
 * under any of the places the cutter will be, or `zEntry` where that cannot be
 * said — no cleared ground above, or somewhere the cutter goes that none of it
 * covers.
 *
 * Read at the ring points and a radius to each side of them, which is the
 * ground the cutter is over. A point inside the keep-out is the part's own
 * allowance, which this pass does not cut and which stands as tall as the part.
 */
function standingTop(regions, loops, keepout, radius, z, zEntry) {
  if (!Array.isArray(regions?.cleared) || regions.cleared.length === 0) return zEntry;
  const outline = [];
  for (const loop of loops) {
    const n = loop.length / 2;
    const stride = Math.max(1, Math.floor(n / 24));
    for (let i = 0; i < n; i += stride) outline.push(loop[i * 2], loop[i * 2 + 1]);
  }
  let top = z;
  let counted = 0;
  for (let i = 0; i < outline.length; i += 2) {
    const x = outline[i];
    const y = outline[i + 1];
    for (const [dx, dy] of [[0, 0], [radius, 0], [-radius, 0], [0, radius], [0, -radius]]) {
      const qx = x + dx;
      const qy = y + dy;
      const at = standingTopAt(regions, qx, qy, z);
      if (at === null) {
        if (keepout.length && pointInLoops(keepout, qx, qy)) continue;
        return zEntry;
      }
      counted++;
      if (at > top) top = at;
    }
  }
  // nothing to go on — every place the cutter goes is the part's own allowance
  return counted === 0 ? zEntry : Math.min(zEntry, top);
}

/**
 * Is (x, y) on one of `loops`, within `eps`? The answer distanceToLoops gives,
 * without working out how far off every side of them it is first: it is asked at
 * every point of a ring, of the billet's whole outline, and is no at nearly all.
 */
function isOnLoops(loops, x, y, eps) {
  for (const loop of loops) {
    for (let i = 0, k = loop.length - 2; i < loop.length; k = i, i += 2) {
      const ax = loop[k];
      const bx = loop[i];
      if ((ax < x - eps && bx < x - eps) || (ax > x + eps && bx > x + eps)) continue;
      const ay = loop[k + 1];
      const by = loop[i + 1];
      if ((ay < y - eps && by < y - eps) || (ay > y + eps && by > y + eps)) continue;
      const dx = bx - ax;
      const dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lenSq)) : 0;
      if (Math.hypot(x - ax - dx * t, y - ay - dy * t) <= eps) return true;
    }
  }
  return false;
}

function flatLength(path, closed = false) {
  let sum = 0;
  for (let i = 2; i < path.length; i += 2) sum += Math.hypot(path[i] - path[i - 2], path[i + 1] - path[i - 1]);
  return sum;
}

function offEdgeRuns(whole, closed, edge, eps = 1e-4) {
  const path = withMiddles(whole, closed, edge, eps);
  const n = path.length / 2;
  if (n < 2) return [];
  const on = new Array(n);
  let any = false;
  let all = true;
  for (let i = 0; i < n; i++) {
    on[i] = isOnLoops(edge, path[i * 2], path[i * 2 + 1], eps);
    if (on[i]) any = true; else all = false;
  }
  if (!any) return [{ path, closed }];
  if (all) return [];
  const runs = [];
  const point = (i) => [path[i * 2], path[i * 2 + 1]];
  // Walked from an on-edge point, so a closed path's wrap is not a stretch of
  // its own, and back round to that point, which ends the last stretch; an
  // open one is walked as it is.
  const first = closed ? on.indexOf(true) : 0;
  const steps = closed ? n + 1 : n;
  let run = null;
  for (let s = 0; s < steps; s++) {
    const i = (first + s) % n;
    if (!on[i]) {
      if (!run) {
        run = [];
        const before = closed ? (i + n - 1) % n : i - 1;
        if (before >= 0) run.push(...point(before));
      }
      run.push(...point(i));
    } else if (run) {
      run.push(...point(i));
      runs.push(run);
      run = null;
    }
  }
  if (run) runs.push(run);
  return runs.filter((r) => r.length >= 4).map((r) => ({ path: r, closed: false }));
}

/**
 * How little of a ring may belong to the other side before it is worth cutting
 * the ring in two.
 *
 * Splitting is not free: each span enters and leaves on its own, so a ring cut
 * in two costs an extra descent and an extra retract. A ring with a hand's
 * breadth of island in it is not really two passes, and paying twice for it is
 * how a fix for full-width cutting turns into a third more cycle time.
 */
const SPLIT_SHARE = 0.15;

/**
 * One ring, split into the stretches that belong to each side of the march.
 *
 * Every point of a ring eroded k stepovers sits k stepovers from whichever
 * boundary it came from, so the boundary it is *nearest* to is the boundary it
 * came from. That is the whole test, and it is measured by **length**: a
 * straight run along the stock edge is two points and a hundred millimetres,
 * the curve round a dome is three hundred points and thirty, so counting
 * points calls a ring that is four fifths stock edge "one fifth air".
 *
 * Which is also why the ring is resampled first. The question is asked of the
 * ring's *points*, and a ring does not have points where the answer changes —
 * it has them where the geometry has corners. Offsetting a part outward rounds
 * its corners into hundreds of points and leaves the stock edge as two, so a
 * boundary that changes sides halfway along a straight edge is not asked about
 * until the far end of it. Measured on a 40mm part sitting off-centre in an
 * 89mm billet: one 37mm edge, air at the end where the two sides are exactly
 * equidistant and part along all the rest of it, cut whole in the air march
 * with untouched metal on both sides — 37mm at the full width of the cutter on
 * a pass set to half of it, at every level. The extra points are collinear and
 * `cl.simplify` takes them straight back out.
 *
 * @returns [{ path, closed, air }] — one closed entry where the ring is all of
 *   a piece, two or more open spans where it genuinely is not
 */
function splitBySide(rawLoop, { air, part }, step) {
  const loop = resampleLoop(rawLoop, step);
  const n = loop.length / 2;
  if (n < 3 || !part || part.length === 0) return [{ path: loop, closed: true, air: true }];

  const airward = new Array(n);
  const share = new Array(n);
  let total = 0;
  let airLength = 0;
  for (let i = 0; i < n; i++) {
    const x = loop[i * 2];
    const y = loop[i * 2 + 1];
    // half of each neighbouring segment belongs to this point
    const prev = (i + n - 1) % n;
    const next = (i + 1) % n;
    share[i] = (Math.hypot(x - loop[prev * 2], y - loop[prev * 2 + 1])
      + Math.hypot(loop[next * 2] - x, loop[next * 2 + 1] - y)) / 2;
    total += share[i];
    airward[i] = distanceToLoops(air, x, y) <= distanceToLoops(part, x, y);
    if (airward[i]) airLength += share[i];
  }
  if (total <= 0) return [{ path: loop, closed: true, air: true }];
  const airShare = airLength / total;
  // all of a piece, or near enough that cutting it in two costs more than it saves
  if (airShare > 1 - SPLIT_SHARE) return [{ path: loop, closed: true, air: true }];
  if (airShare < SPLIT_SHARE) return [{ path: loop, closed: true, air: false }];

  // Start where the class changes, so the walk below never wraps the array end.
  let start = 0;
  while (start < n && airward[start] === airward[(start + n - 1) % n]) start++;
  if (start >= n) return [{ path: loop, closed: true, air: airShare >= 0.5 }];

  const runs = [];
  let current = null;
  for (let i = 0; i <= n; i++) {
    const at = (start + i) % n;
    const x = loop[at * 2];
    const y = loop[at * 2 + 1];
    // the closing point of each run is the opening point of the next, so the
    // spans meet rather than leaving a rib standing between them
    if (current && airward[at] !== current.air) { current.pts.push(x, y); current = null; }
    if (!current) { current = { air: airward[at], pts: [] }; runs.push(current); }
    current.pts.push(x, y);
    if (i === n) break;
  }
  return runs.filter((run) => run.pts.length >= 4)
    .map((run) => ({ path: run.pts, closed: false, air: run.air }));
}

/**
 * The same loop with no edge longer than `at`, so a question asked of its
 * points is asked everywhere along it. Existing points are all kept.
 */
function resampleLoop(loop, at) {
  if (!(at > 0)) return loop;
  const n = loop.length / 2;
  if (n < 2) return loop;
  const out = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const [x, y] = [loop[i * 2], loop[i * 2 + 1]];
    const [nx, ny] = [loop[j * 2], loop[j * 2 + 1]];
    out.push(x, y);
    const pieces = Math.ceil(Math.hypot(nx - x, ny - y) / at);
    for (let p = 1; p < pieces; p++) {
      out.push(x + (nx - x) * (p / pieces), y + (ny - y) * (p / pieces));
    }
  }
  return out;
}

/**
 * Is there air outside this piece anywhere — is any of its boundary the stock
 * edge?
 *
 * The question `orderRings` needs, and one touch is enough: what the march in
 * from the stock edge needs is somewhere to start, and what turns it round at
 * the far side is `splitBySide` telling the two stretches of the boundary
 * apart. Asking for the *whole* boundary instead is what a part that runs out
 * to an edge fails — a ramp off the side of the plate is stock edge on three
 * sides and part wall on the fourth — and the piece then took the order meant
 * for a pocket: innermost ring first, which is the band's medial axis, which is
 * a full-width slot the depth of the level. Measured on the 40×40×10 wedge with
 * a ⌀6 at a 0.5×D stepover: 125mm of cutting past three quarters of the
 * diameter, against 4mm marching across.
 */
function touchesStockEdge(loop, outer, eps = 1e-4) {
  for (let i = 0; i < loop.length; i += 2) {
    if (isOnLoops(outer, loop[i], loop[i + 1], eps)) return true;
  }
  return false;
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

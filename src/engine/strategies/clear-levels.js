// The levels of a clearing pass, cut: which ground each one takes, in what order,
// and how the tool gets from one piece of it to the next.
//
// Two operations empty ground a level at a time. A Z-level rough takes the billet
// down to the part, and a pocket empties what the part encloses or what somebody
// picked. Where the cutter may go is the whole of the difference: how far apart
// the rings are, which level cuts what, what order the passes go in, how the tool
// comes down and how it gets across are the same questions with the same answers.
// They were answered twice, and the pocket had the older set. It rang every level
// in full, lifted between rings a stepover apart, and came down a ramp into ground
// that was open beside it: 1.39 minutes for the two pockets of a test plate that
// the rough emptied in 0.66 with the same cutter at the same load.

import { lastXY } from '../cl.js';
import { concentricRings, spinesOf } from '../rings.js';
import {
  offsetLoops, diffLoops, intersectLoops, cleanLoops, unionWithHoles,
} from '../../geom/clipper.js';
import { stockOutline } from '../stock.js';
import { clearedEdgeAt, clearedLoopsAt, standingTopAt } from '../regions.js';
import { pointInLoops, distanceToLoops } from '../../geom/inside.js';
import {
  planLevels, orderPieces, thinRims, touching,
} from './clear-plan.js';
import { PieceChain, frameRound } from './clear-chain.js';
import { entryGapOf } from '../heights.js';
import { clearanceProfile, fluteLengthOf, radiusAt } from '../tool-geometry.js';

/** The widest bite a shallow level is taken at, in cutter diameters. */
const WIDEST_BITE = 0.75;

/** How far the ground between two rings is from both of them at a corner, in spacings: half one on the straight. */
const CORNERED = 0.75;
/**
 * A cutter is flat as far out as it has come up no more than this, mm, and where stock
 * is left on the part no more than this much of it: what is taken off the one later is
 * taken off the other.
 */
const FLAT_ENOUGH = 0.02;
const FLAT_ENOUGH_OF_ALLOWANCE = 0.5;

/**
 * Cut `levels`, each `{ z, region, keepout }`: a depth, where the tool centre is
 * to go there, and where it touches the part. Shallowest first, none of them
 * empty. Those that cut anything come back marked `cut`, and with `ridge`: how high
 * metal still stands over their depth where the cutter is not flat.
 *
 * @param options.top how high the metal stands before any of it
 * @param options.outer the tool centre's line round the billet, where the cutter
 *   touches it from outside
 * @param options.step the stepover, in mm
 * @param options.stay (level) => where the tool centre may be at that depth
 * @param options.side (loop, pass, level) => the lead for a pass, and which side
 *   of it the metal is on
 * @param options.leadRoom (level) => where a lead may take the tool centre, or null
 * @param options.onSteepen, onSlot see PieceChain
 * @returns whether anything was cut
 */
export function cutLevels(cl, levels, options) {
  if (levels.length === 0) return false;
  const {
    tool, params, stock, regions, tolerance, direction, clearance, crossAt,
    top, outer, step, stay, side, leadRoom, onSteepen, onSlot,
  } = options;
  const r = tool.diameter / 2;
  const ceiling = crossAt != null ? Math.min(crossAt, clearance) : clearance;
  const gap = entryGapOf(params);
  let cutAnything = false;
  // How far apart the passes of a piece `depth` deep may be. A skim off the top of
  // the billet, 0.7mm where the operation is set to 3, was ringed as closely as a
  // full level and carried a quarter of its chip. So the bite widens as the depth
  // shrinks and the chip stays the one asked for, up to three quarters of the
  // cutter: past that a pass is as good as a slot, whatever it weighs. What rings
  // that far apart leave between them is spinesOf's business.
  const chip = step * Math.max(0, params.stepdown ?? 0);
  const tip = Math.min(r, radiusAt(tool, 0));
  // How far to the side of its line a pass may be taken to have cleared the ground.
  // A flat cutter's whole radius. Beside the line of any other the metal stands as
  // high as the cutter curves up there, and at the edge of a ball that is its radius:
  // a pocket two cutters wide, gone round once, had a ridge two millimetres high down
  // the middle of it behind a ⌀4 ball, and the next level was rapided down into that.
  // So it is as far as rings that far apart leave anyway, where two of them turn a
  // corner, or as far as the cutter is flat.
  const under = clearanceProfile(tool);
  const flat = radiusAt(tool, Math.max(FLAT_ENOUGH, FLAT_ENOUGH_OF_ALLOWANCE * (params.stockToLeave ?? 0)));
  const sweptBeside = (bite) => Math.min(r, Math.max(CORNERED * bite, flat));
  const widest = Math.max(step, Math.min(WIDEST_BITE * tool.diameter, 1.9 * tip));
  const biteAt = (depth) => (params.evenLoad && depth > 1e-6
    ? Math.max(step, Math.min(widest, chip / depth)) : step);
  const { stages, nested } = planLevels(levels, {
    top, stepdown: Math.max(params.stepdown ?? 0, 0), radius: r, tolerance, step,
  });
  // Where the ground opens out on the way down, as what a rest pass is left with
  // does, the levels have to be cut one after another. Of one corner, though, and
  // not of all of them: taken over the whole part, the tool went round every
  // corner on it again at each level.
  if (!nested) {
    const apart = separateGround(levels, tolerance);
    if (apart.length > 1) return cutApart(cl, levels, apart, options);
  }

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
      level, edge, metal, below: metal ? deeperThan(index) : [],
      outer: piece.outer, loops: [piece.outer, ...piece.holes],
    }));
  };
  // The levels cut before the metal level `index` leaves over them: down to the
  // next one that is cut whole.
  const whole = new Set(stages.map((stage) => stage.level));
  const deeperThan = (index) => {
    const out = [];
    for (let i = index + 1; i < levels.length; i++) {
      out.push(levels[i]);
      if (whole.has(i)) break;
    }
    return out;
  };
  // What has been cut of each level so far, as loops of the tool centre. Its
  // region says where a level will be cut and not where it has been: with one
  // patch of ground finished before the next is begun, most of a level is still
  // standing while the tool comes and goes beside it. Only what is in here may be
  // crossed low, or come down on.
  const taken = new Map();
  const flown = new Map();        // the same, as ground to fly over
  const flyOver = (level) => {
    if (crossAt == null || !level) return null;
    const cut = taken.get(level) ?? [];
    if (flown.get(level)?.count !== cut.length) {
      // and what an earlier pass cleared down to there, which is as clear
      const before = clearedEdgeAt(regions, { radius: r, tolerance, z: level.z, minClearedWidth: step });
      flown.set(level, {
        count: cut.length,
        loops: diffLoops([
          ...offsetLoops(cut, 1e-3, tolerance), ...offsetLoops(before, 1e-3, tolerance),
          ...diffLoops([frame], outer),
        ], avoid),
      });
    }
    return { loops: flown.get(level).loops, z: Math.min(ceiling, level.z + (level.ridge ?? 0) + gap) };
  };
  let lastCut = null;             // the last whole level that cut anything
  let running = null;
  const pieces = orderPieces(stages, nested, pieceOf);
  const skipped = params.evenLoad && nested ? thinRims(pieces, {
    top, radius: r, step, tolerance, stock, chip,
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
    const bite = biteAt((over ? over.z : top) - z);
    const zAbove = over ? over.z + (over.ridge ?? 0) : top;
    // Spaced to divide the band rather than stepped off its edges — see
    // engine/rings.js for what the remainder costs when they are not.
    const beside = sweptBeside(bite);
    const rings = concentricRings(loops, bite, tolerance, beside);
    const spines = bite > beside + 1e-9 ? spinesOf(rings, beside, tolerance) : null;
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
    //
    // What an earlier pass cleared is a side with no metal in it as much as the
    // edge of the billet is: ground beside it is cut from there inwards, and not
    // from a slot down its own middle outwards.
    const airy = clearedEdge.length ? [...edge, ...clearedEdge] : edge;
    const ordered = orderRings(rings, loops.some((loop) => touchesStockEdge(loop, airy)),
      { air: airy, part: keepout }, step, spines);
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
      nose: under(r),
      step: bite,
      tolerance,
      params,
      direction,
      clearance,
      ceiling,
      gap,
      onSteepen,
      onSlot,
      air: edge,
      cleared: clearedEdge,
      area: loops,
      stay: stay(level),
      // ground already down to here before the piece is begun: outside the
      // billet, where the level below was cut first, and what a pass before
      // this operation cleared
      open: [air, ...piece.below.map((deeper) => offsetLoops(taken.get(deeper) ?? [], r, tolerance)),
        clearedLoopsAt(regions, z)],
      fly: flyOver(over),
      leadRoom: leadRoom(level),
    });
    if (chain.cut(trimmed.map((pass) => ({ ...pass, lead: side(pass.loop, pass, level) })))) {
      cutAnything = true;
      piece.cut = true;
      level.cut = true;
      for (const one of [piece, ...(piece.spares ?? [])]) {
        one.level.ridge = Math.max(one.level.ridge ?? 0, under(beside));
        taken.set(one.level, [...(taken.get(one.level) ?? []), ...one.loops]);
      }
    }
  }
  return cutAnything;
}

/**
 * The levels again, once for each patch of ground that has nothing to do with
 * the others: no piece of it lies over or under a piece of any other.
 *
 * @returns [levels] — each a list like the one given, `of` the level each is from
 */
function separateGround(levels, tolerance) {
  let above = [];
  const patches = new Set();
  for (const level of levels) {
    const here = unionWithHoles(level.region).map(({ outer, holes }) => ({
      loops: [outer, ...holes], box: boxOf(outer), patch: null,
    }));
    for (const piece of here) {
      for (const other of above) {
        if (piece.patch === other.patch || !overlaps(piece, other, tolerance)) continue;
        if (!piece.patch) { piece.patch = other.patch; continue; }
        // it lies under two that were apart until now, which makes them one
        const from = other.patch;
        piece.patch.pieces.push(...from.pieces);
        patches.delete(from);
        for (const one of [...from.pieces, ...above, ...here]) if (one.patch === from) one.patch = piece.patch;
      }
      if (!piece.patch) { piece.patch = { pieces: [] }; patches.add(piece.patch); }
      piece.level = level;
      piece.patch.pieces.push(piece);
    }
    above = here;
  }
  return [...patches].map(({ pieces }) => levels.flatMap((level) => {
    const region = pieces.filter((piece) => piece.level === level).flatMap((piece) => piece.loops);
    return region.length ? [{ ...level, region, of: level }] : [];
  }));
}

function overlaps(a, b, tolerance) {
  if (a.box[0] > b.box[2] || b.box[0] > a.box[2] || a.box[1] > b.box[3] || b.box[1] > a.box[3]) return false;
  const shared = intersectLoops(a.loops, b.loops);
  // two drawings of the wall between two pockets share a hairline and no ground
  return shared.length > 0 && offsetLoops(shared, -Math.max(0.01, tolerance), tolerance).length > 0;
}

function boxOf(loop) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < loop.length; i += 2) {
    b[0] = Math.min(b[0], loop[i]); b[1] = Math.min(b[1], loop[i + 1]);
    b[2] = Math.max(b[2], loop[i]); b[3] = Math.max(b[3], loop[i + 1]);
  }
  return b;
}

/** Each patch of ground from its top to its floor, the nearest one next. */
function cutApart(cl, levels, patches, options) {
  const { regions, tool, top } = options;
  const left = new Set(patches);
  let any = false;
  while (left.size) {
    let next = null;
    let nearest = Infinity;
    const at = cl.count > 0 ? lastXY(cl) : null;
    for (const patch of left) {
      const d = at ? distanceToLoops(patch[0].region, at[0], at[1]) : 0;
      if (d < nearest) { nearest = d; next = patch; }
    }
    left.delete(next);
    const [first] = next;
    if (cutLevels(cl, next, {
      ...options, top: standingTop(regions, first.region, first.keepout, tool.diameter / 2, first.z, top),
    })) any = true;
    for (const level of next) {
      if (!level.cut) continue;
      level.of.cut = true;
      level.of.ridge = Math.max(level.of.ridge ?? 0, level.ridge);
    }
  }
  return any;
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
 * The height to enter a piece of a rest pass from: the highest the stock stands
 * under any of the places the cutter will be, or `zEntry` where that cannot be
 * said — no cleared ground above, or somewhere the cutter goes that none of it
 * covers.
 *
 * Read at the ring points and a radius to each side of them, which is the
 * ground the cutter is over. A point inside the keep-out is the part's own
 * allowance, which this pass does not cut and which stands as tall as the part.
 */
export function standingTop(regions, loops, keepout, radius, z, zEntry) {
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
export function offEdgeRuns(whole, closed, edge, eps = 1e-4) {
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
 * `area`, a finish pass's, less what the levels before it could not get into.
 *
 * With less of the allowance on, the cutter fits where it did not before: down a
 * channel hardly wider than itself. Nothing has been taken out of that, and the
 * finish pass went in at the depth of the whole wall, the full width of the
 * cutter in it — a ⌀3 cutter 8mm deep, on a pass that is there for two tenths.
 *
 * @param rough where the tool centre went with the whole allowance on
 * @param by how much nearer to the wall this pass runs
 */
export function besideRough(area, rough, by, tolerance) {
  // half as much again, for the inside corners the growing leaves round
  return by > 0 ? intersectLoops(area, offsetLoops(rough, 1.5 * by + tolerance, tolerance)) : area;
}

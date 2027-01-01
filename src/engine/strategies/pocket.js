// Pocketing: clear the inside of a closed region down to depth.
//
// Where clear2d removes everything between the stock and the part, a pocket
// works the other way round — you name the area (by picking its floor face, or
// by letting the strategy find enclosed regions in the part) and it empties it.
//
// Enclosed regions are found from the silhouette: a hole in the shadow is a
// place the part is absent but surrounded, which is exactly a pocket. That
// means an unpicked pocket operation still does the obvious thing.
//
// How the levels are cut, pass by pass, is clear-levels.js, which Z-level
// clearing shares. What is here is which ground belongs to a pocket.

import { CLBuilder, lastXY, lastZ } from '../cl.js';
import { plural, pluralEs } from '../text.js';
import { SteepRamps } from '../linking.js';
import { mergeTolerance } from '../simplify.js';
import {
  offsetLoops, enclosedVoids, diffLoops, loopArea, intersectLoops, unionWithHoles,
} from '../../geom/clipper.js';
import { SilhouetteStack } from '../../geom/silhouette.js';
import { computeBounds, flatLevels } from '../../geom/mesh.js';
import { depthLevelsFor, stockOutline } from '../stock.js';
import { applyRegionsToArea } from '../regions.js';
import { cutLoopPass, finishLaps } from './contour.js';
import {
  cutLevels, standingTop, besideRough, offEdgeRuns,
} from './clear-levels.js';
import { leadRoomFor } from '../leads.js';
import { loopEnclosesAny } from '../../geom/inside.js';
import { applyCutting } from '../cutting.js';
import { crossingPlane, goHome } from '../heights.js';
import { Ground } from '../ground.js';
import { fluteLengthOf } from '../tool-geometry.js';

export function generatePocket({
  mesh, tool, params, regions, stock: billet, fixtures,
}) {
  const r = tool.diameter / 2;
  // a part on its own is its own billet
  const stock = billet ?? computeBounds(mesh.positions);
  const allowance = Math.max(0, params.stockToLeave ?? 0);
  // no further apart than the cutter's radius — see clear2d
  const asked = Math.max(0.1, (params.stepover ?? 0.4) * tool.diameter);
  const step = Math.min(asked, Math.max(0.1, r));
  const clearance = params.clearanceHeight;
  const tolerance = params.tolerance ?? 0.01;
  const direction = params.direction ?? 'climb';
  const lead = { type: params.leadType ?? 'none', radius: params.leadRadius ?? 0 };
  // how high a ring has to go to reach the next one — see engine/heights.js
  const crossAt = crossingPlane(params, stock, fixtures);
  const ceiling = crossAt != null ? Math.min(crossAt, clearance) : clearance;

  const cl = new CLBuilder().simplify(mergeTolerance(tolerance));
  cl.toolChange(tool.number);
  applyCutting(cl, { params }, tool);

  // A finishing pass peels off the allowance a roughing pass left. With no
  // allowance there is nothing for it to peel, so it does nothing at all — and
  // did so silently, which reads as a setting that is broken rather than one
  // that has nothing to do. Say it.
  const finishPasses = Math.max(0, Math.round(params.finishPasses ?? 0));
  if (finishPasses > 0 && !(allowance > 0)) {
    cl.warn(`${pluralEs(finishPasses, 'finish pass')} asked for with no stock to leave — `
      + 'they would re-cut the wall the roughing passes already left to size. '
      + 'Set a stock allowance for them to take off.');
  }
  /** What each finish pass leaves, the last of them nothing. */
  const leaves = allowance > 0
    ? Array.from({ length: finishPasses }, (_, i) => allowance * (1 - (i + 1) / finishPasses)) : [];
  const finishing = leaves.length > 0;

  const levels = pocketLevels({
    mesh, tool, params, regions, allowance, finishing, step, tolerance,
  });
  const sawRegion = levels.some((level) => level.found);   // a pocket existed, even if the tool would not fit
  const cutting = levels.filter((level) => level.region.length > 0);

  // Leads left off because they would have reached across the pocket into its
  // other wall — see leads.js leadRoomFor. A wall's lead curls into the pocket
  // and has to stay there.
  const leadNotes = { gouged: 0 };
  const rooms = new Map();     // level → its lead room, built when a lead asks
  const roomOf = (level) => {
    if (!hasLead(lead)) return null;
    if (!rooms.has(level.z)) rooms.set(level.z, leadRoomFor(level.area, leadNotes));
    return rooms.get(level.z);
  };
  // Ramps that had to come down steeper than the angle set — see SteepRamps.
  const ramps = new SteepRamps();
  let slotLength = 0;          // how far the tool runs full width opening levels

  // where the metal stands at the first entry — see engine/toolpath.js ENTERS_AT_STOCK_TOP
  const entryTop = params.entryTopZ ?? params.topZ;
  const [first] = cutting;
  let cutAnything = cutLevels(cl, cutting, {
    tool, params, stock, regions, tolerance, direction, clearance, crossAt, step,
    top: first ? standingTop(regions, first.region, first.keepout, r, first.z, entryTop) : entryTop,
    outer: offsetLoops(stockOutline(stock, 0), r, tolerance),
    // The pocket's own ground and nothing outside it, open side or not: a face
    // picked to be emptied says where the tool may go as well as what it cuts.
    stay: (level) => offsetLoops(level.area, 1e-3, 1e-3),
    // Only the wall pass gets a lead — an inner ring is cutting stock, not a
    // surface. Which side the metal is on is a separate question and both need
    // it, because it also decides which way round climb milling runs.
    side: (loop, pass, level) => pocketSide(loop,
      pass.k === 0 && pass.closed ? lead : { type: 'none', radius: 0 }, level.shadow),
    leadRoom: roomOf,
    onSteepen: (degrees) => ramps.note(degrees),
    onSlot: (length) => { slotLength += length; },
  });
  // What the levels cleared, for where the finish passes may come down.
  const ground = new Ground({ stock, topZ: entryTop });
  for (const level of cutting) if (level.cut) ground.cut(offsetLoops(level.region, r, tolerance), level.z + level.ridge);
  // The passes above may have left the tool standing low, and what follows
  // arrives from the crossing plane and knows nothing of the ground they emptied.
  if (cutAnything && (lastZ(cl) ?? ceiling) < ceiling - 1e-9) cl.rapid(...lastXY(cl), ceiling);

  // Finish passes: re-walk each pocket's wall with less and less stock left on,
  // so the wall is sized by a cutter that is not buried.
  //
  // Each pocket is finished on its own floor. They were finished at Bottom Z
  // with the outline the *last level* had — and Bottom Z is the bottom of the
  // stock unless somebody moved it, so on any blind pocket the last level is
  // solid part, there was no pocket in it to finish, and the finish passes
  // were dropped without a word, the allowance left on every wall.
  //
  // Each takes what the pass before it left, standing the full height of the
  // wall, and comes down beside it rather than onto it, in laps the flutes
  // reach — the same pass as a contour's finish (see contour.js). What the
  // levels cleared is what says where beside it is clear.
  const entry = { ground, radius: r, limit: 1.25 * Math.max(0.05, params.stepdown ?? 1), dropped: 0 };
  for (const left of leaves) {
    const size = { radius: r, tolerance, stockToLeave: left };
    levels.forEach((level, k) => {
      if (level.region.length === 0) return;
      const wide = stillStanding(pocketRoom(level.shadow, regions, size).area, regions,
        { ...size, z: level.z, minClearedWidth: step });
      const area = besideRough(wide, level.area, allowance - left, tolerance);
      const under = level.beneath ? pocketRoom(level.beneath, regions, size).area : null;
      const loops = wallsEndingAt(area, under, levels[k + 1]?.region ?? []);
      if (loops.length === 0) return;
      const leadRoom = hasLead(lead) ? leadRoomFor(area, leadNotes) : null;
      for (const loop of loops) {
        for (const zz of finishLaps(params.topZ, level.z, fluteLengthOf(tool))) {
          if (cutLoopPass(cl, loop, zz, zz, {
            clearance, direction, params, lead: pocketSide(loop, lead, level.shadow), crossAt,
            entry, stepIn: allowance / finishPasses, leadRoom,
          })) cutAnything = true;
        }
      }
    });
  }

  if (leadNotes.gouged > 0 && cutAnything) {
    cl.info(`the ${lead.type} lead is left off ${plural(leadNotes.gouged, 'pass', 'passes')} `
      + 'where it would have reached across the pocket into a wall — a smaller lead radius keeps it.');
  }
  if (cutAnything) ramps.report(cl, params.rampAngle ?? 0);
  if (!cutAnything) {
    // "nothing here", "nothing this tool can reach" and "nothing left" are very
    // different problems, and only one of them is fixed by picking a smaller cutter
    const fits = levels.some((level) => level.area.length > 0);
    cl.warn(fits && regions?.cleared?.length > 0
      ? `pocket has nothing left to cut — the passes before it have already cleared all that a ⌀${tool.diameter}mm tool gets to`
      : sawRegion
        ? `pocket found regions but none fit a ⌀${tool.diameter}mm tool — try a smaller cutter`
        : 'pocket found no enclosed region to clear — pick the pocket floor face, or use Z-level clearing');
  }
  if (cutAnything && asked > step + 1e-9) {
    cl.info(`stepped ${(step / tool.diameter).toFixed(2)}×D rather than the `
      + `${(asked / tool.diameter).toFixed(2)}×D asked for: concentric rings further apart `
      + 'than the cutter\'s radius leave a spine of stock where they bend apart, and the '
      + 'next level would drop onto it at rapid.');
  }
  // What the stepover cannot buy. Every level of a concentric pocket opens with
  // one pass that has material on both sides of it, and no ordering removes it
  // — the innermost ring is only the shortest place to put it. It is worth
  // saying out loud because it looks exactly like a setting that was ignored:
  // the operation is set to take 0.4 of the cutter and part of it takes all of
  // it. A narrow pocket is the bad case, because there the innermost ring is
  // nearly as long as the wall.
  if (cutAnything && slotLength > tool.diameter * 4) {
    cl.info(`${slotLength.toFixed(0)}mm of this is the pass that opens each level, `
      + 'which is a full-width cut whatever the stepover says — the middle of a '
      + 'fresh level has stock on both sides. Adaptive clearing spirals in '
      + 'instead and never takes more than the engagement it is set.');
  }
  goHome(cl, clearance);
  return cl.finish();
}

/**
 * The ground at each level: `area`, where the tool centre may be at that depth,
 * and `region`, the part of it there is still something to cut in.
 *
 * A pocket is only a pocket where the part closes round it, and the part does not
 * close round every pocket at the same depth: the step plate's pocket is open at
 * the top face and enclosed a millimetre under it. What stands over it has to go
 * all the same. So a level is what is enclosed there *and* what is enclosed
 * further down and is not part of anything enclosed there — which is also what
 * makes every level lie inside the one above it, and the depth of each cut the
 * distance between two levels.
 */
function pocketLevels({
  mesh, tool, params, regions, allowance, finishing, step, tolerance,
}) {
  // What stays on a floor. The finish passes take the allowance off the walls and
  // there is nothing that takes it off a floor: a pocket set to come out finished
  // was to size all the way round and the allowance shallow. So the levels cut its
  // floors to size themselves.
  const skin = finishing ? 0 : allowance;
  const depths = depthLevelsFor({ ...params, stockToLeave: skin }, mesh, tool);
  const flats = finishing ? flatLevels(mesh).map((flat) => flat.z) : [];
  // The part as it stands the allowance *below* the cutter: a skin is as thick
  // under it as it is beside it — see clear2d. And as it stands under the floors
  // between a level and the next, for which walls end there: a shelf the cutter
  // has too little room on for a level of its own ends one as well. All of it in
  // one walk down the part.
  const silhouette = new SilhouetteStack(mesh, { tolerance });
  const r = tool.diameter / 2;
  const size = { radius: r, tolerance, stockToLeave: allowance, minClearedWidth: step };
  const levels = depths.map((z, k) => {
    const shadow = silhouette.down(z - skin);
    const next = depths[k + 1] ?? -Infinity;
    const floor = Math.min(...flats.filter((flat) => flat < z + 2e-3 && flat > next + 2e-3));
    return {
      z,
      shadow,
      beneath: Number.isFinite(floor) ? silhouette.down(Math.max(next, floor - 2 * tolerance)) : null,
      // where the cutter touches the part, for telling a wall from an edge an
      // earlier pass left
      keepout: offsetLoops(shadow, r + allowance, tolerance),
      ...pocketRoom(shadow, regions, size),
    };
  });
  for (let k = levels.length - 2; k >= 0; k--) {
    for (const { outer, holes } of unionWithHoles(levels[k + 1].area)) {
      const under = [outer, ...holes];
      if (intersectLoops(under, levels[k].area).length === 0) levels[k].area = [...levels[k].area, ...under];
    }
  }
  for (const level of levels) level.region = stillStanding(level.area, regions, { ...size, z: level.z });
  return levels;
}

/**
 * The walls that end at a level, and are finished there: all of a pocket the
 * level below does not carry on, and of one that goes on down narrower, the wall
 * its shelf ends at. That one used to be passed over — "finished on the floor it
 * reaches" — and kept its allowance however many finish passes were asked for.
 *
 * A pocket's area only shrinks going down, but not every pocket reaches the same
 * depth, and one can open up below a level where there was none: so the question
 * is asked piece by piece, of the very next level.
 *
 * @param area where the tool centre goes on this level's finish pass
 * @param under the same below the floors between this level and the next, or null
 *   where there are none
 * @param below what the next level cuts
 */
function wallsEndingAt(area, under, below) {
  const out = [];
  for (const { outer, holes } of unionWithHoles(area)) {
    const loops = [outer, ...holes];
    if (intersectLoops(loops, below).length === 0) out.push(...loops);
    // a wall the shelf has nothing to do with is the same line on both sides of it
    else if (under) out.push(...loops.filter((loop) => offEdgeRuns(loop, true, under, 0.05).length > 0));
  }
  return out;
}

/** Does a wall pass enter through a lead rather than straight onto the loop? */
function hasLead(lead) {
  return (lead?.type ?? 'none') !== 'none' && (lead?.radius ?? 0) > 0;
}

/**
 * Which side of a pocket ring the metal is on.
 *
 * A tool-centre loop cannot be asked: the offsetter winds the inward offset of
 * an enclosed void exactly as it winds the outward offset of a part outline, so
 * the two are indistinguishable from the loop alone — and they are opposites.
 * Round a boss the metal is what the loop encloses; round a pocket wall it is
 * everything the loop does not. Both answers matter twice over, because climb
 * milling and the lead-in arc both swing off the side the metal is not on: with
 * the boss answer the wall pass runs conventional and its arc lead swings out
 * through the wall it was about to finish. Measured on a 24×24 pocket with a
 * ⌀12 cutter, that arc put the cutter 2mm past the finished size.
 *
 * The region's outer boundaries are the pocket walls (metal outside); its holes
 * are islands standing in the pocket (metal inside), which is the ordinary
 * boss case again.
 *
 * **A hole is not an island just because it is a hole.** Rest machining
 * subtracts what an earlier pass already took (see pocketArea), and every
 * deduction leaves a hole in the region that is *air* — ground the first cutter
 * emptied — not a boss. Read off the winding alone those came back as bosses:
 * the leftover ribbon against the wall ran conventional and its lead arc swung
 * **out through the pocket wall**, 1.94mm past finished size with a ⌀3 cutter,
 * ten millimetres deep, on a pass whose whole purpose was to clean that wall
 * up. Nothing said a word, because with rest machining off the same operation
 * is clean and the ribbon only exists when it is on.
 *
 * So the question is put to the part rather than to the loop: a hole holds
 * metal when the part's own shadow at this depth is standing in it. That is the
 * same silhouette the pocket was found from, so there is no second description
 * of where the metal is.
 */
function pocketSide(loop, lead, shadow = null) {
  if (loopArea(loop) > 0) return { ...lead, materialOutside: true };
  return { ...lead, materialOutside: !loopEnclosesAny(loop, shadow) };
}

/**
 * Where the tool centre may go at this level, whatever has been cut there before.
 *
 * With a floor face picked, that pick *is* the pocket: everything inside it
 * that the part is not occupying at this depth. Taking the picked area minus
 * the silhouette rather than the picked area alone is what makes a boss
 * standing in the middle of a pocket survive being machined away.
 *
 * With nothing picked, the enclosed voids in the part's shadow are the pocket —
 * a hole in the shadow is a place the part is absent but surrounded, which is
 * exactly what a pocket is. So an unpicked pocket operation still does the
 * obvious thing.
 *
 * Avoided faces subtract from either. They used to be applied to a *bounding
 * rectangle* of the shadow, which meant a pocket op with only avoid picks would
 * machine the whole footprint of the part — the pick made it cut more, not less.
 *
 * @returns { found: whether any pocket exists here, area: where the centre may go }
 */
function pocketRoom(shadow, regions, { radius, tolerance, stockToLeave }) {
  const include = regions?.include ?? [];
  const found = include.length > 0
    ? diffLoops(offsetLoops(include, 0, tolerance), shadow)
    : enclosedVoids(shadow);
  // shrink by the radius so the cutter body stays inside the pocket walls;
  // a pocket narrower than the tool shrinks away to nothing, which is the
  // honest answer — that cutter cannot machine it
  let area = offsetLoops(found, -(radius + stockToLeave), tolerance);
  if ((regions?.avoid ?? []).length > 0) {
    area = applyRegionsToArea(area, { include: [], avoid: regions.avoid }, { radius, tolerance });
  }
  return { found: found.length > 0, area };
}

/**
 * `area` less what an earlier operation already took off.
 *
 * Out of where the centre may go and not out of the pocket: it is a deduction
 * from where the centre may *usefully* go. Taken from the pocket, before the
 * shrink, the cleared area was eroded twice — once there and once in
 * applyRegionsToArea — and a ring of air was cut round everything the first
 * cutter did.
 */
function stillStanding(area, regions, { radius, tolerance, z, minClearedWidth }) {
  if ((regions?.cleared ?? []).length === 0) return area;
  return applyRegionsToArea(area, { include: [], avoid: [], cleared: regions.cleared },
    { radius, tolerance, z, minClearedWidth });
}

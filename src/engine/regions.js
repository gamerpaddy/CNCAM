// Machining regions: the faces you picked in the viewport, applied to a path.
//
// Three lists, all optional and all in setup space:
//   avoid   — never machine here (clamps, fixtures, a surface already finished)
//   include — when non-empty, machine *only* here
//   cleared — already taken off by an earlier operation, so there is nothing
//             here to cut. See engine/rest.js.
//
// `cleared` is not `avoid` with a nicer name, and the difference is the sign of
// the tool adjustment. An avoided face is somewhere the cutter must not reach,
// so the region grows by the radius. A cleared area is somewhere the cutter may
// go freely — what is pointless is *cutting* there — so it shrinks by the
// radius instead: the tool has nothing to do only where the whole of it stands
// in air, and a centre within a radius of the boundary is still taking a chip
// off what is left.
//
// Areas and paths need different treatment. A clearing region is a filled shape,
// so it clips with ordinary polygon booleans. A contour pass is a line, so
// restricting it has to cut the line into surviving spans instead — clipping it
// as an area would return the region it encloses, which is a different curve.

import {
  diffLoops, intersectLoops, clipOpenPaths, loopToOpenPath, offsetLoops, loopArea,
  unionWithHoles, unionLoops, loopsBounds,
} from '../geom/clipper.js';
import { pointInLoops } from '../geom/inside.js';

function hasAny(list) { return Array.isArray(list) && list.length > 0; }

/**
 * The cleared area that applies at depth `z`.
 *
 * `cleared` arrives as a stack — one set of loops per depth the operation cuts
 * at — because how much an earlier pass took off depends on how deep you ask
 * (see engine/rest.js clearedStack). A query lands on the deepest slice at or
 * above it, which is the conservative direction: a slice computed higher up
 * claims more has been cleared than has, and skipping ground that is still
 * solid is the one way this may not fail.
 *
 * No depth given — a 3D finishing pass has no single one — takes the deepest
 * slice, which is the smallest area and claims the least. The stack is deepest
 * first, so that is the head of it.
 */
export function clearedLoopsAt(regions, z) {
  const stack = regions?.cleared;
  if (!hasAny(stack)) return [];
  // an ordinary loop list, from before this was a stack
  if (!stack[0]?.loops) return stack;
  if (!Number.isFinite(z)) return stack[0].loops;
  let best = null;
  for (const slice of stack) {
    if (slice.z <= z + 1e-6 && (!best || slice.z > best.z)) best = slice;
  }
  return best ? best.loops : [];
}

export function regionsActive(regions) {
  return !!regions
    && (hasAny(regions.avoid) || hasAny(regions.include) || hasAny(regions.cleared));
}

/**
 * What to add to "this pass cut nothing" when a region is in play.
 *
 * "Check the heights and the stock size" is the right thing to say about heights
 * and the wrong thing to say about a picked face — it sends somebody to the one
 * tab that is not the problem. A strategy that produced no motion asks this and
 * appends whatever comes back, so the Regions tab is named when it is the likely
 * cause and never claimed as the cause when there is no region at all. What an
 * earlier pass cleared is a region as well, and not one anybody finds on that tab.
 *
 * @returns a clause to append, or null when no region could be responsible
 */
export function regionRefusal(regions, radius = 0, tolerance = 0.01) {
  if (!regionsActive(regions)) return null;
  const { include } = toolAdjusted(regions, radius, tolerance);
  if (includeVanished(regions, include)) {
    return 'the faces picked to machine have no footprint at all — pick a surface '
      + 'rather than an edge, or clear the picks to machine the whole part';
  }
  // Behind a roughing pass that is the likely reason, and the one nobody has to act on
  const before = hasAny(regions.cleared)
    ? 'the passes before it may have cleared already all that this cutter gets to, or else ' : '';
  if (hasAny(regions.include)) {
    return `${before}it is ${before ? '' : 'also '}restricted to the faces picked on the Regions tab, which may `
      + 'leave it nothing to do at these heights';
  }
  if (hasAny(regions.avoid)) {
    return `${before}the keep-outs on the Regions tab — and any clamps in the setup — may be `
      + 'covering all of it';
  }
  return 'the passes before it have already cleared all that this cutter gets to';
}

/**
 * Grow the picked regions by the tool radius. A face is a place on the part,
 * but what gets restricted is where the tool *centre* may go — without this the
 * cutter would still overhang an avoided face by its radius.
 *
 * `includeGrow` is that adjustment for the include list, and it is not always
 * −radius. Shrinking is right when the pass runs *over* the picked face, which
 * is every clearing and finishing strategy. It is exactly wrong when the pass
 * runs along the face's *edge* and stands off it — a chamfer's tool centre is
 * outside the face by construction, so shrinking the face discards the whole
 * toolpath and the operation reports that the offsets came back empty. There
 * the region says which edges were picked, and it has to be grown far enough to
 * contain the path those edges produce.
 */
function toolAdjusted(regions, radius, tolerance, includeGrow = -radius, keepPick = false,
  z, minClearedWidth = 0) {
  const cleared = clearedLoopsAt(regions, z);
  return {
    avoid: hasAny(regions?.avoid) ? offsetLoops(regions.avoid, radius, tolerance) : [],
    include: hasAny(regions?.include)
      ? adjustedInclude(regions.include, includeGrow, tolerance, keepPick)
      : [],
    // eroded, not grown: see the note at the top of the file
    cleared: cleared.length
      ? worthSkippingOnce(regions, cleared, radius, tolerance, minClearedWidth) : [],
  };
}

/**
 * `worthSkipping`, remembered for the region set it was asked of.
 *
 * A strategy asks the same question of the same level more than once — the
 * region it will cut, and then the edge of what is already cleared — and each
 * answer is two offsets of a union that may have thousands of vertices.
 */
const skipped = new WeakMap();
function worthSkippingOnce(regions, cleared, radius, tolerance, minClearedWidth) {
  let byKey = skipped.get(cleared);
  if (!byKey) { byKey = new Map(); skipped.set(cleared, byKey); }
  const key = `${radius}|${tolerance}|${minClearedWidth}`;
  if (!byKey.has(key)) byKey.set(key, worthSkipping(cleared, radius, tolerance, minClearedWidth));
  return byKey.get(key);
}

/**
 * The cleared area, eroded by the cutter and with the slivers thrown away.
 *
 * Eroding is the whole of the tool adjustment (see the note at the top), and on
 * a ribbon it very nearly closes: a 12.5mm-wide margin cleared by a ⌀12 cutter
 * erodes to a line half a millimetre across. Deducting that saves no cutting at
 * all — and it splits the region it comes out of into an inside and an outside,
 * which the clearing walker then walks separately. Measured on a plain billet,
 * every deep level came out twice as long with rest machining on as with it off.
 *
 * So a piece of already-cleared ground counts only if a pass fits down it. An
 * opening — erode by half a pass, dilate back — drops the ones that do not and
 * leaves the ones that do their own shape. `minClearedWidth` is the strategy's
 * own stepover; without one nothing is dropped, which is the old behaviour.
 */
function worthSkipping(loops, radius, tolerance, minClearedWidth) {
  const eroded = offsetLoops(loops, -radius, tolerance);
  if (!(minClearedWidth > 0) || eroded.length === 0) return eroded;
  const shrunk = offsetLoops(eroded, -minClearedWidth / 2, tolerance);
  return shrunk.length ? offsetLoops(shrunk, minClearedWidth / 2, tolerance) : [];
}

/**
 * An include list that survives picking and not the tool offset.
 *
 * "Machine only here" and "here is too small for this cutter" is an operation
 * that cuts nothing — but the test was `if (include.length)`, asked of what came
 * back from the offset, so an include list that eroded away stopped restricting
 * anything at all and the pass machined the *whole part*. Silently, and in the
 * one direction a region is never allowed to fail in.
 *
 * The question belongs to the list the user picked, not to what survived it, and
 * `regionAllowsPoint` below already asked it that way — this is the same rule
 * for areas and for paths. The strategies report an empty region as "this cut
 * nothing", which is how it reaches the user.
 */
function includeVanished(regions, include) {
  return hasAny(regions?.include) && include.length === 0;
}

/**
 * The include list moved by the tool adjustment — unless that is what empties it.
 *
 * Eroding by the radius asks "where does the whole cutter fit **inside** the
 * pick". That is the right question for a pocket floor with walls round it, and
 * the wrong one for an outside shoulder: there the cutter reaches the ledge from
 * off the part, and its centre is never inside the pick at all. A 10mm shoulder
 * picked with a ⌀12 cutter eroded away to nothing and the pass refused to cut a
 * step it can machine perfectly well.
 *
 * So where the erosion empties the pick, the pick stands as it was. Nothing is
 * made unsafe by that: the erosion is a *refinement*, not the thing keeping the
 * cutter off the part — the strategy's own region is stock minus part, and that
 * is what forbids a gouge. A centre anywhere inside the pick still sweeps the
 * whole of it, which is what "machine here" asked for.
 *
 * `keepPick` is off for `regionAllowsPoint`, and the difference is real rather
 * than an oversight: drilling has no path to trim, only a hole centre, and a
 * face too small for the drill is a face the drill cannot make a hole in. An
 * area strategy is not confined that way — it is removing stock.
 */
function adjustedInclude(loops, grow, tolerance, keepPick) {
  if (Math.abs(grow) < 1e-9) return loops;
  let byKey = adjusted.get(loops);
  if (!byKey) { byKey = new Map(); adjusted.set(loops, byKey); }
  const key = `${grow}|${tolerance}|${keepPick}`;
  if (!byKey.has(key)) byKey.set(key, movedInclude(loops, grow, tolerance, keepPick));
  return byKey.get(key);
}

/** `adjustedInclude`, remembered per list: a strategy asks at every level it cuts. */
const adjusted = new WeakMap();

/**
 * The picks, each kept or each eroded away *on its own*.
 *
 * The rule above — "where the erosion empties the pick, the pick stands" — was
 * applied to the list as a whole, so it held for one face and not for two. Pick
 * a floor and a ten-millimetre shoulder with a ⌀12 cutter: the floor erodes to
 * something, the shoulder to nothing, the list as a whole is not empty, and the
 * shoulder is silently dropped. The pass machines the floor and says nothing of
 * the other face that was asked for. A piece that erodes away stands as it was,
 * exactly as it would have if it had been the only one.
 */
function movedInclude(loops, grow, tolerance, keepPick) {
  const moved = offsetLoops(loops, grow, tolerance);
  if (!keepPick) return moved;
  if (moved.length === 0) return loops;
  if (grow > 0 || loops.length < 2) return moved;
  const pieces = unionWithHoles(loops);
  if (pieces.length < 2) return moved;
  const stood = [];
  for (const { outer, holes } of pieces) {
    if (offsetLoops([outer, ...holes], grow, tolerance).length === 0) stood.push(outer, ...holes);
  }
  return stood.length ? [...moved, ...stood] : moved;
}

/**
 * The edge, in tool-centre terms, of what earlier passes have cleared at `z`.
 *
 * A cutter whose centre is on it has its whole disc over cleared ground and
 * touches the stock that remains only tangentially, so a pass along it removes
 * nothing — the same fact as the stock edge, which clearing already leaves out.
 */
export function clearedEdgeAt(regions, { radius = 0, tolerance = 0.01, z, minClearedWidth = 0 } = {}) {
  if (!regionsActive(regions)) return [];
  return toolAdjusted(regions, radius, tolerance, -radius, true, z, minClearedWidth).cleared;
}

/** The most cells a `clearedProbe` mask may have, per slice — 4MB of bytes. */
const MAX_MASK_CELLS = 4_000_000;

/**
 * Whether a cutter whose tip is at height `z` would find nothing to cut at
 * (x, y) — because an earlier pass has already taken everything above `z` off
 * the ground under the whole of it.
 *
 * A 3D finishing pass asks this and a 2D pass does not, because it has no
 * level. `clearedAt` answers a question about *a depth*, and a finishing pass
 * runs at whatever depth the surface is at: on a faced top it is the face's
 * own level, on a pocket floor it is the floor, on a dome it changes by the
 * millimetre. Given no depth the stack answers with its deepest slice, which is
 * the one that claims the least — so after a facing pass the pass was told the
 * *whole billet* was cleared (the face's slice is the only one with anything in
 * it) and cut nothing, and after a roughing pass it was told only the margin
 * round the part was, and cut everything. Neither is what the earlier passes
 * did.
 *
 * What an earlier pass did is a statement about one level: at `slice.z` and
 * above, within `slice.loops`, there is no metal. A cutter with its tip at or
 * above that level, whose disc stands wholly inside those loops, has nothing
 * under it to touch — and that is the whole of the condition. It is read off the
 * highest slice at or below the tip, because cleared ground only grows toward
 * the top of a part and that slice is the largest of the ones that qualify. A
 * tip *below* every slice is below everything an earlier pass reached, and there
 * the answer is no.
 *
 * The slices are eroded by the cutter's radius for the reason the top of this
 * file gives, and then by a little more, because the answer is a lookup in a
 * grid: a cell counts only when all of it is clear, so the extra is what makes a
 * test at the cell's *centre* mean the cell's *corner*. It is `0.75` of a cell,
 * past the half-diagonal, and costs nothing a finishing pass would notice.
 *
 * `slack` is what the path is chorded to anyway. A surface within it of the
 * level an earlier pass left is already at its finished height as far as this
 * pass can tell, and a tip that high cuts a shaving of that thickness at most.
 *
 * @param bounds {min:[x,y], max:[x,y]} — everything that will be asked about
 * @returns (x, y, z) => boolean, or null when there is no height-aware cleared
 *   ground at all, which is every first operation
 */
export function clearedProbe(regions, {
  radius = 0, tolerance = 0.01, bounds = null, cell = Math.max(0.2, 2 * tolerance),
} = {}) {
  const stack = regions?.cleared;
  if (!hasAny(stack) || !stack[0]?.loops || !bounds) return null;
  const slices = stack.filter((slice) => slice.loops.length > 0).sort((a, b) => a.z - b.z);
  if (slices.length === 0) return null;

  const extent = (g) => [
    Math.floor((bounds.max[0] - bounds.min[0]) / g) + 3,
    Math.floor((bounds.max[1] - bounds.min[1]) / g) + 3,
  ];
  let g = cell;
  while (extent(g)[0] * extent(g)[1] > MAX_MASK_CELLS) g *= 1.25;
  const [nx, ny] = extent(g);
  const ox = bounds.min[0] - g;
  const oy = bounds.min[1] - g;

  // Built the first time a slice is asked about, and not before: a pass over a
  // faced top asks about one slice, and the stack holds one for every level the
  // roughing before it cut at.
  const masks = new Map();
  const maskOf = (slice) => {
    if (masks.has(slice)) return masks.get(slice);
    const eroded = worthSkippingOnce(regions, slice.loops, radius + 0.75 * g, tolerance, 0);
    const mask = eroded.length ? rasterise(eroded, ox, oy, g, nx, ny) : null;
    masks.set(slice, mask);
    return mask;
  };

  const slack = Math.max(tolerance, 1e-3);
  return (x, y, z) => {
    let at = null;
    for (const slice of slices) {
      if (slice.z <= z + slack) at = slice; else break;
    }
    if (!at) return false;
    const mask = maskOf(at);
    if (!mask) return false;
    const i = Math.floor((x - ox) / g);
    const j = Math.floor((y - oy) / g);
    return i >= 0 && j >= 0 && i < nx && j < ny && mask[j * nx + i] === 1;
  };
}

/**
 * Fill a grid with the cells whose centres are inside `loops`, by the even-odd
 * rule — which is the right one for what the clipper hands back, an outline and
 * the holes in it.
 *
 * Row by row: every edge is dropped into the rows whose centre line it crosses,
 * and a row is filled between its crossings in pairs. That is one pass over the
 * edges instead of one per row, which matters on a slice with ten thousand
 * vertices and a grid that is a thousand rows tall.
 */
function rasterise(loops, ox, oy, g, nx, ny) {
  const mask = new Uint8Array(nx * ny);
  const rows = new Array(ny).fill(null);
  for (const loop of loops) {
    const n = loop.length / 2;
    for (let k = 0; k < n; k++) {
      const ax = loop[k * 2];
      const ay = loop[k * 2 + 1];
      const m = (k + 1) % n;
      const bx = loop[m * 2];
      const by = loop[m * 2 + 1];
      if (ay === by) continue;
      // rows whose centre line, y = oy + (j + ½)·g, lies in [low, high)
      const j0 = Math.max(0, Math.ceil((Math.min(ay, by) - oy) / g - 0.5));
      const j1 = Math.min(ny - 1, Math.ceil((Math.max(ay, by) - oy) / g - 0.5) - 1);
      for (let j = j0; j <= j1; j++) {
        const y = oy + (j + 0.5) * g;
        (rows[j] ??= []).push(ax + ((y - ay) * (bx - ax)) / (by - ay));
      }
    }
  }
  for (let j = 0; j < ny; j++) {
    const xs = rows[j];
    if (!xs) continue;
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil((xs[k] - ox) / g - 0.5));
      const i1 = Math.min(nx - 1, Math.ceil((xs[k + 1] - ox) / g - 0.5) - 1);
      for (let i = i0; i <= i1; i++) mask[j * nx + i] = 1;
    }
  }
  return mask;
}

/**
 * Two stacks of cleared ground as one: at every height either of them has a
 * slice for, what the two of them cleared together.
 *
 * Cleared ground only ever grows toward the top of a part, so asking a stack
 * about a height above its shallowest slice is answered by that slice — a subset
 * of the truth, which is the safe direction. Either list may be absent, or an
 * ordinary loop list from before this was a stack, which stands for itself.
 */
export function mergeCleared(a, b) {
  if (!hasAny(a)) return b;
  if (!hasAny(b)) return a;
  if (!a[0]?.loops || !b[0]?.loops) return b[0]?.loops ? b : a;
  const zs = [...new Set([...a, ...b].map((slice) => slice.z))].sort((p, q) => p - q);
  const flank = Math.max(0, ...[...a, ...b].map((slice) => slice.flank ?? 0));
  return zs.map((z) => ({
    z,
    loops: unionLoops([...clearedLoopsAt({ cleared: a }, z), ...clearedLoopsAt({ cleared: b }, z)]),
    flank,
  })).filter((slice) => slice.loops.length > 0);
}

/**
 * How high the stock still stands at (x, y), as far as earlier passes' cleared
 * ground says: the deepest level above `z` that cleared it, or null where no
 * level above did — which means nothing is known about it.
 *
 * What a level cleared is empty down to that level, so the stock under it
 * cannot be higher.
 */
export function standingTopAt(regions, x, y, z) {
  const stack = regions?.cleared;
  if (!hasAny(stack) || !stack[0]?.loops) return null;
  let best = null;
  for (const slice of stack) {
    // the flank a shaped cutter leaves standing beside its own pass counts as
    // stock: it is what a rapid down to "level + gap" runs into
    const stands = slice.z + (slice.flank ?? 0);
    if (slice.z <= z + 1e-6 || (best !== null && stands >= best)) continue;
    if (pointInLoops(slice.loops, x, y)) best = stands;
  }
  return best;
}

/**
 * How high the stock can stand under a cutter that goes along `points`
 * ([x0, y0, x1, y1, …]), on the word of the ground earlier passes cleared: the
 * deepest level above `z` at which *the whole cutter* stands in cleared ground
 * at every one of those points — the same test that deducts a cleared stretch
 * from a pass. `fallback` where no level above does.
 *
 * A pass that was told some of its path is already cleared still has to come
 * down somewhere, and coming down from the top of the billet through ground
 * the deduction has just declared empty is the whole of the cost the deduction
 * was meant to save.
 */
export function standingTopOver(regions, points, z, fallback,
  { radius = 0, tolerance = 0.01, minClearedWidth = 0, samples = 40 } = {}) {
  const stack = regions?.cleared;
  if (!hasAny(stack) || !stack[0]?.loops) return fallback;
  const n = points.length / 2;
  const stride = Math.max(1, Math.floor(n / samples));
  let top = fallback;
  // shallowest slice first would stop at the first that holds every point; the
  // stack is deepest first, so walk it from the far end
  const above = stack.filter((slice) => slice.z > z + 1e-6).sort((a, b) => a.z - b.z);
  for (const slice of above) {
    const stands = slice.z + (slice.flank ?? 0);
    if (stands >= top) break;
    const eroded = worthSkippingOnce(regions, slice.loops, radius, tolerance, minClearedWidth);
    if (eroded.length === 0) continue;
    let all = true;
    for (let i = 0; i < n; i += stride) {
      if (!pointInLoops(eroded, points[i * 2], points[i * 2 + 1])) { all = false; break; }
    }
    if (all) { top = stands; break; }
  }
  return top;
}

/** Restrict a filled machining region (clearing, facing, raster bounds). */
export function applyRegionsToArea(loops, regions, {
  radius = 0, tolerance = 0.01, includeGrow, z, minClearedWidth = 0,
} = {}) {
  if (!regionsActive(regions) || loops.length === 0) return loops;
  const { avoid, include, cleared } = toolAdjusted(
    regions, radius, tolerance, includeGrow ?? -radius, true, z, minClearedWidth);
  if (includeVanished(regions, include)) return [];
  let out = loops;
  if (include.length) out = intersectLoops(out, include);
  if (avoid.length) out = diffLoops(out, avoid);
  if (cleared.length) {
    out = diffLoops(out, cleared);
    out = reachingMetal(out, clearedLoopsAt(regions, z), radius, tolerance);
  }
  return out;
}

/** The thinnest film of standing metal a rest pass goes back for, in mm. */
const FILM = 0.02;
/** …where it is a film, all along a wall. A speck has to be thicker, or longer than this, mm. */
const SPECK = { thick: 0.06, long: 2 };

/**
 * What is left of a region once the cleared ground is out of it, less the
 * pieces that have no metal to cut.
 *
 * The deduction is a boolean between two shapes that are, along every wall the
 * earlier cutter reached, *the same curve* — the part offset by one radius and
 * the part offset by another and brought back. They agree to within the arc
 * tolerance and not exactly, so what survives the subtraction along such a wall
 * is a string of slivers a few microns wide, one at each facet of a round hole.
 * Each of them is a region, and a region gets an entry and a pass: a ⌀3 cutter
 * cleaning up after a ⌀8 one on the hole plate made 455 separate descents, 32
 * of them at every level round a hole the ⌀8 had finished, and 4.1m of ramping
 * for 0.8m of cut.
 *
 * Whether a piece is worth visiting is not a question about its own width — a
 * slot exactly as wide as the cutter is a region of no width at all with a
 * cutter's worth of metal in it. It is a question about the metal. So: take
 * everything the cutter would sweep from the surviving centres, remove what is
 * already cleared, and what remains is the standing metal those centres are
 * there for. A piece is kept when some of that metal is thicker than a film,
 * and dropped when none of it is.
 *
 * Nor is it there for a speck. A round hole is a polygon here, and a ⌀12 cutter on its
 * way round one of 48 sides leaves 0.02mm in each of the 48 corners, three quarters of a
 * millimetre long. A ⌀2 cutter sent after a narrow slot called at every one of them on
 * every level, 13mm down the wall of a ⌀26 hole: that was most of its ten minutes.
 * An allowance as thin is another matter. It is all along the wall, and is what the
 * pass is for.
 *
 * Whole pieces, kept or dropped; never trimmed. Trimming would put a new edge
 * through a region the walker is about to offset, for the sake of a few
 * millimetres of path.
 */
function reachingMetal(loops, cleared, radius, tolerance) {
  if (loops.length === 0 || cleared.length === 0 || !(radius > 0)) return loops;
  const film = Math.max(FILM, 2 * tolerance);
  const metal = diffLoops(offsetLoops(loops, radius, tolerance), cleared);
  const thick = metal.length ? withoutSpecks(offsetLoops(metal, -film / 2, tolerance), film, tolerance) : [];
  if (thick.length === 0) return [];
  // back out to full size, and then to every centre whose cutter touches it
  const within = offsetLoops(thick, film / 2 + radius + tolerance, tolerance);
  const pieces = unionWithHoles(loops);
  const kept = [];
  let dropped = 0;
  for (const { outer, holes } of pieces) {
    if (intersectLoops([outer, ...holes], within).length === 0) { dropped++; continue; }
    kept.push(outer, ...holes);
  }
  return dropped ? kept : loops;
}

/** Standing metal, `film` of its thickness off, less the pieces that are a SPECK. */
function withoutSpecks(metal, film, tolerance) {
  const kept = [];
  for (const { outer, holes } of unionWithHoles(metal)) {
    const { min, max } = loopsBounds([outer]);
    if (Math.hypot(max[0] - min[0], max[1] - min[1]) < SPECK.long
      && offsetLoops([outer, ...holes], (film - SPECK.thick) / 2, tolerance).length === 0) continue;
    kept.push(outer, ...holes);
  }
  return kept;
}

/**
 * Restrict closed contour passes.
 * @returns { closed, open } — closed loops survive untouched, clipped spans
 *          come back as open polylines to be cut end to end
 */
export function applyRegionsToPaths(loops, regions, {
  radius = 0, tolerance = 0.01, includeGrow, z,
} = {}) {
  if (!regionsActive(regions) || loops.length === 0) return { closed: loops, open: [] };
  const { avoid, include, cleared } = toolAdjusted(
    regions, radius, tolerance, includeGrow ?? -radius, true, z);
  if (includeVanished(regions, include)) return { closed: [], open: [] };

  let paths = loops.map(loopToOpenPath);
  if (include.length) paths = clipOpenPaths(paths, include, 'intersect');
  if (avoid.length) paths = clipOpenPaths(paths, avoid, 'difference');
  if (cleared.length) paths = clipOpenPaths(paths, cleared, 'difference');

  // A loop the clip never touched is still a loop.
  //
  // Everything above goes through the open-path clipper, which is right — a
  // line has to be cut into surviving spans — but it used to hand *everything*
  // back as an open span, including the loops it had not touched at all. That
  // is not a smaller claim about the same path, it is a different path: a
  // closed pass ramps down around itself and levels the floor as it goes, and
  // an open one descends along the span and then walks it again at depth. So
  // the mere presence of a region changed passes nowhere near it — measured on
  // the sample part, a clamp declared 500mm clear of the work made a contour
  // 32mm shorter and a slot 30% longer, with nothing clipped in either.
  //
  // `loopToOpenPath` marks a loop by repeating its first point, so a path that
  // still ends where it began is one that survived whole. It goes back as the
  // loop it *was* — not the clipper's copy of it.
  //
  // That distinction is the whole of the second half of this bug. An open-path
  // clip makes no promise about where a surviving path starts or which way
  // round it runs, and for a path it did not cut it hands back the same corners
  // rotated and, for a hole, reversed. The shape is identical and the winding
  // is not — and the winding is what says whether the metal is inside or
  // outside the loop (contour.js resolveLead reads `loopArea(loop) < 0`). So a
  // pocket wall came back reading as a boss: climb milling became conventional
  // and the lead curled the wrong way, on every ring of every pocket, because a
  // clamp was declared half a metre from the part.
  //
  // Returning the original array also restores the start point, so a pass that
  // nothing clipped is the same pass down to the byte.
  const closed = [];
  const open = [];
  let byKey = null;
  for (const path of paths) {
    if (!isClosedPath(path)) { open.push(path); continue; }
    const survivor = path.slice(0, -2);
    // built on the first survivor, because a clip that cut everything into
    // spans never needs it
    if (!byKey) {
      byKey = new Map();
      for (const loop of loops) {
        const k = loopKey(loop);
        if (k) byKey.set(k, loop);
      }
    }
    closed.push(byKey.get(loopKey(survivor) ?? '') ?? survivor);
  }
  return { closed, open: joinedAtSeams(open, loops) };
}

/** Two ends this close together are one point, mm: the clipper works on a grid. */
const SAME = 1e-3;

/**
 * Spans that meet where their loop was opened, as the one span they are.
 *
 * The clipper is handed a loop as a line from its first point round to it again, and
 * where that point stays and some other part of the loop does not, what runs from one
 * side of a clamp all the way round to the other comes back in two halves. A tool that
 * does not know cuts the one, climbs over the clamp to the far end of the other, and
 * does so again at every depth.
 */
function joinedAtSeams(open, loops) {
  if (open.length < 2) return open;
  const out = [...open];
  for (const loop of loops) {
    const atSeam = (path, i) => Math.abs(path[i] - loop[0]) < SAME && Math.abs(path[i + 1] - loop[1]) < SAME;
    const there = [];
    out.forEach((path, i) => {
      if (atSeam(path, path.length - 2)) there.push({ i, ends: true });
      else if (atSeam(path, 0)) there.push({ i, ends: false });
    });
    if (there.length !== 2) continue;
    const [into, from] = there[0].ends ? there : [there[1], there[0]];
    const before = into.ends ? out[into.i] : backwards(out[into.i]);
    const after = from.ends ? backwards(out[from.i]) : out[from.i];
    out[Math.min(into.i, from.i)] = [...before, ...after.slice(2)];
    out.splice(Math.max(into.i, from.i), 1);
  }
  return out;
}

function backwards(path) {
  const out = [];
  for (let i = path.length - 2; i >= 0; i -= 2) out.push(path[i], path[i + 1]);
  return out;
}

/**
 * Vertex count, centroid and enclosed area — invariant under rotation and
 * reversal, which is what makes it a key the clipper's copy and the original
 * both hash to. Anything the clip actually cut comes back as an open path and
 * never reaches here, so the only question is which untouched loop this is, and
 * two loops agreeing on all three to a hundredth of a micron are the same loop.
 */
function loopKey(loop) {
  const n = loop.length / 2;
  if (n < 3) return null;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i++) { cx += loop[i * 2]; cy += loop[i * 2 + 1]; }
  const round = (v) => Math.round(v * 1e5);
  return `${n}|${round(cx / n)}|${round(cy / n)}|${round(Math.abs(loopArea(loop)))}`;
}

/**
 * Restrict an operation that works at a *point* rather than along a path.
 *
 * Drilling and boring do not have a curve to clip: they have a list of hole
 * centres, and the only question about each one is whether the tool is allowed
 * to be there. Both strategies used to not ask it at all — they never took
 * `regions` — so a picked keep-out face did nothing to them and, far worse, so
 * did a clamp: `resolveRegions` puts every fixture's footprint in `avoid` for
 * every operation, and a 30mm jaw sitting on top of a hole was measured being
 * drilled and bored straight through while all ten other strategies routed
 * round it.
 *
 * `radius` is how far the operation takes material off from that centre — the
 * drill's own radius, the bore's finished radius — so `avoid` grows by it and
 * `cleared` erodes by it, as for a path.
 *
 * `include` does *not* shrink by it. A path is confined to a picked face by
 * keeping the whole cutter inside it; a hole is somewhere the cutter already
 * is, and the only question is whether the hole is what was picked. Eroding by
 * the radius answered a different one — whether a face is wider than the tool —
 * and it was wrong in the case that matters: picking a hole by its own wall,
 * which is how nearly everybody does it, gave a band a few millimetres wide, so
 * a ⌀20 hole eroded by its own ten-millimetre radius left nothing and "no bores"
 * came back for the one that was picked, while a ⌀10 next to it worked. The list
 * arrives already read as areas (see app/regions-ui.js, which fills a picked
 * ring), so a hole is in it when its centre is.
 *
 * An `include` list that is not empty forbids everywhere it does not reach,
 * however little of it survives: the question is asked of the list the user
 * picked, so a pick that has no area at all refuses the hole instead of quietly
 * re-permitting the whole part.
 */
export function regionAllowsPoint(regions, x, y, { radius = 0, tolerance = 0.01, z } = {}) {
  if (!regionsActive(regions)) return true;
  const { avoid, include, cleared } = toolAdjusted(regions, radius, tolerance, 0, false, z);
  if (hasAny(regions.include) && !pointInLoops(include, x, y)) return false;
  if (avoid.length && pointInLoops(avoid, x, y)) return false;
  if (cleared.length && pointInLoops(cleared, x, y)) return false;
  return true;
}

/**
 * Where a clearing pass may stand its axis: `(x, y) => boolean`, or null where nothing
 * holds it anywhere.
 *
 * For whoever wants to know afterwards where such a pass has been (engine/standing.js).
 * What was cleared before it is no part of the answer: ground it leaves out for that is
 * gone all the same. A hair inside the line, since the line itself is where the pass goes.
 */
export function centreRoom(regions, { radius = 0, tolerance = 0.01 } = {}) {
  const only = { include: regions?.include, avoid: regions?.avoid };
  if (!regionsActive(only)) return null;
  const inside = Math.max(0, radius - 2 * tolerance);
  const { avoid, include } = toolAdjusted(only, inside, tolerance, -inside, true);
  if (includeVanished(only, include)) return () => false;
  return (x, y) => !(include.length && !pointInLoops(include, x, y))
    && !(avoid.length && pointInLoops(avoid, x, y));
}

/** Whether a polyline ends where it started — see applyRegionsToPaths. */
function isClosedPath(path) {
  const n = path.length;
  // three distinct points plus the repeat: fewer is not a loop worth cutting
  if (n < 8) return false;
  // The clipper quantises to a fixed grid, so the returned endpoints are equal
  // to within it rather than bit-identical.
  return Math.abs(path[0] - path[n - 2]) < 1e-6 && Math.abs(path[1] - path[n - 1]) < 1e-6;
}

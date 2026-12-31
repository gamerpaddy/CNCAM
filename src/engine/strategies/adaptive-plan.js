// Which depths an adaptive pass cuts at, in what order, and how wide a bite
// each of them takes.
//
// The strategy's trade is a narrow bite taken deep, and it only pays where the
// cut really is deep. Working down from the top, a level for every flat face of
// the part turns the trade inside out: the first level of a billet standing a
// millimetre proud is 0.7mm deep, and it was cut over the whole billet at the
// same 0.15xD bite as a level twelve millimetres deep — ground the next level
// then cut all over again. On the step plate that was 9.4m of a 23m program,
// and on the hole plate nearly all of it.
//
// So the billet is taken in slabs, each as deep as the stepdown allows, and a
// slab is cut from its floor up:
//
//   * its floor first, wherever the cutter can stand down there, straight from
//     the top of the slab — the full depth of cut, once;
//   * then back up over the shelves and slopes that kept the cutter off that
//     floor, each level taking only the ground the ones under it could not, and
//     all of the metal above itself in one go. A level that finds nothing new
//     costs nothing.
//
// Every square millimetre of the billet is then cut once per slab, at the full
// height standing over it, instead of once per level.
//
// And where that height is less than the stepdown the bite is wider, so that
// depth times bite — the area of the chip, which is what bends a cutter — stays
// what the pass was set to. Up to a limit: see `biteAt`.

/** The most levels a plan is worked out over exactly; beyond it, see `planSlabs`. */
const MAX_CANDIDATES = 400;

/**
 * What a slab costs besides its cutting, as millimetres of path: the way in, and
 * the lap along the part's own wall that every floor ends with.
 */
const SLAB_OVERHEAD = 150;

/**
 * How wide a bite a cut `depth` deep may take, in mm.
 *
 * `bite` is the width the operation was given, for a cut as deep as `stepdown`.
 * A shallower cut takes a wider one, so that the area of the cut is the same;
 * never narrower than asked (a cut a little deeper than the stepdown is the
 * stepdown rule's business, not this one's) and never wider than `widest`.
 */
export function biteAt(depth, { bite, stepdown, widest }) {
  if (!(widest > bite) || !(depth > 0)) return bite;
  return Math.min(widest, Math.max(bite, (bite * stepdown) / depth));
}

/**
 * Group levels into slabs.
 *
 * Any level may be a slab's floor, as long as no slab is deeper than the
 * stepdown; the choice is made by what the whole pass then costs. That is worth
 * working out rather than sharing the depth evenly, because a floor put *at* a
 * wide shelf cuts it at full depth, and one a millimetre above it leaves the
 * shelf to the next slab as a skin. The cost of a level is the ground it opens
 * over the bite it opens it with, which is the length of its path.
 *
 * @param levels descending heights, the last of them the bottom of the cut
 * @param topZ where the first slab starts
 * @param areaAt (z) => mm² the cutter's centre may cover at that height; it
 *   only ever shrinks on the way down
 * @param bites { bite, stepdown, widest } — see `biteAt`
 * @returns [{ top, levels }] from the top down, each slab's levels from its
 *   floor up
 */
export function planSlabs({ levels, topZ, areaAt, bites }) {
  const zs = levels.filter((z) => z < topZ - 1e-9);
  if (zs.length === 0) return levels.length ? [{ top: topZ, levels: [...levels].reverse() }] : [];
  if (zs.length > MAX_CANDIDATES) return evenSlabs(zs, topZ, bites.stepdown);
  const areas = zs.map((z) => areaAt(z));
  // cost[i]: the cheapest way to cut everything from level i − 1 down, i = 0
  // being the top of the billet; next[i] the floor of the first slab of it
  const n = zs.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const next = new Int32Array(n + 1).fill(-1);
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    const top = i === 0 ? topZ : zs[i - 1];
    for (let j = i; j < n; j++) {
      // a slab is never deeper than the stepdown, unless there is no level
      // within it to stop at
      if (j > i && top - zs[j] > bites.stepdown + 1e-6) break;
      let path = areas[j] > 0 ? SLAB_OVERHEAD : 0;
      path += areas[j] / biteAt(top - zs[j], bites);
      for (let k = j - 1; k >= i; k--) {
        path += Math.max(0, areas[k] - areas[k + 1]) / biteAt(top - zs[k], bites);
      }
      if (path + cost[j + 1] < cost[i] - 1e-9) {
        cost[i] = path + cost[j + 1];
        next[i] = j;
      }
    }
  }
  const slabs = [];
  for (let i = 0; i < n;) {
    const j = next[i];
    slabs.push({ top: i === 0 ? topZ : zs[i - 1], levels: zs.slice(i, j + 1).reverse() });
    i = j + 1;
  }
  return slabs;
}

/** The plain grouping, for a pass with too many levels to choose between: each slab as deep as it may be. */
function evenSlabs(zs, topZ, stepdown) {
  const slabs = [];
  let top = topZ;
  for (let i = 0; i < zs.length;) {
    let j = i;
    while (j + 1 < zs.length && top - zs[j + 1] <= stepdown + 1e-6) j++;
    slabs.push({ top, levels: zs.slice(i, j + 1).reverse() });
    top = zs[j];
    i = j + 1;
  }
  return slabs;
}

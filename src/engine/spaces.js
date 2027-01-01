// The room a part leaves in its billet: which of it stands open to the side, which is
// closed in, and how much of either a cutter of a given size gets to.
//
// Everything a milling plan has to decide comes down to those three. Ground that is
// open is roughed from outside, a pocket is entered from above; and which cutters it
// takes is a matter of the narrowest places, which are what the one that does most of
// the work leaves standing. So the part is read the way it is cut, a layer at a time
// between its level faces: the ground of a layer is what is free just over its floor,
// and what a cutter leaves of that is the ground less what a disc of its size can sweep.
//
// Slices, not silhouettes, one over the other from the top down. On a part with walls
// they come to the same thing, and a silhouette of a sculpted one takes twenty seconds.

import { flatLevels } from '../geom/mesh.js';
import { sliceMeshZ } from '../geom/slice.js';
import {
  unionLoops, diffLoops, intersectLoops, offsetLoops, cleanLoops, unionWithHoles, loopArea,
  loopsBounds,
} from '../geom/clipper.js';

/** No more layers than this: the level faces with the most to them, when there are more. */
const MOST_LAYERS = 24;
/** How far over a floor the walls round it are read, mm. */
const ABOVE = 0.02;
/** What is left thinner than twice this is the rounding of two curves, not metal, mm. */
const CRUMB = 0.05;
/** The ground kept round the part, mm: more than half of any cutter that is asked about. */
const ROUND_IT = 25;
/** A floor, a pocket or a leftover smaller than this is not one, mm². */
export const SMALLEST = 4;
/** An end mill that cuts to size is run in a gap no narrower than this many of its diameters. */
export const GAP_FOR = 1 / 0.92;
/**
 * …and one that leaves an allowance does not get into a gap that is not this much wider
 * than it is, mm: the allowance on either wall, and some way to go between them.
 */
export const ROOM = 0.8;
/**
 * How narrow a place is that a cutter got into which has been over this kind of ground:
 * all of it is roughed, and a pocket or an outline is cut to size.
 */
export const been = (kind, cutter) => (kind === 'all' ? cutter + ROOM : Math.min(cutter + ROOM, cutter * GAP_FOR));
/** The smallest cutter for a rounded corner. A tighter one is as good as sharp, mm. */
const LEAST_FOR_CORNER = 2;
/** What the outlines are read to, and how round a corner is swept: well inside a crumb, mm. */
const READ_TO = 0.02;
const SWEPT_TO = 0.03;

const areaOf = (loops) => Math.abs(loops.reduce((sum, loop) => sum + loopArea(loop), 0));
const flatten = (regions) => regions.flatMap(({ outer, holes }) => [outer, ...holes]);
const asPiece = (region) => {
  const loops = flatten([region]);
  return { loops, area: areaOf(loops) };
};

/** What a disc of this size cannot sweep of an area: `[{ loops, area }]`, crumbs left out. */
function leftBy(ground, diameter) {
  if (!ground.length) return [];
  const r = diameter / 2;
  const swept = offsetLoops(offsetLoops(ground, -r, SWEPT_TO), r, SWEPT_TO);
  const rest = swept.length ? diffLoops(ground, swept) : ground;
  const pieces = rest.length ? unionWithHoles(offsetLoops(rest, -CRUMB, SWEPT_TO)) : [];
  return pieces.map(asPiece).filter((p) => p.area > 1e-3);
}

/** The disc `r` round a point, as a loop a hair too big rather than too small. */
function disc(cx, cy, r, sides = 48) {
  const out = [];
  for (let i = 0; i < sides; i++) {
    const a = (2 * Math.PI * i) / sides;
    out.push(cx + (r / Math.cos(Math.PI / sides)) * Math.cos(a), cy + (r / Math.cos(Math.PI / sides)) * Math.sin(a));
  }
  return out;
}

/**
 * @param mesh the part, in the setup's own space
 * @param options.bounds the part's own box
 * @param options.holes round holes that are made some other way, `[{ cx, cy, r, top, bottom }]`:
 *   read as though they were not there
 * @param options.slopes whether the part has any, and so needs reading between its floors
 * @returns a Spaces
 */
export function readSpaces(mesh, { bounds, holes = [], slopes = false }) {
  const top = bounds.max[2];
  const bottom = bounds.min[2];
  let levels = [];
  for (const l of flatLevels(mesh)) {
    if (!(l.area > 1) || l.z > top - 0.05 || l.z < bottom + 0.05) continue;
    const last = levels[levels.length - 1];
    if (last && last.z - l.z < 0.02) last.area += l.area; else levels.push({ ...l });
  }
  if (levels.length > MOST_LAYERS) {
    levels = [...levels].sort((a, b) => b.area - a.area).slice(0, MOST_LAYERS).sort((a, b) => b.z - a.z);
  }
  const floors = levels.map((l) => l.z);
  if (slopes) {
    // between floors the ground of a sloped part changes all the way down
    const thick = (top - bottom) / 12;
    let from = top;
    for (const z of [...floors, bottom]) {
      const n = Math.ceil((from - z) / thick - 1e-6);
      for (let i = 1; i < n; i++) floors.push(from - ((from - z) * i) / n);
      from = z;
    }
    floors.sort((a, b) => b - a);
  }

  const at = (z) => cleanLoops(unionLoops(sliceMeshZ(mesh, z)), READ_TO);
  const room = offsetLoops([[
    bounds.min[0], bounds.min[1], bounds.max[0], bounds.min[1],
    bounds.max[0], bounds.max[1], bounds.min[0], bounds.max[1],
  ]], ROUND_IT, 0.1);
  const edge = loopsBounds(room);
  const reachesOut = (loop) => {
    const b = loopsBounds([loop]);
    return b.min[0] < edge.min[0] + 0.1 && b.max[0] > edge.max[0] - 0.1;
  };

  const level = new Set(levels.map((l) => l.z));
  const layers = [];
  let shadow = [];
  let roof = top;
  for (const floor of [...floors, bottom]) {
    const z = floor + Math.min(ABOVE, (roof - floor) / 2);
    const standing = at(z);
    shadow = shadow.length ? unionLoops([...shadow, ...standing]) : standing;
    const plugs = holes.filter((h) => h.top > z && h.bottom < z).map((h) => disc(h.cx, h.cy, h.r + 0.05));
    const ground = unionWithHoles(diffLoops(room, plugs.length ? [...shadow, ...plugs] : shadow));
    const through = floor === bottom;
    // the part just under this floor: where the ground stops here and does not go on down
    const under = through ? [] : at(floor - Math.min(ABOVE, (roof - floor) / 2));
    const closed = ground.filter(({ outer }) => !reachesOut(outer))
      .map((region) => flatten([region])).filter((loops) => areaOf(loops) > SMALLEST);
    layers.push({
      floor,
      roof,
      through,
      // something ends here: a level face, or the part
      ends: through || level.has(floor),
      open: flatten(ground.filter(({ outer }) => reachesOut(outer))),
      closed: closed.flat(),
      pockets: closed,
      under,
      left: new Map(),
    });
    roof = floor;
  }
  return new Spaces(layers, shadow, top);
}

/** See readSpaces. The two kinds of ground are asked about by name: 'open', 'closed' or 'all'. */
class Spaces {
  constructor(layers, shadow, top) {
    this.layers = layers;
    this.top = top;
    /** the outside of the part, seen from above */
    this.outline = unionWithHoles(shadow).map(({ outer }) => outer);
    /** the shelves that stand open to the side: `[{ z, area }]`, the highest first */
    this.steps = layers.filter((l) => l.ends && !l.through)
      .map((l) => ({ z: l.floor, area: areaOf(intersectLoops(l.open, l.under)) }))
      .filter((s) => s.area > SMALLEST);
    this.pockets = [];
    this.#findPockets();
  }

  /**
   * What is closed in on all sides: `[{ z, depth, through, area, loops, ways }]`, one for
   * each mouth, whatever steps it goes down in — `z` the deepest of its floors, `depth`
   * how far that is, or the underside, below the mouth, `ways` the openings it has in the
   * underside, each as loops like `loops`, which is the mouth.
   */
  #findPockets() {
    let above = [];
    for (const layer of this.layers) {
      const here = [];
      for (const loops of layer.pockets) {
        const area = areaOf(loops);
        const same = above.find((p) => areaOf(intersectLoops(p.at, loops)) > area * 0.5);
        const pocket = same?.pocket ?? { area, loops, top: layer.roof, depth: 0, z: layer.floor, through: false, ways: [] };
        if (!same) this.pockets.push(pocket);
        pocket.depth = pocket.top - layer.floor;
        // a floor of its own, or the way right through
        if (layer.through) { pocket.through = true; pocket.ways.push(loops); }
        else if (layer.ends && areaOf(intersectLoops(loops, layer.under)) > SMALLEST) pocket.z = layer.floor;
        here.push({ at: loops, pocket });
      }
      above = here;
    }
  }

  ground(layer, kind) {
    return kind === 'all' ? [...layer.open, ...layer.closed] : layer[kind];
  }

  /** What a cutter leaves standing of a layer's ground: `[{ loops, area }]`, crumbs left out. */
  leftovers(layer, kind, diameter) {
    const key = `${kind} ${diameter.toFixed(3)}`;
    if (!layer.left.has(key)) layer.left.set(key, leftBy(this.ground(layer, kind), diameter));
    return layer.left.get(key);
  }

  /**
   * What a cutter leaves of a place, on its own layer or on another one.
   *
   * Worked out in the box round the place and not over the whole part, which is what
   * makes asking about every size affordable: a cutter that is over any of the place is
   * no further from it than its own width.
   */
  leftIn(layer, kind, piece, diameter) {
    const known = piece.left ??= new Map();
    const key = `${layer.floor} ${diameter.toFixed(3)}`;
    if (!known.has(key)) {
      const { min, max } = loopsBounds(piece.loops);
      const by = diameter + 1;
      const near = intersectLoops(this.ground(layer, kind), [[
        min[0] - by, min[1] - by, max[0] + by, min[1] - by, max[0] + by, max[1] + by, min[0] - by, max[1] + by,
      ]]);
      const rest = leftBy(near, diameter).flatMap((p) => p.loops);
      known.set(key, (rest.length ? unionWithHoles(intersectLoops(rest, piece.loops)) : []).map(asPiece));
    }
    return known.get(key);
  }

  /** The share of a place that a cutter of another size leaves of it too, 0..1. */
  shareLeft(layer, kind, piece, diameter) {
    return this.leftIn(layer, kind, piece, diameter).reduce((sum, p) => sum + p.area, 0) / piece.area;
  }

  /**
   * How much metal a cutter leaves over the whole depth, mm³: as between walls, from
   * floor to floor.
   *
   * @param after a wider cutter that has been already: only the places it left are asked about
   */
  volumeLeft(kind, diameter, after = null) {
    let roof = this.top;
    let sum = 0;
    for (const layer of this.layers) {
      if (!layer.ends) continue;
      const pieces = after === null ? this.leftovers(layer, kind, diameter)
        : this.leftovers(layer, kind, after).flatMap((piece) => this.leftIn(layer, kind, piece, diameter));
      sum += (roof - layer.floor) * pieces.reduce((area, p) => area + p.area, 0);
      roof = layer.floor;
    }
    return sum;
  }

  /** The metal in the ground of that kind, mm³. Of open ground, what is inside the outline. */
  volume(kind) {
    return this.layers.reduce((sum, layer) => {
      const ground = this.ground(layer, kind);
      return sum + (layer.roof - layer.floor)
        * areaOf(kind === 'closed' ? ground : intersectLoops(ground, this.outline));
    }, 0);
  }

  /** The heights with level ground that a cutter this wide gets to, the highest first. */
  floorsFor(kind, diameter) {
    return this.layers.filter((layer) => {
      if (!layer.ends || layer.through) return false;
      const floor = intersectLoops(this.ground(layer, kind), layer.under);
      if (!floor.length) return false;
      const rest = this.leftovers(layer, kind, diameter).flatMap((p) => p.loops);
      const reached = areaOf(rest.length ? diffLoops(floor, rest) : floor);
      return reached > Math.max(SMALLEST, areaOf(floor) / 4);
    }).map((layer) => layer.floor);
  }

  /**
   * What the places a cutter does not get to would take.
   *
   * Asked of the leftovers with a floor under them, or right through the part: the ones
   * further up are the same places on the way down, and what a slope leaves between two
   * layers is the finishing's.
   *
   * @param kind 'open', 'closed' or 'all'
   * @param cutter the diameter that has been
   * @param sizes the diameters there are
   * @returns [{ what, size, width, depth, floor, at }] — `what` is 'gap', 'corner' or
   *   'sharp'; `size` the largest cutter that clears it (null when none does, and always for
   *   a sharp corner), `width()` how wide a gap is (asked for, because it takes longer to
   *   find out than all the rest), `depth` how far down it goes, `floor` to what height
   */
  needs(kind, cutter, sizes) {
    const smaller = [...sizes].filter((s) => s < cutter - 1e-6).sort((a, b) => b - a);
    const out = [];
    const add = (what, size, width, depth, floor, place) => {
      const { min, max } = loopsBounds(place.loops);
      const at = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2];
      const twin = out.find((n) => n.what === what && n.size === size && Math.hypot(n.at[0] - at[0], n.at[1] - at[1]) < 1);
      if (twin) Object.assign(twin, { depth: Math.max(twin.depth, depth), floor: Math.min(twin.floor, floor) });
      else out.push({ what, size, width, depth, floor, at });
    };
    // A corner is a sliver of the cutter that left it, and a smaller one leaves less of
    // it; a gap is as wide as it is, and left whole until something fits.
    const isGap = (layer, place, been) => place.area > 0.5
      && (this.shareLeft(layer, kind, place, 0.75 * been) >= 0.9 || this.#isWider(place, 0.4 * been));
    const look = (index, place, been, gap = isGap(this.layers[index], place, been)) => {
      const layer = this.layers[index];
      const depth = this.#depthOf(index, kind, place, been);
      if (!depth) return;
      const leaves = (s) => this.shareLeft(layer, kind, place, s);
      if (!gap) {
        const clears = smaller.find((s) => s >= LEAST_FOR_CORNER && s < been && leaves(s) < 1e-3);
        add(clears ? 'corner' : 'sharp', clears ?? null, () => 0, depth, layer.floor, place);
        return;
      }
      const fits = smaller.find((s) => s < been && leaves(s * GAP_FOR) < 0.15);
      add('gap', fits ?? null, () => this.#gapOf(layer, kind, place, been), depth, layer.floor, place);
      if (!fits) return;
      for (const rest of this.leftIn(layer, kind, place, fits)) look(index, rest, fits);
    };
    this.layers.forEach((layer, index) => {
      if (!layer.ends) return;
      for (const piece of this.leftovers(layer, kind, been(kind, cutter))) {
        // By the whole of it: the floor of a counterbore is a ring round the hole that goes
        // on down, and as narrow as a corner.
        const wide = isGap(layer, piece, cutter);
        for (const place of this.#endingHere(layer, piece)) {
          // room it has not got in a gap, and does not need in a corner
          if (wide && place.area > 0.5) look(index, place, cutter, true);
          else for (const rest of this.leftIn(layer, kind, place, cutter)) look(index, rest, cutter);
        }
      }
    });
    return out;
  }

  /** The parts of a leftover with a floor under them on this layer: the rest goes on down. */
  #endingHere(layer, piece) {
    if (layer.through) return [piece];
    const floor = intersectLoops(piece.loops, layer.under);
    if (areaOf(floor) > 0.95 * piece.area) return [piece];
    const kept = floor.length ? offsetLoops(floor, -CRUMB, SWEPT_TO) : [];
    return (kept.length ? unionWithHoles(kept) : []).map(asPiece).filter((p) => p.area > 1e-3);
  }

  /**
   * How far down a place goes from where the cutter that was there last had room round
   * it, or 0 when what closes it in is no wall: walls stand up to a level face, and
   * ground that opens out on the way up is between slopes, which the finishing does.
   */
  #depthOf(index, kind, piece, cutter) {
    let top = index;
    while (top > 0) {
      if (this.shareLeft(this.layers[top - 1], kind, piece, cutter) < 0.5) break;
      top--;
    }
    if (top > 0 && !this.layers[top - 1].ends) return 0;
    return this.layers[top].roof - this.layers[index].floor;
  }

  /** How wide a gap is: the widest disc that gets to most of it. */
  #gapOf(layer, kind, place, been) {
    let lo = 0;
    let hi = been;
    while (hi - lo > 0.02) {
      const mid = (lo + hi) / 2;
      if (this.shareLeft(layer, kind, place, mid) < 0.5) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }

  /** Whether a circle this wide goes into a leftover. */
  #isWider(piece, width) {
    return width <= 2 * CRUMB || offsetLoops(piece.loops, CRUMB - width / 2, SWEPT_TO).length > 0;
  }
}

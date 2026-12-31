// The front an adaptive level is peeled by: where the cutter's centre goes next,
// one bite further than anywhere it has been.
//
// The peel used to march the outline of the billet inward, one offset after
// another, and cut wherever an offset crossed the region. An offset of the
// billet knows nothing of what stands in its way: it reappears on the far side
// of a wall with nothing cut beside it, and circles struck about a pocket's
// middle turn up on the other side of the part as a string of millimetre-long
// arcs, each with an entry of its own. Those had to be recognised from the
// raster and thrown out one at a time.
//
// So the front is worked out from the ground the cutter really reached. Every
// point of it is one bite from a place the centre has stood, by a way that stays
// inside the region, because a ring is grown from the last ring *after* it was
// cut off at the walls. It goes round a corner the way water does and never
// comes through one.
//
// The bookkeeping is done on the ground *not* reached yet, `rest`, which is
// finite: everything inside the billet's outline the centre has not been, and
// everything it may never be. Shrinking it by a bite and putting the forbidden
// ground back is one step.

import {
  offsetLoops, offsetNormalized, intersectLoops, diffLoops, unionLoops, clipOpenPaths, loopToOpenPath, cleanLoops,
} from '../../geom/clipper.js';

export class Wave {
  /**
   * @param outer the outline the centre stays in: the billet grown by a radius
   * @param allowed where in it the centre may go
   * @param open closed loops the centre has been over already, or need not go:
   *   ground cut by the levels under this one and by earlier operations. The
   *   outside of `outer` is always open.
   * @param neck how narrow a way the front does not go through. The front is
   *   as long as the way is wide, and across one narrower than a bite it is a
   *   string of dots, each of them the cutter buried to its full width. Such a
   *   place is a wall to it; the pass along the walls runs through what it can.
   */
  constructor({ outer, allowed, open = [], neck = 0, tolerance }) {
    this.allowed = neck > 0 ? withoutNecks(allowed, neck, tolerance) : allowed;
    this.tolerance = tolerance;
    this.walls = diffLoops(outer, this.allowed);
    this.rest = open.length ? unionLoops([...diffLoops(outer, open), ...this.walls]) : outer;
  }

  /** Ground the cutter has been let into from above: the circle a seed bores. */
  open(loops) {
    this.rest = diffLoops(this.rest, loops);
  }

  /** Ground that has to be gone over again: stock the front passed and left standing. */
  close(loops) {
    this.rest = unionLoops([...this.rest, ...loops]);
  }

  /** Nothing but these loops left to go over. */
  only(loops) {
    this.rest = unionLoops([...this.walls, ...loops]);
  }

  /**
   * The next front, `step` further on.
   *
   * @returns open paths [x, y, x, y, …] inside the region, each with the uncut
   *   ground on its left; a front that closes on itself ends where it began.
   *   Empty when there is nowhere left to go.
   */
  advance(step) {
    const shrunk = offsetNormalized(this.rest, -step, this.tolerance);
    // Every step rounds the corners it turns with arcs, and the arcs of the
    // steps before are in them: without tidying, a front that goes round a boss
    // forty times is forty times as many points as the boss.
    const front = cleanLoops(shrunk, this.tolerance);
    this.rest = this.walls.length ? unionLoops([...front, ...this.walls]) : front;
    return joinedPaths(clipOpenPaths(front.map(loopToOpenPath), this.allowed));
  }
}

function withoutNecks(loops, neck, tolerance) {
  const shrunk = offsetLoops(loops, -neck / 2, tolerance);
  return shrunk.length ? intersectLoops(offsetLoops(shrunk, neck / 2, tolerance), loops) : [];
}

/**
 * Paths that were one before they were cut: a loop is handed to the clipper as a
 * path from an arbitrary corner round to itself, and the stretch that corner
 * falls in comes back as two.
 */
export function joinedPaths(paths) {
  const byStart = new Map();
  const key = (x, y) => `${Math.round(x * 1e4)},${Math.round(y * 1e4)}`;
  paths.forEach((p, i) => byStart.set(key(p[0], p[1]), i));
  const gone = new Set();
  const out = paths.slice();
  for (let i = 0; i < out.length; i++) {
    if (gone.has(i)) continue;
    for (;;) {
      const p = out[i];
      const at = byStart.get(key(p[p.length - 2], p[p.length - 1]));
      if (at === undefined || at === i || gone.has(at)) break;
      out[i] = [...p, ...out[at].slice(2)];
      gone.add(at);
    }
  }
  return out.filter((_, i) => !gone.has(i));
}

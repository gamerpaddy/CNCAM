// Cutting one piece of a level: its passes, one after another, with as little
// coming up and going down again between them as the ground allows.
//
// Every pass of a Z-level rough used to be a program of its own: rapid over,
// down to a gap above the level before, feed down a stepdown at the plunge feed,
// ramp in or step across, cut, and climb out again. Between passes a stepover
// apart. On the clamp that was a third of the cycle — 295 descents, 14.7 of 44
// minutes — and on the slope nearly half. The ground between two neighbouring
// passes is known: the first of them has just cleared it. So the tool stays
// down and steps across, and lifts only where something stands in the way or
// where the next pass is far enough off for a rapid to be quicker.
//
// Three rules keep that honest, and each is asked of the ground and not of the
// order the passes happen to come in:
//
//   - the tool centre never leaves `stay`, where it may be at this depth at all
//     — the part and the clamps taken out;
//   - it travels at depth only over ground that is open at this depth under the
//     whole of the cutter, or across no more than a stepover of metal into the
//     next pass, which is the bite the pass itself takes;
//   - it comes down at rapid only over ground that is open at this depth, and
//     where there is none it ramps, as it always did.

import { FEED, lastXY, lastZ } from '../cl.js';
import {
  offsetLoops, diffLoops, unionLoops, unionWithHoles, loopArea, loopToOpenPath, bufferOpenPaths,
} from '../../geom/clipper.js';
import { pointInLoops, distanceToLoops, segmentInLoops } from '../../geom/inside.js';
import { cutSpanWithRamp } from '../linking.js';
import { footprint, GRAZE } from '../ground.js';
import { coreEntry } from '../rings.js';
import { cutLoopPass, orderLoopForEntry, resolveLead } from './contour.js';
import {
  leadInPoints, leadOutPoints, leadOnLoop, leadFits, emitLeadOut,
} from '../leads.js';

/** How far beyond a pass its neighbour may be and still be a step rather than a link, in stepovers. */
const NEIGHBOUR = 1.6;

/**
 * How far along itself a ring is slid onto, in cutter radii.
 *
 * Square onto a ring two fifths of the cutter away takes the whole width of the
 * cutter, however short the step; over a diameter of travel it takes six tenths,
 * and over two diameters half — which the ring has to be cut that much longer for.
 */
const RUN_IN = 2;

/** How far off the metal a drop beside it comes down, in mm. */
const STAND_OFF = 0.5;

/** How far a link may run at the cutting feed before going up for it is quicker, in mm. */
const STAY_DOWN = 12;

/** The least of a footprint that counts as metal under it, in mm². */
const SPECK = 0.02;

/** The widest a pass may be, in cutter radii, for isSpent to be asked of it. */
const SMALL = 6;

/** How near open ground a point may be and still pass for open, in mm — see `covered`. */
const SLACK = 0.1;

/** The world outside the billet, as a region a tool centre may cross. */
const FAR = 50;

/** Everything within reach but the inside of `loops`. */
export function outsideOf(loops) {
  const b = boxOf(loops.flat());
  return diffLoops([[b[0] - FAR, b[1] - FAR, b[2] + FAR, b[1] - FAR,
    b[2] + FAR, b[3] + FAR, b[0] - FAR, b[3] + FAR]], loops);
}

export class PieceChain {
  /**
   * @param options.z the depth, and `options.top` how high the metal stands
   *   where nothing at this depth has been cut yet
   * @param options.area the loops of the piece, which a helical entry stays inside
   * @param options.floor the cutter's radius at its tip, where it cuts the floor
   * @param options.nose how far above its tip it is as wide as that radius says: 0
   *   for a flat one, and what is open by the width of any other is open from there up
   * @param options.radius, step, tolerance, params, direction as the operation has them
   * @param options.air loops (tool centre) along which the cutter only touches
   *   the metal of this piece, from the side where there is none
   * @param options.cleared where the tool centre may stand with nothing under the
   *   cutter at all, a pass before this operation having taken it off
   * @param options.stay where the tool centre may be at this depth
   * @param options.open ground already down to this depth, as a list of
   *   regions — each a set of loops of its own, since they may overlap
   * @param options.fly `{ loops, z }` — over `loops` the tool may cross at `z`
   * @param options.ceiling the height it may cross anywhere at
   * @param options.gap how far above metal a rapid down stops
   * @param options.onSteepen called with the angle a ramp had to be steepened to
   * @param options.onSlot called with the length, in mm, of a pass ramped into with
   *   nothing cut beside it yet: the cutter's full width, whatever the stepover
   */
  constructor(cl, options) {
    Object.assign(this, options);
    this.cl = cl;
    this.done = [];
    this.open = this.open.filter((loops) => loops.length > 0);
    this.boxed = this.open.flat().map((loop) => ({ loop, box: boxOf(loop) }));
    this.rim = [
      ...(this.air?.length ? offsetLoops(this.air, STAND_OFF, this.tolerance) : []),
      ...inside(this.cleared ?? [], this.tolerance),
    ];
  }

  /**
   * Cut `passes` — [{ loop, k, closed, lead }], in an order that is right for the
   * load — in one that is right for the travel as well.
   *
   * What the order protects is local: a pass takes a stepover because the pass
   * *beside* it went first. So that is what is kept — a pass waits for the
   * neighbours that came before it — and among the ones that are ready the tool
   * takes the nearest. Down one side of the part and then down the next, that
   * is, instead of round and round it.
   */
  cut(passes) {
    const waiting = dependencies(passes, this.step * 1.3);
    const left = new Set(passes.keys());
    let any = false;
    while (left.size) {
      const at = this.cl.count > 0 ? lastXY(this.cl) : null;
      let pick = -1;
      let nearest = Infinity;
      for (const i of left) {
        if (waiting[i].some((j) => left.has(j))) continue;
        const d = at ? startDistance(passes[i], at) : i;
        if (d < nearest) { nearest = d; pick = i; }
      }
      left.delete(pick);
      const pass = passes[pick];
      if (this.isSpent(pass)) continue;
      // the ring it could be entered on instead, if it has to be ramped into
      const next = passes.slice(pick + 1).find((other) => other.closed) ?? null;
      if (this.pass(pass, next)) {
        any = true;
        this.done.push({ ...pass, box: null });
      }
    }
    return any;
  }

  pass(pass, next) {
    const { cl, z } = this;
    const leading = (pass.lead?.type ?? 'none') !== 'none' && (pass.lead?.radius ?? 0) > 0;
    if (leading && this.leadInto(pass)) return true;
    const entry = leading ? null : this.entryTo(pass);
    if (!entry) {
      if (!this.rampInto(pass, next)) return false;
      if (!leading) this.onSlot?.(lengthOf(pass.loop, pass.closed));
      return true;
    }
    if (entry.drop) this.goTo(entry.drop);
    // The start of the loop as chosen, and round from there. An open pass is
    // stepped onto square; a closed one a little along, so that the band it
    // opens is no wider than the one it cuts (linking.js startNearestSlide).
    const { path } = entry;
    cl.cut(path[0], path[1], z, FEED.LEAD);
    for (let i = 2; i < path.length; i += 2) cl.cut(path[i], path[i + 1], z);
    if (pass.closed) cl.cut(path[0], path[1], z);
    return true;
  }

  /**
   * A finished wall, entered and left on its lead at the depth it is cut at.
   *
   * The passes beside it have been, so the tool comes down where its lead starts,
   * or on the line of the pass beside it and a step across to there: the lead
   * begins square to the wall, and that step is the same line drawn longer.
   * Ramped into from the level above, as a pass on its own has to be, a wall was
   * cut round twice at every level: once on the way down, and once.
   *
   * @returns false where the lead does not fit, or there is nowhere to come down
   */
  leadInto(pass) {
    const { cl, z, leadRoom, tolerance } = this;
    const loop = orderLoopForEntry(pass.loop, this.direction, pass.lead,
      cl.count > 0 ? lastXY(cl) : null);
    const lead = leadOnLoop(loop, resolveLead(pass.loop, pass.lead));
    const on = leadInPoints(loop, lead);
    // whoever cuts the pass without its lead is who counts it as left off
    const room = leadRoom && { loops: leadRoom.loops };
    const fits = (points) => leadFits(room, [...points.flat(), loop[0], loop[1]]);
    if (!on.length || !fits(on)) return false;
    // Come down on it only where it is open to the last hair: beside the line of
    // the pass before, a twentieth off it, there is a sliver standing as tall as
    // the level. That line itself is the better place, and as near.
    const drop = this.isOpen(on[0], on[0], tolerance) ? on[0] : this.dropBeside(on[0], this.beside(pass));
    if (!drop) return false;
    this.goTo(drop);
    for (const [x, y] of on) cl.cut(x, y, z, FEED.LEAD);
    cl.cut(loop[0], loop[1], z, FEED.LEAD);
    for (let i = 2; i < loop.length; i += 2) cl.cut(loop[i], loop[i + 1], z);
    cl.cut(loop[0], loop[1], z);
    if (fits(leadOutPoints(loop, lead))) emitLeadOut(cl, loop, z, lead);
    return true;
  }

  /** The passes already cut that lie next to this one. */
  beside(pass) { return this.done.filter((other) => Math.abs(other.k - pass.k) <= 1); }

  /**
   * How to get onto a pass at depth: from where the tool stands, or down through
   * open ground beside it — or null, when there is nothing for it but a ramp.
   *
   * @returns { path, drop } — the pass from the point it is started at, and where
   *   to come down first, if anywhere
   */
  entryTo(pass) {
    const { cl, z, step } = this;
    const at = cl.count > 0 ? lastXY(cl) : null;
    const down = at && Math.abs(lastZ(cl) - z) < 1e-6;
    if (down) {
      // Beside it is a question about the nearest of its points, which is the start
      // of the square step; how it is then stepped onto is another.
      const paths = this.startsFrom(pass, at);
      const [x, y] = paths[paths.length - 1];
      if (Math.hypot(x - at[0], y - at[1]) <= step * NEIGHBOUR) {
        const path = paths.find((one) => this.allowed(at, one) && this.staysInBand(pass, at, one));
        if (path) return { path, drop: null };
      }
    }
    // Where it could start, each with the open ground nearest to it.
    const beside = this.beside(pass);
    let best = null;
    for (const p of startsOf(pass, step * 2)) {
      const drop = this.dropBeside(p, beside);
      if (!drop) continue;
      const cost = (at ? Math.hypot(drop[0] - at[0], drop[1] - at[1]) : 0)
        + 2 * Math.hypot(drop[0] - p[0], drop[1] - p[1]);
      if (!best || cost < best.cost) best = { cost, p, drop };
    }
    if (!best) return null;
    const { drop } = best;
    for (const path of this.startsFrom(pass, drop, best.p)) {
      if (Math.hypot(path[0] - drop[0], path[1] - drop[1]) <= this.reach()
        && this.allowed(drop, path) && this.staysInBand(pass, drop, path)) return { path, drop };
    }
    return null;
  }

  /** The furthest a drop may be from the pass it is for, once it slides onto it. */
  reach() { return Math.hypot(this.step * NEIGHBOUR + STAND_OFF, RUN_IN * this.radius) + 1e-6; }

  /**
   * Does the straight way from `from` onto the pass stay on the side of it that is
   * cut? A little further along a ring may be round the corner of an island, and
   * the way there across what the rings further in are for.
   */
  staysInBand(pass, from, path) {
    if (!pass.closed) return true;
    const side = pointInLoops([pass.loop], from[0], from[1]);
    for (const t of [0.25, 0.5, 0.75]) {
      const x = from[0] + (path[0] - from[0]) * t;
      const y = from[1] + (path[1] - from[1]) * t;
      if (pointInLoops([pass.loop], x, y) !== side && distanceToLoops([pass.loop], x, y) > SLACK) return false;
    }
    return true;
  }

  /** The pass written from the start nearest `at`: slid onto, then square on. */
  startsFrom(pass, at, end = null) {
    if (!pass.closed) {
      const { loop } = pass;
      const n = loop.length;
      const head = end ? Math.hypot(loop[0] - end[0], loop[1] - end[1])
        : Math.hypot(loop[0] - at[0], loop[1] - at[1]);
      const tail = end ? Math.hypot(loop[n - 2] - end[0], loop[n - 1] - end[1])
        : Math.hypot(loop[n - 2] - at[0], loop[n - 1] - at[1]);
      return [tail < head ? reversed(loop) : loop];
    }
    return [
      orderLoopForEntry(pass.loop, this.direction, pass.lead, at, RUN_IN * this.radius),
      orderLoopForEntry(pass.loop, this.direction, pass.lead, at, 1e-3),
    ];
  }

  /**
   * Open ground within a step of (x, y) to come down through: on the line of a
   * pass already cut, whose footprint is open by definition, or just off the
   * metal on the side that has none.
   */
  dropBeside([x, y], beside) {
    const reach = this.step * NEIGHBOUR;
    let best = null;
    for (const other of beside) {
      const near = nearestOnPath(x, y, other.loop, other.closed);
      if (near.d <= reach && (!best || near.d < best.d)) best = near;
    }
    if (best && this.allowed([best.x, best.y], [x, y])) return [best.x, best.y];
    if (this.rim.length === 0) return null;
    let off = null;
    for (const loop of this.rim) {
      const near = nearestOnPath(x, y, loop, true);
      if (near.d <= reach + STAND_OFF && (!off || near.d < off.d)) off = near;
    }
    if (!off || !this.allowed([off.x, off.y], [x, y]) || !this.isOpen([off.x, off.y])) return null;
    return [off.x, off.y];
  }

  /**
   * Is (x, y) ground that has gone, give or take a tenth: inside one of the open
   * regions, or within `reach` of a pass cut here? A quick no; a yes is for one
   * point and is followed by the real question.
   */
  covered(x, y, reach) {
    const near = reach + SLACK;
    for (const pass of this.done) {
      pass.box ??= grownBox(boxOf(pass.loop), this.radius);
      const b = pass.box;
      if (x < b[0] - SLACK || x > b[2] + SLACK || y < b[1] - SLACK || y > b[3] + SLACK) continue;
      if (nearestOnPath(x, y, pass.loop, pass.closed).d <= near) return true;
    }
    return this.open.some((loops) => pointInLoops(loops, x, y) || distanceToLoops(loops, x, y) <= SLACK);
  }

  /**
   * Has everything this pass would cut gone already?
   *
   * The last rings of a shrinking corner are smaller than the cutter, and the
   * ring round them has swept their whole inside: a triangle a few millimetres
   * across, a circle in the middle of it, each reached by a hop of its own.
   * There were five to a level on the clamp. Asked of small passes only — a
   * long one is there because the ring before it could not reach that far — and
   * with the width the cutter has at its tip, so the skirt a bull nose leaves
   * beside its own pass still counts as something to cut.
   */
  isSpent(pass) {
    const { floor, done } = this;
    if (!(floor > 0) || done.length === 0) return false;
    const box = boxOf(pass.loop);
    if (Math.max(box[2] - box[0], box[3] - box[1]) > SMALL * this.radius) return false;
    // Asked at the edge of the cutter, all round it: the line of the pass itself is
    // always within reach of the pass beside it.
    const rim = floor * 0.97;
    for (const [x, y] of startsOf(pass, floor)) {
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        if (!this.covered(x + rim * Math.cos(a), y + rim * Math.sin(a), floor)) return false;
      }
    }
    const around = grownBox(box, floor);
    const cut = this.boxed.filter((one) => meets(one.box, around)).map((one) => one.loop);
    for (const other of done) {
      other.box ??= grownBox(boxOf(other.loop), this.radius);
      if (!meets(other.box, around)) continue;
      other.floor ??= swept(other.loop, floor, other.closed);
      cut.push(...other.floor);
    }
    const metal = diffLoops(swept(pass.loop, floor, pass.closed), cut);
    return metal.length === 0 || offsetLoops(metal, -GRAZE / 2, 0.005).length === 0;
  }

  /** May the tool centre go straight from `a` to `b` at this depth? */
  allowed(a, b) {
    return segmentInLoops(this.stay, a[0], a[1], b[0], b[1], 2e-3);
  }

  /**
   * Is the ground down to this depth under the whole of a cutter going straight
   * from `a` to `b` (or standing at `a`)? All but `slack` of its edge, that is.
   */
  isOpen(a, b = a, slack = 0.05) {
    const half = Math.max(this.radius - slack, this.radius * 0.9);
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    // Most of the ways asked about are not open, and a few points of the band
    // say so for a fraction of what working out its shape costs.
    const ux = length < 1e-6 ? 1 : (b[0] - a[0]) / length;
    const uy = length < 1e-6 ? 0 : (b[1] - a[1]) / length;
    const stops = Math.min(24, Math.ceil(length / this.radius));
    for (let i = 0; i <= stops; i++) {
      const s = stops ? (length * i) / stops : 0;
      for (const side of [half, -half, 0]) {
        if (!this.covered(a[0] + ux * s - uy * side, a[1] + uy * s + ux * side, this.radius)) return false;
      }
    }
    // Standing still well inside one open region is the common yes: a drop in the
    // air beside the billet.
    if (length < 1e-6 && this.open.some((loops) => pointInLoops(loops, a[0], a[1])
      && distanceToLoops(loops, a[0], a[1]) >= half)) return true;
    const band = length < 1e-6
      ? [footprint(a[0], a[1], half)] : swept([a[0], a[1], b[0], b[1]], half, false);
    const box = boxOf(band.flat());
    const open = [];
    for (const one of this.boxed) if (meets(one.box, box)) open.push(one.loop);
    for (const pass of this.done) {
      pass.box ??= grownBox(boxOf(pass.loop), this.radius);
      if (!meets(pass.box, box)) continue;
      pass.swept ??= swept(pass.loop, this.radius, pass.closed);
      open.push(...pass.swept);
    }
    let metal = 0;
    for (const loop of diffLoops(band, open)) metal += loopArea(loop);
    return Math.abs(metal) < SPECK;
  }

  /**
   * To a drop, by the quickest way that is clear: at depth when it is near, a
   * gap above this level's floor when all of the way is open at this depth, a
   * gap above the level before where the way is over ground that one cleared,
   * and over everything otherwise. Straight up, straight across, straight down.
   *
   * A gap above the floor for a flat cutter. Two passes of a ball a diameter apart
   * have opened all there is between them by its width, and between them stands a
   * ridge as high as its radius: 0.7mm of it was rapided through with a ⌀4. So the
   * way is above the nose of any other, and so is where it comes down at feed from,
   * unless that is on the line of a pass, where the cutter itself has been.
   */
  goTo(to) {
    const { cl, z, gap, nose = 0 } = this;
    const at = cl.count > 0 ? lastXY(cl) : null;
    if (!at) {
      cl.rapid(to[0], to[1], this.ceiling);
    } else {
      const here = lastZ(cl);
      const far = Math.hypot(to[0] - at[0], to[1] - at[1]);
      if (far < 1e-6 && Math.abs(here - z) < 1e-6) return;
      // Open at this depth is open at whatever height above it the tool was left:
      // coming down a level beside the pass it has just cut, it has nothing to climb.
      // At feed the edge of the cutter may brush what stands a hair inside its reach,
      // and at rapid it may not.
      const atFeed = far <= STAY_DOWN && here - z < 1e-6;
      const open = here > z - 1e-6 && this.allowed(at, to)
        && this.isOpen(at, to, atFeed ? undefined : this.tolerance);
      if (open && atFeed) { cl.cut(to[0], to[1], z, FEED.LEAD); return; }
      this.cross(at, to, open ? Math.min(z + nose + gap, this.ceiling) : this.flyOver(at, to));
    }
    const low = z + gap + (nose > 0 && !this.onLine(to) ? nose : 0);
    if (low < lastZ(cl) - 1e-9) cl.rapid(to[0], to[1], low);
    cl.cut(to[0], to[1], z, FEED.PLUNGE);
  }

  /** Is (x, y) on the line of a pass cut here? */
  onLine([x, y]) {
    return this.done.some((pass) => {
      pass.box ??= grownBox(boxOf(pass.loop), this.radius);
      const b = pass.box;
      return x > b[0] && x < b[2] && y > b[1] && y < b[3]
        && nearestOnPath(x, y, pass.loop, pass.closed).d < 1e-3;
    });
  }

  /** How high to cross from `a` to `b` when the ground between is not known to be down to here. */
  flyOver(a, b) {
    const { fly, ceiling } = this;
    return fly && fly.z < ceiling && segmentInLoops(fly.loops, a[0], a[1], b[0], b[1], 1e-3)
      ? fly.z : ceiling;
  }

  cross(at, to, height) {
    const level = Math.max(height, lastZ(this.cl));
    if (lastZ(this.cl) < level - 1e-9) this.cl.rapid(at[0], at[1], level);
    this.cl.rapid(to[0], to[1], level);
  }

  /**
   * The pass entered on its own: down to the top of the metal and round the
   * loop, or along the span, at the ramp angle. The first pass of a piece with
   * no air beside it, and a pass that has a lead to swing in on.
   */
  rampInto(pass, next) {
    const { cl, z, top, params } = this;
    const link = (a, b) => { const h = this.flyOver(a, b); return h < this.ceiling ? h : null; };
    if (pass.closed) {
      // A ring round a point is no ramp: left to the ring after it, or cut as a
      // helix of a real radius — engine/rings.js coreEntry. Only where it is
      // ramped into. Reached at depth, from ground beside it that is open, the
      // point itself is a touch more than nothing to cut, and the helix round
      // it swung 0.87 of the cutter into the pass that was to follow.
      const plan = coreEntry(pass.loop, next?.loop ?? null, {
        depth: top - z, rampAngle: params.rampAngle ?? 0, radius: this.radius,
        tolerance: this.tolerance, area: this.area,
      });
      if (plan.action === 'drop') return false;
      if (plan.action === 'replace') pass.loop = plan.loop;
      return cutLoopPass(cl, pass.loop, top, z, {
        clearance: this.clearance, direction: this.direction, params, crossAt: this.ceiling,
        leadRoom: this.leadRoom, onSteepen: this.onSteepen, lead: pass.lead, link, exitAt: z,
      });
    }
    let path = pass.loop;
    if (cl.count > 0) {
      const at = lastXY(cl);
      [path] = this.startsFrom(pass, at);
      this.cross(at, path, this.flyOver(at, path));
    } else {
      cl.rapid(path[0], path[1], this.ceiling);
    }
    const plane = Math.min(top + this.gap, lastZ(cl));
    if (plane > z + 1e-9) cl.rapid(path[0], path[1], plane);
    const pts = [];
    for (let i = 0; i < path.length; i += 2) pts.push([path[i], path[i + 1]]);
    cutSpanWithRamp((x, y, zz, feed = FEED.CUT) => cl.cut(x, y, zz, feed),
      pts, top, z, params.rampAngle ?? 0, { onSteepen: this.onSteepen });
    return true;
  }
}

/**
 * `loops`, STAND_OFF further in — each piece as far as it has room for, so that a
 * channel the width of the cutter that cleared it is still somewhere to come down.
 */
function inside(loops, tolerance) {
  return unionWithHoles(loops).flatMap(({ outer, holes }) => {
    for (const by of [STAND_OFF, STAND_OFF / 4]) {
      const within = offsetLoops([outer, ...holes], -by, tolerance);
      if (within.length) return within;
    }
    return [];
  });
}

/**
 * The ground a pass has cut. Chorded coarser than ground.js sweptBy, which
 * answers for a rapid coming down beside a finished wall: these are weighed
 * against each other to SPECK, on roughing ground, and there are a great many.
 */
function swept(path, radius, closed) {
  return bufferOpenPaths([closed ? loopToOpenPath(path) : path], radius, 0.01);
}

/** Where the tool centre may be at a depth: anywhere but the part and the clamps. */
export function roomAround(keepout, avoid, frame) {
  const solid = [...keepout, ...avoid];
  const allowed = solid.length ? diffLoops([frame], unionLoops(solid)) : [frame];
  return offsetLoops(allowed, 1e-3, 1e-3);
}

/** A box round everything a tool centre could want to reach near `loops`. */
export function frameRound(loops) {
  const b = boxOf(loops.flat());
  return [b[0] - FAR, b[1] - FAR, b[2] + FAR, b[1] - FAR, b[2] + FAR, b[3] + FAR, b[0] - FAR, b[3] + FAR];
}

/**
 * For each pass, the earlier ones it lies beside — the ones it is a stepover
 * from, and has to follow for its bite to be a stepover.
 */
function dependencies(passes, reach) {
  const boxes = passes.map((pass) => boxOf(pass.loop));
  return passes.map((pass, i) => {
    const near = [];
    let samples = null;
    for (let j = 0; j < i; j++) {
      const other = passes[j];
      if (Math.abs(other.k - pass.k) > 1 || !meets(grownBox(boxes[i], reach), boxes[j])) continue;
      samples ??= startsOf({ ...pass, closed: true }, reach);
      const loops = other.closed ? [other.loop] : null;
      if (samples.some(([x, y]) => (loops ? distanceToLoops(loops, x, y)
        : nearestOnPath(x, y, other.loop, false).d) <= reach)) near.push(j);
    }
    return near;
  });
}

/** How far the tool is from where it could start a pass. */
function startDistance(pass, [x, y]) {
  if (pass.closed) return distanceToLoops([pass.loop], x, y);
  const { loop } = pass;
  const n = loop.length;
  return Math.min(Math.hypot(loop[0] - x, loop[1] - y), Math.hypot(loop[n - 2] - x, loop[n - 1] - y));
}

/** The points a pass may be started at: either end, or a point every so often round it. */
function startsOf(pass, spacing) {
  const { loop, closed } = pass;
  const n = loop.length / 2;
  if (!closed) return [[loop[0], loop[1]], [loop[n * 2 - 2], loop[n * 2 - 1]]];
  let total = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    total += Math.hypot(loop[i * 2] - loop[k * 2], loop[i * 2 + 1] - loop[k * 2 + 1]);
  }
  const each = Math.max(spacing, total / MOST_STARTS);
  const out = [];
  let owed = 0;
  for (let k = 0; k < n; k++) {
    const i = (k + 1) % n;
    const ax = loop[k * 2];
    const ay = loop[k * 2 + 1];
    const length = Math.hypot(loop[i * 2] - ax, loop[i * 2 + 1] - ay);
    for (let s = owed; s < length; s += each) {
      const t = s / length;
      out.push([ax + (loop[i * 2] - ax) * t, ay + (loop[i * 2 + 1] - ay) * t]);
      owed = s + each;
    }
    owed -= length;
  }
  return out;
}

function lengthOf(path, closed) {
  let length = 0;
  for (let i = closed ? 0 : 2, k = closed ? path.length - 2 : 0; i < path.length; k = i, i += 2) {
    length += Math.hypot(path[i] - path[k], path[i + 1] - path[k + 1]);
  }
  return length;
}

/** The most places round a ring a way in is looked for. */
const MOST_STARTS = 48;

function reversed(path) {
  const out = new Array(path.length);
  for (let i = 0; i < path.length; i += 2) {
    out[i] = path[path.length - 2 - i];
    out[i + 1] = path[path.length - 1 - i];
  }
  return out;
}

/**
 * The nearest point of a cut path to (x, y), and how far away it is. An open
 * path is its segments and nothing else — no closing chord from its end back
 * to its start, which was never cut and often crosses standing stock.
 */
export function nearestOnPath(x, y, path, closed) {
  const n = path.length / 2;
  let best = { x: path[0], y: path[1], d: Math.hypot(x - path[0], y - path[1]) };
  for (let i = closed ? 0 : 1, k = closed ? n - 1 : 0; i < n; k = i++) {
    const ax = path[k * 2];
    const ay = path[k * 2 + 1];
    const dx = path[i * 2] - ax;
    const dy = path[i * 2 + 1] - ay;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq > 0 ? ((x - ax) * dx + (y - ay) * dy) / lenSq : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = ax + dx * t;
    const py = ay + dy * t;
    const d = Math.hypot(x - px, y - py);
    if (d < best.d) best = { x: px, y: py, d };
  }
  return best;
}

/** [minX, minY, maxX, maxY] of a flat list of points. */
function boxOf(points) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < points.length; i += 2) {
    if (points[i] < b[0]) b[0] = points[i];
    if (points[i] > b[2]) b[2] = points[i];
    if (points[i + 1] < b[1]) b[1] = points[i + 1];
    if (points[i + 1] > b[3]) b[3] = points[i + 1];
  }
  return b;
}

const grownBox = (b, by) => [b[0] - by, b[1] - by, b[2] + by, b[3] + by];

const meets = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

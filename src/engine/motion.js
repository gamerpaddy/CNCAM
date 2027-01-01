// How long a program takes, on a machine that has some weight to it.
//
// Distance over feed is the time a move would take if the table could change
// speed for nothing. It cannot, and on the programs a CAM system writes that is
// not a detail: a waterline pass is tens of thousands of chords a fraction of a
// millimetre long, an adaptive pass is arcs and links, and the machine spends
// them speeding up and slowing down. Read as distance over feed, a path that
// stops at every corner and one that flows through them take the same time —
// so the estimate is short, and, worse, every "which of these two is quicker"
// asked of it can come back with the slower one.
//
// So this plans the motion the way a controller does. Every move has a speed it
// would like (its feed, or the rapid the axes allow in that direction), every
// corner has a speed it can be taken at, and no move can change speed faster
// than the axes accelerate. A pass backwards and a pass forwards settle what
// each corner is really taken at, and the time of a move is the trapezoid
// between its two ends. It is GRBL's planner and, near enough, LinuxCNC's.
//
// There is one clock. The estimate on the panel, the timeline of the simulation
// and the choice between two ways of cutting the same ground all read
// `moveTimes`; they used to be separate sums that had to be kept in step.

import {
  MOVE_STRIDE, OP, FEED, syncTrack, rapidRates, rapidSeconds, feedRate,
} from './cl.js';

/**
 * How far off a corner the machine may pass to keep moving, in mm, when nobody
 * has said. GRBL ships with 0.01 ($11), and it is what the LinuxCNC post asks
 * for with G64 P.
 */
export const DEFAULT_PATH_TOLERANCE = 0.01;

/**
 * A mill of the size this app is mostly used with, for the questions that have
 * to be answered before anybody has said what machine it is — which of two
 * programs for the same ground is the quicker one.
 */
export const TYPICAL_MACHINE = Object.freeze({
  xy: 5000, z: 3000, accel: 500, accelZ: 400, tolerance: DEFAULT_PATH_TOLERANCE,
});

/** What makes one machine's clock different from another's, as a string to cache by. */
export function machineKey(machine) {
  if (typeof machine !== 'object' || !machine) return String(machine);
  return [machine.xy, machine.z, machine.accel, machine.accelZ, machine.tolerance].join('|');
}

/** State changes the machine comes to a stop for: nothing blends across one. */
const STOPS = new Set(['tool', 'spindle', 'coolant', 'tapping', 'command']);

/**
 * How long each move of a program takes, in seconds: entry `n` is the time from
 * the end of move n−1 to the end of move n. The first entry is 0 — where the
 * tool comes from is not in the program — unless the first move is a hole.
 *
 * @param machine how fast it goes. A number is one rapid rate for every axis,
 *   mm/min; `{ xy, z }` is two; and with `accel` (and `accelZ`), in mm/s², it is
 *   planned as a machine that has to get up to speed. Without an acceleration
 *   the machine is weightless and a move is its distance over its feed.
 * @param opening the feeds in force before the program states any
 */
export function moveTimes(cl, machine = 3000, opening = { cut: 600, plunge: 200 }) {
  const count = cl.count;
  const seconds = new Float64Array(count);
  const d = cl.moves;
  const rapid = rapidRates(machine);
  const accel = machine?.accel > 0 ? machine.accel : 0;
  const accelZ = machine?.accelZ > 0 ? machine.accelZ : accel;
  const tolerance = machine?.tolerance > 0 ? machine.tolerance : DEFAULT_PATH_TOLERANCE;
  // Events come out in move order, so a cursor beats re-scanning the list on
  // every move — which made this quadratic, on a function the panels call for
  // every operation on every render.
  const feedEvents = cl.events.filter((e) => e.type === 'feeds').sort((a, b) => a.index - b.index);
  const sync = syncTrack(cl);
  const stopAt = new Uint8Array(count + 1);
  if (accel > 0) for (const e of cl.events) if (STOPS.has(e.type) && e.index <= count) stopAt[e.index] = 1;

  // The moves since the machine last stood still: they are planned together, and
  // `flush` does it and starts the next run.
  const run = accel > 0 ? new Run(count) : null;
  let feeds = opening;
  let cursor = 0;
  let px = 0; let py = 0; let pz = 0;
  let placed = false;

  for (let n = 0; n < count; n++) {
    while (cursor < feedEvents.length && feedEvents[cursor].index <= n) feeds = feedEvents[cursor++];
    const synced = sync.at(n);
    const o = n * MOVE_STRIDE;
    const x = d[o + 1]; const y = d[o + 2]; const z = d[o + 3];
    if (run && stopAt[n]) run.flush(seconds);

    if (d[o] === OP.DRILL) {
      const retractZ = d[o + 4];
      let t = 0;
      // the approach to the hole's R plane, at rapid
      if (placed) t += restToRest(x - px, y - py, retractZ - pz, rapid, accel, accelZ);
      t += holeSeconds(Math.max(0, retractZ - z), d[o + 5], d[o + 6], feeds.plunge, rapid, accelZ);
      run?.flush(seconds);
      seconds[n] = t;
      px = x; py = y; pz = retractZ;
      placed = true;
      continue;
    }

    if (placed) {
      const dx = x - px; const dy = y - py; const dz = z - pz;
      const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (length > 0) {
        const feedClass = d[o + 7];
        let t;
        if (feedClass === FEED.RAPID) {
          t = rapidSeconds(Math.sqrt(dx * dx + dy * dy), dz, rapid);
        } else {
          // A ramp's speed depends on how steeply it descends — see cl.js
          // feedRate — and a threading pass runs at pitch × rpm and at no other
          // speed. The clock asks the question the post answers, or the minutes
          // on screen are not the minutes the machine takes.
          const rate = synced > 0 ? synced : feedRate(feedClass, feeds, dz < 0 ? -dz / length : 0);
          t = (length / rate) * 60;
        }
        if (run) run.push(n, dx / length, dy / length, dz / length, length, length / t, accel, accelZ, tolerance);
        else seconds[n] = t;
      }
    }
    px = x; py = y; pz = z;
    placed = true;
  }
  run?.flush(seconds);
  return seconds;
}

const totals = new WeakMap();

/**
 * Estimated machining time of a program, in seconds.
 *
 * Remembered per program and machine: the panels ask for every operation on
 * every render, and a finished program does not change.
 */
export function estimateSeconds(cl, machine = 3000) {
  let known = totals.get(cl);
  if (!known) { known = new Map(); totals.set(cl, known); }
  const key = `${machineKey(machine)}|${cl.count}`;
  let total = known.get(key);
  if (total === undefined) {
    total = 0;
    for (const t of moveTimes(cl, machine)) total += t;
    known.set(key, total);
  }
  return total;
}

/** A run of moves with a standstill at each end. */
class Run {
  constructor(capacity) {
    this.count = 0;
    this.index = new Int32Array(capacity);        // which move of the program
    this.length = new Float64Array(capacity);     // mm
    this.speed = new Float64Array(capacity);      // what it would like to go at, mm/s
    this.push2 = new Float64Array(capacity);      // twice the acceleration along it, mm/s²
    this.entry2 = new Float64Array(capacity + 1); // the square of the speed it is entered at
    this.ux = 0; this.uy = 0; this.uz = 0;        // which way the last one went
  }

  push(n, ux, uy, uz, length, speed, accel, accelZ, tolerance) {
    const k = this.count++;
    // the axis that runs out of push first decides, exactly as for a rapid
    const level = Math.sqrt(ux * ux + uy * uy);
    const along = Math.min(level > 1e-9 ? accel / level : Infinity,
      Math.abs(uz) > 1e-9 ? accelZ / Math.abs(uz) : Infinity);
    this.index[k] = n;
    this.length[k] = length;
    this.speed[k] = speed;
    this.push2[k] = 2 * along;
    if (k === 0) {
      this.entry2[0] = 0;
    } else {
      const before = this.speed[k - 1];
      const slower = Math.min(before, speed);
      this.entry2[k] = Math.min(slower * slower, cornerSpeed2(
        this.ux * ux + this.uy * uy + this.uz * uz,
        Math.min(this.length[k - 1], length),
        Math.min(this.push2[k - 1], this.push2[k]) / 2, tolerance));
    }
    this.ux = ux; this.uy = uy; this.uz = uz;
  }

  /** Settle the corners and write each move's time into `seconds`. */
  flush(seconds) {
    const { count, index, length, speed, push2, entry2 } = this;
    if (count === 0) return;
    entry2[count] = 0;
    // backwards: slow enough at each corner to make the next one…
    for (let k = count - 1; k > 0; k--) {
      const most = entry2[k + 1] + push2[k] * length[k];
      if (entry2[k] > most) entry2[k] = most;
    }
    // …and forwards: no faster than the move before could have got it to
    for (let k = 0; k < count; k++) {
      const most = entry2[k] + push2[k] * length[k];
      if (entry2[k + 1] > most) entry2[k + 1] = most;
      seconds[index[k]] = trapezoid(length[k], entry2[k], entry2[k + 1], speed[k], push2[k]);
    }
    this.count = 0;
  }
}

/**
 * The square of the speed a corner can be taken at.
 *
 * Two limits, and the lower one is the machine's. Cutting the corner by no more
 * than the path tolerance is the one for a real corner between two real moves:
 * the arc that fits inside the tolerance, taken as fast as the axes can turn it
 * (GRBL's junction deviation). But a curve written as chords is a corner at
 * every vertex, each so slight that the tolerance would let it through at any
 * speed, and what limits the machine there is the curve itself — the radius the
 * chords are drawn on.
 *
 * @param along cosine of the angle the path turns through: 1 straight on, −1 back
 * @param length the shorter of the two moves that meet
 */
function cornerSpeed2(along, length, accel, tolerance) {
  if (along >= 1 - 1e-12) return Infinity;
  if (along <= -1 + 1e-12) return 0;
  const half = Math.sqrt((1 + along) / 2);     // the sine of half the angle between the moves
  const corner = (accel * tolerance * half) / (1 - half);
  const curve = (accel * length) / Math.acos(along);
  return Math.min(corner, curve);
}

/** Seconds along `length` from one speed to another, never above `top`. */
function trapezoid(length, in2, out2, top, push2) {
  const accel = push2 / 2;
  const rise = Math.max(0, top * top - in2) / push2;
  const fall = Math.max(0, top * top - out2) / push2;
  const vin = Math.sqrt(in2);
  const vout = Math.sqrt(out2);
  if (rise + fall <= length) {
    return (Math.max(0, top - vin) + Math.max(0, top - vout)) / accel + (length - rise - fall) / top;
  }
  const peak = Math.sqrt((push2 * length + in2 + out2) / 2);
  return Math.max(0, 2 * peak - vin - vout) / accel;
}

/** A rapid that starts and ends standing still. */
function restToRest(dx, dy, dz, rapid, accel, accelZ) {
  const level = Math.hypot(dx, dy);
  const length = Math.hypot(level, dz);
  if (!(length > 0)) return 0;
  const t = rapidSeconds(level, dz, rapid);
  if (!(accel > 0)) return t;
  const along = Math.min(level > 0 ? (accel * length) / level : Infinity,
    dz !== 0 ? (accelZ * length) / Math.abs(dz) : Infinity);
  return trapezoid(length, 0, 0, length / t, 2 * along);
}

/** How far short of the bottom a peck coming back in stops and starts to feed, mm. */
const PECK_CLEAR = 0.5;

/**
 * One drilled hole, from its R plane to the bottom and back.
 *
 * A pecked hole is mostly not drilling. Every peck comes all the way out to
 * clear the chip and goes all the way back in, so ten pecks of a 30mm hole are
 * 270mm of travel round 30mm of cutting — left out, a plate of deep holes was
 * estimated at a fraction of what it takes. A dwell counts on a plain hole only:
 * a peck cycle has no word for one (post/linuxcnc.js).
 */
function holeSeconds(depth, peck, dwell, plunge, rapid, accelZ) {
  if (!(depth > 0)) return 0;
  const feed = Math.max(1, plunge) / 60;
  const drilling = (distance) => (accelZ > 0
    ? trapezoid(distance, 0, 0, feed, 2 * accelZ) : distance / feed);
  const up = (distance) => restToRest(0, 0, distance, rapid, accelZ, accelZ);
  const strokes = peck > 0 ? Math.min(10_000, Math.ceil(depth / peck - 1e-6)) : 1;
  if (strokes <= 1) return drilling(depth) + up(depth) + (peck > 0 ? 0 : Math.max(0, dwell || 0));
  let t = 0;
  let at = 0;
  for (let k = 1; k <= strokes; k++) {
    const to = Math.min(depth, k * peck);
    const from = k > 1 ? at - Math.min(PECK_CLEAR, at) : 0;   // back in to just short of the bottom
    if (from > 0) t += up(from);
    t += drilling(to - from) + up(to);
    at = to;
  }
  return t;
}

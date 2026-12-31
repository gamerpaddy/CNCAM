// What is on a turned part, and the operations that would make it.
//
// The lathe's half of features.js: the same promise, and the same shape of answer.
// A turned part is two curves, the outside and the bore, and the sequence follows
// from them: face the end, drill while the bar is stiff, rough the outside, bore,
// plunge the grooves no turning pass gets into, finish, and part it off last.
//
// It reads the profiles the strategies themselves plan from (engine/lathe.js), so
// whatever is proposed is something the strategy it names finds too, and it says out
// loud what can be seen on the drawing and not be had from this end of the bar.

import {
  turningProfile, boreProfile, boreNarrowestSection, barFromStock, profileRange, radiusAtZ, PROFILE_STEP,
} from './lathe.js';
import { enclosedRecesses } from './strategies/turning.js';
import { chuckLimit } from './fixtures.js';
import { plural } from './text.js';

/** A hole up to this size is drilled to it; a wider one is drilled under and bored, mm. */
const DRILL_TO = 16;
/** The widest drill a hole is opened with before it is bored, mm. */
const WIDEST_PILOT = 20;
/** The bars a hole is bored with, as [diameter, the smallest hole it goes into], mm. */
export const BORING_BARS = [[5, 6.5], [6, 8], [8, 10], [10, 13], [12, 16], [16, 21], [20, 26], [25, 32]];
const NARROWEST_BORE = BORING_BARS[0][1];
/** What a steel bar stands out of its holder before it chatters, in diameters. */
export const BAR_OVERHANG = 5;
/** Stock on the radius a finishing pass takes by itself: under this, nothing is roughed. */
const ONE_PASS = 0.6;
/** Room the roughing takes behind the part, so that the finishing pass does not end in a wall. */
const PAST_THE_PART = 2;
/** A back edge that falls away by no more than this is a broken edge, not a second side, mm. */
const BROKEN_EDGE = 1.5;
/** The bar a blade has to itself between the part and the jaws, at the least, mm. */
const ROOM_TO_PART = 2;
/** Blades there are, mm, and the widest this asks for: more is a wider chip and no quicker. */
const BLADE_SIZES = [1, 1.5, 2, 2.5, 3, 4, 5, 6];
const WIDEST_BLADE = 4;
/** How many times its own width a blade stands out of its holder before it wanders. */
const BLADE_REACH = 9;

/** A section whose outside comes this much nearer the axis somewhere is not a round one. */
const OUT_OF_ROUND = 0.06;

/** Metric threads worth guessing at, and the pitches each is made in, coarse first. */
const PITCHES = {
  6: [1, 0.75], 8: [1.25, 1], 10: [1.5, 1.25, 1], 12: [1.75, 1.5, 1.25], 14: [2, 1.5], 16: [2, 1.5],
  18: [2.5, 2, 1.5], 20: [2.5, 2, 1.5], 22: [2.5, 2, 1.5], 24: [3, 2, 1.5], 27: [3, 2], 30: [3.5, 2, 1.5],
  33: [3.5, 2], 36: [4, 3, 2], 39: [4, 3], 42: [4.5, 3], 48: [5, 3],
};

const fmt = (v) => `${Math.round(v * 100) / 100}`;
const fmt1 = (v) => `${Math.round(v * 10) / 10}`;
const micron = (v) => Math.round(v * 1000) / 1000;

/** The stiffest bar that goes into a hole this wide, as [diameter, smallest hole], or null. */
export function boringBarFor(hole) {
  return BORING_BARS.filter(([, least]) => least <= hole + 0.01).pop() ?? null;
}

/** The widest blade there is no wider than `limit` that will reach `depth`, or null. */
function bladeFor(limit, depth = 0) {
  const fits = BLADE_SIZES.filter((w) => w <= limit + 0.005);
  return fits.reverse().find((w) => w * BLADE_REACH >= depth) ?? null;
}

/**
 * The mesh's own corners, to read a size back off.
 *
 * A profile is a sample every couple of hundredths, dilated by one so that no pass
 * cuts into the part, and the inside of a round hole made of flats is nearest the
 * axis in the middle of a flat. Both are the right way round for a path and wrong
 * for a number on a drawing: a 3mm groove read 2.96 wide has no 3mm blade that fits
 * it. The corners of the triangles are on the drawing's own planes and circles.
 */
function drawnSizes(mesh, dz) {
  const p = mesh.positions;
  const at = new Map();
  for (let i = 0; i < p.length; i += 3) {
    const z = micron(p[i + 2]);
    let radii = at.get(z);
    if (!radii) at.set(z, radii = new Set());
    radii.add(micron(Math.hypot(p[i], p[i + 1])));
  }
  const levels = [...at.keys()].sort((a, b) => a - b);
  return {
    /** The drawing's plane nearest z, where there is one within a few samples. */
    plane(z) {
      let best = null;
      for (const level of levels) {
        if (Math.abs(level - z) <= 4 * dz + 1e-6 && (best === null || Math.abs(level - z) < Math.abs(best - z))) best = level;
      }
      return best ?? micron(z);
    },
    /**
     * Where a hole whose last open sample is at z ends. A cone is read as closed
     * once it is too narrow to measure, a few tenths above its point.
     */
    floor(z) {
      for (let k = levels.length - 1; k >= 0; k--) {
        if (levels[k] > z || levels[k] < z - 0.5) continue;
        for (const radius of at.get(levels[k])) if (radius < 0.05) return levels[k];
      }
      return this.plane(z);
    },
    /** The drawing's radius for a wall that reads `r` between two planes. */
    radius(r, zLo, zHi) {
      let best = null;
      for (const level of levels) {
        if (level < zLo - 4 * dz || level > zHi + 4 * dz) continue;
        for (const radius of at.get(level)) {
          // a chord of a circle is inside it, by a couple of percent at the coarsest
          if (radius < r - 0.002 || radius > r * 1.02 + 0.01) continue;
          if (best === null || radius < best) best = radius;
        }
      }
      return best ?? micron(r);
    },
  };
}

/**
 * Where the outside of the part is not round about the spindle axis: a hex, a flat, a
 * keyway, a cross hole, or a part whose axis is somewhere else.
 *
 * A profile is the furthest anything reaches at each Z, which is what a turning tool
 * has to stay outside of and says nothing about what is between: a 20 × 30 block reads
 * as a ⌀36 bar, and a whole plan was proposed for it without a word. So the outside is
 * looked at from the axis, in every direction, at a few dozen heights.
 *
 * @returns { spans: [from, to][], share } — the stretches of it along the bar, and how
 *   much of the part they are together
 */
function outOfRound(mesh, from, to) {
  const HEIGHTS = 48;
  const DIRECTIONS = 72;
  const step = (to - from) / HEIGHTS;
  if (!(step > 0)) return { spans: [], share: 0 };
  const { positions: p, indices } = mesh;
  // a hair off the middle of each stretch, so that no height is a plane of the drawing
  const height = (k) => from + (k + 0.4871) * step;
  const reach = new Float64Array(HEIGHTS * DIRECTIONS);
  const turn = (2 * Math.PI) / DIRECTIONS;
  const ends = [0, 0, 0, 0];
  for (let t = 0; t < indices.length; t += 3) {
    const v = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3];
    const zs = v.map((o) => p[o + 2]);
    const k0 = Math.max(0, Math.ceil((Math.min(...zs) - from) / step - 0.4871));
    const k1 = Math.min(HEIGHTS - 1, Math.floor((Math.max(...zs) - from) / step - 0.4871));
    for (let k = k0; k <= k1; k++) {
      const z = height(k);
      let n = 0;
      for (let e = 0; e < 3 && n < 4; e++) {
        const a = v[e];
        const b = v[(e + 1) % 3];
        const za = p[a + 2];
        const zb = p[b + 2];
        if ((za > z) === (zb > z)) continue;
        const s = (z - za) / (zb - za);
        ends[n++] = p[a] + s * (p[b] - p[a]);
        ends[n++] = p[a + 1] + s * (p[b + 1] - p[a + 1]);
      }
      if (n < 4) continue;
      const [ax, ay, bx, by] = ends;
      // the directions this edge of the section is seen in from the axis
      const across = ax * by - ay * bx;
      const start = across >= 0 ? Math.atan2(ay, ax) : Math.atan2(by, bx);
      let sweep = (across >= 0 ? Math.atan2(by, bx) : Math.atan2(ay, ax)) - start;
      if (sweep < 0) sweep += 2 * Math.PI;
      const first = Math.ceil(start / turn - 1e-9);
      for (let d = first; d * turn <= start + sweep + 1e-9; d++) {
        const ux = Math.cos(d * turn);
        const uy = Math.sin(d * turn);
        const facing = ux * (by - ay) - uy * (bx - ax);
        const r = Math.abs(facing) > 1e-12 ? across / facing : 0;
        const at = k * DIRECTIONS + ((d % DIRECTIONS) + DIRECTIONS) % DIRECTIONS;
        if (r > reach[at]) reach[at] = r;
      }
    }
  }
  const spans = [];
  let bad = 0;
  for (let k = 0; k < HEIGHTS; k++) {
    let least = Infinity;
    let most = 0;
    for (let d = 0; d < DIRECTIONS; d++) {
      least = Math.min(least, reach[k * DIRECTIONS + d]);
      most = Math.max(most, reach[k * DIRECTIONS + d]);
    }
    if (!(most > 0) || most - least < Math.max(0.1, OUT_OF_ROUND * most)) continue;
    bad++;
    const last = spans[spans.length - 1];
    if (last && last[1] > from + (k - 0.5) * step) last[1] = from + (k + 1) * step;
    else spans.push([from + k * step, from + (k + 1) * step]);
  }
  return { spans, share: bad / HEIGHTS };
}

/** Whether the setup already does what a proposal would add, as a phrase, or null. */
function alreadyDone(p, existing) {
  const has = (type) => existing.some((e) => e.type === type);
  switch (p.opType) {
    case 'turnFace': return has('turnFace') && 'a facing pass';
    case 'turnRough': return has('turnRough') && 'a roughing cycle';
    case 'turnFinish': return has('turnFinish') && 'a finishing pass';
    case 'turnBore': return has('turnBore') && 'a boring operation';
    case 'turnThread': return has('turnThread') && 'a thread';
    case 'turnPart': return has('turnPart') && 'a parting cut';
    case 'turnDrill': return existing.some((e) => e.type === 'turnDrill' && (p.helper || !e.centre))
      && 'a drill down the axis';
    case 'turnGroove': return existing.some((e) => e.type === 'turnGroove'
      && !!e.internal === !!p.params.grooveInternal
      && e.topZ > p.params.bottomZ && e.bottomZ < p.params.topZ) && `a groove at Z${fmt(p.params.bottomZ)}`;
    default: return null;
  }
}

/**
 * @param mesh the part, in the setup's own space, its axis on Z
 * @param options.stock the setup's resolved stock (engine/stock.js)
 * @param options.fixtures its resolved fixtures: where the jaws are is how far a tool goes
 * @param options.existing what the setup already does,
 *   `[{ type, topZ, bottomZ, internal, centre }]` — `internal` a groove inside the
 *   bore, `centre` a hole started with a spot drill and not yet a hole
 * @returns { proposals, summary, warnings } — see features.js recogniseFeatures
 */
export function recogniseTurned(mesh, { stock = null, fixtures = [], existing = [] } = {}) {
  const proposals = [];
  const warnings = [];
  if (!mesh?.positions?.length || !mesh.indices?.length) {
    return { proposals, summary: 'There is no part to read.', warnings: ['import a model first'] };
  }
  const found = [];
  const propose = (p) => proposals.push({ params: {}, enabled: true, warnings: [], ...p });

  const profile = turningProfile(mesh, { samples: 600, maxStep: PROFILE_STEP });
  const bar = barFromStock(stock, profile);
  const drawn = drawnSizes(mesh, profile.dz);
  const top = micron(profile.zMax);
  const bottom = micron(profile.zMin);
  const chuck = chuckLimit(fixtures);
  const jaws = chuck && chuck.mode !== 'inside' ? chuck.z : -Infinity;
  const barEnd = Number.isFinite(bar.zMin) ? bar.zMin : bottom;

  // --- how far along the outside a tool gets ----------------------------------
  // To the end of the part, unless the jaws are in the way first or the part gets
  // smaller again behind its widest: a tool fed toward the chuck cannot get in
  // behind a diameter it has just gone past.
  let turnTo = bottom;
  if (jaws > bottom + 0.05) {
    turnTo = micron(jaws);
    warnings.push(`${chuck.name} holds the part as far as Z${fmt(jaws)}: the last ${fmt(jaws - bottom)} mm `
      + 'of it need a second setup, held by the other end');
  }
  const samples = profileRange(profile, turnTo, top);      // chuck end first
  const widest = samples.reduce((m, [, r]) => Math.max(m, r), 0);
  let behind = turnTo;
  let drop = 0;
  for (const [z, r] of samples) {
    if (r >= widest - 0.05) { behind = drawn.plane(z); break; }
    drop = Math.max(drop, widest - r);
  }
  if (behind > turnTo + 0.1 && drop > BROKEN_EDGE) {
    warnings.push(`behind the ⌀${fmt(2 * widest)}, from Z${fmt(behind)} to Z${fmt(turnTo)}, the part gets smaller `
      + 'toward the chuck and no turning pass reaches it from this end: turn the part round in a second setup');
    turnTo = behind;
  } else if (behind > turnTo + 0.1) {
    // the pass carries on over it, and gets behind as far as its flank lets it
    warnings.push(`the back edge, Z${fmt(turnTo)} to Z${fmt(behind)}, faces the chuck: break it after the part is off the bar`);
  }
  const within = samples.filter(([z]) => z >= turnTo - 1e-9);
  const uneven = outOfRound(mesh, turnTo, top);
  if (uneven.share > 0.9) {
    warnings.push('the part is not round about the spindle axis: check which way it lies in the setup. '
      + 'Turned as it is, it comes out as round as its furthest corner');
  } else if (uneven.spans.length) {
    warnings.push(`the part is not round ${uneven.spans.slice(0, 3).map(([a, b]) => `from Z${fmt1(b)} to Z${fmt1(a)}`).join(', ')}`
      + `${uneven.spans.length > 3 ? ' and in other places' : ''}: turning leaves it as round as its furthest corner there, `
      + 'and a flat, a hex, a keyway or a cross hole is milled after it');
  }

  // --- the end ----------------------------------------------------------------
  const proud = bar.zMax - top;
  if (proud > 0.05) {
    propose({
      id: 'turn-face', group: 'Outside', opType: 'turnFace',
      label: `Face the end (${fmt(proud)} mm of bar in front of the part)`,
      toolSpec: { family: 'turning', role: 'rough', workDiameter: 2 * bar.radius },
    });
    found.push('an end to face');
  }

  // --- the hole, as far as a drill makes it ------------------------------------
  // Now, on a face that is square and in a bar that is still stiff
  const hole = readHole(mesh, { top, bottom, drawn });
  if (hole.elsewhere) {
    warnings.push(`${hole.depth > 0 ? 'another' : 'the'} hole opens at the chuck end only: turn the part round in a `
      + 'second setup to drill it');
  }
  const gripped = hole.depth > 0 && chuck?.mode === 'inside';
  if (gripped) warnings.push(`${chuck.name} grips the part by its bore, so the bore is not machined in this setup`);
  const inHole = { hole, bar, top, bottom, propose, warnings, found };
  const pilot = hole.depth > 0 && !gripped ? drillHole(inHole) : 0;

  // --- the outside ------------------------------------------------------------
  // What a tool coming from the free end can take off: down to the widest thing it
  // has passed on the way.
  let passed = 0;
  let deep = 0;
  let most = 0;
  for (let i = within.length - 1; i >= 0; i--) {
    passed = Math.max(passed, within[i][1]);
    const on = bar.radius - passed;
    most = Math.max(most, on);
    if (on > ONE_PASS) deep += profile.dz;
  }
  const outside = most > 0.05;
  if (deep > 2) {
    // …and past the end of the part where there is bar to do it in, or the last
    // of the finishing pass runs into the full depth of what roughing left there
    const past = turnTo === bottom ? Math.max(bottom - PAST_THE_PART, jaws, barEnd) : turnTo;
    propose({
      id: 'turn-rough', group: 'Outside', opType: 'turnRough',
      label: `Rough the outside from ⌀${fmt(2 * bar.radius)} down to the part`,
      detail: `up to ${fmt(most)} mm on the radius, in passes; the last 0.3 mm is for the finishing pass`,
      params: { topZ: top, bottomZ: micron(past) },
      toolSpec: { family: 'turning', role: 'rough', workDiameter: 2 * bar.radius },
    });
  }
  if (outside) found.push(`a ⌀${fmt(2 * bar.radius)} bar to turn down`);

  // --- the hole, where it is wider than a drill ---------------------------------
  if (pilot > 0) boreHole({ ...inHole, pilot });

  // --- the grooves ------------------------------------------------------------
  // A recess is a blade's work whatever its size: see enclosedRecesses.
  const grooves = [];
  for (const recess of enclosedRecesses(within)) {
    // A recess is read from where it is a few tenths deep, which on a sloping side is
    // some way in from its edge
    const edge = (z, step) => {
      let at = z;
      while (Math.abs(at - z) < 2 && radiusAtZ(profile, at) < recess.shoulder - 0.005
        && at + step > turnTo && at + step < top) at += step;
      return drawn.plane(at);
    };
    const from = edge(recess.from, -profile.dz);
    const to = edge(recess.to, profile.dz);
    // how wide it is a little way up from the bottom
    const wide = (up) => {
      const low = within.filter(([z, r]) => z >= recess.from && z <= recess.to && r <= recess.radius + up);
      return low.length ? low[low.length - 1][0] - low[0][0] + 2 * profile.dz : 0;
    };
    const sloped = to - from - wide(0.02) > 0.3;
    // what the blade's holder has to clear: the higher side of it, as the strategy has it
    const beside = Math.min(bar.radius, Math.max(radiusAtZ(profile, from), radiusAtZ(profile, to)));
    grooves.push({
      from, to, width: to - from, depth: recess.depth, radius: recess.radius, shoulder: recess.shoulder,
      reach: beside - recess.radius, sloped,
      // the widest blade that gets to the bottom of it, near enough
      blade: sloped ? Math.max(BLADE_SIZES[0], wide(0.3)) : to - from,
    });
  }
  grooves.sort((a, b) => b.to - a.to);
  // How a part comes off: a blade behind it, down to the axis or to its own bore
  const room = bottom - Math.max(jaws, barEnd);
  const cored = hole.through ? Math.max(0, hole.farRadius - 0.3) : 0;
  const across = bar.radius - Math.max(bar.innerRadius, cored);
  const narrowest = Math.min(WIDEST_BLADE, ...grooves.map((g) => g.blade));
  // One blade for all of it where one will do: every other blade is a tool change
  // and a station in the turret.
  const parts = room >= ROOM_TO_PART;
  const deepest = Math.max(parts ? across : 0, ...grooves.map((g) => g.reach));
  const one = bladeFor(parts ? Math.min(room, narrowest) : narrowest, deepest);
  const shared = one !== null && grooves.every((g) => g.width <= 3 * one + 0.01) ? one : null;
  const parting = parts ? shared ?? bladeFor(Math.min(room, WIDEST_BLADE), across) : null;
  for (const g of grooves) {
    const blade = shared ?? bladeFor(Math.min(g.blade, WIDEST_BLADE), g.reach);
    if (blade === null) {
      warnings.push(`the groove at Z${fmt(g.from)} is ${fmt(g.width)} mm wide and ${fmt(g.reach)} mm deep: no blade goes into it`);
      continue;
    }
    propose({
      id: `turn-groove-${fmt(g.from)}`, group: 'Grooves', opType: 'turnGroove',
      label: `Cut the groove at Z${fmt(g.from)}: ${fmt(g.width)} mm wide, down to ⌀${fmt(2 * g.radius)}`,
      detail: `${fmt(g.depth)} mm below what is beside it, so no turning pass gets in there`
        + (g.sloped ? '; the blade follows its sides down' : ''),
      params: { topZ: g.to, bottomZ: g.from, grooveRadius: micron(g.radius) },
      toolSpec: {
        family: 'parting', width: blade, maxWidth: g.blade, reach: g.reach,
        // made for the most it will be asked to do: a blade's speed is the biggest bar's
        makeReach: shared !== null ? deepest : g.reach,
        workDiameter: 2 * (shared !== null && parts ? bar.radius : Math.max(...grooves.map((o) => o.shoulder))),
      },
      warnings: [],
    });
  }
  if (grooves.length) found.push(plural(grooves.length, 'groove'));

  // --- to size ----------------------------------------------------------------
  if (outside) {
    propose({
      id: 'turn-finish', group: 'Outside', opType: 'turnFinish',
      label: 'Finish the outside to size',
      detail: 'one pass along the whole profile, compensated for the nose of the insert',
      params: { topZ: top, bottomZ: turnTo },
      toolSpec: { family: 'turning', role: 'finish', workDiameter: 2 * widest },
    });
  }

  // --- a thread, where the part looks like one ----------------------------------
  // The end of a thread runs out into a relief, so a metric diameter that reaches
  // from the free end to a relief is probably one. Probably: offered, not assumed.
  const relief = grooves[0];
  if (relief) {
    const major = 2 * relief.shoulder;
    const plain = within.filter(([z]) => z > relief.to + 4 * profile.dz)
      .every(([, r]) => r <= relief.shoulder + 0.02);
    const nominal = Object.keys(PITCHES).map(Number).find((d) => major <= d + 0.02 && major > d - 0.3);
    const pitch = nominal && PITCHES[nominal].find((p) => 0.61343 * p <= relief.depth + 0.02);
    if (plain && pitch && top - relief.to > 2 * pitch) {
      propose({
        id: `turn-thread-M${nominal}`, group: 'Thread', opType: 'turnThread',
        label: `Thread the ⌀${fmt(major)} in front of it as M${nominal}×${pitch}`,
        detail: 'off until you say it is threaded: a metric size that ends in a relief usually is, and the pitch is the '
          + 'coarsest the relief clears',
        params: { topZ: top, bottomZ: relief.to, threadPitch: pitch },
        toolSpec: { family: 'threading', pitch, workDiameter: major },
        enabled: false,
      });
    }
  }

  // --- and off the bar ----------------------------------------------------------
  if (parting !== null) {
    propose({
      id: 'turn-part', group: 'Off the bar', opType: 'turnPart',
      label: `Part it off at Z${fmt(bottom)}`,
      detail: 'last: it frees the part',
      params: { bottomZ: bottom, ...(cored > 0 ? { partOffRadius: micron(cored) } : {}) },
      toolSpec: {
        family: 'parting', width: parting, maxWidth: room, reach: across,
        makeReach: shared !== null ? deepest : across, workDiameter: 2 * bar.radius,
      },
    });
  } else if (room > 0.5) {
    warnings.push(room < ROOM_TO_PART
      ? `the jaws stand ${fmt(room)} mm behind the part, too close for a blade: grip less of the bar to part it off`
      : `the bar is ${fmt(across)} mm to where it comes free, further than a blade that fits behind the part reaches: saw it off`);
  }

  // --- what the setup already does ----------------------------------------------
  const left = [];
  const kept = proposals.filter((p) => {
    const why = alreadyDone(p, existing);
    if (why && !left.includes(why)) left.push(why);
    return !why;
  });
  if (!kept.length && !left.length) warnings.push('nothing here to propose: the bar is the size of the part already');
  return {
    proposals: kept,
    summary: [
      found.length ? `Found ${found.join(', ')}.` : 'Nothing recognised.',
      left.length ? `Left out, because this setup already has ${left.join(', ')}.` : '',
    ].filter(Boolean).join(' '),
    warnings,
  };
}

/**
 * The hole down the axis as it is met from the free end: how deep it goes, the size
 * a drill leaves in it, how far a boring bar opens it, and what neither gets at.
 *
 * @returns {
 *   depth, bottom, through   how deep, and whether it comes out at the other end;
 *                            depth 0 where the free end is solid
 *   drill, drillTo           the diameter of its narrowest straight wall, and how
 *                            far down that goes; 0 where it has none
 *   widest, wider, widerTo   the diameter a bar opens it to, over how much of its
 *                            length, and down to where
 *   centre                   as deep as the point of a 90° spot drill goes inside it
 *   farRadius                its radius at the far face
 *   pockets                  wider places behind narrower ones, a grooving blade's work
 *   opensBehind              the diameter it opens out to again at the chuck end, or 0
 *   flat                     its floor is square
 *   elsewhere                there is another hole, opening at the chuck end only
 * }
 */
function readHole(mesh, { top, bottom, drawn }) {
  const bore = boreProfile(mesh, { samples: 600, maxStep: PROFILE_STEP });
  const { zMin, dz, r, samples } = bore;
  const at = (i) => zMin + i * dz;
  let i = samples - 1;
  // the end face itself reads as no bore, and so does the sample beside it
  for (let skipped = 0; i >= 0 && r[i] === 0 && skipped < 3; skipped++) i--;
  const mouth = i;
  while (i >= 0 && r[i] > 0) i--;
  const last = i + 1;                       // the deepest sample still open
  const open = mouth >= 0 && last <= mouth && r[mouth] > 0;
  let elsewhere = false;
  for (let k = (open ? last : mouth) - 1; k >= 0; k--) if (r[k] > 0) { elsewhere = true; break; }
  if (!open) return { depth: 0, elsewhere, through: false, farRadius: 0, pockets: [], opensBehind: 0 };

  const through = last <= 2;
  const floor = through ? bottom : drawn.floor(at(last));
  const section = boreNarrowestSection(bore, at(last), at(mouth));

  // What a bar fed in from the mouth can open: no more than the narrowest place it
  // has passed on the way
  const reached = new Float64Array(mouth + 1);
  let narrow = Infinity;
  for (let k = mouth; k >= last; k--) { narrow = Math.min(narrow, r[k]); reached[k] = narrow; }
  // the narrow section's own two ends, for its size on the drawing
  let lo = null;
  let hi = null;
  let widerTo = null;
  let wider = 0;
  let centre = floor;
  for (let k = last; k <= mouth; k++) {
    centre = Math.max(centre, at(k) - r[k]);
    if (section > 0 && Math.abs(r[k] - section) <= 0.05) { lo ??= at(k); hi = at(k); }
    if (section > 0 && reached[k] > section + 0.05) { widerTo ??= at(k); wider += dz; }
  }
  const drill = section > 0 ? 2 * drawn.radius(section, lo, hi) : 0;
  // its size at the mouth, behind an edge broken there
  const inside = Math.max(last, mouth - Math.round(BROKEN_EDGE / dz));

  // The recesses of the profile turned inside out, with the floor of a blind hole
  // closing the last of them
  const points = [];
  if (!through) points.push([at(last) - dz, 0]);
  for (let k = last; k <= mouth; k++) points.push([at(k), -r[k]]);
  const pockets = enclosedRecesses(points).map((p) => {
    const from = drawn.plane(p.from);
    const to = drawn.plane(p.to);
    return {
      from, to, width: to - from, depth: p.depth, hole: -p.shoulder,
      radius: drawn.radius(-p.radius, p.from, p.to),
    };
  });
  return {
    depth: top - floor,
    bottom: floor,
    through,
    drill,
    drillTo: lo,
    widest: 2 * drawn.radius(reached[inside], at(last), at(mouth)),
    wider,
    widerTo: widerTo === null ? null : drawn.plane(widerTo),
    centre: micron(Math.min(centre, top - 0.2)),
    farRadius: through ? r[Math.min(samples - 1, 3)] : 0,
    pockets,
    opensBehind: through && r[last] - reached[last] > 0.1 ? 2 * r[last] : 0,
    // a drill's point is a third of its size long; much less than that under the
    // straight wall is a floor
    flat: !through && lo !== null && lo - floor < 0.15 * drill,
    elsewhere,
  };
}

/**
 * Drill the hole, or open it with a drill for a boring bar to follow.
 *
 * Up to a size a drill makes the hole, and only what is wider than that at the
 * mouth is bored; above it all of the hole is bored, from one that lets the bar in.
 *
 * @returns the diameter of the hole there is after it, for boreHole; 0 for no more
 *   than a centre
 */
function drillHole({ hole, bar, top, bottom, propose, found }) {
  if (bar.innerRadius > 0) return 2 * bar.innerRadius;      // a tube: it is there already
  if (!(hole.drill > 0)) {
    // no straight wall anywhere in it: a centre for the tailstock, or a cone
    propose({
      id: 'turn-centre', group: 'Hole', opType: 'turnDrill', name: 'Centre drill', helper: true,
      label: `Centre drill the end, ${fmt(top - hole.centre)} mm deep`,
      detail: 'the hole has no straight wall, so it is taken for a centre',
      params: { topZ: top, bottomZ: hole.centre, peck: 0 },
      toolSpec: { family: 'spot' },
    });
    found.push('a centre in the end');
    return 0;
  }
  const toSize = hole.drill <= DRILL_TO;
  const pilot = toSize ? hole.drill : Math.min(WIDEST_PILOT, Math.floor(hole.drill - 1));
  propose({
    id: 'turn-centre', group: 'Hole', opType: 'turnDrill', name: 'Centre drill', helper: true,
    label: 'Centre drill the end',
    detail: 'so the drill starts on the axis',
    params: { topZ: top, bottomZ: micron(top - Math.min(2, 0.35 * pilot)), peck: 0 },
    toolSpec: { family: 'spot' },
  });
  // through: the whole of the drill past the far face, and room for the nose of
  // the bar that follows it
  const deep = hole.through ? bottom - 0.31 * pilot - 1 : hole.bottom;
  propose({
    id: `turn-drill-${fmt(pilot)}`, group: 'Hole', opType: 'turnDrill',
    label: `Drill ⌀${fmt(pilot)}, ${hole.through ? 'through' : `${fmt(top - hole.bottom)} mm deep`}`,
    detail: toSize ? '' : `room for the bar that opens it to ⌀${fmt(hole.drill)}`,
    params: { topZ: top, bottomZ: micron(deep) },
    toolSpec: toSize ? { family: 'drill', diameter: pilot }
      : { family: 'drill', diameter: pilot, orUnder: true, atLeast: NARROWEST_BORE },
    warnings: hole.flat ? ['the hole has a flat floor, and a drill leaves the shape of its point there'] : [],
  });
  return pilot;
}

/** Open the hole where it is wider than the one that is there, and cut the grooves in it. */
function boreHole({ hole, bar, pilot, top, bottom, propose, warnings, found }) {
  const toSize = !(bar.innerRadius > 0) && hole.drill <= DRILL_TO;
  // Nothing wider than the drill but a broken edge at the mouth is not a job for a bar
  const boring = toSize ? hole.wider > BROKEN_EDGE : hole.widest > pilot + 0.05;
  const boreTo = toSize ? hole.widerTo : hole.through ? bottom : hole.bottom;
  if (boring && !boringBarFor(pilot)) {
    warnings.push(`the hole opens out to ⌀${fmt(hole.widest)} and starts at ⌀${fmt(pilot)}, which no boring bar `
      + 'goes into: open it with a second drill first');
  } else if (boring) {
    const to = micron(boreTo);
    const reach = top - to;
    const [across] = boringBarFor(pilot);
    propose({
      id: 'turn-bore', group: 'Hole', opType: 'turnBore',
      label: `Bore it to ⌀${fmt(hole.widest)}, ${fmt(reach)} mm in`,
      detail: 'in passes, and a last one along the bore itself to size',
      params: { topZ: top, bottomZ: to },
      toolSpec: { family: 'boring', maxBore: pilot, reach, workDiameter: hole.widest },
      warnings: reach > across * BAR_OVERHANG
        ? [`${fmt(reach)} mm is ${fmt(reach / across)} times the ⌀${fmt(across)} bar that goes in: it will chatter, so take light passes`] : [],
    });
  }
  for (const p of hole.pockets) {
    const blade = bladeFor(Math.min(p.width, WIDEST_BLADE), p.depth);
    if (blade === null) {
      warnings.push(`the groove in the bore at Z${fmt(p.from)} is ${fmt(p.width)} mm wide and ${fmt(p.depth)} mm deep: no blade goes into it`);
      continue;
    }
    propose({
      id: `turn-pocket-${fmt(p.from)}`, group: 'Hole', opType: 'turnGroove',
      label: `Cut the groove in the bore at Z${fmt(p.from)}: ${fmt(p.width)} mm wide, out to ⌀${fmt(2 * p.radius)}`,
      detail: `behind the ⌀${fmt(2 * p.hole)} in front of it, which a boring bar cannot get past`,
      params: { topZ: p.to, bottomZ: p.from, grooveRadius: micron(p.radius), grooveInternal: true },
      toolSpec: {
        family: 'parting', internal: true, hole: 2 * p.hole, width: blade, maxWidth: p.width,
        reach: p.depth, makeReach: p.depth, workDiameter: 2 * p.radius,
      },
    });
  }
  if (hole.opensBehind > 0) {
    warnings.push(`the bore opens out again to ⌀${fmt(hole.opensBehind)} at the chuck end: that side needs a second setup`);
  }
  found.push(boring ? `a hole that opens out to ⌀${fmt(hole.widest)}` : `a ⌀${fmt(hole.drill || 2 * bar.innerRadius)} hole`);
}

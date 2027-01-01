// What an audit of every operation turned up, held in place.
//
// The audit ran each strategy over real parts and read the programs for the
// three things a program can get wrong that no gouge check sees: moves nobody
// needs, moves that are unsafe, and a cutter asked to do more than it is made
// for. Every test here is one finding, small enough to say what it is about —
// and each is written from the *symptom*, the thing in the program, rather than
// from the function that now prevents it.
//
//   plunging        a straight-down entry into solid is pecked, or gone round, or reported
//   steep ramps     a ramp angle the path is too short for says what it did
//   peck retracts   the simplifier does not "tidy" a peck into a plunge
//   slot            after a facing pass it still cuts
//   drill           a deep hole is pecked; one beyond the flutes is flagged
//   spot            a hole under a narrower neck is not spotted through it
//   thread mill     a thread many cutters wide is flagged
//   contour         a cut that is mostly a full-width slot is flagged
//   post            nine holes at one depth are one cycle, not nine
//   turning         thread passes start at the metal; no pass 0.002mm deep
//   v-carve         the cost of a flat floor is said
//   adaptive        open descents are rapid; stock that was never reached is said

import { test, assert } from './runner.js';
import { generateToolpath } from '../engine/toolpath.js';
import { CLBuilder, eachMove, OP, FEED } from '../engine/cl.js';
import {
  plungeInStrokes, cutSpanWithRamp, cutLoopWithRamp, SteepRamps,
} from '../engine/linking.js';
import { dropRedundantRapids } from '../engine/simplify.js';
import { clearedStack } from '../engine/rest.js';
import { fullWidthShare } from '../engine/strategies/contour.js';
import { roughLevels } from '../engine/strategies/turning.js';
import { turningProfile } from '../engine/lathe.js';
import { buildGcode } from '../post/index.js';
import { MOVE_STRIDE } from '../engine/cl.js';
import {
  makeBox, makeTube, makeRevolved, makePocketBlock, makeStepped,
} from './fixtures.js';

const FLAT = {
  number: 1, type: 'flat', name: '6mm flat', diameter: 6, tipAngle: 0, tipDiameter: 0,
  fluteLength: 20, flutes: 2, spindleRpm: 10000, feedCut: 800, feedPlunge: 300,
};

const notes = (cl) => (cl.notes ?? []).map((n) => n.text).join(' | ');
const noteOf = (cl, pattern, level = null) => (cl.notes ?? [])
  .find((n) => pattern.test(n.text) && (level == null || n.level === level));

/** Total length fed (not rapid) by a program. */
function feedLength(cl) {
  let prev = null;
  let total = 0;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (prev && op === OP.LINE && feed !== FEED.RAPID) total += Math.hypot(x - prev[0], y - prev[1], z - prev[2]);
    prev = [x, y, z];
  });
  return total;
}

/** The drill cycles of a program: where, how deep, and the retract / peck / dwell words. */
function cycles(cl) {
  const out = [];
  eachMove(cl, (op, x, y, z, retract, peck, dwell) => {
    if (op === OP.DRILL) out.push({ x, y, z, retract, peck, dwell });
  });
  return out;
}

const circle = (r, n = 32, cx = 0, cy = 0) => {
  const loop = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    loop.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  return loop;
};

// --- plunging: a stroke at a time ---

test('a deep plunge goes down a stroke at a time and backs out of the hole between them', () => {
  const log = [];
  const emit = (x, y, z, feed) => log.push(['feed', z, feed]);
  const rapid = (x, y, z) => log.push(['rapid', z]);
  // 20mm of solid in strokes of 12: eight down, out to a millimetre over the
  // top, back to half a millimetre over where the stroke ended, and the rest
  plungeInStrokes(emit, rapid, 3, 4, 20, 0, 12);
  assert.eq(JSON.stringify(log), JSON.stringify([
    ['feed', 8, FEED.PLUNGE], ['rapid', 21], ['rapid', 8.5], ['feed', 0, FEED.PLUNGE],
  ]));

  // however deep, no stroke goes down further than it was allowed, and the last
  // one ends exactly on the depth that was asked for
  const deep = [];
  plungeInStrokes((x, y, z) => deep.push(z), () => {}, 0, 0, 19, 0, 6);
  assert.eq(deep.length, 4, `four strokes, got ${deep.join()}`);
  let from = 19;
  for (const z of deep) {
    assert.ok(from - z <= 6 + 1e-9, `a stroke from ${from} to ${z} is deeper than 6mm`);
    from = z;
  }
  assert.eq(deep[deep.length - 1], 0);
});

test('a plunge that fits in one stroke is one, and so is one with no way to back out', () => {
  const one = [];
  plungeInStrokes((x, y, z, feed) => one.push([z, feed]), () => one.push('rapid'), 0, 0, 10, 4, 12);
  assert.eq(JSON.stringify(one), JSON.stringify([[4, FEED.PLUNGE]]), 'six millimetres in a stroke of twelve');
  const trapped = [];
  plungeInStrokes((x, y, z) => trapped.push(z), null, 0, 0, 40, 0, 6);
  assert.eq(trapped.join(), '0', 'without a rapid there is no way out, so it is the one stroke it always was');
  const unlimited = [];
  plungeInStrokes((x, y, z) => unlimited.push(z), () => unlimited.push('rapid'), 0, 0, 40, 0);
  assert.eq(unlimited.join(), '0', 'and no limit is no limit');
});

test('a span too short to ramp is pecked down and reported; a plunge the caller chose is not', () => {
  const span = [[0, 0], [0.6, 0]];
  const run = (rampAngle, options = {}) => {
    const log = [];
    const reported = [];
    cutSpanWithRamp((x, y, z, feed) => log.push([z, feed]), span, 20, 0, rampAngle, {
      minLength: 6, maxPlunge: 12, rapid: (x, y, z) => log.push(['rapid', z]),
      onPlunge: (depth) => reported.push(depth), ...options,
    });
    return { log, reported };
  };
  // a ramp was asked for and the span cannot take one: the app is overriding the
  // angle it was given, so the plunge is held to a stroke and counted
  const forced = run(2);
  assert.eq(forced.reported.join(), '20', 'the depth of the plunge it was forced into');
  assert.ok(forced.log.some((m) => m[0] === 'rapid'), 'a stroke is followed by a way out');
  const feeds = forced.log.filter((m) => m[1] === FEED.PLUNGE);
  assert.eq(feeds.length, 2, `two strokes for twenty millimetres, got ${JSON.stringify(forced.log)}`);
  // no ramp asked for: plunging is how this operation enters, and is written as chosen
  const chosen = run(0);
  assert.eq(chosen.reported.length, 0, 'nothing to report about a plunge that was asked for');
  assert.eq(JSON.stringify(chosen.log.filter((m) => m[1] === FEED.PLUNGE)),
    JSON.stringify([[0, FEED.PLUNGE]]), 'one stroke, all the way');
  assert.ok(!chosen.log.some((m) => m[0] === 'rapid'), 'and no peck');
});

// --- the angle a ramp took ---

test('a loop too short for the ramp angle says which angle it came down at', () => {
  const angles = [];
  const cl = new CLBuilder();
  cl.rapid(1.5, 0, 10);
  // a ⌀3 circle is 9.4mm round: six millimetres at 2° would be eighteen laps of it
  cutLoopWithRamp(cl, circle(1.5), 6, 0, 2, { onSteepen: (deg) => angles.push(deg) });
  assert.eq(angles.length, 1, 'said once for the loop');
  // the angle the eight laps it is allowed come to, not the 2° it was set to
  let perimeter = 0;
  const ring = circle(1.5);
  for (let i = 0; i < ring.length / 2; i++) {
    const j = (i + 1) % (ring.length / 2);
    perimeter += Math.hypot(ring[j * 2] - ring[i * 2], ring[j * 2 + 1] - ring[i * 2 + 1]);
  }
  assert.close(angles[0], (Math.atan(6 / (perimeter * 8)) * 180) / Math.PI, 0.05,
    `steeper than the 2° it was set to: ${angles[0]}`);
  // a loop with the room for it takes the angle it was given and says nothing
  const quiet = [];
  cutLoopWithRamp(new CLBuilder(), circle(60, 96), 1, 0, 3, { onSteepen: (deg) => quiet.push(deg) });
  assert.eq(quiet.length, 0, 'a long loop is ramped at the angle set');
});

test('the steep-ramp sentence is a note near the angle set and a warning near a plunge', () => {
  const ramps = new SteepRamps();
  assert.eq(ramps.message(3), null, 'silent when every ramp took its angle');
  ramps.note(8);
  ramps.note(19.9);
  const text = ramps.message(3);
  assert.ok(/2 ramps come down at up to 19\.9°, steeper than the 3° set/.test(text), text);
  assert.ok(/smaller stepdown/.test(text), 'and it says what to change');
  assert.ok(/1 ramp comes down/.test((() => { const one = new SteepRamps(); one.note(9); return one.message(3); })()),
    'a count of one agrees with its verb');

  const said = [];
  const cl = { info: (t) => said.push(['info', t]), warn: (t) => said.push(['warn', t]) };
  ramps.report(cl, 3);
  assert.eq(said.length, 1);
  assert.eq(said[0][0], 'info', 'twenty degrees is still a ramp');
  ramps.note(41);
  ramps.report(cl, 3);
  assert.eq(said[1][0], 'warn', 'forty-one is a plunge with a slope on it');
  new SteepRamps().report(cl, 3);
  assert.eq(said.length, 2, 'and nothing is said when there is nothing to say');
});

test('a Z-level pass in a narrow pocket says its ramps were steepened', () => {
  // an 8mm pocket 6mm deep, entered with a ⌀6 cutter at 2°
  const { mesh } = makePocketBlock({ size: 30, pocketSize: 9, height: 12, depth: 8 });
  const cl = generateToolpath({
    type: 'pocket', name: 'pocket', tool: FLAT, mesh,
    stock: { kind: 'box', min: [0, 0, 0], max: [30, 30, 12] },
    params: {
      topZ: 12, bottomZ: 4, stepdown: 4, stepover: 0.4, clearanceHeight: 25, entryGap: 1,
      tolerance: 0.01, rampAngle: 1, direction: 'climb', stockToLeave: 0,
    },
  });
  assert.ok(feedLength(cl) > 20, `the pocket is cut: ${notes(cl)}`);
  const said = noteOf(cl, /steeper than the 1° set/);
  assert.ok(said, `the ramps it could not take at 1° are reported: ${notes(cl)}`);
});

test('every strategy that ramps says so when the path was too short to hold the angle', () => {
  // clear2d, contour and slot, each given a loop or a line only a few
  // millimetres long and a ramp angle of one degree, which they cannot take at
  // the depth they are cutting without going over the same path dozens of times
  const small = { ...FLAT, number: 2, diameter: 3 };
  const pocket = makePocketBlock({ size: 30, pocketSize: 9, height: 12, depth: 8 });
  const base = {
    clearanceHeight: 25, entryGap: 1, tolerance: 0.01, rampAngle: 1, direction: 'climb',
    stockToLeave: 0, leadType: 'none',
  };
  const cases = {
    clear2d: (stepdown) => generateToolpath({
      type: 'clear2d', name: 'clear', tool: small, mesh: pocket.mesh,
      stock: { kind: 'box', min: [0, 0, 0], max: [30, 30, 12] },
      params: { ...base, topZ: 12, bottomZ: 4, stepdown, stepover: 0.4 },
    }),
    contour2d: (stepdown) => generateToolpath({
      type: 'contour2d', name: 'contour', tool: small, mesh: makeBox(8, 8, 10),
      stock: { kind: 'box', min: [-5, -5, 0], max: [13, 13, 10] },
      params: { ...base, topZ: 10, bottomZ: 0, stepdown, side: 'inside' },
    }),
    slot: (stepdown) => generateToolpath({
      type: 'slot', name: 'slot', tool: small, mesh: makeBox(40, 30, 10),
      stock: { kind: 'box', min: [0, 0, 0], max: [40, 30, 10] },
      drawing: [{ points: [18, 15, 22, 15], closed: false }],
      params: { ...base, topZ: 10, bottomZ: 2, stepdown, stepover: 0.5, slotWidth: 0 },
    }),
  };
  for (const [type, make] of Object.entries(cases)) {
    const steep = make(type === 'contour2d' ? 10 : 4);
    assert.ok(feedLength(steep) > 0, `${type} cuts: ${notes(steep)}`);
    const said = noteOf(steep, /steeper than the 1° set/, 'info');
    assert.ok(said, `${type} says its ramps took a steeper angle: ${notes(steep)}`);
    assert.ok(/too short to lose the depth at that angle/.test(said.text), said.text);
    // the same cut a millimetre at a time is shallow enough for the angle, and quiet
    const shallow = make(0.5);
    assert.ok(!noteOf(shallow, /steeper than the/), `${type} at a small stepdown: ${notes(shallow)}`);
  }
});

// --- a peck is not a detour ---

test('a retract that backs out of a plunge and comes back is a peck, and is kept', () => {
  const peck = () => {
    const cl = new CLBuilder();
    cl.rapid(0, 0, 20);
    cl.cut(0, 0, 8, FEED.PLUNGE);           // first stroke
    cl.rapid(0, 0, 21);                     // out of the hole…
    cl.rapid(0, 0, 8.5);                    // …and back down to just over where it ended
    cl.cut(0, 0, 0, FEED.PLUNGE);
    cl.cut(10, 0, 0, FEED.CUT);
    return cl;
  };
  const kept = peck().finish();
  const heights = [];
  eachMove(kept, (op, x, y, z) => { if (op === OP.RAPID) heights.push(z); });
  assert.eq(heights.join(), '20,21,8.5', 'both halves of the peck survive');
  // the same retract after a *cut* is the pointless one it was written to drop
  const cl = new CLBuilder();
  cl.rapid(0, 0, 20);
  cl.cut(0, 0, 8, FEED.CUT);
  cl.rapid(0, 0, 21);
  cl.rapid(0, 0, 8.5);
  cl.cut(10, 0, 8, FEED.CUT);
  const dropped = [];
  eachMove(cl.finish(), (op, x, y, z) => { if (op === OP.RAPID) dropped.push(z); });
  assert.eq(dropped.join(), '20,8.5', 'a retract that went nowhere is still taken out');

  // and the function says so on its own, whoever calls it
  const program = peck().finish({ exact: true });
  const without = dropRedundantRapids(program, MOVE_STRIDE, OP.RAPID);
  assert.ok(without.count < program.count, 'without the plunge class it would have been dropped');
  assert.eq(dropRedundantRapids(program, MOVE_STRIDE, OP.RAPID, OP.DRILL, FEED.PLUNGE).count, program.count);
});

// --- slot ---

const STOCK_12 = { kind: 'box', min: [-5, -5, 0], max: [45, 35, 12] };
const FACER = {
  number: 2, type: 'flat', name: '25mm face mill', diameter: 25, flutes: 4,
  fluteLength: 15, spindleRpm: 8000, feedCut: 1200, feedPlunge: 400,
};

test('a slot after a facing pass is cut: the face took the top, not the depth of the slot', () => {
  const mesh = makeBox(40, 30, 10);
  const face = generateToolpath({
    type: 'face', name: 'face', tool: FACER, mesh, stock: STOCK_12,
    params: {
      topZ: 12, bottomZ: 10, stepdown: 2, stepover: 0.6, clearanceHeight: 30, entryGap: 1,
      tolerance: 0.01, stockToLeave: 0, pattern: 'zigzag',
    },
  });
  assert.ok(feedLength(face) > 100, 'the face is cut');
  const levels = [10, 8, 6, 4];
  const regions = {
    include: [],
    avoid: [],
    cleared: clearedStack([{ cl: face, tool: FACER }], levels, { tolerance: 0.01, stock: STOCK_12 }),
    edgePaths: [],
  };
  assert.ok(regions.cleared.length > 0, 'the face left cleared ground to be told about');
  const slot = (rest) => generateToolpath({
    type: 'slot', name: 'slot', tool: FLAT, mesh, stock: STOCK_12,
    regions: rest,
    drawing: [{ points: [6, 15, 34, 15], closed: false }],
    params: {
      topZ: 10, bottomZ: 4, stepdown: 2, stepover: 0.5, clearanceHeight: 25, entryGap: 1,
      tolerance: 0.01, rampAngle: 3, direction: 'climb', slotWidth: 0,
    },
  });
  const alone = feedLength(slot(null));
  assert.ok(alone > 100, `on its own the slot is cut: ${alone.toFixed(0)}mm`);
  const after = slot(regions);
  assert.ok(feedLength(after) > 0.9 * alone,
    `after the face it cuts the slot, not nothing: ${feedLength(after).toFixed(0)}mm of ${alone.toFixed(0)}mm — ${notes(after)}`);
});

// --- drill ---

const DRILL3 = {
  number: 3, type: 'drill', name: '3mm drill', diameter: 3, tipAngle: 118, flutes: 2,
  fluteLength: 40, spindleRpm: 5000, feedCut: 150, feedPlunge: 150,
};
const BLOCK = { kind: 'box', min: [0, 0, 0], max: [40, 40, 20] };

function drill(tool, params = {}, mesh = makeTube(20, 20, 18, 1.5, 20), stock = BLOCK) {
  return generateToolpath({
    type: 'drill', name: 'drill', tool, mesh, stock,
    params: {
      topZ: 20, bottomZ: 0, clearanceHeight: 30, tolerance: 0.01, diameterTol: 0.5,
      entryGap: 1, ...params,
    },
  });
}

test('a hole deeper than five diameters is pecked a diameter at a time, unless told otherwise', () => {
  // ⌀3 and 20mm: nearly seven diameters in one go is a drill buried to its
  // shoulder with its chips behind it
  const deep = drill(DRILL3);
  const [hole] = cycles(deep);
  assert.ok(hole, `the hole is drilled: ${notes(deep)}`);
  assert.close(hole.peck, 3, 1e-6, `pecked one diameter at a time, got ${hole.peck}`);
  assert.ok(noteOf(deep, /pecked 3mm at a time/, 'info'), notes(deep));

  // a depth that was typed is taken as written
  assert.eq(cycles(drill(DRILL3, { peck: 5 }))[0].peck, 5);
  // a dwell was asked for and a peck cycle cannot share its cycle word with one
  const dwelling = cycles(drill(DRILL3, { dwell: 0.5 }))[0];
  assert.eq(dwelling.peck, 0, 'a dwell stays a plain cycle');
  assert.eq(dwelling.dwell, 0.5);
  // and a hole that a plain cycle is good for stays one, quietly
  const shallow = drill(DRILL3, { topZ: 20 }, makeTube(20, 20, 18, 1.5, 12), { ...BLOCK, max: [40, 40, 12] });
  assert.eq(cycles(shallow)[0].peck, 0, '12mm at ⌀3 is four diameters');
  assert.ok(!/pecked/.test(notes(shallow)), notes(shallow));
});

test('a hole longer than the drill\'s flutes is warned about, one inside them is not', () => {
  const short = drill({ ...DRILL3, fluteLength: 12 });
  assert.ok(cycles(short).length === 1, 'the hole is still drilled — it is a warning, not a refusal');
  const warned = noteOf(short, /deeper than this drill's 12mm of flutes/, 'warn');
  assert.ok(warned, `said as a warning: ${notes(short)}`);
  assert.ok(/shank rubs the wall/.test(warned.text), warned.text);
  assert.ok(!noteOf(drill(DRILL3), /flutes/), 'flutes that reach the bottom leave nothing to say');
  assert.ok(!noteOf(drill({ ...DRILL3, fluteLength: 0 }), /flutes/), 'and a drill with no length given is not guessed at');
});

// --- spot ---

const SPOT6 = {
  number: 4, type: 'drill', name: '6mm spot', diameter: 6, tipAngle: 90, tipDiameter: 0,
  flutes: 2, fluteLength: 12, spindleRpm: 4000, feedCut: 200, feedPlunge: 200,
};

test('a hole under a narrower neck is not spotted: the cone would be cut into the neck instead', () => {
  // ⌀3.1 for the first 4mm, then ⌀3.5 below it — a stepped hole is two holes on
  // one centre, and the lower is reached through the upper
  const stepped = makeRevolved([
    [1.55, 20], [18, 20], [18, 0], [1.75, 0], [1.75, 16], [1.55, 16], [1.55, 20],
  ], 48);
  const stock = { kind: 'box', min: [-20, -20, 0], max: [20, 20, 20] };
  const cl = generateToolpath({
    type: 'spot', name: 'spot', tool: SPOT6, mesh: stepped, stock,
    params: {
      topZ: 20, bottomZ: 0, clearanceHeight: 30, tolerance: 0.01, diameterTol: 0.5,
      entryGap: 1, spotDiameter: 0,
    },
  });
  const spots = cycles(cl);
  assert.eq(spots.length, 1, `one spot, on the neck: ${notes(cl)}`);
  // a cone sunk from the face, not into the neck four millimetres down
  assert.ok(spots[0].z > 20 - 4, `the spot is at Z${spots[0].z.toFixed(2)}, in the face`);
  const said = noteOf(cl, /not spotted/);
  assert.ok(said, `the one that was left out is said: ${notes(cl)}`);
  assert.eq(said.level, 'info', 'a step in the hole is its shape, not a problem with the cutter');
});

// --- thread mill ---

test('a thread mill asked to do a bore many cutters wide says so', () => {
  const MILL = {
    number: 6, type: 'threadmill', name: 'thread mill', diameter: 4, pitch: 1, flutes: 3,
    fluteLength: 25, spindleRpm: 5000, feedCut: 350, feedPlunge: 120,
  };
  const run = (mesh) => generateToolpath({
    type: 'threadMill', name: 'tm', tool: MILL, mesh, stock: BLOCK,
    params: {
      topZ: 20, bottomZ: 10, clearanceHeight: 30, tolerance: 0.01, diameterTol: 0.5, entryGap: 1,
    },
  });
  // a ⌀10 hole is M11 on a ⌀4 cutter: nothing to say
  const small = run(makeTube(20, 20, 18, 5, 20));
  assert.ok(feedLength(small) > 0, notes(small));
  assert.ok(!noteOf(small, /more than 4x/), `no warning for an ordinary thread: ${notes(small)}`);
  // a ⌀20 bore is M21: five cutters across, and "every hole it fits down"
  const wide = run(makeTube(20, 20, 19, 10, 20));
  assert.ok(feedLength(wide) > 0, `it is still threaded: ${notes(wide)}`);
  const warned = noteOf(wide, /more than 4x this ⌀4 cutter across/, 'warn');
  assert.ok(warned, `and the bore is flagged: ${notes(wide)}`);
  assert.ok(/Pick the holes to thread in the regions/.test(warned.text), warned.text);
});

// --- contour ---

test('the share of a contour that is a slot is measured against the billet round it', () => {
  const part = [10, 10, 30, 10, 30, 30, 10, 30];       // the tool-centre loop, counter-clockwise
  const billet = (min, max) => ({ kind: 'box', min: [...min, 0], max: [...max, 10] });
  assert.eq(fullWidthShare([part], billet([0, 0], [40, 40]), 3), 1,
    'stock standing on both sides all the way round is a slot all the way round');
  assert.eq(fullWidthShare([part], billet([8, 8], [32, 32]), 3), 0,
    'a billet cut to the part is a side cut everywhere: the disc hangs over its edge');
  // a billet that reaches a cutter's width past the loop on two sides only
  const half = fullWidthShare([part], billet([0, 0], [32, 32]), 3);
  assert.ok(half > 0.4 && half < 0.6, `half the loop is inside it: ${half}`);
  assert.eq(fullWidthShare([], billet([0, 0], [40, 40]), 3), 0, 'nothing to measure');
  assert.eq(fullWidthShare([part], null, 3), 0, 'no billet, no claim');
  // the inside of a hole is the cutter going round air, which is not a slot
  const hole = [...part].reverse();
  const reversed = [];
  for (let i = part.length / 2 - 1; i >= 0; i--) reversed.push(part[i * 2], part[i * 2 + 1]);
  assert.eq(fullWidthShare([reversed], billet([0, 0], [40, 40]), 3), 0, 'a clockwise loop is a hole');
  assert.ok(hole.length === part.length);
  // round stock: the loop has to be inside the cylinder by a radius
  const round = { kind: 'cylinder', cylinder: { center: [20, 20], diameter: 60 }, min: [-10, -10, 0], max: [50, 50, 10] };
  assert.eq(fullWidthShare([part], round, 3), 1);
  // a bar the part's corners overhang is a side cut at the corners and a slot along the flats
  const corners = fullWidthShare([part], { ...round, cylinder: { center: [20, 20], diameter: 30 } }, 3);
  assert.ok(corners > 0.5 && corners < 0.9, `the flats are inside, the corners are not: ${corners}`);
  const tight = { ...round, cylinder: { center: [20, 20], diameter: 24 } };
  assert.eq(fullWidthShare([part], tight, 3), 0, 'a bar the part only just fits in is cut from its side');
});

test('an outside contour that is a slot most of the way round says so, at the stepdown set', () => {
  const run = (margin, stepdown) => generateToolpath({
    type: 'contour2d', name: 'cutout', tool: FLAT, mesh: makeBox(20, 20, 10),
    stock: { kind: 'box', min: [-margin, -margin, 0], max: [20 + margin, 20 + margin, 10] },
    params: {
      topZ: 10, bottomZ: 0, stepdown, clearanceHeight: 20, stockToLeave: 0, tolerance: 0.01,
      side: 'outside', rampAngle: 3, entryGap: 1,
    },
  });
  // a billet standing 20mm round the part, cut 5mm a pass with a ⌀6 cutter
  const slot = run(20, 5);
  const warned = noteOf(slot, /full-width slot/, 'warn');
  assert.ok(warned, `the heaviest cut a cutter makes is flagged: ${notes(slot)}`);
  assert.ok(/100% of this contour/.test(warned.text), warned.text);
  assert.ok(/slotting takes a quarter of the diameter \(1\.5mm\)/.test(warned.text), warned.text);
  // the same billet at a stepdown a slot is good for says nothing
  assert.ok(!noteOf(run(20, 1.5), /full-width slot/), 'a stepdown of a quarter diameter is a slotting cut');
  // and a billet cut close to the part is not a slot at any stepdown
  assert.ok(!noteOf(run(2, 5), /full-width slot/), 'with the disc over the edge of the billet it is a side cut');
});

// --- adaptive ---

const ADAPTIVE = {
  stepover: 0.5, engagement: 0.2, clearanceHeight: 50, stockToLeave: 0, tolerance: 0.01,
  direction: 'climb', entryGap: 1, rampAngle: 3,
};

/** Straight-down feeds at the plunge rate: how many, and the longest. */
function plunges(cl, where = () => true) {
  let prev = null;
  let count = 0;
  let longest = 0;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (prev && op === OP.LINE && feed === FEED.PLUNGE
      && Math.abs(x - prev[0]) < 1e-9 && Math.abs(y - prev[1]) < 1e-9 && prev[2] - z > 0 && where(x, y)) {
      count++;
      longest = Math.max(longest, prev[2] - z);
    }
    prev = [x, y, z];
  });
  return { count, longest };
}

test('adaptive goes round or along what it enters, and says where there is no room to', () => {
  // A ⌀6 cutter taking a boss and its base at a stepdown of fifteen. The last scrap in a
  // corner can be entered from nowhere but above, and is no longer than the cutter is
  // wide: it was pecked ten millimetres straight down into solid for that.
  const part = makeStepped();
  const PLAIN = {
    number: 1, diameter: 6, fluteLength: 24, spindleRpm: 10000, feedCut: 800, feedPlunge: 300,
  };
  const deep = generateToolpath({
    type: 'adaptive', name: 'rough', tool: PLAIN, mesh: part.mesh,
    stock: { kind: 'box', min: [-4, -4, 0], max: [44, 44, part.height + 2] },
    params: { ...ADAPTIVE, topZ: part.height + 2, bottomZ: 0, stepdown: 15, engagement: 0.1 },
  });
  // (a descent beside the billet, with the cutter's side just touching it, is
  // through air and goes down in one)
  const beside = (x, y) => Math.max(-4 - x, x - 44, -4 - y, y - 44) > 3 - 0.05;
  const { longest } = plunges(deep, (x, y) => !beside(x, y));
  assert.ok(longest <= 1 + 1e-3, `nothing but the entry gap goes straight down: ${longest.toFixed(2)}mm`);
  assert.ok(!noteOf(deep, /straight down into solid/), notes(deep));

  // A hole a millimetre wider than the cutter is room enough too. One six tenths wider
  // is not: a cutter with no teeth in the middle leaves a post standing in there.
  const hole = (wide) => {
    const { mesh, floorZ } = makePocketBlock({ size: 30, pocketSize: 6 + wide, height: 20, depth: 15 });
    return generateToolpath({
      type: 'adaptive', name: 'rough', tool: PLAIN, mesh, stock: { kind: 'box', min: [0, 0, 0], max: [30, 30, 20] },
      params: { ...ADAPTIVE, topZ: 20, bottomZ: floorZ, stepdown: 15 },
    });
  };
  assert.ok(!noteOf(hole(1), /straight down into solid/), notes(hole(1)));
  const said = noteOf(hole(0.6), /1 entry goes next to straight down into solid, up to 15.0mm — less than 1.2mm to go along or round/, 'warn');
  assert.ok(said, `the cutter is told what it is asked to do: ${notes(hole(0.6))}`);
  assert.ok(/cuts at its centre/.test(said.text) && /pre-drill/.test(said.text), 'and what to do if it cannot');
});

test('adaptive says how much stock the cutter could not get at', () => {
  // four inside corners a ⌀6 cutter rounds in a 16mm pocket 14mm deep: 7.7mm² of
  // a 30mm block, standing at the full depth of the pocket
  const { mesh, floorZ } = makePocketBlock({ size: 30, pocketSize: 16, height: 20, depth: 14 });
  const stock = { kind: 'box', min: [0, 0, 0], max: [30, 30, 20] };
  const run = (extra = {}) => generateToolpath({
    type: 'adaptive', name: 'rough', tool: FLAT, mesh, stock,
    params: { ...ADAPTIVE, topZ: 20, bottomZ: floorZ, stepdown: 14, rampAngle: 2, ...extra },
  });
  const left = noteOf(run(), /of the stock's footprint is left standing/, 'warn');
  assert.ok(left, 'the corners are said to be left');
  assert.ok(/^0\.9% of the stock's footprint is left standing, up to 14\.0mm above the part/.test(left.text), left.text);
  assert.ok(/smaller cutter, or a rest pass/.test(left.text), left.text);
  // a job that picked where to cut leaves the rest on purpose, and is not told off for it
  const picked = run({});
  assert.ok(picked.count > 0);
  const regions = { include: [[8, 8, 22, 8, 22, 22, 8, 22]], avoid: [], cleared: [], edgePaths: [] };
  const inside = generateToolpath({
    type: 'adaptive', name: 'rough', tool: FLAT, mesh, stock, regions,
    params: { ...ADAPTIVE, topZ: 20, bottomZ: floorZ, stepdown: 14, rampAngle: 2 },
  });
  assert.ok(!noteOf(inside, /of the stock's footprint is left standing/),
    `a picked region is not a billet left standing: ${notes(inside)}`);
});

test('an outside rough with no corners to leave has nothing to say about stock left', () => {
  const run = () => generateToolpath({
    type: 'adaptive', name: 'rough', tool: FLAT, mesh: makeBox(20, 20, 10),
    stock: { kind: 'box', min: [-10, -10, 0], max: [30, 30, 12] },
    params: { ...ADAPTIVE, topZ: 12, bottomZ: 0, stepdown: 4 },
  });
  const cl = run();
  assert.ok(feedLength(cl) > 100, notes(cl));
  assert.ok(!noteOf(cl, /left standing/), `a clean job stays quiet: ${notes(cl)}`);
});

test('an adaptive descent through ground its own level cleared is at rapid but for the last hair', () => {
  // The levels after the first open from the space the last one emptied, so the
  // way down is through air; at the plunge rate that was a whole stepdown of
  // nothing at 300mm/min, on every one of them. Eight millimetres of it on this
  // pocket at a stepdown of seven.
  const { mesh, floorZ } = makePocketBlock({ size: 80, pocketSize: 50, height: 20, depth: 14 });
  const cl = generateToolpath({
    type: 'adaptive', name: 'rough', tool: FLAT, mesh,
    stock: { kind: 'box', min: [0, 0, 0], max: [80, 80, 20] },
    params: { ...ADAPTIVE, topZ: 20, bottomZ: floorZ, stepdown: 7, rampAngle: 2, clearanceHeight: 30 },
  });
  assert.ok(noteOf(cl, /straight down into space the pass had already cleared/), notes(cl));
  const { count, longest } = plunges(cl);
  assert.ok(count > 0, 'there are descents to check');
  assert.ok(longest <= 1 + 1e-3, `no descent feeds more than the last hair: ${longest.toFixed(2)}mm`);
});

// --- post: a cycle is one cycle ---

/** A program of holes: [x, z, retractZ, peck?] each, drilled with one tool. */
function holeProgram(specs) {
  const cl = new CLBuilder();
  cl.toolChange(4);
  cl.spindle(2000);
  cl.event('feeds', { cut: 500, plunge: 150 });
  for (const [x, z, retractZ, peck = 0] of specs) cl.drill(x, 0, z, { retractZ, peck, dwell: 0 });
  return [{ name: 'holes', cl: cl.finish() }];
}

test('holes found a few thousandths apart in depth are one canned cycle, not one each', () => {
  // the scan that finds a hole's top halves a step seven times and is good to
  // about a hundredth: nine holes in one face came out at -4.002, -4, -4.001…
  const { text } = buildGcode('linuxcnc', holeProgram([
    [0, -4.002, 2], [10, -4, 2], [20, -4.001, 2], [30, -4.004, 2],
  ]));
  assert.eq((text.match(/G98 G8\d/g) || []).length, 1, `one cycle line, got:\n${text}`);
  assert.eq((text.match(/^G80$/gm) || []).length, 1, 'cancelled once');
  assert.ok(/G98 G81 X0 Y0 Z-4\.002 R2/.test(text), 'stated at the first hole\'s depth');
  for (const x of [10, 20, 30]) assert.ok(new RegExp(`^X${x} Y0$`, 'm').test(text), `X${x} is short form`);
});

test('a hole that is really deeper opens a cycle of its own, and depth cannot creep', () => {
  const cyclesIn = (specs) => (buildGcode('linuxcnc', holeProgram(specs)).text.match(/G98 G8\d/g) || []).length;
  assert.eq(cyclesIn([[0, -4, 2], [10, -4.02, 2]]), 2, 'two hundredths is a different hole');
  assert.eq(cyclesIn([[0, -4, 2], [10, -11, 2]]), 2, 'and seven millimetres certainly is');
  // each four thousandths from the one before, but the third is eight from the
  // first, and the depth the cycle is written to is the first's
  assert.eq(cyclesIn([[0, -4, 2], [10, -4.004, 2], [20, -4.008, 2]]), 2,
    'agreement is with the depth the cycle states, not with the last hole');
  assert.eq(cyclesIn([[0, -4, 2], [10, -4, 2.5]]), 2, 'a different retract plane is still a different cycle');
  assert.eq(cyclesIn([[0, -4, 2, 0], [10, -4.001, 2, 3]]), 2, 'and so is a peck');
});

// --- turning ---

const THREADER = {
  number: 3, type: 'threading', name: '60° threading', diameter: 12, bladeWidth: 2,
  tipAngle: 60, noseRadius: 0, maxDepth: 6, spindleRpm: 400, feedCut: 60, feedPlunge: 60,
};
const ROUGHER = {
  number: 1, type: 'turning', name: 'CCMT 0.4', diameter: 6, noseRadius: 0.4,
  fluteLength: 12, flutes: 1, spindleRpm: 1200, feedCut: 120, feedPlunge: 80,
};
const BAR = {
  kind: 'cylinder', min: [-20, -20, 0], max: [20, 20, 65],
  cylinder: { diameter: 40, height: 65, center: [0, 0] },
};
const TURN = {
  topZ: 60, bottomZ: 0, clearanceX: 0, clearanceHeight: 50, entryGap: 1,
  tolerance: 0.05, stockToLeave: 0, stepdown: 2, peck: 0, faceToRadius: 0, partOffRadius: 0,
};

/** Where each synchronised pass of a thread starts, in Z: the move before its cut. */
function threadStarts(cl) {
  return cl.events.filter((e) => e.type === 'thread' && e.pitch > 0)
    .map((e) => cl.moves[(e.index - 1) * MOVE_STRIDE + 3]);
}

test('a thread asked for from the end of a knob starts its passes at the screw, not the neck', () => {
  // ⌀8 neck at the free end, 10mm of it, then a ⌀16 screw, then a ⌀30 head.
  // The thread is asked for from the end face: ten millimetres of air at the
  // depth of the thread, which every pass used to cross at the speed of the cut.
  const knob = makeRevolved([[0, 60], [4, 60], [4, 50], [8, 50], [8, 20], [15, 20], [15, 0], [0, 0]], 64);
  const run = (mesh, params = {}) => generateToolpath({
    type: 'turnThread', name: 'thread', tool: THREADER, mesh, stock: BAR,
    params: {
      ...TURN, topZ: 60, bottomZ: 25, threadPitch: 1.5, threadPasses: 4, threadStartRadius: 8,
      threadFirstDepth: 0, threadSpringPasses: 0, ...params,
    },
  });
  const trimmed = run(knob);
  const starts = threadStarts(trimmed);
  assert.eq(starts.length, 4, `four passes: ${notes(trimmed)}`);
  for (const z of starts) {
    // a run-in's length (two pitches) ahead of the first metal, at Z50
    assert.ok(z >= 50 + 3 - 1e-6, `a pass starting at Z${z.toFixed(2)} is inside its own run-in`);
    assert.ok(z <= 58, `a pass starting at Z${z.toFixed(2)} still crosses the neck`);
  }
  // (the range is read from where the run-in begins: two pitches over the end face)
  const said = noteOf(trimmed, /nothing stands at ⌀[\d.]+ between Z63 and Z50, so the passes start at Z5\d/, 'info');
  assert.ok(said, `and the move is said: ${notes(trimmed)}`);
  assert.ok(!(trimmed.notes ?? []).some((n) => n.level === 'warn'), 'with nothing to warn about');

  // a screw that runs to the end face has no air to skip, and is untouched
  const full = makeRevolved([[0, 60], [8, 60], [8, 20], [15, 20], [15, 0], [0, 0]], 64);
  const whole = run(full);
  assert.ok(threadStarts(whole).every((z) => Math.abs(z - 63) < 0.2),
    `a pass starts two pitches over the end: ${threadStarts(whole).join()}`);
  assert.ok(!noteOf(whole, /so the passes start at/), 'and there is nothing to say');
});

test('two roughing levels a few thousandths apart are one level', () => {
  // a plateau at ⌀25.300 and a smallest diameter of ⌀25.296: the same cylinder
  // measured twice, and the second was a pass 0.002mm deep along the whole bar
  const body = makeRevolved([
    [0, 60], [12.648, 60], [12.648, 40], [12.65, 40], [12.65, 20], [15, 20], [15, 0], [0, 0],
  ], 64);
  const profile = turningProfile(body, { samples: 600 });
  const finishR = 12.648 + 0.3;
  const levels = roughLevels(profile, {
    barRadius: 20, finishR, step: 2, allowance: 0.3, zLo: 0, zHi: 60,
  });
  for (let i = 1; i < levels.length; i++) {
    assert.ok(levels[i - 1] - levels[i] > 0.02 - 1e-9,
      `levels ${levels[i - 1].toFixed(3)} and ${levels[i].toFixed(3)} are one level`);
  }
  assert.close(levels[levels.length - 1], finishR, 1e-9, 'and the last is still the size asked for');
  assert.ok(levels.every((r) => r >= finishR - 1e-9), 'none goes below it');
  // levels a real step apart are all kept: nothing closes up that was not a sliver
  const stepped = roughLevels(profile, {
    barRadius: 20, finishR: 8.3, step: 2, allowance: 0.3, zLo: 0, zHi: 60,
  });
  assert.ok(stepped.length >= 6, `a real descent keeps its levels: ${stepped.map((r) => r.toFixed(2)).join()}`);
});

// --- v-carve ---

const VBIT = {
  number: 1, type: 'vbit', name: '90 V', diameter: 6, tipDiameter: 0, tipAngle: 90,
  includedAngle: 90, fluteLength: 6, spindleRpm: 12000, feedCut: 800, feedPlunge: 300,
};

test('a flat-bottomed carve says what its floor costs, and a V-bottomed one has no floor to say it of', () => {
  const star = [];
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2 - Math.PI / 2;
    const r = i % 2 === 0 ? 22 : 9;
    star.push(r * Math.cos(a), r * Math.sin(a));
  }
  const run = (bottom, shape = star) => generateToolpath({
    type: 'vcarve', name: 'carve', tool: VBIT, drawing: [{ points: shape, closed: true }], mesh: null,
    stock: { kind: 'box', min: [-30, -30, -5], max: [30, 30, 0] },
    params: {
      topZ: 0, bottomZ: -3, clearanceHeight: 5, entryGap: 1, tolerance: 0.01,
      vcarveDepth: 1, vcarveBottom: bottom, stepdown: 0.25,
    },
  });
  const flat = run('flat');
  const said = noteOf(flat, /the flat floor is \d+ passes and [\d.]+m of cutting/, 'info');
  assert.ok(said, `the price of the floor is stated: ${notes(flat)}`);
  assert.ok(/\d+x the groove itself/.test(said.text), said.text);
  assert.ok(/Bottom: V stops at the deepest level and skips it/.test(said.text), 'and how to avoid it');
  assert.ok(!noteOf(run('v'), /flat floor/), 'a V bottom has no floor');
  // a small shape's floor is cheap and not worth a sentence
  const tiny = [];
  for (let i = 0; i < 8; i++) tiny.push(4 * Math.cos((i / 8) * Math.PI * 2), 4 * Math.sin((i / 8) * Math.PI * 2));
  assert.ok(!noteOf(run('flat', tiny), /flat floor/), 'a ⌀8 carve is not told about its floor');
});

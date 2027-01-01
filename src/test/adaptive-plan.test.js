// How an adaptive pass divides its work: the order of its levels, the width of
// its bites, the front it peels by, and the feed it runs at.
//
// The bite itself, and whether the cutter is ever where it should not be, are
// measured off the program in adaptive.test.js and engagement.test.js. What is
// here is the arithmetic those rest on, and the few things about a whole program
// that only show when its levels are looked at together.

import { test, assert } from './runner.js';
import { biteAt, planSlabs } from '../engine/strategies/adaptive-plan.js';
import { Wave } from '../engine/strategies/adaptive-wave.js';
import { generateToolpath } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import { simulateRemoval } from '../engine/simulate.js';
import { verifyRun } from '../engine/verify.js';
import { chipThinningFactor } from '../doc/materials.js';
import {
  makeBox, makeIslandPocket, makePocketBlock, makeStepped, makeMilled, circleLoop, rectLoop,
} from './fixtures.js';

const TOOL = {
  number: 1, type: 'flat', diameter: 6, fluteLength: 24, flutes: 3, spindleRpm: 9000, feedCut: 800, feedPlunge: 300,
};
const square = (x0, y0, x1, y1) => [x0, y0, x1, y0, x1, y1, x0, y1];

/** Millimetres of level feed at each height, deepest last. */
function byLevel(cl, only = null) {
  const out = new Map();
  let prev = null;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (prev && op === OP.LINE && Math.abs(z - prev[2]) < 1e-3 && (only === null || feed === only)) {
      const key = Math.round(z * 100) / 100;
      out.set(key, (out.get(key) ?? 0) + Math.hypot(x - prev[0], y - prev[1]));
    }
    prev = [x, y, z];
  });
  return out;
}

test('a shallow cut takes a wider bite, for the same area of chip', () => {
  const bites = { bite: 0.9, stepdown: 12, widest: 2.7 };
  assert.eq(biteAt(12, bites), 0.9, 'at the stepdown it is what was asked for');
  assert.ok(Math.abs(biteAt(6, bites) - 1.8) < 1e-9, 'at half of it, twice as wide');
  assert.eq(biteAt(0.7, bites), 2.7, 'and it stops at the widest');
  assert.eq(biteAt(14, bites), 0.9, 'never narrower than asked');
  assert.eq(biteAt(0.7, { ...bites, widest: 0.9 }), 0.9, 'nor wider, where that was not asked for');
});

test('levels are grouped into slabs no deeper than the stepdown, each cut from its floor up', () => {
  const levels = [-0.7, -7.7, -10.7, -11.5, -16.7, -23];
  const slabs = planSlabs({
    levels, topZ: 0, areaAt: (z) => 9000 + 380 * z,
    bites: { bite: 0.9, stepdown: 12, widest: 2.7 },
  });
  let top = 0;
  for (const slab of slabs) {
    assert.eq(slab.top, top, 'a slab begins where the last one ended');
    assert.ok(slab.top - slab.levels[0] <= 12 + 1e-9, `no deeper than the stepdown: ${slab.top} to ${slab.levels[0]}`);
    for (let i = 1; i < slab.levels.length; i++) assert.ok(slab.levels[i] > slab.levels[i - 1], 'from its floor up');
    [top] = slab.levels;
  }
  assert.eq(slabs.flatMap((s) => s.levels).length, levels.length, 'every level is in one of them');
  assert.eq(top, -23);
  assert.eq(slabs.length, 2, 'and as few of them as will do');
});

test('a slab ends at a wide shelf rather than just over it', () => {
  // Ground of 5000mm² down to a shelf at −10 and next to nothing below it. A
  // floor put at −9 leaves a skin a millimetre thick over all of it.
  const slabs = planSlabs({
    levels: [-9, -10, -18], topZ: 0, areaAt: (z) => (z >= -10 ? 5000 : 200),
    bites: { bite: 0.9, stepdown: 12, widest: 2.7 },
  });
  assert.eq(slabs[0].levels[0], -10);
});

test('a level is not cut twice: the shelf over a deep floor takes only its own ground', () => {
  const part = makeStepped();
  const stock = { kind: 'box', min: [-8, -8, 0], max: [48, 48, part.height + 1] };
  const cl = generateToolpath({
    type: 'adaptive', name: 'a', tool: TOOL, mesh: part.mesh, stock,
    params: defaultParamsFor('adaptive', { stock, tool: TOOL, modelBounds: { min: [0, 0, 0], max: [40, 40, part.height] } }),
  });
  const at = byLevel(cl, FEED.CUT);
  const top = Math.max(...at.keys());
  // The top of the boss stands a millimetre under the billet, 20mm square. From
  // the top down, that level was a pass over the whole 56mm of billet.
  assert.ok(top > part.height, 'the top of the boss has a level of its own');
  const over = (20 + 6) ** 2 / (0.45 * TOOL.diameter);
  assert.ok(at.get(top) < 1.6 * over, `${at.get(top).toFixed(0)}mm on the top level, for ${over.toFixed(0)}mm of ground`);
});

test('no rapid of an adaptive pass goes through stock, the ones over its own floor included', () => {
  const part = makeStepped();
  const stock = { kind: 'box', min: [-8, -8, 0], max: [48, 48, part.height + 1] };
  const cl = generateToolpath({
    type: 'adaptive', name: 'a', tool: TOOL, mesh: part.mesh, stock,
    params: defaultParamsFor('adaptive', { stock, tool: TOOL, modelBounds: { min: [0, 0, 0], max: [40, 40, part.height] } }),
  });
  let low = 0;
  let prev = null;
  eachMove(cl, (op, x, y, z) => {
    if (op === OP.RAPID && prev && z < stock.max[2] - 2 && Math.hypot(x - prev[0], y - prev[1]) > 5) low++;
    prev = [x, y, z];
  });
  assert.ok(low > 0, 'there are crossings down in the cut to check');
  const { rapidCut } = simulateRemoval({ stock, ops: [{ cl, tool: TOOL }], maxCells: 120_000, record: 8 });
  assert.eq(rapidCut.count, 0, `${rapidCut.count} of them took metal, ${rapidCut.depth.toFixed(2)}mm deep`);
});

test('the front goes round a wall and not through it', () => {
  // Two rooms with a wall between them and a door at one end.
  const outer = [square(0, 0, 40, 40)];
  const wall = square(18, 0, 22, 30);
  const allowed = [[0, 0, 18, 0, 18, 30, 22, 30, 22, 0, 40, 0, 40, 40, 0, 40]];
  const wave = new Wave({ outer, allowed, open: [square(-1, -1, 1, 41)], tolerance: 0.01 });
  // `outer` is open all round, so close every side but the left one
  wave.only([square(1, 0.001, 39.999, 39.999)]);
  const ends = [];
  for (let k = 0; k < 200; k++) {
    const front = wave.advance(1);
    if (front.length === 0) break;
    for (const path of front) {
      for (let i = 0; i < path.length; i += 2) {
        const [x, y] = [path[i], path[i + 1]];
        assert.ok(!(x > wall[0] + 0.05 && x < wall[2] - 0.05 && y < 29.95), `a front inside the wall at ${x}, ${y}`);
      }
    }
    ends.push(front.length);
  }
  assert.ok(ends.length > 5, 'it goes on for a while');
  assert.ok(ends.length < 200, 'and ends');
});

test('the front does not go down a way narrower than its neck', () => {
  const outer = [square(0, 0, 40, 20)];
  // two rooms joined by a corridor half a millimetre wide
  const allowed = [[0, 0, 15, 0, 15, 9.75, 25, 9.75, 25, 0, 40, 0, 40, 20, 25, 20, 25, 10.25, 15, 10.25, 15, 20, 0, 20]];
  const reaches = (neck) => {
    const wave = new Wave({ outer, allowed, neck, tolerance: 0.01 });
    let seen = false;
    for (let k = 0; k < 40; k++) {
      const front = wave.advance(0.5);
      if (front.length === 0) break;
      seen ||= front.some((p) => p.some((v, i) => i % 2 === 0 && v > 16 && v < 24));
    }
    return seen;
  };
  assert.ok(reaches(0), 'it would');
  assert.ok(!reaches(1), 'and does not');
});

test('a thin chip is fed for, where the bite is narrow and nowhere else', () => {
  const stock = { min: [-20, -20, 0], max: [40, 40, 10] };
  const params = {
    topZ: 10, bottomZ: 0, stepdown: 10, engagement: 0.15, clearanceHeight: 20, stockToLeave: 0,
    rampAngle: 3, tolerance: 0.01, direction: 'climb',
  };
  const run = (extra) => generateToolpath({
    type: 'adaptive', name: 'a', tool: TOOL, mesh: makeBox(20, 20, 10), stock, params: { ...params, ...extra },
  });
  const feeds = (cl) => cl.events.filter((e) => e.type === 'feeds').map((e) => e.cut);
  assert.eq(Math.max(...feeds(run({}))), 800, 'a program that does not ask never runs over the feed of the table');
  const fed = run({ chipThinning: true });
  const fast = Math.round(800 * chipThinningFactor(0.15));
  assert.eq(Math.max(...feeds(fed)), fast, 'the feed that keeps the chip as thick as the table says');
  assert.ok(fast > 1100 && fast < 1150);
  // never on a move that is not ordinary cutting
  let at = 0;
  let cut = 800;
  const events = fed.events.filter((e) => e.type === 'feeds');
  eachMove(fed, (op, x, y, z, i, j, k, feed, n) => {
    while (at < events.length && events[at].index <= n) cut = events[at++].cut;
    if (op === OP.LINE && feed !== FEED.CUT) assert.ok(cut <= 800, `move ${n} is an entry or a link, and runs at ${cut}`);
  });
  assert.eq(Math.max(...feeds(run({ chipThinning: true, feedCut: 600 }))), 600, 'a feed stated for the operation is not raised');
  const same = (a, b) => a.count === b.count && a.moves.every((v, i) => v === b.moves[i]);
  assert.ok(same(run({}), fed), 'and nothing but the feed changes');
});

test('a deep slab holds no slot: what a ring runs into is taken in layers, and slowed for', () => {
  // The ground round a boss, in a pocket: rings that end at walls, 11mm deep. Read off the
  // finished program: the longest run of ordinary cutting wider than 0.8 of the
  // cutter and deeper than half of it, and the load — area times feed — against
  // what the operation set.
  const { mesh } = makeIslandPocket({ height: 15, depth: 11 });
  const stock = { kind: 'box', min: [-8, -8, 0], max: [78, 68, 15] };
  const cl = generateToolpath({
    type: 'adaptive', name: 'a', tool: TOOL, mesh, stock,
    params: defaultParamsFor('adaptive', { stock, tool: TOOL, modelBounds: { min: [0, 0, 0], max: [70, 60, 15] } }),
  });
  const { moveLoad } = simulateRemoval({
    stock, ops: [{ cl, tool: TOOL }], maxCells: 400_000, record: 8, moveLoad: true,
  });
  const events = cl.events.filter((e) => e.type === 'feeds');
  assert.ok(events.some((e) => e.cut < 800), 'something is slowed for');
  const { width, depth, kind } = moveLoad[0];
  let run = 0;
  let worst = 0;
  for (let n = 1; n < cl.count; n++) {
    const d = cl.moves;
    const length = Math.hypot(d[n * 8 + 1] - d[n * 8 - 7], d[n * 8 + 2] - d[n * 8 - 6]);
    const deep = kind[n] === 0 && d[n * 8 + 7] === FEED.CUT && width[n] > 4.8 && depth[n] > 3;
    run = deep ? run + length : 0;
    worst = Math.max(worst, run);
  }
  assert.ok(worst <= 0.5, `${worst.toFixed(2)}mm of slot`);
});

test('a gap hardly wider than the cutter is taken in thin slices', () => {
  // 0.7mm of room for the centre, in an arm of a place with plenty: a slot fourteen deep.
  const { mesh, floorZ } = makePocketBlock({ size: 40, pocketSize: 30, height: 20, depth: 14 });
  const stock = { kind: 'box', min: [0, 0, 0], max: [40, 40, 20] };
  const include = [[5, 5, 35, 5, 35, 11.7, 20, 11.7, 20, 35, 5, 35]];
  const cl = generateToolpath({
    type: 'adaptive', name: 'a', tool: TOOL, mesh, stock,
    regions: { include, avoid: [], cleared: [], edgePaths: [] },
    params: {
      topZ: 20, bottomZ: floorZ, stepdown: 14, engagement: 0.15, widestBite: 0.45, stepUp: 0.25, clearanceHeight: 30,
      stockToLeave: 0, rampAngle: 2, tolerance: 0.01, direction: 'climb',
    },
  });
  const levels = [...byLevel(cl).keys()].filter((z) => z < 20).sort((a, b) => b - a);
  assert.ok(levels.includes(floorZ), `it gets to the floor: ${levels.join(' ')}`);
  assert.ok(levels.length >= 6, `in more than one go: ${levels.join(' ')}`);
});

test('a shelf just under Top Z is cut where the billet stands over Top Z', () => {
  // The first slab goes down to Z13.5, and the shelf at Z14 comes after it. Over the shelf
  // stood 6mm, the 4 above Top Z with it, and that was too much for a stepdown of 2.5: it
  // was taken for metal a level above had not got to, and left to the top of the billet.
  const mesh = makeMilled([rectLoop(0, 0, 60, 40)], 20, [
    { loops: [rectLoop(20, -1, 61, 41)], floor: 14 }, { loops: [rectLoop(40, -1, 61, 41)], floor: 11 },
  ]);
  const stock = { kind: 'box', min: [0, 0, 0], max: [60, 40, 20] };
  for (const topZ of [20, 16]) {
    const cl = generateToolpath({
      type: 'adaptive', name: 'a', tool: TOOL, mesh, stock,
      params: {
        topZ, bottomZ: 11, stepdown: 2.5, engagement: 0.15, widestBite: 0.45, stepUp: 0, clearanceHeight: 30,
        stockToLeave: 0, rampAngle: 2, tolerance: 0.01, direction: 'climb', entryGap: 1,
      },
    });
    const sim = simulateRemoval({ stock, ops: [{ cl, tool: TOOL }], maxCells: 60_000, logEvents: false });
    const { excess } = verifyRun({ sim, mesh, stock, tolerance: 0.05 });
    const left = excess.reduce((most, mm) => Math.max(most, mm), 0);
    assert.ok(left < 0.1, `Top Z ${topZ}: ${left.toFixed(2)}mm is left. ${cl.notes.map((n) => n.text).join(' | ')}`);
    assert.eq(sim.rapidCut.count, 0);
  }
});

test('a pass with no room for its cutter says so, whatever keep-outs there are', () => {
  const { mesh } = makePocketBlock({ size: 40, pocketSize: 5, height: 20, depth: 8 });
  const stock = { kind: 'box', min: [0, 0, 0], max: [40, 40, 20] };
  const ask = (tool, regions) => generateToolpath({
    type: 'adaptive', name: 'a', tool, mesh, stock, regions,
    params: { topZ: 20, bottomZ: 12, stepdown: 4, engagement: 0.15, clearanceHeight: 30, stockToLeave: 0, tolerance: 0.01 },
  });
  const avoid = { include: [], avoid: [[30, 30, 38, 30, 38, 38, 30, 38]], cleared: [], edgePaths: [] };
  for (const regions of [null, avoid]) {
    const cl = ask(TOOL, regions);
    assert.eq(cl.count, 0);
    assert.ok(cl.notes.some((n) => n.level === 'warn' && /a ⌀6 cutter does not fit beside the part anywhere/.test(n.text)),
      cl.notes.map((n) => n.text).join(' | '));
    assert.ok(!cl.notes.some((n) => /keep-outs|peak bite/.test(n.text)), cl.notes.map((n) => n.text).join(' | '));
  }
  // where it does fit, and the keep-out is what stops it, that is what is said
  const over = { ...avoid, avoid: [[5, 5, 35, 5, 35, 35, 5, 35]] };
  const shut = ask({ ...TOOL, diameter: 3 }, over);
  assert.ok(shut.count === 0 && shut.notes.some((n) => /keep-outs on the Regions tab/.test(n.text)),
    shut.notes.map((n) => n.text).join(' | '));
});

/** A roughing pass over a part with these places cut into a block, and what it leaves. */
function roughed(cuts, { tool = TOOL, depth = 15, ...over } = {}) {
  const mesh = makeMilled([square(0, 0, 90, 60)], 20, cuts.map((loops) => ({ loops, floor: 20 - depth })));
  const stock = { kind: 'box', min: [0, 0, 0], max: [90, 60, 20] };
  const cl = generateToolpath({
    type: 'adaptive', name: 'a', tool, mesh, stock,
    params: {
      topZ: 20, bottomZ: 20 - depth, stepdown: depth, engagement: 0.15, widestBite: 0.45, clearanceHeight: 30,
      stockToLeave: 0, rampAngle: 2, tolerance: 0.01, direction: 'climb', entryGap: 1, ...over,
    },
  });
  const sim = simulateRemoval({ stock, ops: [{ cl, tool }], maxCells: 200_000, logEvents: false });
  const { excess, gouge } = verifyRun({ sim, mesh, stock, tolerance: 0.05 });
  let fed = 0;
  let straight = 0;            // the longest way straight down at feed
  let descents = 0;
  let prev = null;
  eachMove(cl, (op, x, y, z) => {
    if (prev && op === OP.LINE) {
      const across = Math.hypot(x - prev[0], y - prev[1]);
      fed += Math.hypot(across, z - prev[2]);
      if (across < 1e-6) straight = Math.max(straight, prev[2] - z);
    }
    if (prev && op === OP.RAPID && z > 20 && prev[2] <= 20) descents++;
    prev = [x, y, z];
  });
  return {
    cl, fed, straight, lifts: descents,
    left: excess.reduce((most, mm) => Math.max(most, mm), 0),
    gouge: gouge.reduce((most, mm) => Math.max(most, mm), 0),
    hit: sim.rapidCut.count + sim.bodyCut.count,
    said: cl.notes.map((n) => n.text).join(' | '),
  };
}

/** A loop the other way round: a hole in the one it is listed with. */
function turned(loop) {
  const out = [];
  for (let i = loop.length - 2; i >= 0; i -= 2) out.push(loop[i], loop[i + 1]);
  return out;
}

const TWELVE = { ...TOOL, number: 2, diameter: 12, fluteLength: 30 };

test('a place hardly wider than the cutter is cut by going down round its edge', () => {
  // Nothing of these was opened at all: a raster of half a millimetre has no cell in
  // there with room all round it. What stood was called too narrow for the cutter.
  for (const room of [0.4, 1, 1.6]) {
    const wide = 12 + room;
    const groove = [circleLoop(30, 30, 24), turned(circleLoop(30, 30, 24 - wide))];
    const got = roughed([groove, [circleLoop(72, 18, wide / 2)], [rectLoop(62, 34, 62 + wide, 56, wide / 2 - 0.05)]], { tool: TWELVE });
    assert.ok(got.left < 0.1, `${room}mm of room: ${got.left.toFixed(2)}mm is left. ${got.said}`);
    assert.ok(got.gouge < 0.05 && got.hit === 0, `${room}mm of room: gouge ${got.gouge}, ${got.hit} hits`);
    assert.ok(got.straight < 1 + 1e-6, `nothing but the entry gap goes straight down: ${got.straight}`);
    assert.ok(/3 walled-off regions opened/.test(got.said), got.said);
  }
});

test('a turn round a narrow place cuts no deeper than half the cutter is wide', () => {
  // long enough for two degrees to come to more than that in one lap
  const got = roughed([[rectLoop(5, 20, 85, 33, 6.4)]], { tool: TWELVE, rampAngle: 5 });
  assert.ok(got.left < 0.1, `${got.left}`);
  const at = [];               // the height each time the tool comes past the left end
  let prev = null;
  eachMove(got.cl, (op, x, y, z) => {
    if (op === OP.LINE && prev && prev[0] > 45 !== x > 45 && y < prev[1] + 1) at.push((z + prev[2]) / 2);
    prev = [x, y, z];
  });
  const sameWay = at.filter((_, i) => i % 2 === 0);
  for (let i = 1; i < sameWay.length; i++) {
    assert.ok(sameWay[i - 1] - sameWay[i] <= 6 + 1e-6, `a turn from ${sameWay[i - 1]} to ${sameWay[i]}`);
  }
  assert.ok(sameWay.length >= 3, `${sameWay.length} turns`);
});

test('a ring is peeled in whole turns from its outer edge to the island', () => {
  // Opened by a small circle in the middle it was cut in arcs from wall to wall: twice
  // the way, thirteen entries, and bites of half the cutter where 0.15 of it was asked for.
  const ring = [circleLoop(45, 30, 28), turned(circleLoop(45, 30, 8))];
  const got = roughed([ring], { tool: TWELVE });
  assert.ok(got.left < 0.1 && got.gouge < 0.05 && got.hit === 0, `left ${got.left}, gouge ${got.gouge}, ${got.hit} hits`);
  assert.ok(got.lifts <= 2, `${got.lifts} lifts out of it`);
  assert.ok(got.fed < 1200, `${got.fed.toFixed(0)}mm of feed`);
  assert.ok(/peak bite 0\.1[0-7]xD/.test(got.said), got.said);
});

test('a wide ring is opened along its edge only while the slot can get rid of its chips', () => {
  const ring = [circleLoop(45, 30, 28), turned(circleLoop(45, 30, 8))];
  const entry = (depth) => {
    const { cl, left } = roughed([ring], { depth });
    assert.ok(left < 0.1, `${depth}mm deep: ${left.toFixed(2)}mm left`);
    let first = null;
    eachMove(cl, (op, x, y) => { if (op === OP.LINE) first ??= Math.hypot(x - 45, y - 30); });
    return first;
  };
  assert.close(entry(8), 25, 0.05, 'along the outer wall');
  assert.ok(entry(15) < 22, 'in the middle of the ring');
});

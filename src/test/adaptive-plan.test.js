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
import { chipThinningFactor } from '../doc/materials.js';
import {
  makeBox, makeIslandPocket, makePocketBlock, makeStepped,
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
  // 0.7mm of room for the centre, all round an island: a slot fourteen deep.
  const { mesh, floorZ } = makePocketBlock({ size: 40, pocketSize: 30, height: 20, depth: 14 });
  const stock = { kind: 'box', min: [0, 0, 0], max: [40, 40, 20] };
  const include = [square(5, 5, 35, 11.7)];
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

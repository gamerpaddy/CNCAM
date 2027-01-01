// What a contour does with a wall a roughing pass has already been round, and
// the order the passes of an operation are visited in.
//
// The two claims about the wall are a pair: with the rough ahead of it the
// contour is a fraction of the length, and with anything that makes the rough
// doubtful — or no rough at all — not one move of it is different.

import { test, assert } from './runner.js';
import { FEED, OP, eachMove } from '../engine/cl.js';
import { generateToolpath } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { orderByProximity } from '../engine/linking.js';
import { computeBounds } from '../geom/mesh.js';
import { makeBox, makeStepped } from './fixtures.js';

const tool = (over = {}) => ({
  number: 1, type: 'flat', name: '6mm flat', diameter: 6, flutes: 3,
  fluteLength: 24, spindleRpm: 9000, feedCut: 800, feedPlunge: 300, ...over,
});

function job(mesh, margin = 2) {
  const { min, max } = computeBounds(mesh.positions);
  const stock = {
    min: [min[0] - margin, min[1] - margin, min[2]], max: [max[0] + margin, max[1] + margin, max[2] + 1],
  };
  return { mesh, stock, modelBounds: { min, max } };
}

const paramsOf = (type, { stock, modelBounds }, cutter = tool()) => (
  defaultParamsFor(type, { stock, modelBounds, tool: cutter }));

const roughOf = (j, over = {}) => ({
  type: 'adaptive', tool: tool(), params: { ...paramsOf('adaptive', j), ...over },
});

const contour = (j, earlier, over = {}, more = {}) => generateToolpath({
  type: 'contour2d', name: 'c', tool: tool(), mesh: j.mesh, stock: j.stock, earlier,
  params: { ...paramsOf('contour2d', j), ...over }, ...more,
});

const same = (a, b) => a.count === b.count
  && a.moves.every((v, i) => Object.is(v, b.moves[i]) || v === b.moves[i]);

function lapDepths(cl) {
  const zs = new Map();
  let prev = null;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (prev && op === OP.LINE && feed === FEED.CUT && Math.abs(prev[2] - z) < 1e-6) {
      const key = Math.round(z * 1000) / 1000;
      zs.set(key, (zs.get(key) ?? 0) + Math.hypot(x - prev[0], y - prev[1]));
    }
    prev = [x, y, z];
  });
  return [...zs].filter(([, length]) => length > 20).map(([z]) => z).sort((a, b) => b - a);
}

test('a contour takes a roughed wall in deep laps, and none that is not roughed', () => {
  const j = job(makeBox(60, 40, 24));
  const bare = contour(j);
  const after = contour(j, [roughOf(j)]);
  assert.ok(lapDepths(bare).length >= 8, `laps without a rough: ${lapDepths(bare)}`);
  assert.ok(lapDepths(after).length <= 3, `laps after a rough: ${lapDepths(after)}`);
  const bottom = lapDepths(bare).at(-1);
  assert.eq(lapDepths(after).at(-1), bottom, 'and both finish at the bottom');
  // an operation saved before there was such a setting is cut as it was
  assert.ok(same(contour(j, [roughOf(j)], { deepLaps: undefined }), contour(j, undefined, { deepLaps: undefined })));
});

test('a rough that may not have reached the wall changes nothing', () => {
  const j = job(makeBox(60, 40, 24));
  const bare = contour(j);
  const doubtful = {
    'it stopped short of the bottom': [roughOf(j, { bottomZ: 6 })],
    'it started below the top': [roughOf(j, { topZ: 10 })],
    'it left more than a finishing cut': [roughOf(j, { stockToLeave: 2 })],
    'it was held to a region': [{ ...roughOf(j), regions: { include: [[0, 0, 5, 0, 5, 5]], avoid: [] } }],
    'it is switched off': [{ ...roughOf(j), enabled: false }],
    'it is a facing pass': [{ ...roughOf(j), type: 'face' }],
  };
  for (const [why, earlier] of Object.entries(doubtful)) {
    assert.ok(same(bare, contour(j, earlier)), why);
  }
});

test('a contour says it is a slot only while the billet is still round it', () => {
  const j = job(makeBox(60, 40, 24), 12);
  const slot = (cl) => cl.notes.some((n) => /full-width slot/.test(n.text));
  // the stepdown is over the quarter diameter a slot is worth a word at
  assert.ok(slot(contour(j)), 'with nothing cleared');
  for (const deepLaps of [true, undefined]) {
    assert.ok(!slot(contour(j, [roughOf(j)], { deepLaps })), `after a rough, deepLaps ${deepLaps}`);
  }
  assert.ok(slot(contour(j, [roughOf(j, { bottomZ: 6 })])), 'after one that stopped short of the bottom');
});

test('the laps start where the wall does, not at the top of the part', () => {
  // a 60mm base 10 tall under a 20mm block: above the base there is only air
  const j = job(makeStepped({ base: 60, top: 20, baseHeight: 10, topHeight: 14 }).mesh);
  const top = Math.max(...lapDepths(contour(j, [roughOf(j)])));
  assert.ok(top < 10, `the first lap is at Z${top}, over a wall that starts at Z10`);
});

test('a corner the roughing cutter did not fit is not taken in one deep lap', () => {
  // two blocks 8mm apart: a ⌀6 goes between them and the ⌀12 before it did not
  const narrow = {
    positions: Float32Array.from([...shift(makeBox(20, 40, 24), -14), ...shift(makeBox(20, 40, 24), 14)]),
    indices: Uint32Array.from([...makeBox(20, 40, 24).indices,
      ...makeBox(20, 40, 24).indices.map((i) => i + makeBox(20, 40, 24).positions.length / 3)]),
  };
  const pair = job(narrow);
  const wide = { ...roughOf(pair), tool: tool({ diameter: 12 }) };
  assert.ok(lapDepths(contour(pair, [wide])).length >= 8, 'the gap is still full of metal');
  assert.ok(lapDepths(contour(pair, [roughOf(pair)])).length <= 4, 'and is not after a ⌀6');
});

test('a wall a clamp kept the roughing away from is not taken in one deep lap', () => {
  // 9mm between the clamp and the wall: the ⌀12 before it did not get through, this ⌀6 does
  const j = job(makeBox(60, 40, 24), 14);
  const wide = { ...roughOf(j), tool: tool({ diameter: 12 }) };
  const clampAt = (gap) => {
    const regions = { include: [], avoid: [[20, -gap - 8, 40, -gap - 8, 40, -gap, 20, -gap]] };
    return lapDepths(contour(j, [{ ...wide, regions }], {}, { regions })).length;
  };
  assert.ok(clampAt(9) >= 8, `${clampAt(9)} laps past metal that stands the full height`);
  assert.ok(clampAt(13) <= 4, `${clampAt(13)} laps, and there was room for it`);
  // the same for a rough that was only let go part of the way along
  const only = { include: [[-20, -20, 30, -20, 30, 60, -20, 60]], avoid: [] };
  assert.ok(lapDepths(contour(j, [{ ...wide, regions: only }])).length >= 8);
  const all = { include: [[-20, -20, 80, -20, 80, 60, -20, 60]], avoid: [] };
  assert.ok(lapDepths(contour(j, [{ ...wide, regions: all }])).length <= 4);
});

function shift(mesh, dx) {
  const p = Array.from(mesh.positions);
  for (let i = 0; i < p.length; i += 3) p[i] += dx;
  return p;
}

// --- the order of the passes -------------------------------------------------

const circle = (cx, cy, r, n = 24) => Array.from({ length: n * 2 }, (_, i) => (
  i % 2 === 0 ? cx + r * Math.cos((i / 2 / n) * 2 * Math.PI) : cy + r * Math.sin(((i - 1) / 2 / n) * 2 * Math.PI)));

/** Travel between passes, each entered at the vertex nearest the tool or at its own first point. */
function travel(order, from, { open = false, fixed = false } = {}) {
  let at = from;
  let total = 0;
  for (const p of order) {
    let k = 0;
    if (!open && !fixed) {
      for (let i = 0; i < p.length; i += 2) {
        if (Math.hypot(p[i] - at[0], p[i + 1] - at[1]) < Math.hypot(p[k] - at[0], p[k + 1] - at[1])) k = i;
      }
    }
    total += Math.hypot(p[k] - at[0], p[k + 1] - at[1]);
    at = open ? p.slice(-2) : [p[k], p[k + 1]];
  }
  return total;
}

/** The rule this replaced, written out again: whatever is nearest, every time. */
function nearestFirst(loops, from, open) {
  const left = [...loops];
  const out = [];
  let at = from;
  while (left.length) {
    const gap = (p) => Math.min(...Array.from({ length: p.length / 2 },
      (_, i) => (p[i * 2] - at[0]) ** 2 + (p[i * 2 + 1] - at[1]) ** 2));
    let best = 0;
    left.forEach((p, i) => { if (gap(p) < gap(left[best])) best = i; });
    const [p] = left.splice(best, 1);
    out.push(p);
    at = open ? p.slice(-2) : p.slice(0, 2);
  }
  return out;
}

test('the order of the passes is shorter than nearest first, and never longer', () => {
  let seed = 7;
  const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (const open of [false, true]) {
    let was = 0;
    let is = 0;
    for (let round = 0; round < 25; round++) {
      const n = 3 + Math.floor(random() * 40);
      const loops = Array.from({ length: n }, () => {
        const x = random() * 150;
        const y = random() * 100;
        return open ? [x, y, x + random() * 20 - 10, y + random() * 20 - 10] : circle(x, y, 1 + random() * 5);
      });
      const order = orderByProximity(loops, [0, 0], { open });
      assert.eq(new Set(order).size, n, 'every pass is still there, once');
      const before = nearestFirst(loops, [0, 0], open);
      for (const fixed of [false, true]) {
        const a = travel(before, [0, 0], { open, fixed });
        const b = travel(order, [0, 0], { open, fixed });
        assert.ok(b <= a + 1e-6, `${n} ${open ? 'spans' : 'loops'}: ${a.toFixed(1)} became ${b.toFixed(1)}`);
        was += a; is += b;
      }
    }
    assert.ok(is < 0.92 * was, `${open ? 'spans' : 'loops'}: ${was.toFixed(0)} only came down to ${is.toFixed(0)}`);
  }
});

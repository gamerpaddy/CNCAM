// What a Z-level rough does not cut twice, and how it gets from one pass to the
// next — strategies/clear-plan.js and clear-chain.js — and the pitch a bore is
// opened out at.

import { test, assert } from './runner.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import { generateToolpath } from '../engine/toolpath.js';
import { simulateRemoval } from '../engine/simulate.js';
import { planLevels, orderPieces } from '../engine/strategies/clear-plan.js';
import { pitchFor } from '../engine/strategies/bore.js';
import { computeBounds, meshFromSoup, mergeMeshes } from '../geom/mesh.js';
import { clearedStack } from '../engine/rest.js';
import { depthLevelsFor } from '../engine/stock.js';
import { loopArea } from '../geom/clipper.js';
import {
  makeBox, makeIslandPocket, makeMushroom, makeTube, makeTwoPockets,
} from './fixtures.js';
import { cutsOf } from './cuts.js';

const FLAT = {
  number: 1, type: 'flat', diameter: 6, fluteLength: 30, spindleRpm: 10000, feedCut: 800, feedPlunge: 300,
};

const square = (s, hole = 0) => {
  const loops = [[-s, -s, s, -s, s, s, -s, s]];
  if (hole > 0) loops.push([-hole, -hole, -hole, hole, hole, hole, hole, -hole]);
  return loops;
};

const plan = (levels, options = {}) => planLevels(levels, {
  top: 0, stepdown: 3, radius: 3, tolerance: 0.01, step: 3, ...options,
});

/** A program's moves, as objects. */
function moves(cl) {
  const out = [];
  eachMove(cl, (op, x, y, z, i, j, k, feed) => out.push({ op, x, y, z, feed }));
  return out;
}

function simulate(cl, stock, tool = FLAT) {
  return simulateRemoval({ stock, ops: [{ tool, cl }], maxCells: 120_000, record: 1 });
}

const PARAMS = {
  stepdown: 3, stepover: 0.5, tolerance: 0.01, stockToLeave: 0.3, rampAngle: 3,
  direction: 'climb', leadType: 'none', entryGap: 1,
};

// --- which level cuts what --------------------------------------------------

test('a level put in for a boss top cuts the boss top and not the billet round it', () => {
  // a boss 20 square whose top is at -0.7, in a billet 100 square
  const { stages, nested } = plan([
    { z: -0.7, region: square(53) },
    { z: -3, region: square(53, 13) },
    { z: -6, region: square(53, 13) },
  ]);
  assert.ok(nested, 'each level lies inside the one above');
  assert.eq(stages.map((s) => s.level).join(), '1,2', 'the two deep levels are cut whole');
  assert.eq(stages[0].floors.length, 1, 'and the shallow one after the first of them');
  const { level, metal } = stages[0].floors[0];
  assert.eq(level, 0);
  const area = metal.reduce((sum, loop) => sum + loopArea(loop), 0);
  assert.close(area, 400, 5, 'only the top of the boss is left for it');
});

test('no column is taken deeper than the stepdown to save a level', () => {
  const levels = [-2, -4, -6, -8, -10].map((z) => ({ z, region: square(50) }));
  const heights = (stepdown) => {
    const { stages } = plan(levels, { stepdown });
    return stages.map((s) => levels[s.level].z);
  };
  for (const stepdown of [2, 3, 4, 5, 9]) {
    let above = 0;
    for (const z of heights(stepdown)) {
      assert.ok(above - z <= stepdown + 1e-6, `${above} to ${z} at a stepdown of ${stepdown}`);
      above = z;
    }
    assert.eq(above, -10, 'and the last level is always cut');
  }
  assert.eq(heights(4).length, 3, 'two levels at once where the stepdown allows it');
  // One level at a time is what the levels were spaced for, whatever the number says.
  assert.eq(heights(1).join(), '-2,-4,-6,-8,-10');
});

test('ground that opens out on the way down is cut level by level', () => {
  // what rest machining gives: a face took the top, so the first level has less
  // left to do than the one below it
  const { stages, nested } = plan([
    { z: -1, region: square(20) },
    { z: -2, region: square(50) },
    { z: -3, region: square(50, 10) },
  ]);
  assert.ok(!nested, 'said to be so');
  assert.ok(stages.some((s) => s.level === 1), 'the level that opens out is cut whole');
  assert.ok(stages.every((s) => !s.floors.some((f) => f.level === 0 && s.level !== 1)
    || s.level === 1), 'and nothing is skipped across it');
});

test('one pocket is finished before the next is begun', () => {
  const at = (x, s) => [[x - s, -s, x + s, -s, x + s, s, x - s, s]];
  const pieces = [
    [{ id: 'A1', loops: at(0, 10) }, { id: 'B1', loops: at(40, 10) }],
    [{ id: 'A2', loops: at(0, 8) }, { id: 'B2', loops: at(40, 8) }],
    [{ id: 'A3', loops: at(0, 6) }],
  ];
  const stages = pieces.map((_, level) => ({ level, floors: [] }));
  const order = orderPieces(stages, true, (level) => pieces[level].map((p) => ({ ...p })));
  assert.eq(order.map((p) => p.id).join(), 'A1,A2,A3,B1,B2');
  assert.eq(order[2].parent.id, 'A2');
});

// --- the program ------------------------------------------------------------

/** A 60 square plate, 10 thick, with a block on it whose top is near the billet's. */
function plateWithBoss() {
  const boss = makeBox(20, 20, 9);
  const p = boss.positions.slice();
  for (let i = 0; i < p.length; i += 3) { p[i] += 20; p[i + 1] += 20; p[i + 2] += 10; }
  const mesh = mergeMeshes([makeBox(60, 60, 10), meshFromSoup(soupOf({ ...boss, positions: p }))]);
  return { mesh, stock: { kind: 'box', min: [-1, -1, 0], max: [61, 61, 20] } };
}

function soupOf({ positions, indices }) {
  if (!indices) return positions;
  const out = new Float32Array(indices.length * 3);
  indices.forEach((v, i) => {
    out[i * 3] = positions[v * 3]; out[i * 3 + 1] = positions[v * 3 + 1]; out[i * 3 + 2] = positions[v * 3 + 2];
  });
  return out;
}

test('the levels a boss adds do not each clear the billet, and every floor is still cut to size', () => {
  const { mesh, stock } = plateWithBoss();
  const cl = generateToolpath({
    type: 'clear2d', name: 'c', tool: FLAT, mesh, stock,
    params: { ...PARAMS, topZ: 20, bottomZ: 0, clearanceHeight: 30 },
  });
  const byLevel = new Map();
  let prev = null;
  for (const m of moves(cl)) {
    if (prev && m.feed === FEED.CUT && Math.abs(m.z - prev.z) < 1e-6) {
      const key = m.z.toFixed(1);
      byLevel.set(key, (byLevel.get(key) ?? 0) + Math.hypot(m.x - prev.x, m.y - prev.y));
    }
    prev = m;
  }
  const top = byLevel.get('19.3');
  const full = Math.max(...byLevel.values());
  assert.ok(top > 40, `the boss top is cut (${top?.toFixed(0)}mm)`);
  assert.ok(top < 0.25 * full, `and only it: ${top.toFixed(0)}mm against ${full.toFixed(0)}mm for a whole level`);

  const sim = simulate(cl, stock);
  assert.ok(cutsOf(sim, 3, 30).deepest <= 3 + 0.02, 'nothing is cut deeper than the stepdown');
  assert.eq(sim.findings.length, 0, 'and no rapid goes through metal');
  const heightAt = (x, y) => {
    const i = Math.round((x - sim.origin[0]) / sim.cellSize);
    const j = Math.round((y - sim.origin[1]) / sim.cellSize);
    return sim.final[j * sim.width + i];
  };
  assert.close(heightAt(30, 30), 19.3, 0.01, 'the boss top has the allowance on it');
  assert.close(heightAt(5, 5), 10.3, 0.01, 'and so has the plate');
});

test('the passes of a level are joined: the tool comes down once or twice, not once a pass', () => {
  const { mesh, postHeight, capHeight } = makeMushroom();
  const stock = { kind: 'box', min: [-10, -10, 0], max: [50, 50, postHeight + capHeight] };
  const cl = generateToolpath({
    type: 'clear2d', name: 'c', tool: FLAT, mesh, stock,
    params: { ...PARAMS, topZ: stock.max[2], bottomZ: 0, clearanceHeight: 30 },
  });
  let descents = 0;
  let passes = 0;
  const levels = new Set();
  let prev = null;
  for (const m of moves(cl)) {
    if (prev && m.feed === FEED.PLUNGE && m.z < prev.z - 1e-6) descents++;
    if (m.feed === FEED.CUT) levels.add(m.z.toFixed(2));
    if (m.feed === FEED.LEAD) passes++;
    prev = m;
  }
  assert.ok(levels.size >= 5, `it has levels to join (${levels.size})`);
  assert.ok(descents <= 7 * levels.size, `${descents} descents over ${levels.size} levels`);
  assert.ok(passes > 0, 'and it steps across between them');
  const sim = simulate(cl, stock);
  assert.eq(sim.findings.length, 0, 'nothing is hit on the way');
});

test('a link at depth goes round a clamp, not through it', () => {
  const mesh = makeBox(40, 40, 10);
  const stock = { kind: 'box', min: [-20, -20, 0], max: [60, 60, 10] };
  const clamp = [-20, 10, -8, 10, -8, 30, -20, 30];
  const cl = generateToolpath({
    type: 'clear2d', name: 'c', tool: FLAT, mesh, stock,
    regions: { include: [], avoid: [clamp] },
    params: { ...PARAMS, topZ: 10, bottomZ: 0, clearanceHeight: 30 },
  });
  let nearest = Infinity;
  let cuts = 0;
  let prev = null;
  for (const m of moves(cl)) {
    if (prev && Math.max(m.z, prev.z) <= 10) {
      cuts++;
      const n = Math.max(1, Math.ceil(Math.hypot(m.x - prev.x, m.y - prev.y)));
      for (let i = 0; i <= n; i++) {
        const x = prev.x + ((m.x - prev.x) * i) / n;
        const y = prev.y + ((m.y - prev.y) * i) / n;
        nearest = Math.min(nearest, Math.hypot(Math.max(-20 - x, 0, x + 8), Math.max(10 - y, 0, y - 30)));
      }
    }
    prev = m;
  }
  assert.ok(cuts > 50, 'something is cut');
  assert.ok(nearest > 3 - 0.03, `the cutter stays off the clamp (${nearest.toFixed(3)}mm from it)`);
});

test('an enclosed pocket is still ramped into and never plunged', () => {
  const { mesh } = makeTwoPockets();
  const { min, max } = computeBounds(mesh.positions);
  const stock = { kind: 'box', min: [...min], max: [...max] };
  const cl = generateToolpath({
    type: 'clear2d', name: 'c', tool: { ...FLAT, diameter: 4 }, mesh, stock,
    params: { ...PARAMS, stepdown: 2, topZ: max[2], bottomZ: min[2], clearanceHeight: max[2] + 10 },
  });
  const sim = simulate(cl, stock, { ...FLAT, diameter: 4 });
  assert.eq(sim.findings.length, 0);
  let prev = null;
  let steepest = 0;
  let ramps = 0;
  for (const m of moves(cl)) {
    if (prev && m.feed === FEED.RAMP && m.z < prev.z - 1e-6) {
      ramps++;
      steepest = Math.max(steepest, Math.atan2(prev.z - m.z, Math.hypot(m.x - prev.x, m.y - prev.y)));
    }
    prev = m;
  }
  assert.ok(ramps > 0, 'there is a ramp');
  assert.ok((steepest * 180) / Math.PI < 10, `at ${((steepest * 180) / Math.PI).toFixed(1)}°`);
});

test('a rest pass cuts a straight wall that starts and ends on cleared ground', () => {
  // The big cutter's allowance and corners are left round this pocket. Along one
  // wall what it cleared comes up to both ends of the side and nowhere between,
  // and read off the two ends the whole side was cleared: it stood full height.
  const { mesh } = makeIslandPocket();
  const { min, max } = computeBounds(mesh.positions);
  const stock = { kind: 'box', min: [min[0] - 4, min[1] - 4, min[2]], max: [max[0] + 4, max[1] + 4, max[2] + 1] };
  const big = { ...FLAT, diameter: 12 };
  const small = { ...FLAT, diameter: 4 };
  const params = { ...PARAMS, topZ: stock.max[2], bottomZ: 0, clearanceHeight: 30 };
  const rough = generateToolpath({ type: 'clear2d', name: 'r', tool: big, mesh, stock, params: { ...params, stepdown: 6 } });
  const fine = { ...params, stepdown: 2, restMachining: true };
  const cleared = clearedStack([{ cl: rough, tool: big }], depthLevelsFor(fine, mesh, small), { tolerance: 0.01, stock });
  const rest = generateToolpath({
    type: 'clear2d', name: 'x', tool: small, mesh, stock, params: fine, regions: { include: [], avoid: [], cleared },
  });
  // the same ground with nothing cleared before it is what the pair should leave
  const alone = generateToolpath({ type: 'clear2d', name: 'a', tool: small, mesh, stock, params: { ...params, stepdown: 2 } });
  const standing = (ops) => {
    const { final, cellSize } = simulateRemoval({ stock, ops, maxCells: 120_000 });
    return final.reduce((sum, z) => sum + z, 0) * cellSize * cellSize;
  };
  const left = standing([{ tool: big, cl: rough }, { tool: small, cl: rest }])
    - standing([{ tool: small, cl: alone }]);
  assert.ok(left < 30, `${left.toFixed(0)}mm³ more than the small cutter leaves on its own`);
});

/** How much of a program is cut at each height, in mm. */
function lengthByLevel(cl) {
  const by = new Map();
  let prev = null;
  for (const m of moves(cl)) {
    if (prev && m.feed === FEED.CUT && Math.abs(m.z - prev.z) < 1e-6) {
      const key = m.z.toFixed(1);
      by.set(key, (by.get(key) ?? 0) + Math.hypot(m.x - prev.x, m.y - prev.y));
    }
    prev = m;
  }
  return by;
}

test('with the load evened out a thin rim goes in deep passes and a skim in wide ones', () => {
  const mesh = makeBox(60, 40, 15);
  const stock = { kind: 'box', min: [-1, -1, 0], max: [61, 41, 16] };
  const program = (evenLoad, more = {}) => generateToolpath({
    type: 'clear2d', name: 'c', tool: FLAT, mesh, stock: more.stock ?? stock, regions: more.regions,
    params: { ...PARAMS, topZ: 16, bottomZ: 0, clearanceHeight: 30, evenLoad },
  });
  const plain = lengthByLevel(program(undefined));
  const even = lengthByLevel(program(true));
  assert.eq(plain.size, 7, 'the skim, and a level every stepdown down the rim');
  assert.eq(even.size, 3, `the skim and two passes round the rim (${[...even.keys()]})`);
  assert.ok(even.get('15.3') < 0.8 * plain.get('15.3'),
    `the skim is ringed wider (${even.get('15.3').toFixed(0)}mm for ${plain.get('15.3').toFixed(0)}mm)`);

  // the same surface, and no more of it cut at once than the operation is set to
  const a = simulate(program(undefined), stock);
  const b = simulate(program(true), stock);
  let worst = 0;
  a.final.forEach((z, i) => { worst = Math.max(worst, Math.abs(z - b.final[i])); });
  assert.ok(worst < 1e-3, `nothing is left that was not (${worst.toFixed(4)}mm)`);
  assert.eq(b.findings.length, 0);
  assert.ok(cutsOf(b, 3, 30).deepest <= 12 + 0.02, 'two diameters is as deep as a rim is taken');

  // a rim too wide for it is cut in levels as before
  const wide = { ...stock, min: [-4, -4, 0], max: [64, 44, 16] };
  const levels = [...lengthByLevel(program(true, { stock: wide })).keys()].length;
  assert.ok(levels >= 6, `4mm of rim is not a thin one (${levels} levels)`);
});

test('a rim with an inside corner in it keeps to the stepdown', () => {
  // One side of the part jogs in by 0.8mm half way along: a rim 0.7mm wide and
  // then 1.5, thin enough for two levels at once, but for the corner at the jog,
  // where the cutter runs into the wider part of it square on.
  const jogged = (jog) => {
    const back = makeBox(60 - jog, 20.5, 15);
    const p = back.positions.slice();
    for (let i = 0; i < p.length; i += 3) p[i + 1] += 19.5;
    const mesh = mergeMeshes([makeBox(60, 20, 15), meshFromSoup(soupOf({ ...back, positions: p }))]);
    return lengthByLevel(generateToolpath({
      type: 'clear2d', name: 'c', tool: FLAT, mesh, stock: { kind: 'box', min: [-1, -1, 0], max: [61, 41, 16] },
      params: { ...PARAMS, topZ: 16, bottomZ: 0, clearanceHeight: 30, evenLoad: true },
    })).size;
  };
  assert.eq(jogged(0), 3, 'without the jog, the skim and two passes');
  assert.eq(jogged(0.8), 7, 'with it, a level every stepdown');
});

// --- the bore ---------------------------------------------------------------

test('a bore comes down faster once it has a hole to work beside', () => {
  const tool = { diameter: 4 };
  assert.eq(pitchFor(0.6, { width: 4, radius: 2, tool }), 0.6, 'in solid, the pitch that was set');
  assert.close(pitchFor(0.6, { width: 1.6, radius: 8, tool }), 1.5, 1e-9, 'the same chip on a narrower bite');
  assert.eq(pitchFor(0.6, { width: 0.1, radius: 40, tool }), 4, 'never more than the cutter is wide');
  assert.ok(pitchFor(0.6, { width: 0.1, radius: 3, tool }) < 2, 'nor steeper than a ramp');

  const mesh = makeTube(0, 0, 16, 10, 14, 96);
  const { min, max } = computeBounds(mesh.positions);
  const stock = { kind: 'box', min: [...min], max: [...max] };
  const cl = generateToolpath({
    type: 'bore', name: 'b', tool: { ...FLAT, ...tool }, mesh, stock,
    params: {
      topZ: max[2], bottomZ: min[2], stepdown: 0.6, stepover: 0.4, stockToLeave: 0.15,
      finishPasses: 1, depthMode: 'hole', direction: 'climb', tolerance: 0.01,
      clearanceHeight: max[2] + 10, entryGap: 1,
    },
  });
  // how far each helix comes down in one turn of its own circle
  const turns = [];
  let prev = null;
  let run = null;
  for (const m of moves(cl)) {
    if (prev && m.feed === FEED.RAMP) {
      run ??= { down: 0, along: 0, x0: Infinity, x1: -Infinity };
      run.down += prev.z - m.z;
      run.along += Math.hypot(m.x - prev.x, m.y - prev.y);
      run.x0 = Math.min(run.x0, m.x);
      run.x1 = Math.max(run.x1, m.x);
    } else if (run && m.op === OP.RAPID) {
      turns.push((run.down / run.along) * Math.PI * (run.x1 - run.x0));
      run = null;
    }
    prev = m;
  }
  assert.ok(turns.length >= 2, `more than one radius (${turns.length})`);
  assert.close(turns[0], 0.6, 0.03, 'the first at the pitch that was set');
  assert.ok(turns.slice(1).some((t) => t > 1), `the ones after it coarser (${turns.map((t) => t.toFixed(2))})`);
  assert.ok(turns.every((t) => t <= 4.05), 'and none past the width of the cutter');
});

// --- the pocket and the slot ------------------------------------------------

test('a pocket is cut to its floor before the next one is begun', () => {
  const { mesh } = makeTwoPockets();
  const { min, max } = computeBounds(mesh.positions);
  const tool = { ...FLAT, diameter: 4 };
  const cl = generateToolpath({
    type: 'pocket', name: 'p', tool, mesh, stock: { kind: 'box', min: [...min], max: [...max] },
    params: { ...PARAMS, stockToLeave: 0, stepdown: 1.5, stepover: 0.4, topZ: max[2], bottomZ: min[2], clearanceHeight: max[2] + 10 },
  });
  const plane = max[2] + 0.5;
  let crossings = 0;
  const levels = new Set();
  let prev = null;
  for (const m of moves(cl)) {
    if (m.feed === FEED.CUT) levels.add(m.z.toFixed(2));
    if (prev && m.op === OP.RAPID && prev.z > plane && Math.hypot(m.x - prev.x, m.y - prev.y) > 1) crossings++;
    prev = m;
  }
  assert.ok(levels.size >= 3, `several levels (${levels.size})`);
  assert.eq(crossings, 1, 'and one crossing of the part, from the one pocket to the other');
});

test('a slot round a loop goes down without coming up, a stepdown a turn at the most', () => {
  const mesh = makeBox(30, 20, 9);
  const stock = { kind: 'box', min: [-5, -5, 0], max: [35, 25, 9] };
  const slot = (rampAngle) => generateToolpath({
    type: 'slot', name: 's', tool: FLAT, mesh, stock,
    params: {
      topZ: 9, bottomZ: 0, stepdown: 1.5, stepover: 0.4, slotWidth: 0, clearanceHeight: 20,
      entryGap: 1, tolerance: 0.01, stockToLeave: 0, rampAngle, direction: 'climb',
    },
  });
  const cl = slot(3);
  const all = moves(cl);
  const firstCut = all.findIndex((m) => m.op === OP.LINE);
  const lastCut = all.findLastIndex((m) => m.op === OP.LINE);
  assert.ok(all.slice(firstCut, lastCut).every((m) => m.op === OP.LINE), 'one unbroken cut');
  const sim = simulate(cl, stock);
  assert.ok(cutsOf(sim, 3, 30).deepest <= 1.5 + 0.02, 'no deeper at once than the stepdown');
  assert.eq(sim.findings.length, 0);
  // the same groove the levels cut one at a time (no ramp angle still does)
  const levels = simulate(slot(0), stock);
  let worst = 0;
  sim.final.forEach((z, i) => { worst = Math.max(worst, Math.abs(z - levels.final[i])); });
  assert.ok(worst < 0.01, `the floor is flat and the groove the same (${worst.toFixed(4)}mm)`);
});

// Pockets, and the ground a pass before left: strategies/pocket.js over
// strategies/clear-levels.js, which Z-level clearing cuts its levels with too.
//
// Every claim here is about metal, so it is put to the simulator: what stands
// where when the program is done, and whether a rapid ever met any of it.

import { test, assert } from './runner.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import { generateToolpath, estimateSeconds } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { simulateRemoval } from '../engine/simulate.js';
import { clearedStack } from '../engine/rest.js';
import { depthLevelsFor } from '../engine/stock.js';
import { computeBounds } from '../geom/mesh.js';
import {
  makeMilled, makeRevolved, makeTwoPockets, rectLoop, circleLoop,
} from './fixtures.js';

const flat = (diameter, over = {}) => ({
  number: diameter, type: 'flat', diameter, flutes: 2, fluteLength: diameter * 3,
  spindleRpm: 12000, feedCut: 1000, feedPlunge: 300, ...over,
});

/** A part standing on Z0 in a billet its own size, `top` higher. */
function billet(mesh, top = 0) {
  const { min, max } = computeBounds(mesh.positions);
  return { mesh, stock: { kind: 'box', min: [...min], max: [max[0], max[1], max[2] + top] } };
}

const plate = (cuts, { x = 60, y = 50, z = 16 } = {}) => billet(makeMilled([rectLoop(0, 0, x, y)], z, cuts));

function cut(type, { mesh, stock }, tool, over = {}, regions = null) {
  const bounds = computeBounds(mesh.positions);
  const params = {
    ...defaultParamsFor(type), topZ: stock.max[2], bottomZ: bounds.min[2], clearanceHeight: stock.max[2] + 10,
    stepdown: tool.diameter / 2, leadType: 'none', ...over,
  };
  const cl = generateToolpath({ type, params, tool, stock, mesh, regions, fixtures: [] });
  return { cl, tool, params };
}

/** `type` again with `tool`, told what `before` cleared. */
function rest(type, job, tool, before, over = {}) {
  const params = {
    ...defaultParamsFor(type), stepdown: tool.diameter / 2, topZ: job.stock.max[2], bottomZ: 0, ...over,
  };
  const cleared = clearedStack(before.map(({ cl, tool: by }) => ({ cl, tool: by })),
    depthLevelsFor(params, job.mesh, tool), { tolerance: 0.01 });
  return cut(type, job, tool, over, { include: [], avoid: [], cleared });
}

function simulate({ stock }, ops, options = {}) {
  const sim = simulateRemoval({ stock, ops: ops.map(({ cl, tool }) => ({ cl, tool })), maxCells: 160_000, record: 1, ...options });
  assert.ok(!sim.truncated, 'the simulation ran to the end');
  return sim;
}

const heightAt = ({ final, origin, cellSize, width }, x, y) => final[
  Math.round((y - origin[1]) / cellSize) * width + Math.round((x - origin[0]) / cellSize)];

function moves(cl) {
  const out = [];
  let from = null;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    out.push({
      op, x, y, z, feed, from, rapid: op === OP.RAPID, length: from ? Math.hypot(x - from[0], y - from[1], z - from[2]) : 0,
    });
    from = [x, y, z];
  });
  return out;
}

const rampLength = (cl) => moves(cl).filter((m) => m.feed === FEED.RAMP).reduce((sum, m) => sum + m.length, 0);

// --- the pocket on its own --------------------------------------------------

test('finish passes bring a pocket to size: its walls, its shelf\'s and its floors', () => {
  // The allowance stayed on every floor, and on the wall a pocket has above a
  // shelf, however many passes were asked for: a pocket "finished" 0.3 shallow.
  const job = plate([
    { loops: [rectLoop(10, 10, 50, 40, 4)], floor: 10 }, { loops: [rectLoop(18, 10, 42, 40, 4)], floor: 4 },
  ]);
  const left = (over) => {
    const op = cut('pocket', job, flat(6), over);
    const sim = simulate(job, [op]);
    assert.eq(sim.rapidCut.count, 0, 'and no rapid meets metal on the way');
    return {
      shelf: heightAt(sim, 14, 25) - 10,
      floor: heightAt(sim, 30, 25) - 4,
      // a fifth of a millimetre in from the shelf's wall, and from the pocket's
      shelfWall: heightAt(sim, 10.2, 25) - 10,
      wall: heightAt(sim, 30, 10.2) - 4,
      seconds: estimateSeconds(op.cl, 5000),
    };
  };
  const roughed = left({ stockToLeave: 0.3 });
  assert.close(roughed.shelf, 0.3, 1e-3, 'left as it is asked, the allowance is on the shelf');
  assert.close(roughed.floor, 0.3, 1e-3, 'and on the floor');
  assert.ok(roughed.shelfWall > 5 && roughed.wall > 5, 'and beside both walls');
  for (const finishPasses of [1, 2]) {
    const done = left({ stockToLeave: 0.3, finishPasses });
    for (const [where, over] of Object.entries({
      shelf: done.shelf, floor: done.floor, 'shelf\'s wall': done.shelfWall, 'pocket\'s wall': done.wall,
    })) assert.close(over, 0, 1e-3, `${finishPasses} finish: ${over.toFixed(3)}mm stands at the ${where}`);
    assert.ok(done.seconds < roughed.seconds * 1.4, `${finishPasses} finish: for ${(done.seconds - roughed.seconds).toFixed(0)}s more`);
  }
});

test('a finish pass keeps out of a channel the levels did not fit down', () => {
  // two pockets joined by a channel 6.4 wide: a ⌀6 goes down it with nothing left
  // on the walls and does not with 0.4, and the finish pass took it the full
  // depth at the full width of the cutter
  const job = plate([
    { loops: [rectLoop(6, 10, 24, 40, 4)], floor: 4 }, { loops: [rectLoop(36, 10, 54, 40, 4)], floor: 4 },
    { loops: [rectLoop(20, 21.8, 40, 28.2)], floor: 4 },
  ]);
  const op = cut('pocket', job, flat(6), { stockToLeave: 0.4, finishPasses: 1 });
  const { moveLoad: [load] } = simulate(job, [op], { moveLoad: true });
  let slot = 0;
  moves(op.cl).forEach((m, i) => { if (!m.rapid && load.depth[i] > 3.5 && load.width[i] > 3) slot += m.length; });
  // 12mm of channel, and each lap turns round a hair inside either mouth of it
  assert.ok(slot < 3, `${slot.toFixed(1)}mm is cut deeper than a level at more than half the cutter's width`);
  const sim = simulate(job, [op]);
  assert.ok(heightAt(sim, 30, 25) > 15, 'the channel is left for a smaller cutter');
  assert.close(heightAt(sim, 6.2, 25), 4, 1e-3, 'and the pockets beside it are to size');
});

test('a pocket as wide as two cutters is one lap and nothing down its middle', () => {
  const job = plate([{ loops: [rectLoop(10, 15, 50, 35, 6)], floor: 11 }]);
  const op = cut('pocket', job, flat(10), { stepover: 0.5 });
  const middle = moves(op.cl).filter((m) => !m.rapid && m.z < 15.9 && Math.abs(m.y - 25) < 0.5
    && Math.abs(m.from[1] - 25) < 0.5 && m.length > 5);
  assert.eq(middle.length, 0, 'the lap has its middle already');
  assert.close(heightAt(simulate(job, [op]), 30, 25), 11, 1e-3, 'which is down on the floor');
});

test('the step from one ring to the next is no heavier than the rings', () => {
  // Taken square, it was the heaviest thing the pocket did: the cutter goes in
  // sideways at the depth of the level, nearly its full width in metal. A round
  // pocket, because a ring takes a wider bite in a corner whatever leads to it.
  const job = plate([{ loops: [circleLoop(30, 25, 22, 96)], floor: 11 }]);
  const op = cut('pocket', job, flat(8), { stepover: 0.4, stepdown: 5, evenLoad: false });
  const { moveLoad: [load] } = simulate(job, [op], { moveLoad: true });
  let worst = 0;
  moves(op.cl).forEach((m, i) => {
    // the first ring has metal on both sides whatever is done
    if (m.rapid || !m.from || Math.hypot(m.x - 30, m.y - 25) < 5.5) return;
    worst = Math.max(worst, load.width[i]);
  });
  assert.ok(worst > 2.5 && worst < 0.6 * 8, `${worst.toFixed(2)}mm of an 8mm cutter at the widest`);
});

test('the wall is cut once a level, its lead coming down where the lead starts', () => {
  const job = plate([{ loops: [rectLoop(5, 5, 55, 45, 6)], floor: 6 }]);
  const op = cut('pocket', job, flat(8), {
    stepover: 0.4, stepdown: 5, evenLoad: false, leadType: 'arc', leadRadius: 2,
  });
  const levels = new Map();
  for (const m of moves(op.cl)) {
    if (m.rapid || !m.from) continue;
    const onWall = (x, y) => Math.abs(x - 9) < 0.02 || Math.abs(x - 51) < 0.02 || Math.abs(y - 9) < 0.02 || Math.abs(y - 41) < 0.02;
    if (!onWall(m.x, m.y) || !onWall(m.from[0], m.from[1])) continue;
    const key = Math.min(m.z, m.from[2]).toFixed(3);
    levels.set(key, (levels.get(key) ?? 0) + m.length);
  }
  const lap = 2 * (42 + 32);
  assert.ok(levels.size >= 2, `the wall is cut at ${levels.size} levels`);
  for (const [z, length] of levels) assert.ok(length < lap * 1.1, `${length.toFixed(0)}mm along the wall at Z${z}, a lap being ${lap}`);
});

test('a face to avoid is kept clear by the cutter\'s edge, not by a cutter more', () => {
  // the pocket's floor with a pad of it to be left alone: grown by the cutter's
  // radius as a region and again as a keep-out, 3mm of floor round it stood
  const job = plate([{ loops: [rectLoop(6, 6, 54, 44, 4)], floor: 11 }]);
  const avoid = [rectLoop(25, 20, 35, 30)];
  const op = cut('pocket', job, flat(6), {}, { include: [], avoid });
  const sim = simulate(job, [op]);
  assert.ok(heightAt(sim, 30, 25) > 15.9, 'the pad stands');
  assert.close(heightAt(sim, 24.6, 25), 11, 1e-3, 'and the floor beside it is cut');
});

test('a sloping floor keeps the allowance under the cutter, not only beside it', () => {
  // a dish: a cone 12 deep, 20 across at the bottom of the rim
  const dish = makeRevolved([[0, 0], [30, 0], [30, 16], [22, 16], [4, 4], [0, 4]]);
  const job = billet(dish);
  const op = cut('pocket', job, flat(4), { stockToLeave: 0.5, stepdown: 1 });
  const sim = simulate(job, [op]);
  const slope = 12 / 18;
  let least = Infinity;
  for (let r = 5; r < 20.5; r += 0.5) {
    const over = heightAt(sim, r, 0) - (4 + (r - 4) * slope);
    least = Math.min(least, over / Math.hypot(1, slope));
  }
  assert.ok(least > 0.4, `${least.toFixed(2)}mm of the 0.5 asked for is left where there is least`);
});

test('a stepover the rings cannot take is said, not swapped in silence', () => {
  const job = plate([{ loops: [rectLoop(10, 10, 50, 40, 4)], floor: 11 }]);
  const said = (stepover) => cut('pocket', job, flat(6), { stepover }).cl.notes.some((note) => /0\.50×D rather than/.test(note.text));
  assert.ok(said(0.8), 'asked for 0.8');
  assert.ok(!said(0.5), 'and not where it is what was asked for');
});

// --- after another cutter ---------------------------------------------------

test('a rest pass comes into the corners from the ground before it, without a ramp', () => {
  const job = plate([{ loops: [rectLoop(10, 10, 50, 40)], floor: 4 }]);
  for (const type of ['pocket', 'clear2d']) {
    const toSize = { stockToLeave: 0 };
    const first = cut(type, job, flat(12), toSize);
    const second = rest(type, job, flat(4), [first], toSize);
    const alone = cut(type, job, flat(4), toSize);
    const sim = simulate(job, [first, second]);
    assert.eq(sim.rapidCut.count, 0, `${type}: ${sim.rapidCut.count} rapids into metal, ${sim.rapidCut.depth.toFixed(2)}mm`);
    assert.eq(rampLength(second.cl), 0, `${type}: every corner is beside ground the first cutter emptied`);
    assert.ok(estimateSeconds(second.cl, 5000) < estimateSeconds(alone.cl, 5000) / 5,
      `${type}: ${estimateSeconds(second.cl, 5000).toFixed(0)}s against ${estimateSeconds(alone.cl, 5000).toFixed(0)}s for the whole of it`);
    // what a ⌀4 leaves in a square corner and no more: its own radius
    for (const [x, y] of [[11, 11], [49, 11], [49, 39], [11, 39]]) {
      assert.close(heightAt(sim, x, y), 4, 1e-3, `${type}: the corner at ${x},${y} is down on the floor`);
    }
  }
});

test('one corner is finished from top to bottom before the next is begun', () => {
  // Taken level by level the tool went round all four at each: a dozen trips over
  // the part where three do.
  const job = plate([{ loops: [rectLoop(10, 10, 50, 40)], floor: 4 }]);
  const first = cut('clear2d', job, flat(12));
  const second = rest('clear2d', job, flat(4), [first]);
  let trips = 0;
  let last = null;
  for (const m of moves(second.cl)) {
    if (m.rapid || m.feed === FEED.PLUNGE) continue;
    const corner = `${m.x > 30} ${m.y > 25}`;
    if (last && corner !== last) trips++;
    last = corner;
  }
  assert.eq(trips, 3, 'four corners, three trips between them');
});

test('nothing left standing is crossed as if it had been cut', () => {
  // What a level will cut was taken for what it has cut: with one patch of ground
  // finished before the next, the tool flew low over the ones still to come.
  const { mesh } = makeTwoPockets();
  const deep = plate([
    { loops: [rectLoop(6, 6, 54, 20)], floor: 6 }, { loops: [rectLoop(6, 20, 20, 44)], floor: 6 },
    { loops: [rectLoop(26, 26, 54, 44)], floor: 2 }, { loops: [circleLoop(40, 35, 4)], floor: 0 },
  ]);
  for (const job of [billet(mesh, 1), deep]) {
    for (const type of ['pocket', 'clear2d']) {
      for (const [big, small] of [[12, 5], [10, 3], [8, 4]]) {
        const first = cut(type, job, flat(big), { stockToLeave: 0.2 });
        const second = rest(type, job, flat(small), [first]);
        const { rapidCut } = simulate(job, [first, second]);
        assert.eq(rapidCut.count, 0, `${type} ⌀${big} then ⌀${small}: ${rapidCut.count} rapids into metal, ${rapidCut.depth.toFixed(2)}mm`);
      }
    }
  }
});

// A ring clears the ground inside it where the cutter is flat, and a ball is flat
// nowhere. Gone round once, a pocket two cutters wide keeps a ridge down the middle as
// high as the ball's radius, and the next level was rapided down into that.
test('a round cutter leaves no ridge between its passes for the next level to run into', () => {
  const stock = { kind: 'box', min: [0, 0, 0], max: [60, 30, 12] };
  for (const [name, cutter] of [
    ['ball', { type: 'ball' }], ['bull', { type: 'bull', cornerRadius: 1 }], ['flat', { type: 'flat' }],
  ]) {
    const tool = {
      number: 1, diameter: 4, flutes: 2, fluteLength: 14, spindleRpm: 12000, feedCut: 600, feedPlunge: 200, ...cutter,
    };
    for (const wide of [6.5, 7.2, 8, 9]) {
      const mesh = makeMilled([rectLoop(0, 0, 60, 30)], 12, [{ loops: [rectLoop(10, 10, 50, 10 + wide, 2)], floor: 4 }]);
      for (const type of ['pocket', 'clear2d']) {
        const cl = generateToolpath({
          type, name: type, tool, mesh, stock,
          params: {
            topZ: 12, bottomZ: 4, stepdown: 2, stepover: 0.5, stockToLeave: 0, tolerance: 0.01,
            rampAngle: 5, clearanceHeight: 22, finishPasses: 0, leadType: 'none',
          },
        });
        const sim = simulateRemoval({ stock, ops: [{ cl, tool }], maxCells: 120000 });
        assert.eq(sim.rapidCut.count, 0, `${name}, ${type}, ${wide}mm wide: ${sim.rapidCut.depth.toFixed(2)}mm deep at rapid`);
        let ridge = 0;
        for (let y = 12; y <= 8 + wide; y += sim.cellSize) {
          for (let x = 14; x <= 46; x += sim.cellSize) {
            const k = Math.round((y - sim.origin[1]) / sim.cellSize) * sim.width + Math.round((x - sim.origin[0]) / sim.cellSize);
            ridge = Math.max(ridge, sim.final[k] - 4);
          }
        }
        // half a stepover out from its line a ball is 0.27mm up
        assert.ok(ridge < 0.6, `${name}, ${type}, ${wide}mm wide: ${ridge.toFixed(2)}mm left standing on the floor`);
      }
    }
  }
});

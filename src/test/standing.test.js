// The ground a finishing pass finds the billet still standing on.
//
// A roughing pass stays its allowance off every wall, so a channel as wide as its cutter
// is closed to it, and the finisher after it with the same cutter fits exactly. What the
// finisher then meets is not the 0.3mm it was asked to take but all there ever was.

import { test, assert } from './runner.js';
import { generateToolpath } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { standingStock } from '../engine/standing.js';
import { simulateRemoval } from '../engine/simulate.js';
import { CLBuilder, eachMove, OP, FEED } from '../engine/cl.js';
import { makeBox, makeMilled, rectLoop, circleLoop } from './fixtures.js';

const MILL = { number: 1, type: 'flat', diameter: 12, flutes: 3, fluteLength: 30, stickout: 45, spindleRpm: 8000, feedCut: 1200, feedPlunge: 300 };
const BALL = { ...MILL, number: 2, type: 'ball', diameter: 6, flutes: 2, fluteLength: 20 };
const BOUNDS = { min: [0, 0, 0], max: [70, 50, 14] };
const STOCK = { kind: 'box', min: [-2, -2, 0], max: [72, 52, 15] };

/** A plate with a shelf at either end, and a channel 12.3 wide from one to the other: a ⌀12 fits, and not with its 0.3 */
const MESH = makeMilled([rectLoop(0, 0, 70, 50)], 14, [
  { loops: [rectLoop(-1, -1, 18, 51)], floor: 6 }, { loops: [rectLoop(52, -1, 71, 51)], floor: 6 },
  { loops: [rectLoop(17, 19, 53, 31.3)], floor: 6 },
]);
const paramsFor = (type, tool, over = {}) => ({
  ...defaultParamsFor(type, { stock: STOCK, tool, modelBounds: BOUNDS }), ...over,
});
const make = (type, tool, over, earlier = null, mesh = MESH) => {
  const params = paramsFor(type, tool, over);
  return { type, tool, params, enabled: true, cl: generateToolpath({ type, name: type, tool, mesh, stock: STOCK, params, earlier }) };
};
const ROUGH = make('adaptive', MILL, { stockToLeave: 0.3 });
const said = (cl) => cl.notes.map((n) => n.text).join(' / ');
/** mm of cutting between the walls of the channel, down at its floor */
const inChannel = (cl) => {
  let long = 0;
  let last = null;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (last && op === OP.LINE && feed !== FEED.RAPID && z < 6.1 && last[2] < 6.1) {
      const mid = (x + last[0]) / 2;
      if (mid > 24 && mid < 46 && y > 19 && y < 31.3) long += Math.hypot(x - last[0], y - last[1]);
    }
    last = [x, y, z];
  });
  return long;
};

test('where the roughing never fitted the billet is known to stand, and where it did, to be gone', () => {
  const at = standingStock({ mesh: MESH, tool: MILL, earlier: [ROUGH], top: 15 });
  assert.close(at.at(5, 25), 6, 0.01, 'the open shelf');
  assert.eq(at.at(35, 25.15) >= 14, true, 'the channel, to the top of the walls at least');
  assert.ok(at.missed(35, 25.15, 6) >= 8, `${at.missed(35, 25.15, 6).toFixed(1)}mm of it known to be there`);
  assert.eq(at.missed(5, 25, 6), 0);
  // along a wall it is the allowance that stands, and that is what a finisher is for
  assert.eq(at.missed(12, 10, 6), 0, 'a cutter against the wall of the shelf');
});

test('what the passes ahead say nothing certain about is not called standing, nor relied on as gone', () => {
  const ask = (earlier) => standingStock({ mesh: MESH, tool: MILL, earlier, top: 15 });
  const known = ({ missed }) => missed?.(35, 25.15, 6) ?? 0;
  // held to a region: it may have been anywhere
  const held = ask([{ ...ROUGH, regions: { include: [{ loops: [rectLoop(0, 0, 10, 10)] }] } }]);
  assert.eq(held.at(5, 25), 15, 'not relied on');
  // an outline cut ahead of it may have gone down the channel
  const unknown = ask([ROUGH, { type: 'contour2d', tool: { ...MILL, diameter: 6 }, params: {} }]);
  assert.eq(known(unknown), 0);
  assert.eq(known(ask(null)), 0, 'and with no word about what ran before');
  assert.eq(ask([{ ...ROUGH, enabled: false }]).at(5, 25), 15, 'an operation that is switched off cleared nothing');
  // a smaller cutter sent after it has been down there
  const rest = ask([ROUGH, { type: 'clear2d', tool: { ...MILL, diameter: 8 }, params: { stockToLeave: 0.3 } }]);
  assert.eq(known(rest), 0, 'but for what it leaves on the walls');
  assert.ok(known(ask([ROUGH])) >= 8);
});

test('a pass over the floors leaves a channel the roughing never got into to a clearing pass, and says so', () => {
  const floors = make('parallel3d', MILL, { levelOnly: true }, [ROUGH]);
  assert.ok(floors.cl.count > 0, said(floors.cl));
  assert.eq(inChannel(floors.cl), 0, 'nothing is cut in the channel');
  assert.ok(/1 place of this surface is left out, where the roughing before this never got in/.test(said(floors.cl)), said(floors.cl));
  // with a pass between them that has been there, it is a floor like the others
  const rest = { type: 'clear2d', tool: { ...MILL, diameter: 8 }, params: paramsFor('clear2d', { ...MILL, diameter: 8 }, { stockToLeave: 0.3, restMachining: true }), enabled: true };
  const after = make('parallel3d', MILL, { levelOnly: true }, [ROUGH, rest]);
  assert.ok(inChannel(after.cl) > 20, `${inChannel(after.cl).toFixed(0)}mm of it`);
  assert.ok(!/never got in/.test(said(after.cl)), said(after.cl));
});

test('a pass over everything does go in, with a warning, and never at rapid', () => {
  for (const [type, tool] of [['parallel3d', MILL], ['parallel3d', BALL], ['scallop', BALL]]) {
    const finish = make(type, tool, {}, [ROUGH]);
    const warned = finish.cl.notes.filter((n) => n.level === 'warn').map((n) => n.text).join(' / ');
    assert.ok(/never got into 1 place of this surface, \d+mm long/.test(warned), `${type} ${tool.type}: ${said(finish.cl)}`);
    const { rapidCut } = simulateRemoval({ stock: STOCK, ops: [ROUGH, finish], maxCells: 60_000, logEvents: false });
    assert.eq(rapidCut.count, 0, `${type} ${tool.type}: a rapid ${rapidCut.depth.toFixed(2)}mm deep in metal`);
  }
});

test('round a clamp the roughing kept off the billet still stands, and a finisher comes down through it at feed', () => {
  // The ⌀12 stays 6mm off the clamp and the ⌀6 after it 3mm: between the two is a band
  // nobody has cut, all the way up to the top of the billet.
  const block = makeBox(50, 40, 14);
  const stock = { kind: 'box', min: [-12, -12, 0], max: [62, 52, 15] };
  const clamps = [rectLoop(-14, 12, -8.5, 28), rectLoop(20, 47, 34, 54)];
  const regions = { include: [], avoid: clamps };
  const pass = (type, tool, over, earlier) => {
    const params = { ...defaultParamsFor(type, { stock, tool, modelBounds: { min: [0, 0, 0], max: [50, 40, 14] } }), ...over };
    return { type, tool, params, regions, enabled: true, cl: generateToolpath({ type, name: type, tool, mesh: block, stock, params, regions, earlier }) };
  };
  const rough = pass('adaptive', MILL, { stockToLeave: 0.3 });
  const known = standingStock({ mesh: block, tool: BALL, earlier: [rough], top: 15 });
  // (the ⌀12 stood on the edge of the block there, and no lower)
  assert.ok(known.clearAt(-5, 20, 1) >= 14, 'between the clamp and the block');
  assert.ok(known.clearAt(-5, 2, 1) <= 1, 'and not where the clamp has ended');
  assert.ok(known.held);
  for (const [type, over] of [['waterline', {}], ['waterline', { leadType: 'arc', leadRadius: 2 }], ['parallel3d', {}], ['scallop', {}]]) {
    const finish = pass(type, BALL, over, [rough]);
    assert.ok(finish.cl.count > 50, `${type}: ${finish.cl.count} moves`);
    const { rapidCut } = simulateRemoval({ stock, ops: [rough, finish], maxCells: 60_000, logEvents: false });
    assert.eq(rapidCut.count, 0, `${type}: a rapid ${rapidCut.depth.toFixed(2)}mm deep in metal`);
  }
});

test('a hop goes over the billet where the roughing could not take it, and not just over the part', () => {
  // two bores that run into each other and a slot across them: the neck between the
  // bores is wider than the cutter and not by twice its allowance
  const mesh = makeMilled([rectLoop(0, 0, 70, 50)], 14, [
    { loops: [circleLoop(28.5, 23.5, 13.5)], floor: 3 }, { loops: [circleLoop(33, 10.5, 13)], floor: 11.5 },
    { loops: [rectLoop(-1, 29, 71, 39.5)], floor: 8 },
  ]);
  const rough = make('adaptive', MILL, { stockToLeave: 0.3 }, null, mesh);
  for (const over of [{ levelOnly: true }, {}]) {
    const finish = make('parallel3d', MILL, over, [rough], mesh);
    const { rapidCut } = simulateRemoval({ stock: STOCK, ops: [rough, finish], maxCells: 60_000, logEvents: false });
    assert.eq(rapidCut.count, 0, `a rapid ${rapidCut.depth.toFixed(2)}mm deep in metal`);
  }
});

test('a rapid along a wall that is there is not a rapid into it, and one into it is', () => {
  // A cutter goes along a wall twice, comes up, and comes down again `into` mm inside it.
  // `wall` is where the wall is.
  const down = (wall, into) => {
    const cl = new CLBuilder();
    cl.rapid(wall - 12, -10, 20);
    cl.cut(wall - 12, -10, 2);
    cl.cut(wall - 12, 60, 2);
    cl.cut(wall - 6, 60, 2);
    cl.cut(wall - 6, -10, 2);
    cl.rapid(wall - 6, -10, 20);
    cl.rapid(wall - 6 + into, 25, 20);
    cl.rapid(wall - 6 + into, 25, 3);
    return simulateRemoval({ stock: STOCK, ops: [{ cl: cl.finish(), tool: MILL }], maxCells: 400_000, logEvents: false });
  };
  // the wall a hundredth short of a column of cells: what knows it only by those has it there
  const { origin, cellSize } = down(20, 0);
  const wall = origin[0] + Math.ceil((20 - origin[0]) / cellSize) * cellSize - 0.01;
  assert.eq(down(wall, 0).rapidCut.count, 0);
  assert.eq(down(wall, 0.02).rapidCut.count, 0, 'two hundredths is how well anybody knows where a wall is');
  const { count, depth } = down(wall, 0.4).rapidCut;
  assert.eq(count, 1);
  assert.ok(depth > 11, `${depth.toFixed(1)}mm of it`);
});

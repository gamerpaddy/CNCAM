// The operations proposed for a milled part, made and cut.
//
// A checklist that reads well proves nothing. Each plan here gets the cutters it asks
// for, makes its paths the way the app does, every operation knowing what the ones
// before it cleared, and the billet it leaves is laid against the part by the app's own
// check. A pocket left standing, a wall left thick, a slot nobody came back for: all of
// them look the same on the list as a good plan.

import { test, assert } from './runner.js';
import { recogniseFeatures } from '../engine/features.js';
import { toolForSpec } from '../doc/feature-tools.js';
import { createMachine } from '../doc/machines.js';
import { createOperation, createTool } from '../doc/schema.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { deductedBefore, facedBefore } from '../engine/rest.js';
import { generateToolpath, estimateSeconds } from '../engine/toolpath.js';
import { simulateRemoval } from '../engine/simulate.js';
import { verifyRun } from '../engine/verify.js';
import { OP, MOVE_STRIDE } from '../engine/cl.js';
import { reachCheck, shankRubs } from '../engine/tool-geometry.js';
import { computeBounds } from '../geom/mesh.js';
import {
  makeMilled, makeRevolved, makeRamp, makeChamfered, rectLoop as rect, circleLoop as circle,
} from './fixtures.js';

const MILL = createMachine('mill');

/** The part in a billet 3mm larger round it and 1mm over it. */
function inBillet(mesh, { margin = 3, top = 1 } = {}) {
  const b = computeBounds(mesh.positions);
  return {
    mesh, bounds: b,
    stock: { kind: 'box', min: [b.min[0] - margin, b.min[1] - margin, b.min[2]], max: [b.max[0] + margin, b.max[1] + margin, b.max[2] + top] },
  };
}

const PARTS = {
  window: () => inBillet(makeMilled([rect(0, 0, 60, 45)], 8, [{ loops: [rect(15, 12, 45, 32, 4)], floor: 0 }])),
  'open slot': () => inBillet(makeMilled([rect(0, 0, 50, 36)], 14, [{ loops: [rect(-1, 14, 51, 22)], floor: 7 }])),
  'shelf and holes': () => inBillet(makeMilled([rect(0, 0, 60, 40, 5)], 14, [
    { loops: [rect(38, -1, 61, 41)], floor: 6 }, { loops: [circle(49, 20, 3)], floor: 0 }, { loops: [circle(18, 20, 5)], floor: 0 }])),
  'two pockets': () => inBillet(makeMilled([rect(0, 0, 70, 45)], 10, [
    { loops: [rect(5, 5, 42, 40, 5)], floor: 5 }, { loops: [rect(52, 8, 58, 37, 3)], floor: 6 }])),
  counterbore: () => inBillet(makeMilled([rect(0, 0, 40, 30)], 12, [
    { loops: [circle(20, 15, 6)], floor: 7 }, { loops: [circle(20, 15, 3)], floor: 0 }])),
  // a flat floor is not a drill's work, and an end mill does not go into a gap as wide as itself
  'shallow recesses and a narrow slot': () => inBillet(makeMilled([rect(0, 0, 60, 45)], 12, [
    { loops: [circle(12, 12, 5)], floor: 10 }, { loops: [circle(12, 32, 4)], floor: 9 }, { loops: [rect(28, 8, 52, 16, 4)], floor: 6 }])),
  // a counterbore that opens into a step by a mouth narrower than itself
  'counterbore in the edge of a step': () => inBillet(makeMilled([rect(0, 0, 60, 45)], 14, [
    { loops: [rect(36, -1, 61, 46)], floor: 8 }, { loops: [circle(31.5, 22, 6.25)], floor: 5 }])),
  // a slot that is deeper than the flutes of a cutter that goes in it are long
  'deep slot': () => inBillet(makeMilled([rect(0, 0, 44, 34)], 22, [{ loops: [rect(-1, 14, 45, 19.8)], floor: 3 }])),
  // the corners of the window are met from over the slot beside it, and there the shank has
  // the rim of the slot to clear as well
  'sharp window beside a slot': () => inBillet(makeMilled([rect(0, 0, 56, 40)], 9, [
    { loops: [rect(-1, 22, 57, 24.5)], floor: 2 }, { loops: [rect(12, 25.5, 34, 35)], floor: 0 }])),
  // the cutter for the slot has no business on the wall of the hole, three times as deep
  'narrow slot and a wide hole': () => inBillet(makeMilled([rect(0, 0, 48, 44)], 20, [
    { loops: [rect(-1, 6, 49, 8.5)], floor: 15.5 }, { loops: [circle(24, 26, 13)], floor: 7 }])),
  // one is milled for its flat floor and the other drilled, and they are one size
  'a recess and a hole of one size': () => inBillet(makeMilled([rect(0, 0, 44, 30)], 20, [
    { loops: [circle(12, 15, 4.25)], floor: 16 }, { loops: [circle(31, 15, 4.25)], floor: 0 }])),
  // the cutter made for the pocket is a small one, and not the one to cut the outline with
  'small pocket in a tall block': () => inBillet(makeMilled([rect(0, 0, 44, 34)], 22, [{ loops: [rect(12, 12, 31, 18, 2.9)], floor: 18 }]), { margin: 1, top: 0 }),
  // a spot drill and a drill, close under a wall
  'hole at the foot of a wall': () => inBillet(makeMilled([rect(0, 0, 44, 34)], 21, [
    { loops: [rect(12, -1, 45, 35)], floor: 12 }, { loops: [circle(14.8, 17, 2.75)], floor: 0 }])),
  // nothing of the billet stands round it
  'as large as its billet': () => inBillet(makeMilled([rect(0, 0, 50, 40)], 12, [
    { loops: [rect(30, -1, 51, 41)], floor: 6 }, { loops: [circle(14, 20, 3)], floor: 0 }]), { margin: 0 }),
  // the cutter made for the recess is not the one for a hole twice as wide and six times as deep
  'shallow recess beside a deep bore': () => inBillet(makeMilled([rect(0, 0, 66, 44)], 40, [
    { loops: [circle(22, 22, 12.5)], floor: 0 }, { loops: [circle(51, 22, 5.5)], floor: 34 }])),
  'chamfered plate': () => inBillet(makeChamfered(50, 36, 10, 1)),
  'ring with one broken edge': () => inBillet(makeRevolved([[8, 0], [18, 0], [18, 5], [15, 8], [8, 8], [8, 0]], 96)),
  ramp: () => inBillet(makeRamp(30, 24, 5)),
  dome: () => inBillet(makeRevolved([[0, 0], [16, 0], [16, 3], [14, 7], [11, 9.6], [6, 11.6], [0, 12.4]], 64)),
};

/**
 * Every ticked proposal, made the way the app makes it.
 *
 * @returns [{ id, type, tool, params, cl }] in running order
 */
function make(part, { rack = [], rackOnly = false, sizes = null } = {}) {
  const { proposals } = recogniseFeatures(part.mesh, { stock: part.stock, sizes });
  let tools = rack;
  const ops = [];
  for (const p of proposals.filter((q) => q.enabled)) {
    const got = toolForSpec(p.toolSpec, tools, { material: 'aluminium', machine: MILL, rackOnly });
    assert.ok(got.tool, `${p.id}: ${got.missing}`);
    if (got.created) tools = [...tools, got.tool];
    const { tool } = got;
    const params = {
      ...createOperation(p.opType).params,
      ...defaultParamsFor(p.opType, { stock: part.stock, modelBounds: part.bounds, tool }), ...p.params,
    };
    const op = { id: p.id, type: p.opType, tool, params, enabled: true };
    // what the app's regions-ui.js clearedByEarlier and facedByEarlier hand over
    const programs = (list) => list.map((o) => ({ cl: o.cl, tool: o.tool }));
    const before = programs(deductedBefore(op, [...ops, op]));
    const cl = generateToolpath({
      type: p.opType, name: p.id, tool, mesh: part.mesh, stock: part.stock, params, fixtures: [],
      earlier: ops.map(({ type, tool: t, params: q }) => ({ type, tool: t, params: q, enabled: true })),
      regions: before.length ? { include: [], avoid: [], before, edgePaths: [] } : null,
      faced: programs(facedBefore(op, [...ops, op])),
    });
    ops.push({ ...op, cl });
  }
  return ops;
}

/** The billet the operations leave, against the part: mm³ over it, and the deepest cut into it. */
function against(part, ops) {
  const sim = simulateRemoval({ stock: part.stock, ops, maxCells: 90_000, logEvents: false });
  const check = verifyRun({ sim, mesh: part.mesh, stock: part.stock, tolerance: 0.05 });
  const cell = sim.cellSize ** 2;
  return {
    left: check.excess.reduce((sum, mm) => sum + mm * cell, 0),
    gouge: check.worstGouge?.depth ?? check.gouge.reduce((a, b) => Math.max(a, b), 0),
    crash: sim.rapidCut,
    body: sim.bodyCut,
  };
}

for (const [name, build] of Object.entries(PARTS)) {
  test(`${name}: the operations proposed for it make it, and leave nothing behind`, () => {
    const part = build();
    const ops = make(part);
    for (const { id, cl } of ops) assert.ok(cl.count > 0, `${id} makes no moves: ${cl.notes.map((n) => n.text).join(' / ')}`);
    const { left, gouge, crash, body } = against(part, ops);
    const plan = ops.map((o) => `${o.id} ⌀${o.tool.diameter}`).join(', ');
    assert.ok(left < 12, `${left.toFixed(1)} mm³ left by ${plan}`);
    assert.ok(gouge < 0.06, `cut ${gouge.toFixed(3)} mm into the part by ${plan}`);
    assert.eq(crash.count, 0, `a rapid ${crash.depth.toFixed(2)} mm deep in metal in ${plan}`);
    assert.eq(body.count, 0, `a shank or a holder ${body.depth.toFixed(2)} mm deep in metal in ${plan}`);
  });
}

test('what stands open is roughed once and finished with the same cutter, and what is closed in is pocketed', () => {
  const types = (name) => recogniseFeatures(PARTS[name]().mesh, { stock: PARTS[name]().stock }).proposals.filter((p) => p.enabled).map((p) => p.opType);
  assert.eq(types('shelf and holes').join(), 'face,adaptive,parallel3d,contour2d,spot,drill,drill');
  assert.eq(types('two pockets').join(), 'face,pocket,pocket,contour2d', 'a large cutter, a small one for the slot, and the outline last');
  assert.eq(types('window').join(), 'face,pocket,contour2d');
});

test('a cutter has room in what it is sent into, a flat floor is milled, and nothing is proposed that has nothing to cut', () => {
  const plan = (name) => {
    const part = PARTS[name]();
    return recogniseFeatures(part.mesh, { stock: part.stock }).proposals.filter((p) => p.enabled);
  };
  const recess = plan('shallow recesses and a narrow slot');
  const mills = recess.filter((p) => p.opType === 'bore');
  assert.eq(mills.map((p) => p.label).join(' / '), 'Mill 1 shallow hole of ⌀8 / Mill 1 shallow hole of ⌀10');
  assert.ok(!recess.some((p) => p.opType === 'drill' || p.opType === 'spot'), recess.map((p) => p.id).join());
  const slot = recess.filter((p) => p.opType === 'pocket');
  assert.ok(slot.length > 0 && slot.every((p) => p.toolSpec.maxDiameter <= 7.2), `⌀${slot.map((p) => p.toolSpec.maxDiameter)} in a slot of 8`);
  assert.ok(!plan('as large as its billet').some((p) => p.id === 'outline'), 'no outline where there is no billet outside it');
});

test('two cutters where they are quicker than one: the small one only goes where the large one could not', () => {
  const part = PARTS['two pockets']();
  const minutes = (ops) => ops.reduce((sum, o) => sum + estimateSeconds(o.cl, 5000) / 60, 0);
  const planned = make(part).filter((o) => o.type === 'pocket');
  assert.eq(planned.length, 2);
  // the same pockets with the small cutter alone
  const small = planned[1].tool;
  const alone = generateToolpath({
    type: 'pocket', name: 'alone', tool: small, mesh: part.mesh, stock: part.stock, fixtures: [], regions: null,
    params: { ...planned[1].params, restMachining: false },
  });
  assert.ok(minutes(planned) < 0.7 * minutes([{ cl: alone }]), `${minutes(planned).toFixed(2)} min against ${minutes([{ cl: alone }]).toFixed(2)}`);
});

/** What the plan for a part takes, by the id of each operation. */
const cuttersOf = (ops) => Object.fromEntries(ops.map((o) => [o.id, o.tool.diameter]));

test('a bore gets the cutter that is quickest for it, and not the one that was made for a smaller one', () => {
  const part = PARTS['shallow recess beside a deep bore']();
  const ops = make(part);
  const sizes = cuttersOf(ops);
  assert.ok(sizes['bore-11'] < 8 && sizes['bore-25'] === 12, JSON.stringify(sizes));
  const bore = ops.find((o) => o.id === 'bore-25');
  const slow = generateToolpath({
    type: 'bore', name: 'slow', tool: ops.find((o) => o.id === 'bore-11').tool, mesh: part.mesh, stock: part.stock, fixtures: [],
    regions: null, params: bore.params,
  });
  const ratio = estimateSeconds(bore.cl, 5000) / estimateSeconds(slow, 5000);
  assert.ok(ratio < 0.6, `${ratio.toFixed(2)} of the time the smaller cutter takes`);
  // 40mm down a hole it has to have flutes or a neck all the way: the shank goes round with it
  assert.ok(!shankRubs(bore.tool, 40), `${bore.tool.name}, ${bore.tool.fluteLength} of flutes`);
  assert.ok(!bore.cl.notes.some((n) => /rubs/.test(n.text)), bore.cl.notes.map((n) => n.text).join(' / '));
});

test('a large cutter for the outline where it pays, and the one of the pockets where it does not', () => {
  const plate = (thick) => inBillet(makeMilled([rect(0, 0, 50, 36)], thick, [
    { loops: [rect(12, 12, 38, 17, 2.2)], floor: thick / 2 }]), { top: 0 });
  const thin = cuttersOf(make(plate(2)));
  const thick = cuttersOf(make(plate(12)));
  assert.ok(thin.outline === thin.pocket, `2mm: ${JSON.stringify(thin)}`);
  assert.ok(thick.outline === 12 && thick.pocket < 5, `12mm: ${JSON.stringify(thick)}`);
});

test('a recess of ⌀3 is not picked out with a ⌀1, and a gap a cutter goes in is not gone over with a smaller one', () => {
  const recess = make(inBillet(makeMilled([rect(0, 0, 30, 24)], 10, [{ loops: [circle(15, 12, 1.5)], floor: 8 }])));
  assert.eq(cuttersOf(recess)['bore-3'], 2);
  const slot = make(inBillet(makeMilled([rect(0, 0, 50, 36)], 8, [{ loops: [rect(12, 14, 36, 19.5, 2.7)], floor: 3 }])));
  assert.eq(slot.filter((o) => o.type === 'pocket').map((o) => o.tool.diameter).join(), '5');
});

test('the small cutter for a slot stays in it: not on the wall of the hole beside it, nor deeper than the slot', () => {
  // the hole has 48 sides, and the ⌀12 on its way round leaves 0.02mm in each of the corners
  const ops = make(PARTS['narrow slot and a wide hole']());
  const small = ops.find((o) => o.id.startsWith('rest-'));
  assert.eq(small.params.bottomZ, 15.5);
  const { cl } = small;
  let inSlot = 0;
  let inHole = 0;
  for (let i = 0; i < cl.count; i++) {
    const [op, x, y] = cl.moves.subarray(i * MOVE_STRIDE, i * MOVE_STRIDE + 3);
    if (op !== OP.LINE) continue;
    if (Math.hypot(x - 24, y - 26) < 13) inHole++; else if (y > 6 && y < 8.5) inSlot++;
  }
  assert.ok(inSlot > 0 && inHole === 0, `${inSlot} moves in the slot and ${inHole} in the hole`);
});

test('a plan for somebody’s own cutters uses those, and says which gap none of them goes down', () => {
  const part = PARTS['two pockets']();
  const own = (diameter, number) => Object.assign(createTool('flat'), { number, diameter, spindleRpm: 8000, feedCut: 800, feedPlunge: 250 });
  const rack = [own(10, 1), own(4, 2)];
  const ops = make(part, { rack, rackOnly: true, sizes: [10, 4] });
  assert.eq([...new Set(ops.map((o) => o.tool.diameter))].sort().join(), '10,4');
  assert.ok(against(part, ops).left < 12);
  // with only the large one the slot stays, and the list says what it would take
  const { proposals } = recogniseFeatures(part.mesh, { stock: part.stock, sizes: [10] });
  const rest = proposals.find((p) => p.id.startsWith('rest-'));
  const got = toolForSpec(rest.toolSpec, [rack[0]], { rackOnly: true });
  assert.eq(got.tool, null);
  assert.ok(/⌀5 or under/.test(got.missing), got.missing);
});

test('and only the ones long enough for it: a short cutter is passed over, or said to be missing', () => {
  const part = PARTS['deep slot']();
  const own = (diameter, number, flute, shank) => Object.assign(createTool('flat'), {
    number, diameter, fluteLength: flute, shank: [{ diameter: shank, length: 40 }], spindleRpm: 8000, feedCut: 800, feedPlunge: 250,
  });
  const sizesOf = (rack) => rack.map((t) => ({ diameter: t.diameter, reach: reachCheck(t, Infinity).maxDepth }));
  // the 5 goes in the slot, and its ⌀6 shank is at the rim 15mm down; the 4 is that wide all the way up
  const rack = [own(12, 1, 30, 12), own(5, 2, 15, 6), own(4, 3, 12, 4)];
  const ops = make(part, { rack, rackOnly: true, sizes: sizesOf(rack) });
  assert.eq([...new Set(ops.map((o) => o.tool.diameter))].sort((a, b) => a - b).join(), '4,12');
  const { left, body } = against(part, ops);
  assert.ok(left < 12 && body.count === 0, `${left.toFixed(1)} mm³ left, ${body.count} with the shank in the metal`);
  const short = rack.slice(0, 2);
  const rest = recogniseFeatures(part.mesh, { stock: part.stock, sizes: sizesOf(short) }).proposals.find((p) => p.id.startsWith('rest-'));
  const got = toolForSpec(rest.toolSpec, short, { rackOnly: true });
  assert.ok(!got.tool && /⌀5 or under that goes 19 mm deep/.test(got.missing), got.missing ?? got.tool.name);
});

test('a counterbore is milled flat, after one spot and the drill that goes on down from it', () => {
  const part = PARTS.counterbore();
  const ops = make(part);
  assert.eq(ops.map((o) => o.id).join(), 'face,spot,drill-6,bore-12,outline');
  const spots = [];
  const { moves } = ops[1].cl;
  for (let i = 0; i < moves.length; i += MOVE_STRIDE) if (moves[i] === OP.DRILL) spots.push(moves[i + 3]);
  assert.eq(spots.length, 1, `one spot, not one in the metal under it as well: ${spots}`);
  assert.ok(spots[0] > 12 - 4, `on the face: Z${spots[0]}`);
});

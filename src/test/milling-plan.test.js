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
import { depthLevelsFor } from '../engine/stock.js';
import { deductedBefore, clearedStack } from '../engine/rest.js';
import { generateToolpath, estimateSeconds } from '../engine/toolpath.js';
import { simulateRemoval } from '../engine/simulate.js';
import { verifyRun } from '../engine/verify.js';
import { OP, MOVE_STRIDE } from '../engine/cl.js';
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
  // nothing of the billet stands round it
  'as large as its billet': () => inBillet(makeMilled([rect(0, 0, 50, 40)], 12, [
    { loops: [rect(30, -1, 51, 41)], floor: 6 }, { loops: [circle(14, 20, 3)], floor: 0 }]), { margin: 0 }),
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
    // what the app's regions-ui.js clearedByEarlier hands over
    const levels = new Set(depthLevelsFor(params, part.mesh, tool));
    if (p.opType === 'adaptive') {
      for (const z of depthLevelsFor({ ...params, stepdown: params.stepUp * tool.diameter }, part.mesh, tool)) levels.add(z);
    }
    const before = deductedBefore(op, [...ops, op]).map((o) => ({ cl: o.cl, tool: o.tool }));
    const cleared = before.length ? clearedStack(before, [...levels], { tolerance: params.tolerance, stock: part.stock }) : [];
    const cl = generateToolpath({
      type: p.opType, name: p.id, tool, mesh: part.mesh, stock: part.stock, params, fixtures: [],
      earlier: ops.map(({ type, tool: t, params: q }) => ({ type, tool: t, params: q, enabled: true })),
      regions: cleared.length ? { include: [], avoid: [], cleared, edgePaths: [] } : null,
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
  };
}

for (const [name, build] of Object.entries(PARTS)) {
  test(`${name}: the operations proposed for it make it, and leave nothing behind`, () => {
    const part = build();
    const ops = make(part);
    for (const { id, cl } of ops) assert.ok(cl.count > 0, `${id} makes no moves: ${cl.notes.map((n) => n.text).join(' / ')}`);
    const { left, gouge, crash } = against(part, ops);
    const plan = ops.map((o) => `${o.id} ⌀${o.tool.diameter}`).join(', ');
    assert.ok(left < 12, `${left.toFixed(1)} mm³ left by ${plan}`);
    assert.ok(gouge < 0.06, `cut ${gouge.toFixed(3)} mm into the part by ${plan}`);
    assert.eq(crash.count, 0, `a rapid ${crash.depth.toFixed(2)} mm deep in metal in ${plan}`);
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

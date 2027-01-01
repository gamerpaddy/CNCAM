// A turned part, from its shape to the operations that make it, and from those to
// what comes off the lathe.
//
// The proposals are checked by cutting them: every one gets the cutter it asked for,
// makes its path the way the app does, and the bar it all leaves is laid against the
// part. A plan that reads well and leaves a groove unopened, or a blade through the
// skin of the bar at rapid, looks the same on the checklist as a good one.

import { test, assert } from './runner.js';
import { recogniseTurned } from '../engine/turned-features.js';
import { computeStock, deriveCylinder, barDiameter } from '../engine/stock.js';
import { chuckFixtureFor, fitChuckToStock } from '../engine/fixtures.js';
import { generateToolpath } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { simulateTurning, SimulationPlayback } from '../engine/simulate.js';
import { turningProfile, boreProfile, radiusAtZ } from '../engine/lathe.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import { suitsStrategy } from '../engine/tool-match.js';
import { computeBounds, mergeMeshes } from '../geom/mesh.js';
import { createOperation, createTool } from '../doc/schema.js';
import { createMachine } from '../doc/machines.js';
import { toolForSpec, cutterFor } from '../doc/feature-tools.js';
import { allPresets, toolFromPreset, suggestCutting } from '../doc/tool-library.js';
import { makeBox, makeRevolved } from './fixtures.js';

const ROUND = 96;
const LATHE = createMachine({ kind: 'turn' });
const library = (...names) => names.map((name, i) => {
  const preset = allPresets().find((t) => t.name === name);
  assert.ok(preset, `the library has no ${name}`);
  return toolFromPreset(preset, i + 1);
});

/** The bar the app would put round this part, in the chuck it would put it in. */
function held(mesh, { jaws = null } = {}) {
  const bounds = computeBounds(mesh.positions);
  const stock = computeStock([mesh], { kind: 'cylinder', cylinder: deriveCylinder([mesh]) }, 'turn');
  const chuck = chuckFixtureFor(LATHE);
  fitChuckToStock(chuck, stock, bounds, LATHE);
  if (jaws !== null) chuck.faceZ = jaws - chuck.jawLength;
  return { mesh, bounds, stock, fixtures: [chuck] };
}

const read = (mesh, options = {}) => {
  const job = held(mesh, options);
  return { job, ...recogniseTurned(mesh, { ...job, ...options }) };
};
const types = (r) => r.proposals.filter((p) => p.enabled).map((p) => p.opType).join(' ');
const the = (r, type, n = 0) => r.proposals.filter((p) => p.opType === type)[n];
const said = (r, what) => assert.ok(r.warnings.some((w) => what.test(w)), `nothing about ${what} in: ${r.warnings.join(' / ')}`);

/** Make every ticked proposal and cut it: the paths, and the bar against the part. */
function make({ job, proposals }, { rack = [], rackOnly = false } = {}) {
  let tools = rack;
  const earlier = [];
  const made = [];
  for (const p of proposals.filter((q) => q.enabled)) {
    const got = toolForSpec(p.toolSpec, tools, { material: 'mild-steel', machine: LATHE, rackOnly });
    if (!got.tool) { made.push({ p, missing: got.missing }); continue; }
    assert.ok(suitsStrategy(p.opType, got.tool) || p.helper, `${p.opType} was given a ${got.tool.type}`);
    if (got.created) tools = [...tools, got.tool];
    const params = {
      ...createOperation(p.opType).params,
      ...defaultParamsFor(p.opType, { stock: job.stock, modelBounds: job.bounds, tool: got.tool }),
      ...p.params,
    };
    const cl = generateToolpath({
      type: p.opType, tool: got.tool, mesh: job.mesh, stock: job.stock, params, fixtures: job.fixtures, earlier: [...earlier],
    });
    earlier.push({ type: p.opType, tool: got.tool, params });
    made.push({ p, cl, tool: got.tool, params });
  }
  const cut = made.filter((m) => m.cl);
  const sim = simulateTurning({
    bar: { radius: barDiameter(job.stock) / 2, innerRadius: 0, zMin: job.stock.min[2], zMax: job.stock.max[2] },
    ops: cut, samples: 4000,
  });
  const play = new SimulationPlayback(sim);
  play.seek(sim.stepCount);
  return { made, tools, sim, ...compare(play.current, sim, job) };
}

/** The most that is left on the part and cut out of it, outside and in the bore, mm. */
function compare(grid, sim, { mesh, bounds }) {
  const outside = turningProfile(mesh, { samples: 600, maxStep: 0.02 });
  const inside = boreProfile(mesh, { samples: 600, maxStep: 0.02 });
  const out = { left: 0, cut: 0, boreLeft: 0, boreCut: 0 };
  for (let i = 0; i < sim.count; i++) {
    const z = sim.zMin + i * sim.dz;
    if (z < bounds.min[2] + 0.05 || z > bounds.max[2] - 0.05) continue;
    // a face is a step in both, and half a cell either way is not a fault of either
    const near = (p) => [-0.05, -0.025, 0, 0.025, 0.05].map((d) => radiusAtZ(p, Math.min(bounds.max[2], Math.max(bounds.min[2], z + d))));
    const at = { od: grid[i], id: grid[sim.count + i] };
    const od = near(outside);
    const id = near(inside);
    out.left = Math.max(out.left, at.od - Math.max(...od));
    out.cut = Math.max(out.cut, Math.min(...od) - at.od);
    out.boreLeft = Math.max(out.boreLeft, Math.min(...id) - at.id);
    out.boreCut = Math.max(out.boreCut, at.id - Math.max(...id));
  }
  return out;
}

const warningsOf = (job) => job.made.flatMap((m) => (m.cl?.notes ?? []).filter((n) => n.level !== 'info').map((n) => `${m.p.opType}: ${n.text}`));

/**
 * A stub shaft: ⌀20 to a relief, ⌀30 behind it, and down the end a ⌀8 hole that
 * opens out to ⌀14.
 */
const stubShaft = () => makeRevolved([
  [0, 0], [15, 0], [15, 36], [8, 36], [8, 40], [10, 40], [10, 60], [7, 60], [7, 48], [4, 48], [4, 35], [0, 32.6],
], ROUND);

// --- the plan ------------------------------------------------------------------

test('a stub shaft is read as what a turner would do about it, in that order', () => {
  const r = read(stubShaft());
  assert.eq(types(r), 'turnFace turnDrill turnDrill turnRough turnBore turnGroove turnFinish turnPart');
  assert.eq(r.warnings.length, 0, r.warnings.join(' / '));
  assert.eq(the(r, 'turnDrill').name, 'Centre drill');
  assert.eq(the(r, 'turnDrill', 1).toolSpec.diameter, 8);
  assert.close(the(r, 'turnDrill', 1).params.bottomZ, 32.6, 0.02, 'to the point of the cone');
  assert.close(the(r, 'turnBore').params.bottomZ, 48, 0.01);
  const groove = the(r, 'turnGroove').params;
  assert.eq([groove.bottomZ, groove.topZ, groove.grooveRadius].join(), '36,40,8', 'the drawing\'s own numbers, not the samples\'');
  const thread = the(r, 'turnThread');
  assert.eq(thread.enabled, false, 'a thread is a guess, and offered as one');
  assert.eq(thread.params.threadPitch, 2.5, 'M20, at the coarsest the relief clears');
  assert.ok(/⌀31 bar|⌀31/.test(r.summary), r.summary);
});

test('and made that way it is the part: to size, not cut into, and nothing rapids through metal', () => {
  const done = make(read(stubShaft()));
  assert.ok(done.left < 0.02, `${done.left} left on the outside`);
  assert.ok(done.cut < 0.02, `${done.cut} cut into the outside`);
  // (the corner at the bottom of the bore keeps the nose of the bar that cut it)
  assert.ok(done.boreLeft < 0.22, `${done.boreLeft} left in the bore`);
  // (a cone is read as closed from where it is 0.2 wide, a tenth short of its point)
  assert.ok(done.boreCut < 0.13, `${done.boreCut} cut into the bore`);
  assert.eq(done.sim.rapidCut.count, 0);
  assert.eq(warningsOf(done).join(' / '), '', 'nothing to say about any of it');
  assert.ok(done.tools.length <= 7, `${done.tools.length} cutters`);
  assert.eq(new Set(done.tools.map((t) => t.number)).size, done.tools.length, 'each with a number of its own');
  assert.ok(done.tools.every((t) => t.suggested));
});

test('a bored bush: drilled under, opened, bored through to size and parted off at the bore', () => {
  const r = read(makeRevolved([[12.5, 0], [20, 0], [20, 30], [12.5, 30], [12.5, 0]], ROUND));
  assert.eq(types(r), 'turnFace turnDrill turnDrill turnBore turnFinish turnPart', 'half a millimetre outside is one pass, not a roughing');
  assert.eq(the(r, 'turnDrill', 1).toolSpec.diameter, 20);
  assert.ok(the(r, 'turnDrill', 1).params.bottomZ < -5, 'the whole of the drill goes past the far face');
  assert.close(the(r, 'turnPart').params.partOffRadius, 12.2, 0.02);
  const done = make(r);
  for (const k of ['left', 'cut', 'boreLeft', 'boreCut']) assert.ok(done[k] < 0.02, `${k} ${done[k]}`);
  assert.eq(done.sim.rapidCut.count, 0);
});

test('what this end of the bar cannot have is said, and left alone', () => {
  // smaller behind its widest
  const flange = read(makeRevolved([[0, 0], [10, 0], [10, 20], [20, 20], [20, 28], [12, 28], [12, 60], [0, 60]], ROUND));
  said(flange, /behind the ⌀40, from Z20 to Z0/);
  assert.eq(the(flange, 'turnFinish').params.bottomZ, 20);
  // …but a broken edge at the back is not a second side
  const pin = read(makeRevolved([[0, 0], [4, 0], [5, 1], [5, 39], [4, 40], [0, 40]], ROUND));
  said(pin, /back edge/);
  assert.eq(the(pin, 'turnFinish').params.bottomZ, 0);
  // jaws over the part
  const gripped = read(stubShaft(), { jaws: 12 });
  said(gripped, /holds the part as far as Z12/);
  for (const p of gripped.proposals.filter((q) => q.opType !== 'turnDrill')) {
    assert.ok((p.params.bottomZ ?? Infinity) >= 12 || p.opType === 'turnThread', `${p.opType} goes to Z${p.params.bottomZ}`);
  }
  assert.eq(the(gripped, 'turnPart'), undefined, 'and there is no bar to part it in');
  // a hole at the chuck end
  said(read(makeRevolved([[6, 0], [15, 0], [15, 40], [0, 40], [0, 20], [6, 20], [6, 0]], ROUND)), /opens at the chuck end only/);
});

test('a groove inside the bore gets a blade that goes down the hole', () => {
  const r = read(makeRevolved([[6, 0], [22, 0], [22, 50], [10, 50], [10, 28], [11.5, 28], [11.5, 25], [6, 25], [6, 0]], ROUND));
  const groove = the(r, 'turnGroove');
  assert.eq(groove.params.grooveInternal, true);
  assert.eq([groove.params.bottomZ, groove.params.topZ, groove.params.grooveRadius].join(), '25,28,11.5');
  const done = make(r);
  const blade = done.made.find((m) => m.p === groove).tool;
  assert.ok(blade.minBore > 0 && blade.minBore <= 20, `it goes into a ⌀${blade.minBore}`);
  assert.ok(done.boreLeft < 0.02 && done.boreCut < 0.02, `${done.boreLeft} left, ${done.boreCut} cut in`);
  assert.eq(done.sim.rapidCut.count, 0);
});

test('a part that is not round about the spindle is not proposed for without a word', () => {
  said(read(makeBox(20, 30, 40)), /not round about the spindle axis/);
  const shifted = makeRevolved([[0, 0], [10, 0], [10, 40], [0, 40]], ROUND);
  shifted.positions = shifted.positions.map((v, i) => (i % 3 === 0 ? v + 3 : v));
  said(read(shifted), /not round about the spindle axis/);
  // a hex is a revolve in six
  const hex = read(mergeMeshes([
    makeRevolved([[0, 0], [12, 0], [12, 10], [0, 10]], 6), makeRevolved([[0, 10], [8, 10], [8, 40], [0, 40]], ROUND),
  ]));
  said(hex, /not round from Z10 to Z0/);
  for (const sides of [12, 24]) {
    const coarse = read(makeRevolved([[0, 0], [10, 0], [10, 40], [0, 40]], sides));
    assert.ok(!coarse.warnings.some((w) => /round/.test(w)), `a ${sides}-sided mesh of a round bar is a round bar`);
  }
});

test('what the setup already does is left out, and a centre drilled hole is not a drilled one', () => {
  const mesh = stubShaft();
  const again = read(mesh, {
    existing: [
      { type: 'turnFace' }, { type: 'turnDrill', centre: true }, { type: 'turnRough' },
      { type: 'turnGroove', topZ: 40, bottomZ: 36 }, { type: 'turnPart' },
    ],
  });
  assert.eq(types(again), 'turnDrill turnBore turnFinish', 'the drill is still to do');
  assert.ok(/already has a facing pass/.test(again.summary), again.summary);
  assert.eq(types(read(mesh, { existing: [{ type: 'turnDrill' }] })).includes('turnDrill'), false);
  assert.ok(types(read(mesh, { existing: [{ type: 'turnGroove', topZ: 40, bottomZ: 36, internal: true }] })).includes('turnGroove'),
    'a groove in the bore at the same Z is another groove');
});

test('no part, and a bar the size of the part, are told, not thrown', () => {
  said(recogniseTurned(null), /import a model/);
  const mesh = makeRevolved([[0, 0], [10, 0], [10, 40], [0, 40]], ROUND);
  const stock = computeStock([mesh], { kind: 'cylinder', cylinder: { diameter: 20, length: 40, z: 0 } }, 'turn');
  const r = recogniseTurned(mesh, { stock });
  assert.eq(r.proposals.filter((p) => p.opType !== 'turnPart').length, 0, types(r));
});

// --- the cutters ----------------------------------------------------------------

test('a lathe with tools of its own is held to them, and what is missing is said', () => {
  const rack = library('CNMG 120408 rougher', 'DCMT 070204 finishing', '10mm spot drill 90°', '3mm parting blade',
    'S08K CCMT 04 bar ⌀8', '8mm drill');
  const r = read(stubShaft());
  const done = make(r, { rack, rackOnly: true });
  assert.eq(done.tools.length, rack.length, 'nothing is made');
  const toolOf = (type, n = 0) => done.made.filter((m) => m.p.opType === type)[n];
  assert.eq(toolOf('turnRough').tool.name, 'CNMG 120408 rougher');
  assert.eq(toolOf('turnFinish').tool.name, 'DCMT 070204 finishing');
  assert.eq(toolOf('turnDrill', 1).tool.diameter, 8);
  assert.eq(toolOf('turnGroove').tool.name, '3mm parting blade');
  assert.ok(/boring bar/.test(toolOf('turnBore').missing), 'a ⌀10 bar does not go into a ⌀8 hole');
  assert.eq(toolOf('turnPart').tool.name, '3mm parting blade', 'and it reaches the middle of a ⌀31 bar');
  assert.ok(done.left < 0.05 && done.cut < 0.02, `${done.left} left, ${done.cut} cut in`);
  assert.eq(done.sim.rapidCut.count, 0);
});

test('a blade that does not reach the middle of the bar is not the one to part it off with', () => {
  const spec = { family: 'parting', width: 3, maxWidth: 4, reach: 30, makeReach: 30, workDiameter: 60 };
  assert.eq(toolForSpec(spec, library('3mm parting blade'), { machine: LATHE, rackOnly: true }).tool, null);
  const made = toolForSpec(spec, [], { machine: LATHE, material: 'mild-steel' }).tool;
  assert.ok(made.maxDepth >= 31);
});

test('an operation added by hand gets the drill the hole wants, not the centre drill in front of it', () => {
  const { proposals } = read(stubShaft());
  const { tool } = cutterFor('turnDrill', [], { material: 'mild-steel', machine: LATHE, proposals });
  assert.eq(tool.type, 'drill');
  assert.eq(tool.diameter, 8);
});

test('a lathe\'s speed goes by the bar and its feed by the nose', () => {
  const at = (over) => suggestCutting({ type: 'turning', diameter: 12.7, material: 'mild-steel', ...over });
  const big = at({ workDiameter: 60 });
  const small = at({ workDiameter: 20 });
  assert.close(small.spindleRpm / big.spindleRpm, 3, 0.1);
  const rough = at({ workDiameter: 40, noseRadius: 0.8 });
  const finish = at({ workDiameter: 40, noseRadius: 0.4 });
  assert.close(rough.feedCut / rough.spindleRpm, 0.2, 0.01, 'a quarter of the nose a turn');
  assert.close(finish.feedCut / finish.spindleRpm, 0.1, 0.01);
  assert.eq(barDiameter(held(stubShaft()).stock), 31);
  assert.eq(barDiameter({ kind: 'box' }), 0);
});

// --- grooves -------------------------------------------------------------------

const PULLEY = [[0, 0], [25, 0], [25, 4], [15, 7.44], [15, 12.56], [25, 16], [25, 20], [0, 20]];

test('the blade follows the sides of a groove that is not square', () => {
  const shapes = {
    pulley: PULLEY,
    undercut: [[0, 0], [15, 0], [15, 20], [9, 20], [9, 23], [10, 24.7], [10, 50], [0, 50]],
    'two valleys': [[0, 0], [20, 0], [20, 5], [14, 9], [14, 13], [17, 15], [17, 17], [13, 20], [13, 24], [20, 28], [20, 35], [0, 35]],
  };
  for (const [name, outline] of Object.entries(shapes)) {
    const done = make(read(makeRevolved(outline, ROUND)));
    assert.ok(done.cut < 0.03, `${name}: ${done.cut} cut into the part`);
    assert.ok(done.left < 0.05, `${name}: ${done.left} left on it`);
    assert.eq(done.sim.rapidCut.count, 0, name);
  }
});

test('a groove deeper than the part has there is one the part does not have, and is cut as it was typed', () => {
  const job = held(makeRevolved([[0, 0], [10, 0], [10, 20], [8, 30], [8, 50], [0, 50]], ROUND));
  const [blade] = library('3mm parting blade');
  const cl = generateToolpath({
    type: 'turnGroove', tool: blade, ...job, earlier: [],
    params: { ...createOperation('turnGroove').params, topZ: 31, bottomZ: 19, grooveRadius: 6 },
  });
  let least = Infinity;
  let most = 0;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (op !== OP.LINE || feed === FEED.RAPID) return;
    least = Math.min(least, x);
    if (feed === FEED.PLUNGE) most = Math.max(most, x);
  });
  assert.close(least, 6, 1e-6);
  assert.ok(!cl.notes.some((n) => /not square/.test(n.text)));
});

test('a blade starts from the metal that is there: the bar where nothing has turned it, the part where something has', () => {
  const job = held(makeRevolved([[0, 0], [15, 0], [15, 20], [8, 20], [8, 24], [10, 24], [10, 50], [0, 50]], ROUND));
  const [blade] = library('3mm parting blade');
  const params = { ...createOperation('turnGroove').params, topZ: 24, bottomZ: 20, grooveRadius: 8 };
  const highest = (earlier) => {
    const cl = generateToolpath({ type: 'turnGroove', tool: blade, ...job, params, earlier });
    const sim = simulateTurning({
      bar: { radius: 15.5, innerRadius: 0, zMin: job.stock.min[2], zMax: job.stock.max[2] }, ops: [{ cl, tool: blade }], samples: 2000,
    });
    let from = 0;
    let last = null;
    eachMove(cl, (op, x, y, z, i, j, k, feed) => {
      if (op === OP.LINE && feed === FEED.PLUNGE && last?.feed === FEED.RAPID) from = Math.max(from, last.x);
      last = { x, feed };
    });
    return { from, rapids: sim.rapidCut.count };
  };
  const raw = highest([]);
  assert.ok(raw.from >= 15.5, `it starts at ⌀${2 * raw.from} on a ⌀31 bar`);
  assert.eq(raw.rapids, 0, 'and does not come through the skin of it at rapid');
  const roughed = highest([{ type: 'turnRough', params: { topZ: 50, bottomZ: 0, stockToLeave: 0.3, stepdown: 1.5 } }]);
  assert.ok(roughed.from < 16 && roughed.from >= 15.3, `beside a ⌀30 shoulder it starts over the shoulder: ${roughed.from}`);
  // …and not over a roughing that never came this far
  const short = highest([{ type: 'turnRough', params: { topZ: 50, bottomZ: 30, stockToLeave: 0.3, stepdown: 1.5 } }]);
  assert.ok(short.from >= 15.5);
});

// --- the bar as it is drawn ------------------------------------------------------

test('a drilled hole is simulated with the point the drill has', () => {
  const [drill] = library('10mm drill');
  const job = held(makeRevolved([[0, 0], [15, 0], [15, 50], [0, 50]], ROUND));
  const cl = generateToolpath({
    type: 'turnDrill', tool: drill, ...job, params: { ...createOperation('turnDrill').params, topZ: 50, bottomZ: 20 },
  });
  const sim = simulateTurning({
    bar: { radius: 15.5, innerRadius: 0, zMin: job.stock.min[2], zMax: job.stock.max[2] }, ops: [{ cl, tool: drill }], samples: 3000,
  });
  const play = new SimulationPlayback(sim);
  play.seek(sim.stepCount);
  const boreAt = (z) => play.current[sim.count + Math.round((z - sim.zMin) / sim.dz)];
  const point = 5 / Math.tan((118 / 2) * (Math.PI / 180));
  assert.close(boreAt(20 + point + 0.2), 5, 1e-4, 'full size behind the point');
  assert.close(boreAt(20 + point / 2), 2.5, 0.05, 'half way up it, half the size');
  assert.close(boreAt(19.8), 0, 1e-6, 'and nothing past the tip');
});

// --- added by hand ---------------------------------------------------------------

test('a cutter for the outside is not sent down a hole, nor one for a hole along the outside', () => {
  const [outer, inner] = library('3mm parting blade', '3mm internal grooving');
  const outside = { family: 'parting', width: 3, maxWidth: 4, reach: 3, makeReach: 3 };
  const inside = { ...outside, internal: true, hole: 20 };
  assert.eq(toolForSpec(outside, [inner, outer], { rackOnly: true }).tool, outer);
  assert.eq(toolForSpec(inside, [outer, inner], { rackOnly: true }).tool, inner);
  assert.eq(toolForSpec({ ...inside, hole: 12 }, [outer, inner], { rackOnly: true }).tool, null, 'it needs a ⌀16');
  assert.eq(createTool('parting').minBore > 0, false);
});

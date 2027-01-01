// What a facing pass took off is off for every operation after it: where they come
// down to, what they travel over, and when they have to be made again.

import { test, assert } from './runner.js';
import { generateToolpath } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { billetTopAfter, facedBefore, programsBefore } from '../engine/rest.js';
import { estimateSeconds } from '../engine/motion.js';
import { simulateRemoval } from '../engine/simulate.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import { computeBounds } from '../geom/mesh.js';
import { Document } from '../doc/document.js';
import { createSetup, createOperation, createTool } from '../doc/schema.js';
import { opFingerprint } from '../app/op-status.js';
import { makeProgramActions } from '../app/actions/program.js';
import { makeMilled, rectLoop, circleLoop } from './fixtures.js';

const FLAT = {
  number: 1, type: 'flat', diameter: 12, fluteLength: 30, spindleRpm: 8000, feedCut: 1200, feedPlunge: 400,
};
const SMALL = { ...FLAT, number: 2, diameter: 6, fluteLength: 20, feedCut: 700, feedPlunge: 250 };

/** A plate with a pocket, two holes and a slot through it, 4mm of billet standing on it. */
const PLATE = (() => {
  const mesh = makeMilled([rectLoop(0, 0, 70, 50)], 15, [
    { loops: [rectLoop(8, 8, 32, 30, 4)], floor: 8 },
    { loops: [circleLoop(50, 15, 5)], floor: 0 },
    { loops: [circleLoop(50, 32, 5)], floor: 0 },
    { loops: [rectLoop(-1, 38, 71, 45)], floor: 11 },
  ]);
  const bounds = computeBounds(mesh.positions);
  return { mesh, bounds, stock: { kind: 'box', min: [-2, -2, 0], max: [72, 52, 19] } };
})();

const run = (type, tool, over = {}, given = {}) => ({
  tool,
  cl: generateToolpath({
    type, name: type, tool, mesh: PLATE.mesh, stock: PLATE.stock, fixtures: [], regions: null,
    params: { ...defaultParamsFor(type, { stock: PLATE.stock, modelBounds: PLATE.bounds, tool }), ...over },
    ...given,
  }),
});
const program = ({ cl, tool }) => ({ cl: { moves: cl.moves, count: cl.count }, tool });
const topAfter = (...passes) => billetTopAfter(PLATE.stock, passes.map(program));

test('the top of the billet is where a facing pass took the whole of it', () => {
  assert.close(topAfter(run('face', FLAT)), 15, 1e-4);
  assert.close(topAfter(run('face', FLAT, { stockToLeave: 0.3 })), 15.3, 1e-4, 'what it leaves is still there');
  assert.close(topAfter(run('face', FLAT, { bottomZ: 17 }), run('face', FLAT)), 15, 1e-4, 'the lowest of two');
  assert.close(topAfter(run('face', FLAT, { stepdown: 1 })), 15, 1e-4, 'taken in steps');
  assert.close(topAfter(run('face', FLAT, { angleDeg: 30 })), 15, 1e-4, 'at an angle');
  assert.eq(topAfter(), 19, 'nothing faced it');
  // the corner of a bull nose stands between two rows that far apart, and a ball leaves itself
  const bull = { ...FLAT, type: 'bull', cornerRadius: 2 };
  assert.close(topAfter(run('face', bull, { stepover: 0.5 })), 15, 1e-4);
  assert.close(topAfter(run('face', bull, { stepover: 0.9 })), 17, 1e-4);
  assert.close(topAfter(run('face', { ...SMALL, type: 'ball' }, { stepover: 0.5 })), 18, 1e-3);
});

test('a facing pass that left some of the billet standing has not lowered it', () => {
  const held = (regions) => topAfter(run('face', FLAT, {}, { regions: { include: [], avoid: [], cleared: [], edgePaths: [], ...regions } }));
  assert.eq(held({ include: [rectLoop(-2, -2, 40, 52)] }), 19, 'only half of it was picked');
  assert.eq(held({ avoid: [rectLoop(60, 20, 90, 30)] }), 19, 'a clamp stands on it');
  assert.close(held({ avoid: [rectLoop(100, 20, 130, 30)] }), 15, 1e-4, 'one that is not in the way is no matter');
});

/** Every milling operation there is on this part, by what it takes to run it. */
const AFTER = {
  pocket: [SMALL],
  clear2d: [FLAT],
  adaptive: [FLAT],
  contour2d: [FLAT],
  slot: [SMALL, { slotWidth: 7 }],
  bore: [SMALL],
  spot: [{ ...SMALL, type: 'spot', tipAngle: 90 }],
  drill: [{ ...SMALL, type: 'drill', diameter: 10, tipAngle: 118, fluteLength: 60 }],
  tap: [{ ...SMALL, type: 'tap', diameter: 12, pitch: 1.75, fluteLength: 40 }, { diameterTol: 1 }],
  threadMill: [{ ...SMALL, type: 'threadmill', diameter: 6, pitch: 1.5, fluteLength: 20 }, { threadDiameter: 11.5, threadPitch: 1.5 }],
  chamfer: [{ ...SMALL, type: 'chamfer', tipAngle: 90 }],
  engrave: [{ ...SMALL, type: 'chamfer', tipAngle: 60 }],
  waterline: [{ ...SMALL, type: 'ball' }],
  parallel3d: [{ ...SMALL, type: 'ball' }],
  scallop: [{ ...SMALL, type: 'ball' }],
};

test('after a facing pass nothing comes down through the metal it took off, and nothing rapids into what is left', () => {
  const face = run('face', FLAT);
  const faced = [program(face)];
  for (const [type, [tool, over]] of Object.entries(AFTER)) {
    const plain = run(type, tool, over);
    const after = run(type, tool, over, { faced });
    assert.ok(after.cl.count > 0, `${type}: ${after.cl.notes?.map((n) => n.text).join(' / ')}`);
    const sim = simulateRemoval({ stock: PLATE.stock, ops: [face, after], maxCells: 40_000, logEvents: false });
    assert.eq(sim.rapidCut.count, 0, `${type}: ${sim.rapidCut.count} rapids into metal, ${sim.rapidCut.depth.toFixed(2)}mm`);
    const [was, is] = [plain, after].map(({ cl }) => estimateSeconds(cl, 5000));
    assert.ok(is < was + 0.05, `${type}: ${was.toFixed(1)}s before, ${is.toFixed(1)}s now`);
    // it feeds from just over the faced top and not from over the old one
    let highest = -Infinity;
    eachMove(after.cl, (op, x, y, z, i, j, k, feed) => {
      // (a canned cycle carries the height it feeds from beside the bottom)
      if (op === OP.DRILL) highest = Math.max(highest, i);
      else if (feed !== FEED.RAPID) highest = Math.max(highest, z);
    });
    assert.ok(highest < 19, `${type} feeds from Z${highest}`);
    assert.ok(!(after.cl.notes ?? []).some((n) => /billet stands/.test(n.text)), `${type} counts metal that is gone: ${
      after.cl.notes?.map((n) => n.text).join(' / ')}`);
  }
});

test('a cut that is set to start above the faced top says where it starts', () => {
  const faced = [program(run('face', FLAT))];
  const said = ({ cl }) => cl.notes.filter((n) => n.level === 'info').map((n) => n.text).join(' / ');
  const after = run('contour2d', FLAT, { topZ: 19 }, { faced });
  assert.ok(/starts at Z15, where the facing ahead of it leaves the billet, and not at Top Z, 4mm above/.test(said(after)), said(after));
  assert.ok(/Top Z is 1mm above the billet/.test(said(run('contour2d', FLAT, { topZ: 20 }))));
});

test('an operation is made again when the facing ahead of it changes, and not for one it does not read', () => {
  const doc = new Document();
  const setup = createSetup();
  doc.addSetup(setup);
  const [face, drill, bore] = ['face', 'drill', 'bore'].map((type) => {
    const op = createOperation(type);
    doc.addOperation(setup, op);
    return op;
  });
  const ids = (list) => list.map((o) => o.type).join();
  assert.eq(ids(facedBefore(bore, setup.operations)), 'face');
  assert.eq(ids(facedBefore(face, setup.operations)), '', 'a facing pass is not after itself');
  assert.eq(ids(programsBefore({ ...bore, params: { restMachining: true } }, setup.operations)), 'face,drill');
  const print = () => opFingerprint(doc, bore, setup);
  const before = print();
  for (const [what, item, patch] of [
    ['where it stops', face.params, { bottomZ: face.params.bottomZ + 1 }],
    ['switched off', face, { enabled: false }],
  ]) {
    doc.updateItem(item, patch, what);
    assert.ok(print() !== before, what);
    doc.undo();
    assert.eq(print(), before, `${what}, undone`);
  }
  doc.updateItem(drill.params, { peckDepth: 1.5 }, 'peck');
  assert.eq(print(), before, 'a bore reads nothing of the drill');
  // a second facing pass is a pass of its own, whatever the first did
  const again = createOperation('face');
  doc.addOperation(setup, again);
  const alone = opFingerprint(doc, again, setup);
  doc.updateItem(face.params, { stepover: 0.4 }, 'stepover');
  assert.eq(opFingerprint(doc, again, setup), alone);
});

/** The generating half of the app, with a pool that answers when it is told to. */
function generating(types) {
  const doc = new Document();
  const setup = createSetup();
  doc.addSetup(setup);
  const tool = Object.assign(createTool('flat'), FLAT);
  doc.addTool(tool);
  const ops = types.map(([type, params]) => {
    const op = Object.assign(createOperation(type), { toolId: tool.id, name: type });
    Object.assign(op.params, params);
    doc.addOperation(setup, op);
    return op;
  });
  const sent = [];
  const nothing = () => {};
  const pool = {
    run: (job, args) => new Promise((resolve, reject) => {
      if (job === 'toolpath') sent.push({ type: args.type, args, resolve, reject });
    }),
    cancelAll() {
      const open = sent.filter((j) => !j.done);
      for (const j of open) { j.done = true; j.reject(Object.assign(new Error('stopped by you'), { cancelled: true })); }
      return open.length;
    },
    warm: nothing,
  };
  const ctx = {
    doc, pool, ui: new Proxy({}, { get: () => nothing }), viewport: new Proxy({}, { get: () => nothing }),
  };
  const actions = makeProgramActions(ctx, {
    resolveSetupSpace: () => ({
      meshes: [PLATE.mesh], stock: PLATE.stock, matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0], pivot: [0, 0],
    }),
  });
  const settled = () => new Promise((resolve) => { setTimeout(resolve, 0); });
  return {
    doc, ops, sent, actions, settled,
    open: () => sent.filter((j) => !j.done).map((j) => j.type).join(),
    async answer(type) {
      const job = sent.find((j) => j.type === type && !j.done);
      job.done = true;
      job.resolve({ moves: new Float32Array(0), count: 0, notes: [] });
      await settled();
    },
  };
}

test('an operation waits for the ones it is made from, and for no others', async () => {
  const frame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame ??= (f) => setTimeout(f, 0);
  try {
    const g = generating([['face'], ['adaptive'], ['drill'], ['clear2d', { restMachining: true }], ['contour2d'], ['command']]);
    g.actions.generate();
    await g.settled();
    assert.eq(g.open(), 'face', 'everything after it starts from where it leaves the billet');
    assert.eq(g.doc.pending.size, 5, 'and is on its way all the same');
    await g.answer('face');
    assert.eq(g.open(), 'adaptive,drill,contour2d', 'the rest pass reads them all, and holds up none of them');
    assert.eq(g.sent.find((j) => j.type === 'drill').args.faced.length, 1, 'it is handed the facing program');
    await g.answer('contour2d');
    await g.answer('drill');
    assert.eq(g.open(), 'adaptive');
    await g.answer('adaptive');
    assert.eq(g.open(), 'clear2d');
    assert.eq(g.sent.at(-1).args.regions.before.length, 3, 'with what the three before it cut');
    await g.answer('clear2d');
    assert.eq(g.doc.pending.size, 0);
  } finally { if (!frame) delete globalThis.requestAnimationFrame; }
});

test('Stop stops what was waiting its turn as well, and an edit in the meantime leaves it for the next run', async () => {
  const frame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame ??= (f) => setTimeout(f, 0);
  try {
    const g = generating([['face'], ['adaptive'], ['drill']]);
    g.actions.generate();
    await g.settled();
    g.actions.stopJobs();
    await g.settled();
    assert.eq(g.sent.length, 1, `started after Stop: ${g.sent.slice(1).map((j) => j.type)}`);
    assert.eq(g.doc.pending.size, 0);

    const h = generating([['face'], ['adaptive'], ['drill']]);
    h.actions.generate();
    await h.settled();
    const [, rough, drill] = h.ops;
    h.doc.updateItem(rough.params, { stepdown: 2.5 }, 'stepdown');
    h.doc.removeOperation?.(drill.id);
    await h.answer('face');
    assert.ok(!h.sent.some((j) => j.type === 'adaptive'), 'made of settings nobody has any more');
    assert.ok(!h.doc.fingerprints.has(rough.id), 'so it is still to be made');
  } finally { if (!frame) delete globalThis.requestAnimationFrame; }
});

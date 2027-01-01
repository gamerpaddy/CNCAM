// From an opened part to a path on it: the cutters an operation is given when
// nobody has chosen any, the speeds the machine in front of you has, and how the
// document and the worker pool say that something changed.

import { test, assert } from './runner.js';
import { Document } from '../doc/document.js';
import { createSetup, createOperation, createTool } from '../doc/schema.js';
import { createMachine } from '../doc/machines.js';
import { ownsRack, cutterFor, toolForSpec } from '../doc/feature-tools.js';
import { fitToMachine, suggestCutting } from '../doc/tool-library.js';
import { speedFixes } from '../doc/machine-fit.js';
import { suitsStrategy } from '../engine/tool-match.js';
import { MILLING_OPS, TURNING_OPS } from '../engine/toolpath.js';
import { opFingerprint, opStatus } from '../app/op-status.js';
import { generateToolpath } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { makeMilled, rectLoop } from './fixtures.js';
import { WorkerPool } from '../workers/pool.js';

const machineWith = (over) => Object.assign(createMachine('mill'), {
  spindleMax: 8000, spindleMin: 100, maxFeed: 3000,
}, over);
const toolWith = (type, over) => Object.assign(createTool(type), over);
const chip = (c) => c.feedCut / c.spindleRpm;

// --- speeds a machine has ----------------------------------------------------

test('a speed over the spindle is brought down with its feeds, so the chip stays', () => {
  const asked = { type: 'ball', spindleRpm: 12200, feedCut: 980, feedPlunge: 340 };
  const fit = fitToMachine(asked, machineWith());
  assert.eq(fit.spindleRpm, 8000);
  assert.ok(chip(fit) <= chip(asked) && chip(fit) > chip(asked) * 0.97,
    `chip ${chip(asked).toFixed(4)} became ${chip(fit).toFixed(4)}`);
  assert.ok(fit.feedPlunge < 340 && fit.feedPlunge >= 200, `plunge ${fit.feedPlunge}`);
});

test('a speed inside the limits is left exactly as it is', () => {
  assert.eq(fitToMachine({ spindleRpm: 8000, feedCut: 3000, feedPlunge: 300 }, machineWith()), null);
  assert.eq(fitToMachine({ spindleRpm: 20000, feedCut: 900 }, null), null, 'no machine, no limits');
  assert.eq(fitToMachine({ spindleRpm: 0, feedCut: 900 }, machineWith()), null, 'nothing set, nothing to fit');
  // a machine whose limits were never entered has none
  assert.eq(fitToMachine({ spindleRpm: 24000, feedCut: 9000, feedPlunge: 900 },
    machineWith({ spindleMax: 0, spindleMin: 0, maxFeed: 0 })), null);
});

test('a feed the axes cannot reach slows the spindle too, but not below what it turns at', () => {
  const asked = { spindleRpm: 6000, feedCut: 4500, feedPlunge: 900 };
  const fit = fitToMachine(asked, machineWith());
  assert.ok(fit.feedCut <= 3000, `feed ${fit.feedCut}`);
  assert.eq(fit.spindleRpm, 4000);
  const router = fitToMachine({ spindleRpm: 10000, feedCut: 6000, feedPlunge: 1000 },
    machineWith({ spindleMax: 24000, spindleMin: 8000, maxFeed: 2000 }));
  assert.eq(router.spindleRpm, 8000, 'a router spindle that starts at 8000 stays at it');
  assert.ok(router.feedCut <= 2000);
});

test('a tap brought down keeps its pitch: feed is turns times pitch, always', () => {
  const fit = fitToMachine({
    type: 'tap', pitch: 1.25, spindleRpm: 1200, feedCut: 1500, feedPlunge: 1500,
  }, machineWith({ spindleMax: 500 }));
  assert.eq(fit.spindleRpm, 500);
  assert.eq(fit.feedCut, Math.floor(500 * 1.25));
  assert.eq(fit.feedPlunge, fit.feedCut);
});

test('what is suggested for a cutter is already inside the machine it is for', () => {
  const wide = suggestCutting({ type: 'ball', diameter: 3, material: 'aluminium' });
  const here = suggestCutting({ type: 'ball', diameter: 3, material: 'aluminium', machine: machineWith() });
  assert.ok(wide.spindleRpm > 8000, `a 3mm ball in aluminium wants ${wide.spindleRpm}`);
  assert.ok(here.spindleRpm <= 8000 && here.feedCut < wide.feedCut, `${here.spindleRpm} rpm, F${here.feedCut}`);
});

test('fitting a setup changes a shared cutter once and an operation\'s own numbers on the operation', () => {
  const ball = toolWith('ball', {
    number: 2, name: '3mm ball', diameter: 3, spindleRpm: 16000, feedCut: 1200, feedPlunge: 400,
  });
  const flat = toolWith('flat', {
    number: 1, name: '12mm flat', diameter: 12, spindleRpm: 3000, feedCut: 900, feedPlunge: 300,
  });
  const op = (type, tool, params = {}) => {
    const o = createOperation(type);
    o.toolId = tool.id;
    Object.assign(o.params, params);
    return o;
  };
  const setup = createSetup();
  setup.operations = [
    op('parallel3d', ball), op('pencil', ball),                 // two at the cutter's speed
    op('contour2d', flat, { spindleRpm: 11000, feedCut: 2000 }), // one with numbers of its own
    op('pocket', flat),                                         // and one that fits
    Object.assign(op('scallop', toolWith('ball', { spindleRpm: 30000, feedCut: 900 })), { enabled: false }),
  ];
  const machine = machineWith();
  const fixes = speedFixes(setup, [ball, flat], machine);
  assert.eq(fixes.length, 2, JSON.stringify(fixes.map((f) => f.label)));
  assert.eq(fixes[0].item, ball);
  assert.eq(fixes[1].item, setup.operations[2].params, 'the operation, not the cutter it shares');
  assert.ok(/T2 3mm ball: 16000 → 8000 rpm/.test(fixes[0].label), fixes[0].label);
  for (const { item, patch } of fixes) Object.assign(item, patch);
  assert.eq(flat.spindleRpm, 3000, 'the shared cutter was not touched');
  assert.eq(speedFixes(setup, [ball, flat], machine).length, 0, 'and doing it once is enough');
  assert.eq(speedFixes(null, [], machine).length, 0);
  assert.eq(speedFixes(setup, [ball, flat], null).length, 0);
});

// --- cutters nobody has chosen -------------------------------------------------

test('a cutter the app made up does not make the rack the user\'s own', () => {
  assert.eq(ownsRack([]), false);
  const made = toolWith('flat', { suggested: true });
  assert.eq(ownsRack([made]), false);
  assert.eq(ownsRack([made, createTool('ball')]), true);
  assert.eq(ownsRack([createTool('turning')], 'mill'), false, 'inserts say nothing about end mills');
  assert.eq(ownsRack([createTool('turning')], 'turn'), true);
});

test('a second proposal is given a cutter the way the first one was, and a chosen rack never is', () => {
  const spec = { family: 'drill', diameter: 5 };
  const machine = machineWith();
  const first = toolForSpec({ family: 'mill', minRadius: 4 }, [], { material: 'aluminium', machine });
  assert.ok(first.created && first.tool.suggested, 'an empty rack gets one made');
  const second = toolForSpec(spec, [first.tool], { material: 'aluminium', machine });
  assert.ok(second.created, 'with only that one in it, the next is made as well');
  assert.ok(second.tool.number > first.tool.number, 'under a number of its own');
  assert.ok(second.tool.spindleRpm <= machine.spindleMax);
  const mine = toolForSpec(spec, [toolWith('flat', { diameter: 10 })], { material: 'aluminium', machine });
  assert.eq(mine.tool, null, 'a rack somebody filled is not added to');
  assert.ok(mine.missing, 'it says what is missing instead');
});

test('every strategy that holds a cutter can be given one, and one that suits it', () => {
  for (const type of new Set([...MILLING_OPS, ...TURNING_OPS])) {
    const got = cutterFor(type, [], { material: 'aluminium', machine: machineWith() });
    if (type === 'command') { assert.eq(got, null, 'a command holds none'); continue; }
    if (!got) throw new Error(`${type} is left without a cutter`);
    assert.ok(got.created && got.tool.suggested, type);
    assert.ok(suitsStrategy(type, got.tool), `${type} was given a ${got.tool.type}`);
    // the same again finds the one already made
    assert.eq(cutterFor(type, [got.tool], {}).tool, got.tool, type);
  }
});

test('an operation the part asks for gets the size the part asks for', () => {
  const proposals = [{ opType: 'drill', toolSpec: { family: 'drill', diameter: 4.2 } }];
  const { tool, created } = cutterFor('drill', [], { material: 'aluminium', proposals });
  assert.ok(created);
  assert.close(tool.diameter, 4.2, 0.06, 'a drill for the hole that is there');
});

// --- what an edit is ------------------------------------------------------------

test('renaming, photographing or adopting a cutter leaves its toolpaths up to date', () => {
  const doc = new Document();
  const tool = toolWith('flat', { suggested: true });
  const setup = createSetup();
  const op = createOperation('contour2d');
  op.toolId = tool.id;
  setup.operations.push(op);
  doc.project.tools.push(tool);
  doc.project.setups.push(setup);
  const before = opFingerprint(doc, op, setup);
  for (const patch of [{ name: 'the good one' }, { coating: 'tialn' }, { image: 'data:x' }, { suggested: false }]) {
    Object.assign(tool, patch);
    assert.eq(opFingerprint(doc, op, setup), before, JSON.stringify(patch));
  }
  tool.diameter = 11;
  assert.ok(opFingerprint(doc, op, setup) !== before, 'and its diameter does not');
});

test('one gesture is announced once, after it can be undone', () => {
  const doc = new Document();
  const heard = [];
  doc.addEventListener('change', (e) => heard.push(`${e.detail.kind}:${doc.undoStack.undoLabel}`));
  doc.group('add three', () => {
    doc.addTool(createTool('flat'));
    doc.group('inner', () => doc.addTool(createTool('ball')));
    doc.addTool(createTool('drill'));
    doc.select('tool', doc.project.tools[0].id);
  });
  assert.eq(heard.join(), 'add tool:add three,selection:add three',
    'the edit, then the selection, and the undo stack already has it');
  heard.length = 0;
  doc.undo();
  assert.eq(heard.length, 1, `undoing it is one change as well: ${heard}`);
  assert.eq(doc.project.tools.length, 0);
  heard.length = 0;
  doc.redo();
  assert.eq(heard.length, 1);
  assert.eq(doc.project.tools.length, 3);
  // one that fails halfway still says what it did
  heard.length = 0;
  assert.throws(() => doc.group('half', () => {
    doc.addTool(createTool('spot'));
    throw new Error('no');
  }));
  assert.eq(heard.length, 1);
  doc.addTool(createTool('spot'));
  assert.eq(heard.length, 2, 'and the document goes on speaking');
});

test('an import does not ask about a setup nobody put anything in', () => {
  const doc = new Document();
  const model = { id: 'm', name: 'part', transform: null };
  doc.project.models.push(model);
  doc.meshes.set(model.id, {});
  const setup = createSetup();
  doc.project.setups.push(setup);
  assert.eq(doc.strandedJob(), null, 'the one an import made is not a job');
  setup.fixtures = [{ kind: 'jaws', fromMachine: true }];
  assert.eq(doc.strandedJob(), null, 'nor is the chuck the machine put in it');
  setup.fixtures = [{ kind: 'box' }];
  assert.eq(doc.strandedJob()?.setups, 1, 'a clamp somebody placed is');
  setup.fixtures = [];
  setup.operations.push(createOperation('face'));
  assert.eq(doc.strandedJob()?.operations, 1);
});

// --- giving up one job ------------------------------------------------------------

/** A pool whose workers are objects that answer when told to. */
function fakePool(size) {
  const pool = new WorkerPool(size);
  pool.workers = [];
  pool.spawn = () => {
    const worker = {
      sent: [],
      gone: false,
      postMessage(msg) { this.sent.push(msg); },
      terminate() { this.gone = true; },
      answer(result, took) { pool.onMessage(this, { id: this.sent.at(-1).id, ok: true, result, took }); },
    };
    pool.workers.push(worker);
    pool.all.push(worker);
    return worker;
  };
  return pool;
}

test('a job given up takes its own worker with it and nobody else\'s', async () => {
  const pool = fakePool(2);
  const stop = new AbortController();
  const started = [];
  const first = pool.run('a', {}, { signal: stop.signal, onStart: () => started.push('a') })
    .then(() => 'done', (err) => err);
  const second = pool.run('b', {}, { onStart: () => started.push('b') });
  const third = pool.run('c', {}, { onStart: () => started.push('c') });
  assert.eq(started.join(), 'a,b', 'two workers, so the third job waits');
  stop.abort('its settings changed again');
  const err = await first;
  assert.eq(err.message, 'its settings changed again');
  assert.eq(err.cancelled, true, 'it reads as a stop, not as a failure');
  assert.eq(pool.workers[0].gone, true, 'the only way to stop it is to end its worker');
  assert.eq(pool.workers[1].gone, false);
  assert.eq(started.join(), 'a,b,c', 'and the one that waited has the replacement');
  pool.workers[2].answer('C');
  pool.workers[1].answer('B');
  assert.eq(await third, 'C');
  assert.eq(await second, 'B');
  assert.eq(pool.all.length, 2, 'the pool is its size again');
  assert.eq(pool.idle.length, 2);
  // given up after it had answered: nothing happens
  stop.abort();
  assert.eq(pool.idle.length, 2);
  pool.cancelAll();
});

test('a job given up while it waits costs no worker', async () => {
  const pool = fakePool(1);
  const running = pool.run('a', {});
  const stop = new AbortController();
  const waiting = pool.run('b', {}, { signal: stop.signal }).then(() => 'done', (err) => err.message);
  stop.abort('not any more');
  assert.eq(await waiting, 'not any more');
  assert.eq(pool.workers.length, 1);
  assert.eq(pool.workers[0].gone, false);
  assert.eq(pool.queue.length, 0);
  // and one whose signal has already gone never starts
  assert.eq(await pool.run('c', {}, { signal: stop.signal }).catch((err) => err.cancelled), true);
  pool.workers[0].answer('A');
  assert.eq(await running, 'A');
  pool.cancelAll();
});

test('a job says how long it ran, without the wait for a worker', async () => {
  const pool = fakePool(1);
  const times = [];
  const one = pool.run('a', {}, { onTook: (ms) => times.push(ms) });
  pool.workers[0].answer('A', 1234);
  await one;
  assert.eq(times.join(), '1234');
  pool.cancelAll();
});

// --- what a warning is worth once the rest of the setup is there --------------

test('a warning that a later operation takes care of is a note, for as long as that operation does', () => {
  const doc = new Document();
  const wide = Object.assign(createTool('flat'), { number: 1, diameter: 12 });
  const slim = Object.assign(createTool('flat'), { number: 2, diameter: 6 });
  doc.addTool(wide);
  doc.addTool(slim);
  const setup = createSetup('Setup 1');
  doc.addSetup(setup);
  // a slot of 8 that a ⌀12 cutter does not go into
  const mesh = makeMilled([rectLoop(0, 0, 60, 40)], 20, [{ loops: [rectLoop(-1, 16, 61, 24)], floor: 10 }]);
  const stock = { kind: 'box', min: [-3, -3, 0], max: [63, 43, 20] };
  const add = (type, tool, over = {}) => {
    const op = Object.assign(createOperation(type), { toolId: tool.id, name: `${type} op` });
    Object.assign(op.params, defaultParamsFor(type, { stock, tool }), over);
    doc.addOperation(setup, op);
    return op;
  };
  const rough = add('adaptive', wide);
  doc.toolpaths.set(rough.id, generateToolpath({
    type: 'adaptive', name: rough.name, tool: wide, mesh, stock, params: rough.params,
  }));
  doc.fingerprints.set(rough.id, opFingerprint(doc, rough, setup));
  const status = () => opStatus(doc, rough);
  const said = () => status().notes.find((n) => /left standing/.test(n.text));
  assert.eq(status().level, 'warn', JSON.stringify(status().notes));
  const rest = add('clear2d', slim, { restMachining: true });
  assert.eq(status().level, 'ok');
  assert.eq(said().level, 'info');
  assert.ok(/clear2d op/.test(said().text), `it says which one does: ${said().text}`);
  // switched off, held to a face, or no narrower, it does not
  rest.enabled = false;
  assert.eq(status().level, 'warn');
  rest.enabled = true;
  rest.regions = { include: [{ faces: [1] }] };
  assert.eq(status().level, 'warn');
  rest.regions = { include: [] };
  rest.toolId = wide.id;
  assert.eq(status().level, 'warn');
  assert.ok(!/further down/.test(said().text), 'and what the toolpath itself carries is as it was');
});

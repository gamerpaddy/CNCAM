// A chuck belongs to the machine it is bolted to.
//
// A lathe has its chuck the way it has its spindle: the same one for every job.
// Making one by hand for every setup was a chore that every lathe job repeated,
// and a chuck of the wrong size is a keep-out that is wrong. So the machine's
// record carries it, and a setup made on the machine starts with a chuck made
// from it, sitting on the bar.

import { test, assert } from './runner.js';
import { Document } from '../doc/document.js';
import { createModel, deserializeProject, serializeProject, createSetup } from '../doc/schema.js';
import {
  createMachine, defaultMachines, normalizeChuck, defaultChuck, MACHINE_PRESETS,
} from '../doc/machines.js';
import {
  chuckFixtureFor, fitChuckToStock, chuckLimit, createFixture, machineChuckPatch,
} from '../engine/fixtures.js';
import { makeSetupSpace } from '../app/actions/setup-space.js';
import { makeShaft } from './fixtures.js';

/** A document on the lathe with a shaft imported, and the app's setup maker over it. */
function lathe() {
  const doc = new Document();
  doc.setMachine('turn');
  doc.addModel(createModel('shaft', 'shaft.stl'), makeShaft().mesh);
  return { doc, space: makeSetupSpace(doc) };
}

const chucksOf = (setup) => (setup.fixtures ?? []).filter((f) => f.kind === 'chuck');

// --- the machine record ---

test('every lathe preset has a chuck, and the mills do not', () => {
  for (const preset of MACHINE_PRESETS) {
    if (preset.kind === 'turn') {
      assert.ok(preset.chuck, `${preset.name} has a chuck`);
      assert.ok(preset.chuck.bodyDiameter > 0 && preset.chuck.jawLength > 0, `${preset.name}: a real one`);
    }
  }
  for (const machine of defaultMachines()) {
    assert.eq(machine.chuck !== null, machine.kind === 'turn', `${machine.name}: a chuck iff a lathe`);
  }
});

test('a chuck is not the same object on two machines: editing one leaves the other', () => {
  const [a, b] = defaultMachines().filter((m) => m.kind === 'turn');
  assert.ok(a.chuck !== b.chuck, 'separate records');
  a.chuck.bodyDiameter = 999;
  assert.ok(b.chuck.bodyDiameter !== 999, 'and the other is as it was');
  // …and the preset itself is not shared with the machine made from it
  const made = createMachine(MACHINE_PRESETS.find((m) => m.kind === 'turn'));
  made.chuck.jaws = 6;
  assert.eq(MACHINE_PRESETS.find((m) => m.kind === 'turn').chuck.jaws, 3);
});

test('an explicit null is a lathe with no chuck; a record with no word on it gets the lathe\'s', () => {
  assert.eq(createMachine({ kind: 'turn', chuck: null }).chuck, null);
  const old = createMachine({ kind: 'turn', name: 'Old lathe' });
  assert.ok(old.chuck && old.chuck.bodyDiameter > 0, 'a machine saved before chucks gains one');
  assert.eq(createMachine({ kind: 'mill' }).chuck, null, 'a mill is not given one');
});

test('a chuck read from a file is held to what a chuck can be', () => {
  assert.eq(normalizeChuck(null), null);
  assert.eq(normalizeChuck('3-jaw'), null);
  assert.eq(normalizeChuck([1, 2]), null);
  const c = normalizeChuck({
    name: '  ', jaws: 40, chuckMode: 'sideways', bodyDiameter: NaN, bodyLength: -5, jawWidth: 'wide',
    jawLength: Infinity,
  });
  assert.eq(c.name, 'Chuck');
  assert.eq(c.jaws, 8, 'jaws are held to 2..8');
  assert.eq(c.chuckMode, 'outside', 'an unknown grip is the usual one');
  assert.ok(c.bodyDiameter > 0 && c.bodyLength > 0 && c.jawWidth > 0 && c.jawLength > 0 && Number.isFinite(c.jawLength),
    'no body of NaN millimetres');
  assert.eq(normalizeChuck({ jaws: 1 }).jaws, 2);
  assert.eq(defaultChuck('turn').jaws, 3);
});

test('the chuck is saved with the machine and comes back with it', () => {
  const doc = new Document();
  const lathes = doc.project.machines.filter((m) => m.kind === 'turn');
  doc.updateItem(lathes[0], { chuck: { ...lathes[0].chuck, bodyDiameter: 160, jaws: 4 } });
  doc.updateItem(lathes[1], { chuck: null });
  const back = deserializeProject(serializeProject(doc.project));
  const reloaded = back.machines.filter((m) => m.kind === 'turn');
  assert.eq(reloaded[0].chuck.bodyDiameter, 160);
  assert.eq(reloaded[0].chuck.jaws, 4);
  assert.eq(reloaded[1].chuck, null, 'and a lathe without one stays without');
});

// --- a chuck made from a machine ---

test('a chuck fixture made from a machine carries its body and jaws, and says where it came from', () => {
  const machine = createMachine(MACHINE_PRESETS.find((m) => m.kind === 'turn'));
  const f = chuckFixtureFor(machine);
  assert.eq(f.kind, 'chuck');
  assert.eq(f.fromMachine, true);
  assert.eq(f.name, machine.chuck.name);
  assert.eq(f.bodyDiameter, machine.chuck.bodyDiameter);
  assert.eq(f.jaws, machine.chuck.jaws);
  assert.eq(f.jawLength, machine.chuck.jawLength);
  assert.eq(chuckFixtureFor(createMachine({ kind: 'mill' })), null, 'a machine with none makes none');
  assert.eq(chuckFixtureFor(null), null);
});

test('fitted to a bar it grips at the bar\'s diameter, at its low end, with the machine\'s body', () => {
  const machine = createMachine(MACHINE_PRESETS.find((m) => m.kind === 'turn'));
  const stock = { min: [-15, -15, -10], max: [15, 15, 70], cylinder: { diameter: 30, center: [0, 0] } };
  const part = { min: [-15, -15, 10], max: [15, 15, 60] };
  const f = fitChuckToStock(chuckFixtureFor(machine), stock, part, machine);
  assert.eq(f.clampDiameter, 30);
  assert.eq(f.faceZ, -10, 'on the low end of the bar');
  assert.eq(f.bodyDiameter, machine.chuck.bodyDiameter, 'the body is the machine\'s, not 3 × the bar');
  assert.ok(f.jawLength <= machine.chuck.jawLength, 'jaws no longer than the machine\'s');
  // 20mm of bar behind the part, 6 of it left for the part-off blade: the jaws
  // take what is left, up to what they can reach
  assert.eq(f.jawLength, Math.min(14, machine.chuck.jawLength));
  assert.ok(chuckLimit([f]).z <= part.min[2] - 6 + 1e-9, 'and stop short of the part with room for the blade');
});

test('a chuck drawn by hand is still sized from the bar, as it always was', () => {
  const stock = { min: [-15, -15, 0], max: [15, 15, 60], cylinder: { diameter: 30, center: [0, 0] } };
  const f = fitChuckToStock(createFixture('chuck'), stock, null, createMachine({ kind: 'turn' }));
  assert.eq(f.bodyDiameter, 90, 'three bar diameters, at least 80');
  assert.eq(f.fromMachine, undefined);
});

// --- a setup made on the machine starts with it ---

test('a new lathe setup comes with the machine\'s chuck, set on the bar', () => {
  const { doc, space } = lathe();
  const setup = space.newSetup();
  const chucks = chucksOf(setup);
  assert.eq(chucks.length, 1, 'one chuck');
  const spec = doc.machineRecord().chuck;
  assert.eq(chucks[0].fromMachine, true);
  assert.eq(chucks[0].bodyDiameter, spec.bodyDiameter);
  assert.eq(chucks[0].clampDiameter, space.resolveSetupSpace(setup).stock.cylinder.diameter);
  assert.eq(chucks[0].faceZ, space.resolveSetupSpace(setup).stock.min[2]);
  assert.ok(chuckLimit(setup.fixtures), 'turning passes see it as a limit');
});

test('a setup on a machine with no chuck starts without one, and so does a mill setup', () => {
  const { doc, space } = lathe();
  doc.updateItem(doc.machineRecord(), { chuck: null });
  assert.eq(chucksOf(space.newSetup()).length, 0);
  const mill = new Document();
  mill.addModel(createModel('shaft', 'shaft.stl'), makeShaft().mesh);
  assert.eq(chucksOf(makeSetupSpace(mill).newSetup()).length, 0);
});

test('with no part imported there is nothing to set the chuck on, and none is made in the air', () => {
  const doc = new Document();
  doc.setMachine('turn');
  const setup = makeSetupSpace(doc).newSetup();
  const chucks = chucksOf(setup);
  assert.ok(chucks.length === 0 || Number.isFinite(chucks[0].faceZ), 'no chuck, or one on a real bar');
});

// --- editing the machine's chuck brings the chucks made from it along ---

test('editing the machine\'s chuck updates the chucks made from it, and not the ones drawn by hand', () => {
  const { doc, space } = lathe();
  const setup = space.newSetup();
  doc.addSetup(setup);
  const own = { ...createFixture('chuck'), name: 'My soft jaws', bodyDiameter: 70 };
  doc.addFixture(setup, own);
  const machine = doc.machineRecord();
  const grip = chucksOf(setup)[0];
  const before = { clampDiameter: grip.clampDiameter, faceZ: grip.faceZ };

  doc.setMachineChuck(machine, { ...machine.chuck, name: '4-jaw chuck', jaws: 4, bodyDiameter: 160 });
  assert.eq(grip.name, '4-jaw chuck');
  assert.eq(grip.jaws, 4);
  assert.eq(grip.bodyDiameter, 160);
  assert.eq(grip.clampDiameter, before.clampDiameter, 'what the bar decides is the job\'s');
  assert.eq(grip.faceZ, before.faceZ);
  assert.eq(own.bodyDiameter, 70, 'a chuck somebody drew is left alone');
  assert.eq(own.name, 'My soft jaws');
});

test('the jaws are shortened to the machine\'s, never lengthened', () => {
  const { doc, space } = lathe();
  const setup = space.newSetup();
  doc.addSetup(setup);
  const machine = doc.machineRecord();
  const grip = chucksOf(setup)[0];
  grip.jawLength = 12;
  doc.setMachineChuck(machine, { ...machine.chuck, jawLength: 40 });
  assert.eq(grip.jawLength, 12, 'a job that uses 12mm of them is not given 40');
  doc.setMachineChuck(machine, { ...machine.chuck, jawLength: 8 });
  assert.eq(grip.jawLength, 8, 'jaws that only stand out 8 do not stand out 12');
});

test('one undo takes the machine\'s chuck and the setups\' chucks back together', () => {
  const { doc, space } = lathe();
  const setup = space.newSetup();
  doc.addSetup(setup);
  const machine = doc.machineRecord();
  const grip = chucksOf(setup)[0];
  const was = { machine: machine.chuck.bodyDiameter, fixture: grip.bodyDiameter };
  doc.setMachineChuck(machine, { ...machine.chuck, bodyDiameter: 200 });
  assert.eq(grip.bodyDiameter, 200);
  doc.undo();
  assert.eq(machine.chuck.bodyDiameter, was.machine);
  assert.eq(grip.bodyDiameter, was.fixture);
  doc.redo();
  assert.eq(grip.bodyDiameter, 200);
});

test('choosing another lathe puts its chuck on the setups made from the first one\'s', () => {
  const { doc, space } = lathe();
  const setup = space.newSetup();
  doc.addSetup(setup);
  const [first, second] = doc.project.machines.filter((m) => m.kind === 'turn');
  const grip = chucksOf(setup)[0];
  assert.eq(grip.bodyDiameter, first.chuck.bodyDiameter);
  doc.setMachineRecord(second.id);
  assert.eq(grip.bodyDiameter, second.chuck.bodyDiameter, 'the other lathe\'s body');
  assert.eq(grip.name, second.chuck.name);
  doc.undo();
  assert.eq(doc.machineRecord().id, first.id);
  assert.eq(grip.bodyDiameter, first.chuck.bodyDiameter, 'one undo puts both back');
});

test('a machine that is not the one in use does not move the setups\' chucks', () => {
  const { doc, space } = lathe();
  const setup = space.newSetup();
  doc.addSetup(setup);
  const [first, second] = doc.project.machines.filter((m) => m.kind === 'turn');
  const grip = chucksOf(setup)[0];
  const body = grip.bodyDiameter;
  doc.setMachineChuck(second, { ...second.chuck, bodyDiameter: 222 });
  assert.eq(grip.bodyDiameter, body, 'the project does not run on it');
  assert.eq(first.id, doc.machineRecord().id);
});

test('choosing a lathe with no chuck leaves the setups\' chucks as they are', () => {
  const { doc, space } = lathe();
  const setup = space.newSetup();
  doc.addSetup(setup);
  const [, second] = doc.project.machines.filter((m) => m.kind === 'turn');
  doc.updateItem(second, { chuck: null });
  const grip = chucksOf(setup)[0];
  const body = grip.bodyDiameter;
  doc.setMachineRecord(second.id);
  assert.eq(chucksOf(setup).length, 1);
  assert.eq(grip.bodyDiameter, body, 'nothing says what it should become');
});

test('a setup copied keeps the link, so its chuck follows the machine too', () => {
  const { doc, space } = lathe();
  const setup = space.newSetup();
  doc.addSetup(setup);
  const copy = createSetup('Copy', 'turn');
  copy.fixtures = setup.fixtures.map((f) => ({ ...f, id: `${f.id}-copy` }));
  doc.addSetup(copy);
  const machine = doc.machineRecord();
  doc.setMachineChuck(machine, { ...machine.chuck, bodyDiameter: 140 });
  assert.eq(chucksOf(copy)[0].bodyDiameter, 140);
  assert.eq(chucksOf(setup)[0].bodyDiameter, 140);
});

test('machineChuckPatch is only what the chuck decides', () => {
  const patch = machineChuckPatch(normalizeChuck({ name: 'X', jaws: 4, bodyDiameter: 100 }));
  assert.eq(Object.keys(patch).sort().join(','), 'bodyDiameter,bodyLength,chuckMode,jawWidth,jaws,name');
});

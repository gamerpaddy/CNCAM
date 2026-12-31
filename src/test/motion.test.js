// The clock: how long a program takes on a machine that has to speed up, slow
// down and get round corners. See engine/motion.js.

import { test, assert } from './runner.js';
import { CLBuilder, FEED } from '../engine/cl.js';
import { estimateSeconds, moveTimes, TYPICAL_MACHINE } from '../engine/motion.js';
import { simulateRemoval, simulateTurning } from '../engine/simulate.js';
import { createProject } from '../doc/schema.js';
import { Document } from '../doc/document.js';
import { createMachine, MACHINE_PRESETS } from '../doc/machines.js';
import { buildGcode } from '../post/index.js';
import { parseGcode } from '../post/parse.js';

const MACHINE = { xy: 6000, z: 6000, accel: 500, accelZ: 500, tolerance: 0.01 };
const total = (cl, machine = MACHINE) => estimateSeconds(cl, machine);

/** A program of cuts through `points`, at `feed` mm/min. */
function path(points, feed = 6000) {
  const cl = new CLBuilder(points.length + 1);
  cl.event('feeds', { cut: feed, plunge: feed });
  cl.rapid(...points[0]);
  for (const p of points.slice(1)) cl.cut(...p);
  return cl.finish();
}

test('a move is timed from standing still to standing still', () => {
  // 100 mm/s at 500 mm/s²: a fifth of a second and 10mm to get up to speed, the
  // same to stop, and 80mm between
  const long = path([[0, 0, 0], [100, 0, 0]]);
  assert.close(total(long), 0.2 + 0.8 + 0.2, 1e-6);
  // too short to get there: up to the middle and straight back down
  const short = path([[0, 0, 0], [1, 0, 0]]);
  assert.close(total(short), 2 * Math.sqrt(1 / 500), 1e-6);
  // and with nothing said about acceleration, distance over feed
  assert.close(total(long, 6000), 1, 1e-6);
  assert.close(total(short, { xy: 6000, z: 6000 }), 0.01, 1e-6);
});

test('a straight line takes as long in a thousand pieces as in one', () => {
  const pieces = Array.from({ length: 1001 }, (_, i) => [i * 0.1, 0, 0]);
  assert.close(total(path(pieces)), total(path([[0, 0, 0], [100, 0, 0]])), 1e-3);
});

test('a corner costs what stopping for it costs, less what the tolerance lets through', () => {
  const straight = total(path([[0, 0, 0], [50, 0, 0], [100, 0, 0]]));
  const square = path([[0, 0, 0], [50, 0, 0], [50, 50, 0]]);
  const back = path([[0, 0, 0], [50, 0, 0], [0, 0, 0]]);
  assert.close(total(back), 2 * total(path([[0, 0, 0], [50, 0, 0]])), 1e-6,
    'going back the way it came is two moves with a stop between');
  assert.ok(total(square) > straight + 0.15, 'a right angle is most of a stop');
  assert.ok(total(square) < total(back), 'but not all of one');
  assert.ok(total(square, { ...MACHINE, tolerance: 0.2 }) < total(square) - 0.02,
    'a looser corner is a faster one');
});

test('a curve is limited by its radius, however finely it is written', () => {
  // round a 1mm radius at 500 mm/s² no faster than √(500·1) = 22 mm/s, for all
  // that the feed is 100: 40 laps is 251mm, so a little over eleven seconds
  const arc = (chords) => path(Array.from({ length: 40 * chords + 1 }, (_, i) => {
    const a = (2 * Math.PI * i) / chords;
    return [Math.cos(a), Math.sin(a), 0];
  }));
  const expected = (40 * 2 * Math.PI) / Math.sqrt(500);
  for (const chords of [48, 96, 360]) {
    assert.close(total(arc(chords)), expected, 0.03 * expected, `${chords} chords`);
  }
  // written so coarsely that the corners stand off the circle by more than the
  // tolerance, they are corners again
  assert.ok(total(arc(8)) > 1.2 * expected, 'an octagon is not a circle');
});

test('the slower axis sets the pace of the acceleration too', () => {
  const up = (accelZ) => total(path([[0, 0, 0], [0, 0, 20]]), { ...MACHINE, accelZ });
  assert.ok(up(100) > up(500) + 0.1, 'a gentle Z takes longer to lift');
  assert.close(total(path([[0, 0, 0], [20, 0, 0]]), { ...MACHINE, accelZ: 100 }),
    total(path([[0, 0, 0], [20, 0, 0]])), 1e-9, 'and has no say in a level move');
});

test('a machine stops for a tool change, and nothing blends across it', () => {
  const build = (stop) => {
    const cl = new CLBuilder();
    cl.event('feeds', { cut: 6000, plunge: 6000 });
    cl.rapid(0, 0, 0);
    cl.cut(50, 0, 0);
    if (stop) cl.coolant('flood');
    cl.cut(100, 0, 0);
    return cl.finish();
  };
  assert.close(total(build(true)) - total(build(false)), 0.2, 1e-6);
});

test('a pecked hole is timed with its pecks in', () => {
  const hole = (peck) => {
    const cl = new CLBuilder();
    cl.event('feeds', { cut: 200, plunge: 200 });
    cl.rapid(0, 0, 10);
    cl.drill(10, 0, -30, { retractZ: 1, peck });
    return cl.finish();
  };
  const plain = total(hole(0));
  const pecked = total(hole(3));
  // ten times out and back in, 3 to 27mm at a time, is 270mm of rapid and more
  // starts than that sounds like
  assert.ok(pecked > plain + 3 && pecked < plain + 12, `${plain.toFixed(1)}s plain, ${pecked.toFixed(1)}s pecked`);
  // weightless: the drilling is the drilling, plus half a millimetre fed again
  // on every way back in
  assert.close(total(hole(31), 6000), total(hole(0), 6000), 1e-6, 'one peck is no peck');
});

test('the simulation and the estimate are one clock', () => {
  const cl = new CLBuilder();
  cl.event('feeds', { cut: 800, plunge: 300 });
  cl.rapid(0, 0, 20);
  cl.rapid(5, 5, 11);
  cl.cut(5, 5, 8, FEED.PLUNGE);
  for (let i = 1; i <= 40; i++) cl.cut(5 + i * 0.75, 5 + 6 * Math.sin(i / 4), 8 - i * 0.02, i % 7 ? FEED.CUT : FEED.RAMP);
  cl.rapid(35, 5, 20);
  cl.drill(20, 30, 2, { retractZ: 11, peck: 3 });
  const program = cl.finish();
  const tool = { type: 'flat', diameter: 6, fluteLength: 20 };
  const stock = { kind: 'box', min: [0, 0, 0], max: [40, 40, 10] };
  for (const machine of [3000, { xy: 5000, z: 3000 }, TYPICAL_MACHINE]) {
    const sim = simulateRemoval({ stock, ops: [{ cl: program, tool }], maxCells: 4000, rapidFeed: machine });
    assert.close(sim.totalSeconds, estimateSeconds(program, machine), 1e-6);
  }
  const turned = new CLBuilder();
  turned.event('feeds', { cut: 120, plunge: 80 });
  turned.spindle(400);
  turned.rapid(12, 0, 5);
  turned.cut(9, 0, 5);
  turned.cut(9, 0, -20);
  turned.rapid(12, 0, -20);
  turned.rapid(12, 0, 5);
  turned.cut(8.5, 0, 5);
  turned.threadPass(1.5);
  turned.cut(8.5, 0, -15);
  turned.threadEnd();
  turned.rapid(12, 0, -15);
  const pass = turned.finish();
  const sim = simulateTurning({
    bar: { radius: 10, zMin: -40, zMax: 0 }, ops: [{ cl: pass, tool: { type: 'turning', noseRadius: 0.4 } }],
    rapidFeed: TYPICAL_MACHINE,
  });
  assert.close(sim.totalSeconds, estimateSeconds(pass, TYPICAL_MACHINE), 1e-6);
});

test('every move is given a time, and none a negative one or none at all', () => {
  const points = Array.from({ length: 400 }, (_, i) => [
    20 * Math.sin(i * 1.7), 15 * Math.cos(i * 2.3), (i % 5) - 2]);
  points.splice(10, 0, points[10], points[10]);        // a move that goes nowhere
  const times = moveTimes(path(points, 900), MACHINE);
  assert.eq(times.length, points.length);
  assert.ok(times.every((t) => Number.isFinite(t) && t >= 0), 'every time is a time');
  assert.ok(times.filter((t) => t === 0).length <= 3, 'and only a move that goes nowhere is free');
});

test('a machine carries its acceleration to the clock, and an old project file is given one', () => {
  for (const preset of MACHINE_PRESETS) {
    assert.ok(preset.acceleration > 0 && preset.accelerationZ > 0, `${preset.name} states one`);
  }
  const doc = new Document(createProject());
  const machine = doc.machineRecord();
  assert.eq(doc.rapidFeed().accel, machine.acceleration);
  assert.eq(doc.rapidFeed().accelZ, machine.accelerationZ);
  assert.eq(doc.rapidFeed().tolerance, machine.pathTolerance);
  const old = createMachine({ kind: 'mill', name: 'Old', rapidFeed: 2000, acceleration: undefined });
  assert.ok(old.acceleration > 0, 'a record from before there was one still has a clock');
  assert.eq(createMachine({ kind: 'mill', acceleration: 0 }).acceleration, 0, 'and 0 stays "not stated"');
});

test('a LinuxCNC program says how far off a corner the control may pass', () => {
  const op = { name: 'cut', cl: path([[0, 0, 5], [0, 0, -1], [20, 0, -1], [20, 20, -1]], 600) };
  const post = (id, options) => buildGcode(id, [op], options).text;
  assert.ok(/^G64 P0\.01$/m.test(post('linuxcnc', { pathTolerance: 0.01 })), 'in millimetres, after G21');
  assert.ok(post('linuxcnc', { pathTolerance: 0.01 }).indexOf('G21') < post('linuxcnc', { pathTolerance: 0.01 }).indexOf('G64'));
  assert.ok(!/G64/.test(post('linuxcnc', { pathTolerance: 0 })), 'none asked for, none written');
  assert.ok(!/G64/.test(post('grbl', { pathTolerance: 0.01 })), 'GRBL has a board setting and no word');
  // …and reading the file back does not trip over it
  const read = parseGcode(post('linuxcnc', { pathTolerance: 0.01 }));
  assert.eq(JSON.stringify(read.unsupported), '[]');
});

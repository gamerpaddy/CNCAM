import { simulateRemoval } from '../engine/simulate.js';
import { test, assert } from './runner.js';
import { generateToolpath, estimateSeconds } from '../engine/toolpath.js';
import { depthPasses, depthLevelsFor, withFlatLevels } from '../engine/stock.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import { buildGcode } from '../post/index.js';
import {
  makeBox, makeStepped, makePocketBlock, makeTube, makeMilled, rectLoop, circleLoop,
} from './fixtures.js';

const TOOL = {
  number: 1, diameter: 6, spindleRpm: 10000, feedCut: 800, feedPlunge: 300,
};

function contourArgs() {
  return {
    type: 'contour2d', name: 'cutout', tool: TOOL,
    mesh: makeBox(10, 10, 5),
    stock: { min: [-2, -2, 0], max: [12, 12, 5] },   // outside the part, or an outside cut has nothing to remove
    params: { topZ: 5, bottomZ: 0, stepdown: 2, clearanceHeight: 15, stockToLeave: 0, tolerance: 0.01 },
  };
}

// The stepdown is a limit, not a quantum: the depth is shared out evenly into
// passes that are all at most the stepdown, rather than stepped by exactly it
// with the remainder left over. 5mm at a 2mm stepdown is three passes of 1.667
// and not 2, 2, 1 — and, the case that motivated it, 9.02mm at 3mm is three of
// 3.007 rather than three of 3 and a 0.02mm shaving at the bottom of the cut.
test('depthPasses shares the depth out evenly and always ends at bottomZ', () => {
  const d = depthPasses(5, 0, 2);
  assert.eq(d.length, 3);
  assert.close(d[0], 10 / 3); assert.close(d[1], 5 / 3); assert.close(d[2], 0);

  const exact = depthPasses(6, 0, 2);
  assert.eq(exact.length, 3, 'an exact multiple is not rounded up to a fourth pass');
  assert.close(exact[0], 4); assert.close(exact[2], 0);

  const sliver = depthPasses(9.02, 0, 3);
  assert.eq(sliver.length, 4);
  for (let i = 0; i < sliver.length; i++) {
    const step = (i === 0 ? 9.02 : sliver[i - 1]) - sliver[i];
    assert.ok(step <= 3 + 1e-9 && step > 1, `pass ${i} was ${step}mm`);
  }
  assert.eq(depthPasses(5, 5, 2).length, 1);
});

// Smaller than the cutter's own disc, a floor used to be taken for the bottom of a
// fillet: nowhere a cutter gets to, so no level for it. The ring a counterbore leaves
// round the hole that goes on down is as small, and any cutter gets over that.
test('a floor smaller than the cutter gets a level where the cutter can get over it, and only there', () => {
  const tool = { ...TOOL, diameter: 8 };
  const params = { topZ: 12, bottomZ: 0, stepdown: 6, stockToLeave: 0 };
  const plate = (cuts) => makeMilled([rectLoop(0, 0, 40, 30)], 12, cuts);
  const has = (levels, z) => levels.some((at) => Math.abs(at - z) < 1e-6);
  // a ring 1.5 wide round a ⌀8.5 hole, 8.6 down
  const counterbore = plate([{ loops: [circleLoop(20, 15, 5.75)], floor: 3.4 }, { loops: [circleLoop(20, 15, 4.25)], floor: 0 }]);
  assert.ok(has(depthLevelsFor(params, counterbore, tool), 3.4), depthLevelsFor(params, counterbore, tool).join());
  // the same floor at the bottom of a hole the cutter does not go down
  const narrow = plate([{ loops: [circleLoop(20, 15, 3.5)], floor: 3.4 }]);
  assert.ok(!has(depthLevelsFor(params, narrow, tool), 3.4), depthLevelsFor(params, narrow, tool).join());
  // and with the allowance on its walls it does not go down the first one either
  assert.ok(!has(depthLevelsFor({ ...params, stockToLeave: 2 }, counterbore, tool), 5.4));
});

// The stepdown shares the depth out evenly and knows nothing about the part, so
// a floor between two levels is cleared to the level above it and then walled
// off from the one below — the stock in between stands on a finished surface
// and no pass in the operation ever reaches it. "There is 2mm left and the
// stepdown is 5mm, so it gets ignored."
test('a flat face between two levels gets a pass of its own', () => {
  const { mesh } = makeStepped({ base: 40, top: 20, baseHeight: 10, topHeight: 10 });
  const params = { topZ: 20, bottomZ: 0, stepdown: 7 };

  const even = depthLevelsFor({ ...params, flatPasses: false }, mesh, TOOL);
  assert.ok(!even.some((z) => Math.abs(z - 10) < 1e-6),
    `no level lands on the step face: ${even.join(', ')}`);

  const withFlat = depthLevelsFor(params, mesh, TOOL);
  assert.ok(withFlat.some((z) => Math.abs(z - 10) < 1e-6),
    `the step face at Z10 got a level: ${withFlat.join(', ')}`);
  // adding one can only make passes shallower, never deeper than the stepdown
  let previous = 20;
  for (const z of withFlat) {
    assert.ok(previous - z <= 7 + 1e-9, `pass ${previous}→${z} is within the stepdown`);
    previous = z;
  }
});

test('a level is added at a flat only when it is worth a whole pass', () => {
  // eleven faces a tenth of a millimetre apart: a level for each is a program
  // of shavings, which is what the gap exists to prevent
  const flats = [];
  for (let i = 0; i < 11; i++) flats.push({ z: 5 + i * 0.1, area: 100 });
  const swarm = withFlatLevels(depthPasses(20, 0, 7), 20, 7, { flats });
  assert.ok(swarm.length <= 5, `11 near-identical flats added at most one level (${swarm.length})`);

  // At every allowance, not only at none. The gap used to be consulted only
  // where nothing was promised, so the same eleven faces with 0.3mm asked for
  // got a level each — the protection was off in the case a user is most
  // likely to be in.
  const asked = withFlatLevels(depthPasses(20, 0, 7), 20, 7, { flats, leaves: 0.3 });
  assert.ok(asked.length <= 5,
    `the same eleven faces with an allowance asked for (${asked.length})`);

  // and a flat sitting on a level that already exists adds nothing
  const onLevel = withFlatLevels(depthPasses(20, 0, 5), 20, 5, { flats: [{ z: 10, area: 100 }] });
  assert.eq(onLevel.length, 4, 'Z10 is already a pass');

  // a sliver too small for the cutter to stand on is not a floor
  const sliver = withFlatLevels(depthPasses(20, 0, 7), 20, 7,
    { flats: [{ z: 10, area: 0.4 }], minFlatArea: 28 });
  assert.eq(sliver.length, 3, 'a 0.4mm² horizontal sliver is a tessellation artefact');
});

// A level *under* a floor is at a depth where the floor is solid part: the
// silhouette walls the cutter out and the pass takes nothing off it. Counting
// one as clearing the floor left the whole step standing, and the amount was
// not small — 3mm on a 0.3mm allowance, on a plain stepped plate.
test('a pass below a flat does not count as clearing it', () => {
  // stepdown 6 over 0..23 gives 5.75, 11.5, 17.25, 23 — 11.5 lands half a
  // millimetre under the 11mm step, and 0.5 is inside the 1.2mm gap
  const levels = withFlatLevels(depthPasses(23, 0, 6), 23, 6, {
    flats: [{ z: 12, area: 100 }, { z: 22, area: 100 }],
  });
  assert.ok(levels.some((z) => Math.abs(z - 12) < 1e-6),
    `the step at Z12 got its own pass despite Z11.5 just below it: ${levels.join(', ')}`);
  // and the top of the cut is not a pass either: a face 1mm below it has 1mm
  // of stock on it that nothing else removes
  assert.ok(levels.some((z) => Math.abs(z - 22) < 1e-6),
    `the face at Z22 got a pass despite topZ 1mm above it: ${levels.join(', ')}`);

  // A pass *above* a flat does clear it, to within what the operation said it
  // would leave — which is what decides it, not the gap. Half a millimetre
  // under a pass, with half a millimetre asked for, is a floor already done.
  const under = withFlatLevels(depthPasses(23, 0, 6), 23, 6,
    { flats: [{ z: 11, area: 100 }], leaves: 0.5 });
  assert.ok(!under.some((z) => Math.abs(z - 11) < 1e-6),
    `Z11.5 is 0.5 above the Z11 flat and clears it: ${under.join(', ')}`);

  // …and with nothing asked for, it does not: an allowance of none is the
  // strictest instruction there is, and it used to be read as no instruction at
  // all, which left this floor 0.5mm proud and adaptive's 2mm proud.
  const toSize = withFlatLevels(depthPasses(23, 0, 6), 23, 6,
    { flats: [{ z: 11, area: 100 }] });
  assert.ok(toSize.some((z) => Math.abs(z - 11) < 1e-6),
    `Z11 was left to the pass at Z11.5 with no allowance asked for: ${toSize.join(', ')}`);

  // and the allowance caps the gap: 20% of adaptive's two-diameter stepdown is
  // 4.8mm, which counted a floor 3mm under a pass as cleared
  const deep = withFlatLevels(depthPasses(23, 0, 24), 23, 24,
    { flats: [{ z: 12, area: 100 }, { z: 15, area: 100 }], leaves: 0.3 });
  assert.ok(deep.some((z) => Math.abs(z - 12.3) < 1e-6),
    `Z12 gets a pass though Z15 is 3mm above it: ${deep.join(', ')}`);
});

// A roughing pass that cuts a floor to size has taken the last cut on that
// surface with the roughing cutter and left the finishing pass nothing to do.
test('a flat pass leaves the allowance on the floor, not the part', () => {
  const bare = withFlatLevels(depthPasses(23, 0, 6), 23, 6,
    { flats: [{ z: 12, area: 100 }] });
  assert.ok(bare.some((z) => Math.abs(z - 12) < 1e-6),
    `with no allowance the pass lands on the floor: ${bare.join(', ')}`);

  const left = withFlatLevels(depthPasses(23, 0, 6), 23, 6,
    { flats: [{ z: 12, area: 100 }], leaves: 0.4 });
  assert.ok(left.some((z) => Math.abs(z - 12.4) < 1e-6),
    `0.4mm asked for is 0.4mm above the floor: ${left.join(', ')}`);
  assert.ok(!left.some((z) => Math.abs(z - 12) < 1e-6), 'and nothing lands on it');
});

// A clearing pass keeps its allowance under the cutter as well as beside it, so a level
// that lands *on* a floor, or anywhere within the allowance above it, is walled off from
// it. It used to count as clearing it, and round numbers land there all the time: a
// floor half way down a plate, a stepdown of half the plate, 0.3 to leave, and five
// millimetres stood on every floor of the part. Bottom Z set to the floor of a pocket,
// which is the obvious thing to set it to, left a whole stepdown there.
test('a floor that a level lands on is cleared to the allowance, not left standing', () => {
  const mesh = makeMilled([rectLoop(0, 0, 80, 60)], 10, [
    { loops: [rectLoop(-1, -1, 30, 61)], floor: 5 }, { loops: [rectLoop(40, 15, 70, 45, 6)], floor: 5 },
  ]);
  const stock = { min: [-2, -2, 0], max: [82, 62, 10] };
  const tool = { ...TOOL, type: 'flat', diameter: 8 };
  for (const type of ['clear2d', 'adaptive', 'pocket']) {
    for (const bottomZ of [0, 5]) {
      const params = {
        topZ: 10, bottomZ, stepdown: 5, stockToLeave: 0.3, stepover: 0.4, engagement: 0.2, rampAngle: 5,
        tolerance: 0.01, clearanceHeight: 20, finishPasses: 0,
      };
      const cl = generateToolpath({ type, name: type, tool, mesh, stock, params });
      const sim = simulateRemoval({ stock, ops: [{ cl, tool }], maxCells: 20000 });
      const at = (x, y) => sim.final[Math.round((y - sim.origin[1]) / sim.cellSize) * sim.width
        + Math.round((x - sim.origin[0]) / sim.cellSize)];
      if (type !== 'pocket') assert.close(at(15, 30), 5.3, 1e-3, `${type} to Z${bottomZ}: the step`);
      assert.close(at(55, 30), 5.3, 1e-3, `${type} to Z${bottomZ}: the pocket`);
    }
  }
});

// The property the two tests above are instances of, and the one that was
// false: asking for a *tighter* allowance must never leave more stock standing.
// It used to break at exactly zero, where the promise was read as no promise —
// 0.001mm left a floor to size and 0 left it 2mm proud.
test('a tighter allowance never leaves more on a floor than a looser one', () => {
  const floors = [
    { z: 12, area: 100 }, { z: 11.6, area: 100 }, { z: 8, area: 100 }, { z: 3.2, area: 100 },
  ];
  for (const stepdown of [3, 6, 24]) {
    let worseThan = null;
    let previous = -1;
    for (const leaves of [0, 0.05, 0.1, 0.3, 0.5, 1, 2]) {
      const levels = withFlatLevels(depthPasses(23, 0, stepdown), 23, stepdown,
        { flats: floors, leaves });
      // the most any floor is left standing under these levels
      let worst = 0;
      for (const f of floors) {
        const above = levels.filter((z) => z > f.z - 1e-6).sort((a, b) => a - b)[0];
        if (above != null) worst = Math.max(worst, above - f.z);
      }
      if (worst < previous - 1e-6) {
        worseThan = `${stepdown}mm stepdown: ${leaves}mm asked for leaves `
          + `${worst.toFixed(2)}mm, but the allowance below it left ${previous.toFixed(2)}mm`;
      }
      previous = worst;
      // and nothing is left with more than was asked for, bar the span of a run
      // of faces close enough together to be one face — these are 0.4mm apart,
      // so none of them is
      assert.ok(worst <= leaves + 1e-6,
        `${stepdown}mm stepdown, ${leaves}mm asked for, ${worst.toFixed(2)}mm left`);
    }
    assert.eq(worseThan, null, worseThan ?? '');
  }
});

test('clearing machines the flat face instead of leaving stock standing on it', () => {
  const { mesh } = makeStepped({ base: 40, top: 20, baseHeight: 10, topHeight: 10 });
  const stock = { min: [0, 0, 0], max: [40, 40, 20] };
  const params = {
    topZ: 20, bottomZ: 0, stepdown: 7, stepover: 0.5, engagement: 0.2,
    clearanceHeight: 30, stockToLeave: 0, tolerance: 0.01, direction: 'climb', rampAngle: 3,
  };
  for (const type of ['clear2d', 'adaptive']) {
    // Cutting moves only. A ramp descending from one level to the next passes
    // *through* the step face's height on its way, and its vertices land where
    // the ring geometry happens to put them — four of them exactly on Z10 the
    // day the ring spacing changed. That is a pass going past, not a pass at
    // this level, and counting it made the test report a flat pass nobody added.
    const at = (flatPasses) => {
      let moves = 0;
      eachMove(generateToolpath({
        type, name: type, tool: TOOL, mesh, stock, params: { ...params, flatPasses },
      }), (op, x, y, z, i, j, k, feed) => {
        if (op === OP.LINE && feed === FEED.CUT && Math.abs(z - 10) < 1e-6) moves++;
      });
      return moves;
    };
    assert.eq(at(false), 0, `${type} leaves the step face uncut when the option is off`);
    assert.ok(at(true) > 10, `${type} machines the step face (${at(true)} moves at Z10)`);
  }
});

test('contour cuts at every depth, offset by tool radius', () => {
  const cl = generateToolpath(contourArgs());
  assert.ok(cl.count > 10, 'produces moves');

  const cutZ = new Set();
  let minX = Infinity, maxX = -Infinity;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (op !== OP.LINE || feed === FEED.PLUNGE) return;
    cutZ.add(Math.round(z * 100) / 100);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
  });
  assert.eq([...cutZ].sort((a, b) => b - a).join(','), '3.33,1.67,0');
  assert.close(minX, -3, 0.01, 'offset outward by radius');
  assert.close(maxX, 13, 0.01);
});

test('contour never travels sideways below clearance height', () => {
  // What matters is not that every rapid sits at clearance — dropping straight
  // down the hole the tool is about to enter is both safe and the point of the
  // feed plane. What must never happen is a rapid *crossing* the job below it.
  const cl = generateToolpath(contourArgs());
  let prev = null;
  eachMove(cl, (op, x, y, z) => {
    if (op === OP.RAPID && prev) {
      const travelled = Math.hypot(x - prev[0], y - prev[1]);
      if (travelled > 1e-6) assert.close(z, 15, 1e-6, 'rapid crossed the job below clearance');
    }
    prev = [x, y, z];
  });
});

test('face covers the stock and cuts at bottomZ only', () => {
  const stock = { kind: 'box', min: [0, 0, 0], max: [10, 10, 6] };
  const cl = generateToolpath({
    type: 'face', name: 'face', tool: TOOL, stock,
    params: { topZ: 6, bottomZ: 5, stepdown: 2, stepover: 0.5, clearanceHeight: 15 },
  });
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  let first = null, last = null;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (op !== OP.LINE) return;
    assert.close(z, 5, 1e-6, 'single pass at bottomZ');
    first ??= x;
    last = x;
    if (feed === FEED.PLUNGE) return;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  });
  // On to the billet from outside it and off it again; in between it turns round
  // on the edge, which is as far out as a row has to go to be cut to its end.
  const off = (x) => x <= 0 - 3 || x >= 10 + 3;
  assert.ok(off(first) && off(last), `comes on and goes off clear of the stock (${first}, ${last})`);
  assert.ok(minX <= 0 && maxX >= 10, 'X runs to both ends of the stock');
  const { final } = simulateRemoval({ stock, ops: [{ tool: TOOL, cl }], maxCells: 40_000 });
  assert.ok(final.every((z) => Math.abs(z - 5) < 1e-3), 'and nothing is left standing at the ends or the corners');
  assert.ok(minY - 3 <= 0, 'first row covers stock front edge');
  assert.ok(maxY + 3 >= 10, 'last row covers stock back edge');
});

test('the facing raster sits on the billet at both ends', () => {
  // Marching rows out at the full stepover from one edge leaves whatever does
  // not divide evenly at the other: a ⌀25 mill at 0.6 over 70mm of stock put
  // its last row 9.25mm past the far edge and took a third of a bite there,
  // while the first row sat exactly on the near one. Spread across the span
  // instead — same number of rows, all of them on the work.
  const face = { number: 2, type: 'face', diameter: 25, flutes: 4, spindleRpm: 6000, feedCut: 1500, feedPlunge: 300 };
  for (const depth of [70, 62, 51.5, 40, 24]) {
    const cl = generateToolpath({
      type: 'face', name: 'face', tool: face,
      stock: { min: [0, 0, 0], max: [100, depth, 6] },
      params: { topZ: 6, bottomZ: 5, stepdown: 2, stepover: 0.6, clearanceHeight: 15 },
    });
    const ys = new Set();
    eachMove(cl, (op, x, y, z, i, j, k, feed) => {
      if (op === OP.LINE && feed !== FEED.PLUNGE) ys.add(Math.round(y * 1000) / 1000);
    });
    const rows = [...ys].sort((a, b) => a - b);
    const overLow = 0 - rows[0];
    const overHigh = rows[rows.length - 1] - depth;
    assert.close(overLow, overHigh, 0.01,
      `${depth}mm of stock: the raster hangs ${overLow.toFixed(2)}mm off one edge `
      + `and ${overHigh.toFixed(2)}mm off the other (rows ${rows.join(', ')})`);
    // and the bites are all the same, not full-width with a shaving at the end
    const gaps = rows.slice(1).map((v, n) => v - rows[n]);
    if (gaps.length > 1) {
      assert.close(Math.min(...gaps), Math.max(...gaps), 0.01,
        `${depth}mm of stock: uneven stepover ${gaps.map((g) => g.toFixed(2)).join(', ')}`);
    }
  }
});

test('unknown operation type throws', () => {
  assert.throws(() => generateToolpath({ type: 'nope' }));
});

test('estimateSeconds is positive and uses feeds', () => {
  const seconds = estimateSeconds(generateToolpath(contourArgs()));
  assert.ok(seconds > 1, `got ${seconds}`);
});

test('GRBL post emits sane program', () => {
  const cl = generateToolpath(contourArgs());
  const gcode = buildGcode('grbl', [{ name: 'cutout', cl }], { programName: 'test' }).text;
  assert.ok(gcode.startsWith('(test)'), 'program name comment');
  assert.ok(gcode.includes('G21 G90 G94 G17'), 'safety header');
  assert.ok(gcode.includes('M3 S10000'), 'spindle on');
  assert.ok(/G1 [^\n]*F300/.test(gcode), 'plunge feed');
  assert.ok(/F800/.test(gcode), 'cut feed');
  assert.ok(gcode.includes('M5'), 'spindle off');
  assert.ok(gcode.trimEnd().endsWith('M2'), 'program end');
  assert.ok(!/undefined|NaN/.test(gcode), 'no formatting garbage');
});

// --- slotting ---
//
// A slot is the one 2.5D operation whose *width* is the deliverable, and the
// one where entering wrongly breaks the cutter. Both are checked here: the
// outermost lanes have to land exactly on the wall, and nothing may arrive at
// depth without ramping to it.

const SLOT_TOOL = { number: 1, type: 'flat', diameter: 6, fluteLength: 20, flutes: 3 };

function slotArgs(params = {}) {
  return {
    type: 'slot',
    name: 'slot',
    tool: SLOT_TOOL,
    mesh: makeBox(10, 10, 5),
    stock: { min: [0, 0, 0], max: [10, 10, 5] },
    // a straight line across the billet, as a DXF would give it
    drawing: [{ points: [1, 5, 9, 5], closed: false }],
    params: {
      topZ: 5, bottomZ: 2, stepdown: 1.5, stepover: 0.5, clearanceHeight: 15,
      entryGap: 1, tolerance: 0.01, rampAngle: 3, direction: 'climb', slotWidth: 0,
    },
  };
}

test('a slot no wider than the cutter is one lane down the line', () => {
  const cl = generateToolpath(slotArgs());
  const ys = new Set();
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (op === OP.LINE && feed !== FEED.RAPID) ys.add(Math.round(y * 100) / 100);
  });
  assert.eq([...ys].join(','), '5', 'the cutter centre stays on the line');
});

test('a wider slot is cut down the middle and then out to each wall', () => {
  // 10mm slot, 6mm cutter: the walls are 2mm either side of the centreline
  const cl = generateToolpath(slotArgs({ }));
  const wide = generateToolpath({
    ...slotArgs(), params: { ...slotArgs().params, slotWidth: 10 },
  });
  const lanes = new Set();
  eachMove(wide, (op, x, y, z, i, j, k, feed) => {
    if (op === OP.LINE && feed !== FEED.RAPID) lanes.add(Math.round(y * 100) / 100);
  });
  const sorted = [...lanes].sort((a, b) => a - b);
  assert.close(sorted[0], 3, 0.01, 'the outermost lane lands on the wall');
  assert.close(sorted[sorted.length - 1], 7, 0.01, 'and so does the other one');
  assert.ok(lanes.has(5), 'and the middle is cut');
  assert.ok(wide.count > cl.count, 'a wider slot is more work than a single lane');
});

test('a slot typed far wider than the billet stops at the billet', () => {
  // The width has no upper limit in the panel, and every lane is an offset of
  // the whole line: 100 metres asked for tens of thousands of lanes and ran the
  // worker out of memory.
  const started = Date.now();
  const cl = generateToolpath({
    ...slotArgs(), params: { ...slotArgs().params, slotWidth: 100000 },
  });
  assert.ok(Date.now() - started < 5000, 'it finishes');
  assert.ok(cl.notes.some((n) => n.level === 'warn' && /wider than the billet/.test(n.text)),
    'and says the width was more than there is');
});

test('a slot ramps down rather than plunging into a full-width cut', () => {
  // Top 5, bottom 2, 1.5mm stepdown: two levels, at 3.5 and 2. A plunge to a
  // *previous* level's floor is through the slot the last pass already cut and
  // is fine; a plunge to the depth this pass is about to cut at is the cutter
  // being used as a drill, in the one place that is worst for it.
  const cl = generateToolpath(slotArgs());
  const levels = depthPasses(5, 2, 1.5);
  const plungedTo = [];
  let ramps = 0;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (op !== OP.LINE) return;
    if (feed === FEED.RAMP) ramps++;
    if (feed === FEED.PLUNGE) plungedTo.push(Math.round(z * 1000) / 1000);
  });
  assert.ok(ramps > 0, 'the entry ramps');
  assert.ok(plungedTo.length > 0, 'and it does get down to the material somehow');
  for (const z of plungedTo) {
    assert.ok(z >= levels[levels.length - 1] + 1e-6 || z >= 5 - 1e-6,
      `plunged to Z${z}, which is the depth the pass cuts at`);
  }
});

test('a slot narrower than the cutter is refused, not silently widened', () => {
  const cl = generateToolpath({
    ...slotArgs(), params: { ...slotArgs().params, slotWidth: 3 },
  });
  const warned = cl.notes.filter((n) => n.level === 'warn').map((n) => n.text).join(' ');
  assert.ok(/never narrower/.test(warned), `expected a refusal, got "${warned}"`);
});

// A part machined out of stock its own size — no margin — is the case where the
// clearing region's outer boundary and the part's keep-out are the *same* line,
// and they have to cancel exactly. They did not: the stock outline was a
// rectangle with square corners and the keep-out a round-joined offset, so a
// hairline of "region" survived along every edge, 0.03mm wide and the length of
// the billet. Being a piece of its own it came back as a ring of its own, took
// a lead-in arc, and the arc plunged the cutter 2mm inside the finished edge of
// the part and seven millimetres deep — on a program that is clean the moment
// the lead is set to anything else.
test('clearing a part the size of its billet leaves no hairline to cut', async () => {
  const { makePocketBlock } = await import('./fixtures.js');
  const SIZE = 60;
  const mesh = makePocketBlock({ size: SIZE, pocketSize: 40, height: 20, depth: 10 }).mesh;
  const stock = { kind: 'box', min: [0, 0, 0], max: [SIZE, SIZE, 22] };
  const tool = { ...TOOL, type: 'flat', diameter: 6, flutes: 2, fluteLength: 30 };

  for (const leadType of ['none', 'arc', 'tangent']) {
    const cl = generateToolpath({
      type: 'clear2d',
      name: 'c',
      tool,
      mesh,
      stock,
      params: {
        topZ: 22, bottomZ: 10, clearanceHeight: 40, tolerance: 0.02,
        stepdown: 3, stepover: 0.5, stockToLeave: 0, direction: 'climb',
        leadType, leadRadius: 2, entryGap: 1,
      },
    });
    // Below the top of the part the only thing to clear is the pocket, whose
    // tool centre lives in 13..47. Anything cutting outside that has gone into
    // the frame the part is made of.
    let worst = 0;
    let prev = null;
    eachMove(cl, (op, x, y, z, i, j, k, feed) => {
      if (op === OP.DRILL) { prev = null; return; }
      if (prev && feed !== FEED.RAPID && z < 19.5) {
        for (const [px, py] of [[prev[0], prev[1]], [x, y]]) {
          // how far the cutter's disc reaches into the 0..60 frame
          const into = Math.min(
            Math.min(px + 3, 60) - Math.max(px - 3, 0),
            Math.min(py + 3, 60) - Math.max(py - 3, 0),
          );
          const inPocket = px > 12.9 && px < 47.1 && py > 12.9 && py < 47.1;
          if (!inPocket && into > 0) worst = Math.max(worst, into);
        }
      }
      prev = [x, y, z];
    });
    assert.close(worst, 0, 1e-6,
      `leadType ${leadType}: the pass put ${worst.toFixed(2)}mm of cutter into the part frame`);
  }
});

test('a pocket ramps in at the angle it was set to, not round its own middle', () => {
  // The innermost ring of a square pocket is its medial point — a loop 0.05mm
  // across — and every level was entered by ramping round it: eight laps of a
  // point, a 62° plunge written as thirty-two blocks, set to 3°.
  const part = makePocketBlock();
  const stock = { min: [-1, -1, 0], max: [41, 41, 10] };
  for (const stepover of [0.4, 0.7]) {
    const cl = generateToolpath({
      type: 'pocket', tool: TOOL, mesh: part.mesh, stock,
      params: {
        topZ: 10, bottomZ: part.floorZ, stepdown: 3, stepover, rampAngle: 3, clearanceHeight: 20,
        stockToLeave: 0, tolerance: 0.01, leadType: 'none', direction: 'climb',
      },
    });
    let prev = null;
    let horizontal = 0;
    let drop = 0;
    let across = 0;
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    eachMove(cl, (opcode, x, y, z, _a, _b, _c, feed) => {
      if (prev && opcode === OP.LINE && feed === FEED.RAMP) {
        horizontal += Math.hypot(x - prev[0], y - prev[1]);
        drop += prev[2] - z;
        box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y);
        box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
      }
      prev = [x, y, z];
    });
    across = Math.max(box[2] - box[0], box[3] - box[1]);
    const angle = (Math.atan2(drop, horizontal) * 180) / Math.PI;
    assert.ok(drop > 0, `stepover ${stepover}: the pocket ramps in`);
    assert.close(angle, 3, 0.2, `stepover ${stepover}: at the 3° it was set to, got ${angle.toFixed(1)}°`);
    assert.ok(across > 2, `on a circle of real size, got ${across.toFixed(2)}mm across`);
  }
});

// --- a contour worked from inside its outline -------------------------------
//
// "Inside the profile (open it up)": the cutter runs inside the outline, so the
// outline is the wall of an opening and the wall is outside it. The winding of
// a loop says the opposite - an outline encloses metal, a hole encloses air -
// which is right for a part and backwards here: a cut asked to climb was a
// conventional one, and a lead curled out into the wall, where the room check
// found it did not fit and dropped it without being asked.

/** The loops the tool walks at `z`, as signed areas: positive is counter-clockwise. */
function loopAreasAt(cl, z) {
  const runs = [];
  let run = null;
  eachMove(cl, (op, x, y, zz, i, j, k, feed) => {
    if (op !== OP.RAPID && feed !== FEED.LEAD && Math.abs(zz - z) < 1e-6) {
      (run ??= []).push([x, y]);
    } else if (run) { runs.push(run); run = null; }
  });
  if (run) runs.push(run);
  return runs.filter((r) => r.length >= 4).map((pts) => {
    let a = 0;
    for (let n = 0; n < pts.length; n++) {
      const [x0, y0] = pts[n];
      const [x1, y1] = pts[(n + 1) % pts.length];
      a += x0 * y1 - x1 * y0;
    }
    return a / 2;
  });
}

function insideContour(side, direction, over = {}, mesh = makeBox(30, 20, 10)) {
  return generateToolpath({
    type: 'contour2d', name: 'c', tool: { ...TOOL, diameter: 4 }, mesh,
    stock: { min: [-2, -2, 0], max: [32, 22, 10] },
    params: {
      topZ: 10, bottomZ: 0, stepdown: 20, clearanceHeight: 20, stockToLeave: 0, tolerance: 0.01,
      rampAngle: 0, leadType: 'none', side, direction, ...over,
    },
  });
}

test('a contour worked from inside its outline climbs with the wall on its right', () => {
  // Climb keeps the metal on the tool's right. Round the outside of a part the
  // metal is inside the loop, so that is clockwise; inside an opening the wall
  // is outside it, so it is counter-clockwise - the other way round.
  const around = (cl) => Math.sign(loopAreasAt(cl, 0)[0]);
  assert.eq(around(insideContour('outside', 'climb')), -1, 'round a part: clockwise');
  assert.eq(around(insideContour('outside', 'conventional')), 1, 'and counter-clockwise the other way');
  assert.eq(around(insideContour('inside', 'climb')), 1, 'inside an opening: counter-clockwise');
  assert.eq(around(insideContour('inside', 'conventional')), -1, 'and clockwise the other way');
});

test('an island in an opening is climbed the other way from its wall', () => {
  // The bore is an island as far as an opening goes: metal inside it, air
  // between it and the wall. So it is walked the way a part is.
  const tube = makeTube(15, 10, 14, 4, 10, 48);
  const areas = loopAreasAt(insideContour('inside', 'climb', { profile: 'all' }, tube), 0);
  assert.eq(areas.length, 2, 'the outline and the bore');
  areas.sort((a, b) => Math.abs(b) - Math.abs(a));
  assert.eq(Math.sign(areas[0]), 1, 'the wall: counter-clockwise');
  assert.eq(Math.sign(areas[1]), -1, 'the island: clockwise');
});

test('a lead into an opening curls into the opening, and is not dropped', () => {
  for (const leadType of ['arc', 'tangent']) {
    const cl = insideContour('inside', 'climb', { leadType, leadRadius: 2 });
    const ring = [];
    const lead = [];
    eachMove(cl, (op, x, y, z, i, j, k, feed) => {
      if (op === OP.RAPID) return;
      (feed === FEED.LEAD ? lead : ring).push([x, y, z]);
    });
    assert.ok(lead.length > 0, `${leadType}: there is a lead`);
    assert.ok(!cl.notes.some((n) => /lead is left off/.test(n.text)), `${leadType}: none was dropped`);
    // the tool-centre outline is the box 2mm in from the 30x20 part's edges
    // the tool's own radius in, and a lead that stays in the opening is inside it
    const inside = ([x, y]) => x > 2 - 1e-6 && x < 28 + 1e-6 && y > 2 - 1e-6 && y < 18 + 1e-6;
    assert.ok(lead.every(inside), `${leadType}: the lead stays in the opening`);
  }
});

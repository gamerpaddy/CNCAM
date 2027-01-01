// A finishing pass leaves out the ground the passes before it already left at the
// height it would cut it at.
//
// The claim has two halves and they pull opposite ways, as rest machining does.
// The program has to get shorter — on a part with a faced top a raster or a
// scallop pass used to walk every row of that top, at the top's own height, in
// contact with metal it did not remove — and everything that is *not* finished
// has to be cut all the same, because a place skipped on a wrong word is metal
// left standing on the part, not a saving.

import { test, assert } from './runner.js';
import { generateToolpath, estimateSeconds } from '../engine/toolpath.js';
import { generateParallel3d } from '../engine/strategies/parallel3d.js';
import { generateScallop } from '../engine/strategies/scallop.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import { clearedStack, deductedBefore } from '../engine/rest.js';
import { clearedProbe } from '../engine/regions.js';
import { depthLevelsFor } from '../engine/stock.js';
import { makeBox, makeStepped } from './fixtures.js';

const BALL = {
  number: 2, type: 'ball', name: '6mm ball', diameter: 6, flutes: 2,
  fluteLength: 20, spindleRpm: 12000, feedCut: 800, feedPlunge: 250,
};
const FACER = {
  number: 1, type: 'flat', name: '25mm face mill', diameter: 25, flutes: 4,
  fluteLength: 15, spindleRpm: 8000, feedCut: 1200, feedPlunge: 400,
};

// A 40mm base 10 high with a 20mm boss on it reaching z 20, so the part has two
// flats: the top of the boss at 20 and the ledge round it at 10 — and two
// millimetres of billet standing over all of it.
const part = makeStepped({ base: 40, top: 20, baseHeight: 10, topHeight: 10 });
const STOCK = { kind: 'box', min: [-5, -5, 0], max: [45, 45, 22] };
const TOLERANCE = 0.01;

const FACE_PARAMS = {
  topZ: 22, bottomZ: 20, stepdown: 2, stepover: 0.6, clearanceHeight: 30, entryGap: 1,
  tolerance: TOLERANCE, stockToLeave: 0, pattern: 'zigzag',
};
const FINISH_PARAMS = {
  topZ: 22, bottomZ: 0, stepdown: 2, stepover: 0.25, clearanceHeight: 30, entryGap: 1,
  tolerance: TOLERANCE, stockToLeave: 0, pattern: 'zigzag', angleDeg: 0,
  // no staying down across a gap: every skipped stretch is a retract, so a move
  // at the height of the top can only be the pass cutting it
  linkDistance: 0,
};

function facePass(allowance = 0, mesh = part.mesh, stock = STOCK, params = FACE_PARAMS) {
  return generateToolpath({
    type: 'face', name: 'face', tool: FACER, mesh, stock,
    params: { ...params, stockToLeave: allowance },
  });
}

/**
 * What the app hands a finisher after `face`: the stack at the levels it will
 * ask about — and `also`, for a level only the face knows about.
 */
function afterFace(face, {
  mesh = part.mesh, stock = STOCK, params = FINISH_PARAMS, also = [],
} = {}) {
  const levels = [...depthLevelsFor(params, mesh, BALL), ...also];
  return {
    include: [],
    avoid: [],
    cleared: clearedStack([{ cl: face, tool: FACER }], levels, { tolerance: TOLERANCE, stock }),
    edgePaths: [],
  };
}

// The generators themselves, not the dispatcher: the dispatcher keeps whichever
// of the skipping pass and the whole one is quicker (toolpath.js
// skippingWhenFaster), and these tests are about what skipping does.
const GENERATORS = { parallel3d: generateParallel3d, scallop: generateScallop };
function finish(type, regions, { mesh = part.mesh, stock = STOCK, params = {} } = {}) {
  return GENERATORS[type]({
    mesh, tool: BALL, stock, regions, params: { ...FINISH_PARAMS, ...params },
  });
}

function cutLength(cl) {
  let sum = 0;
  let prev = null;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (prev && op === OP.LINE && feed !== FEED.RAPID) {
      sum += Math.hypot(x - prev[0], y - prev[1], z - prev[2]);
    }
    prev = [x, y, z];
  });
  return sum;
}

/** The cutting moves that end at or above `z` — the pass at work on a surface that high. */
function cutsAbove(cl, z) {
  let n = 0;
  eachMove(cl, (op, x, y, moveZ, i, j, k, feed) => {
    if (op === OP.LINE && feed !== FEED.RAPID && moveZ >= z) n++;
  });
  return n;
}

function noteMatching(cl, level, pattern) {
  return (cl.notes ?? []).find((n) => n.level === level && pattern.test(n.text));
}

const square = (a, b) => [a, a, b, a, b, b, a, b];

test('clearedProbe: a tip at or above the level, over cleared ground, has nothing to cut', () => {
  const stack = [{ z: 10, loops: [square(0, 40)], flank: 0 }];
  const probe = clearedProbe({ cleared: stack }, {
    radius: 3, tolerance: TOLERANCE, bounds: { min: [0, 0], max: [40, 40] },
  });
  assert.ok(probe(20, 20, 10), 'a tip at the level the earlier pass cut to');
  assert.ok(probe(20, 20, 12), 'a tip above it');
  assert.ok(!probe(20, 20, 9.5),
    'a tip below it is in metal the earlier pass never reached');
  assert.ok(!probe(1, 20, 10),
    'a centre within a radius of the edge has part of its disc over metal');
  assert.ok(probe(6, 20, 10), 'and a radius and a bit inside the edge it has none');
  assert.ok(!probe(60, 20, 10), 'nothing is said about ground outside the grid it was built for');
});

test('clearedProbe: the level the tip is at picks the slice, not the deepest one', () => {
  // A roughing pass clears less the deeper it goes: a small area at 4, the whole
  // plate at 10. A tip at 10 has the whole plate under it; a tip at 6 has only
  // what was cleared down to 4, which is the middle.
  const stack = [
    { z: 4, loops: [square(10, 30)], flank: 0 },
    { z: 10, loops: [square(0, 40)], flank: 0 },
  ];
  const probe = clearedProbe({ cleared: stack }, {
    radius: 1, tolerance: TOLERANCE, bounds: { min: [0, 0], max: [40, 40] },
  });
  assert.ok(probe(5, 5, 10), 'the corner is cleared to 10');
  assert.ok(!probe(5, 5, 6), 'but was never cleared to 6');
  assert.ok(probe(20, 20, 6), 'the middle was');
  assert.ok(!probe(20, 20, 3), 'and nothing was cleared as deep as 3');
});

test('clearedProbe: no height-aware cleared ground means nothing is skipped', () => {
  const bounds = { min: [0, 0], max: [40, 40] };
  assert.eq(clearedProbe(null, { bounds }), null, 'no regions at all');
  assert.eq(clearedProbe({ cleared: [] }, { bounds }), null, 'an empty stack');
  assert.eq(clearedProbe({ cleared: [square(0, 40)] }, { bounds }), null,
    'a bare list of loops has no level to ask about');
  assert.eq(clearedProbe({ cleared: [{ z: 5, loops: [square(0, 40)] }] }, {}), null,
    'and without the grid it is to be asked over');
});

test('a faced top is left out of the raster, and what is below it is still cut', () => {
  const free = finish('parallel3d', null);
  const skipped = finish('parallel3d', afterFace(facePass()));

  assert.ok(cutsAbove(free, 19.99) > 0, 'unrestricted, the pass walks the top of the boss');
  assert.eq(cutsAbove(skipped, 19.99), 0, 'after the face it does not');
  assert.ok(cutLength(skipped) < cutLength(free) * 0.9,
    `and is shorter for it: ${cutLength(skipped).toFixed(0)} of ${cutLength(free).toFixed(0)}mm`);
  // the ledge is a floor 10mm lower, with the whole billet still standing over it
  assert.ok(cutsAbove(skipped, 9.99) > 0 && cutLength(skipped) > cutLength(free) * 0.4,
    'the ledge and the walls are still finished');
  assert.ok(noteMatching(skipped, 'info', /\d+% of the surface .* is left out/),
    `it says what it left out: ${skipped.notes?.map((n) => n.text)}`);
});

test('the same for scallop, whose passes cover the whole top with contours', () => {
  const params = { scallopHeight: 0.05 };
  const free = finish('scallop', null, { params });
  const skipped = finish('scallop', afterFace(facePass()), { params });
  assert.ok(cutsAbove(free, 19.99) > 0, 'unrestricted, a contour runs across the top');
  assert.eq(cutsAbove(skipped, 19.99), 0, 'after the face none does');
  assert.ok(cutLength(skipped) < cutLength(free) * 0.9,
    `${cutLength(skipped).toFixed(0)} of ${cutLength(free).toFixed(0)}mm`);
  assert.ok(cutLength(skipped) > 0, 'the rest of the part is still there');
});

test('a face that left an allowance did not finish the top, and it is not skipped', () => {
  // The finisher wants the top at 20; the face stopped at 20.5. Half a
  // millimetre of metal is standing there and it is the finisher's.
  const free = finish('parallel3d', null);
  const regions = afterFace(facePass(0.5), { also: [20.5] });
  assert.ok(regions.cleared.some((slice) => slice.z === 20.5),
    'the face is on the stack, at the level it stopped at');
  const after = finish('parallel3d', regions);
  assert.ok(cutsAbove(after, 19.99) > 0, 'the top is cut');
  assert.ok(cutLength(after) > cutLength(free) * 0.95,
    `as much as ever: ${cutLength(after).toFixed(0)} of ${cutLength(free).toFixed(0)}mm`);
});

test('a finisher that leaves an allowance of its own skips what is already below that', () => {
  // The finisher is to leave 0.3 on the top: its tip stays at 20.3. A face at 20
  // is under that — there is nothing between the tip and the metal to cut.
  const after = finish('parallel3d', afterFace(facePass()), { params: { stockToLeave: 0.3 } });
  assert.eq(cutsAbove(after, 20.2), 0, 'nothing is cut on the top');
});

test('a pass with nothing left to cut says that, and does not send you to the heights', () => {
  // A plain block faced to its own top, from a billet no bigger than it: every
  // surface the finisher could reach is already at height. (With a margin of
  // billet round it the walls are real work — the ball has to cut the margin
  // down to the base — and that is not this case.)
  const block = makeBox(40, 40, 10);
  const stock = { kind: 'box', min: [0, 0, 0], max: [40, 40, 12] };
  const face = facePass(0, block, stock, { ...FACE_PARAMS, topZ: 12, bottomZ: 10 });
  const options = { mesh: block, stock, params: { topZ: 12 } };
  const cl = finish('parallel3d', afterFace(face, { mesh: block, stock }), options);
  assert.eq(cl.count, 0, 'no moves');
  assert.ok(noteMatching(cl, 'warn', /nothing left to cut/), `says why: ${cl.notes?.map((n) => n.text)}`);
  assert.ok(!(cl.notes ?? []).some((n) => /Top Z and Bottom Z|region filter/.test(n.text)),
    'and does not blame the heights or a region');

  const scallop = finish('scallop', afterFace(face, { mesh: block, stock }), options);
  assert.ok(noteMatching(scallop, 'warn', /nothing left to cut/),
    `scallop too: ${scallop.notes?.map((n) => n.text)}`);
});

test('through the dispatcher, leaving ground out is never slower than cutting it', () => {
  const regions = afterFace(facePass());
  for (const type of ['parallel3d', 'scallop']) {
    const params = { ...FINISH_PARAMS, ...(type === 'scallop' ? { scallopHeight: 0.05 } : {}) };
    const run = (r) => generateToolpath({
      type, name: type, tool: BALL, mesh: part.mesh, stock: STOCK, regions: r, params,
    });
    const whole = estimateSeconds(run({ ...regions, cleared: [] }));
    const chosen = estimateSeconds(run(regions));
    assert.ok(chosen <= whole + 1e-6,
      `${type}: ${chosen.toFixed(0)}s against ${whole.toFixed(0)}s for the whole surface`);
  }
});

test('and where every stretch left out costs a retract and a re-entry, it cuts the whole surface', () => {
  // Small finished patches dotted over a face. What is saved is what the cutter
  // would have cut wholly inside one, a couple of millimetres across; what it costs
  // is that every row through them is broken, and with no staying down across a gap
  // each piece the face falls into is a retract and a plunge back in. That costs
  // more than it saves, so the pass that cuts the whole surface is the quicker one,
  // and it is the one that comes out, with the reason. (It used to be shown on a
  // tower whose top was finished: a raster went up and down the tower on every row,
  // and does not any more.)
  const block = makeBox(40, 40, 10);
  const stock = { kind: 'box', min: [0, 0, 0], max: [40, 40, 10] };
  const patches = [];
  for (let x = 1; x < 30; x += 9) for (let y = 1; y < 30; y += 9) patches.push([x, y, x + 8, y, x + 8, y + 8, x, y + 8]);
  const regions = { include: [], avoid: [], cleared: [{ z: 10, loops: patches }], edgePaths: [] };
  const over = { topZ: 10, clearanceHeight: 20 };
  const params = { ...FINISH_PARAMS, ...over };
  const options = { mesh: block, stock, params: over };
  const skipping = finish('parallel3d', regions, options);
  const whole = finish('parallel3d', { ...regions, cleared: [] }, options);
  assert.ok(estimateSeconds(skipping) > estimateSeconds(whole),
    `the fixture is not one where skipping loses: ${estimateSeconds(skipping).toFixed(0)}s `
    + `against ${estimateSeconds(whole).toFixed(0)}s`);
  const chosen = generateToolpath({
    type: 'parallel3d', name: 'p', tool: BALL, mesh: block, stock, regions, params,
  });
  assert.eq(chosen.count, whole.count, 'it walks the whole of it');
  assert.ok(noteMatching(chosen, 'info', /would have taken longer/), 'and says why');
});

test('a bare list of cleared loops keeps its old meaning for a finisher', () => {
  // No levels in it, so no heights to compare — the finisher takes it out of its
  // window as it always did. Covering the whole billet, that is all of it.
  const everything = { include: [], avoid: [], cleared: [square(-50, 100)], edgePaths: [] };
  const cl = finish('parallel3d', everything);
  assert.eq(cl.count, 0);
  assert.ok(noteMatching(cl, 'warn', /nothing left to machine after the region filter/));
});

test('which passes a finisher leaves out: facing always, the rest when asked', () => {
  const ops = [
    { id: 'face', type: 'face', enabled: true, params: {} },
    { id: 'rough', type: 'adaptive', enabled: true, params: {} },
    { id: 'off', type: 'face', enabled: false, params: {} },
    { id: 'p', type: 'parallel3d', enabled: true, params: {} },
    { id: 's', type: 'scallop', enabled: true, params: {} },
    { id: 'w', type: 'waterline', enabled: true, params: {} },
    { id: 'pencil', type: 'pencil', enabled: true, params: {} },
  ];
  const ids = (id, extra = {}) => {
    const op = ops.find((o) => o.id === id);
    return deductedBefore({ ...op, params: { ...op.params, ...extra } }, ops).map((o) => o.id).join();
  };
  assert.eq(ids('p'), 'face', 'a raster leaves out what the face finished, with no switch to find');
  assert.eq(ids('s'), 'face', 'and so does a scallop pass');
  assert.eq(ids('w'), '', 'a waterline has no top to re-trace');
  assert.eq(ids('pencil'), '', 'nor does a pencil pass');
  assert.eq(ids('p', { restMachining: true }), 'face,rough',
    'with the switch on it is everything above it, disabled passes excepted');
  assert.eq(ids('w', { restMachining: true }), 'face,rough,p,s',
    'whatever the pass is, and whatever is above it');
});

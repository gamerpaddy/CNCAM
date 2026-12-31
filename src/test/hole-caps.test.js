// Drilled holes left to the drill: with a size set, the passes that mill the rest of
// the part go over every round hole up to it, and the ones above it are still milled.
//
// The part is the sample plate: four ⌀6 through, a ⌀10 through, a blind ⌀8, a ⌀20. What
// is asked is where the cutter is below the face, which is the only thing going down a
// hole can mean.

import { test, assert } from './runner.js';
import { parseSTL } from '../io/stl.js';
import { meshFromSoup, computeBounds, flatLevels } from '../geom/mesh.js';
import { loadSampleBuffer } from './samples.js';
import { capHoles, LEAVES_DRILLED } from '../engine/hole-caps.js';
import { generateToolpath } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import { OP_PARAM_GROUPS } from '../app/op-params.js';
import { makeMilled, rectLoop, circleLoop, makeBox } from './fixtures.js';

const HOLES = [6, 8, 10, 20];
const tool = (type, diameter) => ({
  number: 1, type, diameter, name: `⌀${diameter} ${type}`, cornerRadius: 0, fluteLength: 30, flutes: 3,
  spindleRpm: 12000, feedCut: 1200, feedPlunge: 300,
});

async function plate() {
  const mesh = meshFromSoup(parseSTL(await loadSampleBuffer('test-hole-plate.stl')));
  const b = computeBounds(mesh.positions);
  const stock = { kind: 'box', min: [b.min[0] - 2, b.min[1] - 2, b.min[2]], max: [b.max[0] + 2, b.max[1] + 2, b.max[2] + 1] };
  return { mesh, stock, bounds: b };
}

/** How many moves at feed end below `z` inside the part's outline: on a plate, down a hole. */
function downHoles(cl, z, { min, max }) {
  let n = 0;
  eachMove(cl, (op, x, y, at, i, j, k, feed) => {
    if (op === OP.LINE && feed !== FEED.RAPID && at < z - 0.05
      && x > min[0] && x < max[0] && y > min[1] && y < max[1]) n++;
  });
  return n;
}

test('milling goes over the holes that are drilled, and still down the bigger ones', async () => {
  const { mesh, stock, bounds } = await plate();
  const cut = (type, cutter, drilledUpTo) => generateToolpath({
    type, name: type, tool: cutter, mesh, stock,
    params: { ...defaultParamsFor(type, { stock, modelBounds: bounds, tool: cutter }), drilledUpTo },
  });
  const top = bounds.max[2];
  for (const [type, cutter] of [
    ['adaptive', tool('flat', 4)], ['clear2d', tool('flat', 4)], ['pocket', tool('flat', 4)],
    ['parallel3d', tool('ball', 4)], ['scallop', tool('ball', 4)], ['waterline', tool('ball', 4)],
  ]) {
    const every = downHoles(cut(type, cutter, 0), top, bounds);
    const big = downHoles(cut(type, cutter, 10), top, bounds);
    const none = downHoles(cut(type, cutter, 20), top, bounds);
    assert.ok(every > big, `${type}: into every hole ${every}, into the ⌀20 alone ${big}`);
    // (a raster finds nothing to finish in a hole with no floor)
    if (type !== 'parallel3d' && type !== 'scallop') assert.ok(big > 0, `${type}: the ⌀20 is milled`);
    assert.eq(none, 0, `${type}: and with that one drilled too there is nothing to go down for`);
  }
});

test('the panel offers it for the strategies that do it, and for spotting', () => {
  const offered = OP_PARAM_GROUPS.flatMap((g) => g.fields).filter((f) => f.key === 'drilledUpTo').flatMap((f) => f.ops);
  assert.eq(offered.sort().join(), [...LEAVES_DRILLED, 'spot'].sort().join());
});

test('a cap is level with the face its hole is in, on every step of a stepped hole', () => {
  // a ⌀14 counterbore 6 deep over a ⌀8 that goes through, and a ⌀8 in the floor of a pocket
  const mesh = makeMilled([rectLoop(0, 0, 80, 40)], 20, [
    { loops: [circleLoop(20, 20, 7)], floor: 14 }, { loops: [circleLoop(20, 20, 4)], floor: 0 },
    { loops: [rectLoop(45, 8, 75, 32, 4)], floor: 11 }, { loops: [circleLoop(60, 20, 4)], floor: 0 },
  ]);
  const levels = (m) => flatLevels(m).filter((l) => l.area > 1).map((l) => l.z);
  const capped = capHoles(mesh, 14);
  assert.eq(JSON.stringify(levels(capped)), JSON.stringify(levels(mesh)), 'no level that was not there');
  const added = capped.positions.length / 3 - mesh.positions.length / 3;
  assert.eq(added, 3 * 49, 'the counterbore, the hole under it and the one in the pocket');
  assert.eq(capHoles(mesh, 8).positions.length / 3 - mesh.positions.length / 3, 2 * 49);
  assert.ok(capHoles(mesh, 14) === capped, 'made once');
  const box = makeBox(20, 20, 10);
  assert.ok(capHoles(box, 14) === box, 'nothing to cap is the part itself');
});

test('spotting takes the holes that are drilled when it is told which those are', async () => {
  const { mesh, stock, bounds } = await plate();
  const spot = { ...tool('spot', 6), tipAngle: 90 };
  const count = (drilledUpTo) => {
    const cl = generateToolpath({
      type: 'spot', name: 's', tool: spot, mesh, stock,
      params: { ...defaultParamsFor('spot', { stock, modelBounds: bounds, tool: spot }), drilledUpTo },
    });
    let n = 0;
    eachMove(cl, (op) => { if (op === OP.DRILL) n++; });
    return [n, cl.notes.filter((note) => note.level === 'warn').map((note) => note.text).join(' | ')];
  };
  assert.eq(count(0)[0], 7);
  assert.eq(count(10)[0], 6, 'all but the ⌀20');
  assert.eq(count(6)[0], 4);
  const [none, why] = count(5);
  assert.eq(none, 0);
  assert.ok(/no hole is ⌀5 or under — this part has/.test(why), why);
  assert.ok(HOLES.every((d) => why.includes(d.toFixed(2))) && LEAVES_DRILLED.has('pocket'), why);
});

// Picking faces and machining only what was picked.
//
// A face is the unit a click selects, and the picks reach the engine as regions:
// "machine only here", "never machine here". Three things went wrong with that
// and are pinned here.
//
//   * Face recovery on a mesh with no B-rep (an STL) merged a flat into the
//     fillet beside it whenever the fillet was a little coarser or a little
//     larger than the one case the rule was tuned on, so picking the top of a
//     rounded part picked the whole part.
//   * A hole picked by its own wall was a ring a few millimetres wide, and the
//     point operations eroded it by the hole's radius: a ⌀20 bore could not be
//     picked, a ⌀10 next to it could.
//   * A pick that resolved to nothing — a face number the model no longer has,
//     a face with no footprint — was an empty include list, and an empty include
//     list is how a program with no picks looks: the whole part was machined.

import { test, assert } from './runner.js';
import {
  makeRoundedBox, makeRoundedPocketBlock, makeRevolved, makeTube, makeBox,
} from './fixtures.js';
import { meshFromSoup } from '../geom/mesh.js';
import { buildFaces, faceFootprint } from '../geom/faces.js';
import { loopArea, offsetLoops } from '../geom/clipper.js';
import { pointInLoops } from '../geom/inside.js';
import { generateToolpath } from '../engine/toolpath.js';
import { applyRegionsToArea, regionAllowsPoint } from '../engine/regions.js';
import { eachMove, OP } from '../engine/cl.js';
import {
  resolveRegions, togglePicked, pickIsStale, faceSignature, invalidateFaces,
} from '../app/regions-ui.js';
import { stalePicks, opBlockedReason } from '../app/op-status.js';
import { parseSTL } from '../io/stl.js';
import { loadSampleBuffer } from './samples.js';

/** The facts about a face that tell a test which one it is. */
function describeFaces(mesh) {
  const { faces } = buildFaces(mesh);
  return faces.map((tris, id) => {
    const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    let area = 0;
    let up = 0;
    for (const t of tris) {
      const p = [0, 1, 2].map((k) => {
        const i = mesh.indices[t * 3 + k] * 3;
        return [mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]];
      });
      for (const q of p) {
        for (let a = 0; a < 3; a++) {
          box.min[a] = Math.min(box.min[a], q[a]);
          box.max[a] = Math.max(box.max[a], q[a]);
        }
      }
      const u = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
      const v = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
      const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      area += Math.hypot(...cross) / 2;
      up += cross[2] / 2;
    }
    return {
      id, tris: tris.length, area, up: up / (area || 1), min: box.min, max: box.max,
    };
  });
}

const topOf = (mesh) => {
  let top = -Infinity;
  for (let i = 2; i < mesh.positions.length; i += 3) top = Math.max(top, mesh.positions[i]);
  return top;
};

// --- faces: the flat and its fillets are different faces -------------------------

test('a box rounded on every edge is 6 flats, 12 fillets and 8 corners, however finely or coarsely it is made', () => {
  // The first of these, a 30 mm cube with 8 mm fillets, a quarter turn in six
  // steps, came back as one face: the whole of it. The flat top is 14 mm across and
  // a strip of the fillet 2.1, which is not enough of a difference for a rule that
  // looked at areas and wanted eight to one.
  for (const [w, d, h, r, steps] of [
    [30, 30, 30, 8, 6], [30, 30, 30, 8, 4], [40, 30, 20, 6, 4], [40, 30, 20, 3, 4],
    [40, 30, 20, 6, 6], [40, 30, 20, 3, 8], [30, 30, 30, 8, 12],
  ]) {
    const { faces } = buildFaces(makeRoundedBox(w, d, h, r, steps));
    assert.eq(faces.length, 26, `${w}x${d}x${h} r${r}, ${steps} steps a quarter: ${faces.map((f) => f.length)}`);
  }
});

test('picking the top of a rounded box picks the flat and not the box', () => {
  const mesh = makeRoundedBox(30, 30, 30, 8, 6);
  const faces = describeFaces(mesh);
  const top = faces.filter((f) => f.up > 0.99 && Math.abs(f.max[2] - 30) < 1e-4)
    .sort((a, b) => b.area - a.area)[0];
  assert.ok(top, 'the top is a face of its own');
  assert.eq(top.tris, 2, 'two triangles: the flat and nothing round it');
  assert.close(top.area, 14 * 14, 0.01, 'the 14 mm of flat between the fillets');
  // what a pick of it machines: the flat, in plan
  const { faces: groups } = buildFaces(mesh);
  const loops = faceFootprint(mesh, groups, [top.id]);
  const area = Math.abs(loops.reduce((sum, l) => sum + loopArea(l), 0));
  assert.close(area, 14 * 14, 0.5, 'its footprint is the flat, not the part (30 x 30 in plan)');
});

test('the wall of a plate with rounded corners is not one face with its corners, at any tessellation', () => {
  // r = 8 in a 40 x 30 plate, four triangles a corner: the sides are 3 times the
  // width of a strip of the corner and that was well inside the old rule
  const soup = [];
  const pts = [];
  const corners = [[12, 7, 0], [-12, 7, 90], [-12, -7, 180], [12, -7, 270]];
  for (const [cx, cy, from] of corners) {
    for (let i = 0; i <= 4; i++) {
      const a = ((from + 22.5 * i) * Math.PI) / 180;
      pts.push([cx + 8 * Math.cos(a), cy + 8 * Math.sin(a)]);
    }
  }
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    soup.push(p[0], p[1], 0, q[0], q[1], 0, q[0], q[1], 12);
    soup.push(p[0], p[1], 0, q[0], q[1], 12, p[0], p[1], 12);
    soup.push(0, 0, 12, p[0], p[1], 12, q[0], q[1], 12);
    soup.push(0, 0, 0, q[0], q[1], 0, p[0], p[1], 0);
  }
  const { faces } = buildFaces(meshFromSoup(new Float32Array(soup)));
  assert.eq(faces.length, 10, `top, bottom, four sides, four corners: ${faces.map((f) => f.length)}`);
});

test('a surface that curves gently and unevenly is one face, however uneven its strips', () => {
  // a swept jaw: strips alternately 10 and 3 mm wide, each turning 1.7 degrees from
  // the last. Splitting it at every strip left a face nobody could pick.
  const soup = [];
  let x = 0;
  let z = 0;
  let angle = 0;
  const widths = [10, 3, 10, 3, 10, 3, 10, 3, 10, 3, 10, 3];
  for (const width of widths) {
    angle += (1.7 * Math.PI) / 180;
    const nx = x + width * Math.cos(angle);
    const nz = z + width * Math.sin(angle);
    soup.push(x, 0, z, nx, 0, nz, nx, 20, nz);
    soup.push(x, 0, z, nx, 20, nz, x, 20, z);
    x = nx;
    z = nz;
  }
  assert.eq(buildFaces(meshFromSoup(new Float32Array(soup))).faces.length, 1);
});

test('a sphere is one face, poles and all', () => {
  const outline = Array.from({ length: 33 }, (_, i) => [
    20 * Math.sin((i / 32) * Math.PI), -20 * Math.cos((i / 32) * Math.PI) + 20,
  ]);
  assert.eq(buildFaces(makeRevolved(outline, 64)).faces.length, 1);
});

// --- picks are stored with what they picked ---------------------------------------

/** A doc as far as picking and the pick checks can tell. */
function docWith(mesh) {
  return {
    meshes: new Map([['m', mesh]]),
    project: { tools: [], models: [] },
    toolpaths: new Map(),
    updateItem(target, patch) { Object.assign(target, patch); },
  };
}

test('a pick remembers the face it was, and is stale when the faces are found differently', () => {
  invalidateFaces();
  const mesh = makeRoundedBox(30, 30, 30, 8, 6);
  const doc = docWith(mesh);
  const op = { id: 'op', type: 'face', regions: { include: [], avoid: [] } };
  const { faces } = buildFaces(mesh);
  const triangle = faces.find((f) => f.length === 2)[0];
  const done = togglePicked(doc, op, 'include', { modelId: 'm', triangleIndex: triangle });
  assert.ok(done.added);
  const [ref] = op.regions.include;
  assert.eq(ref.sig, faceSignature(mesh, faces[ref.faceId]), 'what it was is on the pick');
  assert.eq(pickIsStale(doc, ref), false);
  assert.eq(stalePicks(doc, op), 0);

  // the faces come out in a different order — the recovery changed, or the part did
  const renumbered = { ...ref, faceId: (ref.faceId + 1) % faces.length };
  assert.ok(pickIsStale(doc, { ...renumbered }), 'another face under the same number is not the face that was picked');
  // a number the model has not got
  assert.ok(pickIsStale(doc, { modelId: 'm', faceId: 9999 }), 'face 9999 is nothing');
  // an older pick, from before signatures, has only the number to go by
  assert.eq(pickIsStale(doc, { modelId: 'm', faceId: ref.faceId }), false);

  // and the operation says so rather than machining something else
  op.regions.include = [{ ...ref, sig: '1:0.0' }];
  assert.eq(stalePicks(doc, op), 1);
  assert.ok(/no longer the face or edge it was/.test(opBlockedReason({ ...doc, project: { tools: [{ id: 't' }], models: [{}] } }, { ...op, enabled: true, toolId: 't' }) ?? ''),
    'the reason names the pick, not the part');
});

test('a pick with no footprint refuses the operation; it does not machine the whole part', () => {
  invalidateFaces();
  // a box and, apart from it, a triangle standing on a point in plan, a face a click
  // can land on and that has nowhere in plan to be
  const box = makeBox(20, 20, 10);
  const soup = [];
  for (let t = 0; t < box.indices.length / 3; t++) {
    for (let k = 0; k < 3; k++) {
      const i = box.indices[t * 3 + k] * 3;
      soup.push(box.positions[i], box.positions[i + 1], box.positions[i + 2]);
    }
  }
  soup.push(50, 50, 0, 50, 50, 5, 50, 50, 10);
  const mesh = meshFromSoup(new Float32Array(soup));
  const faces = describeFaces(mesh);
  const nothing = faces.find((f) => f.area === 0);
  assert.ok(nothing, 'the face with no area is a face');
  const op = {
    id: 'op', type: 'clear2d', params: { tolerance: 0.01 },
    regions: { include: [{ modelId: 'm', faceId: nothing.id }], avoid: [] },
  };
  const regions = resolveRegions(docWith(mesh), op, (m) => m, null, { diameter: 6 }, mesh);
  assert.ok(regions?.include?.length > 0, 'the include list is not empty: that is what "no picks" looks like');
  const everywhere = [[-100, -100, 100, -100, 100, 100, -100, 100]];
  assert.eq(applyRegionsToArea(everywhere, regions, { radius: 3, tolerance: 0.01 }).length, 0,
    'and nothing is inside it, so nothing is machined');
});

// --- picking a hole picks the hole ------------------------------------------------

const drillHoles = (cl) => {
  const out = [];
  eachMove(cl, (opcode, x, y) => { if (opcode === OP.DRILL) out.push([x, y]); });
  return out;
};

async function holePlate() {
  const mesh = meshFromSoup(parseSTL(await loadSampleBuffer('test-hole-plate.stl')));
  const faces = describeFaces(mesh);
  const holes = faces.filter((f) => Math.abs(f.up) < 0.05 && f.max[2] - f.min[2] > 5
    && f.max[0] - f.min[0] > 1 && f.max[1] - f.min[1] > 1);
  return { mesh, faces, holes, top: faces.filter((f) => f.up > 0.99 && Math.abs(f.max[2] - 14) < 1e-3).sort((a, b) => b.area - a.area)[0] };
}

function holeJob(mesh, type, tool, picks, params = {}) {
  const op = { id: 'op', type, params: { tolerance: 0.01 }, regions: picks };
  const regions = resolveRegions(docWith(mesh), op, (m) => m, null, tool, mesh);
  return generateToolpath({
    type, name: type, tool, mesh, stock: { kind: 'box', min: [-5, -5, 0], max: [95, 65, 14] }, regions,
    params: {
      topZ: 14, bottomZ: 0, clearanceHeight: 25, tolerance: 0.01, diameterTol: 0.5, entryGap: 1, ...params,
    },
  });
}

const DRILL = { number: 1, type: 'drill', diameter: 6, flutes: 2, fluteLength: 40, tipAngle: 118, spindleRpm: 6000, feedCut: 300, feedPlunge: 150 };
const FLAT = { number: 3, type: 'flat', diameter: 6, flutes: 2, fluteLength: 30, spindleRpm: 10000, feedCut: 500, feedPlunge: 200 };

test('drilling the hole whose wall was picked drills that hole and no neighbour', async () => {
  invalidateFaces();
  const { mesh, holes, top } = await holePlate();
  const small = holes.filter((f) => Math.abs((f.max[0] - f.min[0]) - 6) < 0.1);
  assert.eq(small.length, 4, 'four ⌀6 holes');
  assert.eq(drillHoles(holeJob(mesh, 'drill', DRILL, { include: [], avoid: [] })).length, 4, 'with no picks, all four');
  for (const hole of small) {
    const cl = holeJob(mesh, 'drill', DRILL, { include: [{ modelId: 'm', faceId: hole.id }], avoid: [] });
    assert.eq(drillHoles(cl).length, 1, 'one hole drilled');
  }
  // the face the holes are drilled in picks them all
  assert.eq(drillHoles(holeJob(mesh, 'drill', DRILL, { include: [{ modelId: 'm', faceId: top.id }], avoid: [] })).length, 4,
    'the top face has all four holes in it');
  // and one of them avoided leaves three
  const three = holeJob(mesh, 'drill', DRILL, {
    include: [{ modelId: 'm', faceId: top.id }], avoid: [{ modelId: 'm', faceId: small[0].id }],
  });
  assert.eq(drillHoles(three).length, 3, 'the avoided hole is left alone, whatever the size of the drill');
});

test('a large bore can be picked by its own wall, as a small one can', async () => {
  invalidateFaces();
  const { mesh, holes } = await holePlate();
  const wide = (f) => f.max[0] - f.min[0];
  const bigOnes = holes.filter((f) => wide(f) > 9);
  assert.ok(bigOnes.length >= 2, 'a ⌀10 and a ⌀20');
  for (const hole of bigOnes) {
    const cl = holeJob(mesh, 'bore', FLAT, { include: [{ modelId: 'm', faceId: hole.id }], avoid: [] });
    const text = (cl.notes ?? []).map((n) => n.text).join(' | ');
    assert.ok(!/outside the picked regions/.test(text.replace(/\d+ bores? skipped[^|]*/, '')),
      `⌀${wide(hole).toFixed(0)} bore refused: ${text}`);
    let moves = 0;
    eachMove(cl, (opcode) => { if (opcode !== OP.RAPID) moves++; });
    assert.ok(moves > 0, `⌀${wide(hole).toFixed(0)} was bored`);
  }
});

test('a hole nothing was picked on is not bored when another was', async () => {
  invalidateFaces();
  const { mesh, holes } = await holePlate();
  const wide = (f) => f.max[0] - f.min[0];
  const twenty = holes.find((f) => Math.abs(wide(f) - 20) < 0.5);
  const cl = holeJob(mesh, 'bore', FLAT, { include: [{ modelId: 'm', faceId: twenty.id }], avoid: [] });
  const text = (cl.notes ?? []).map((n) => n.text).join(' | ');
  assert.ok(/2 bores skipped/.test(text), `the ⌀8 and ⌀10 were left: ${text}`);
});

test('a bored hole picked to be avoided is avoided, whatever its size', () => {
  invalidateFaces();
  const mesh = makeTube(20, 20, 18, 10, 20);
  const wall = describeFaces(mesh).find((f) => Math.abs(f.up) < 0.05 && f.max[0] - f.min[0] < 21 && f.max[0] - f.min[0] > 19);
  assert.ok(wall, 'the wall of the ⌀20 bore');
  const op = { id: 'op', type: 'bore', params: { tolerance: 0.01 }, regions: { include: [], avoid: [{ modelId: 'm', faceId: wall.id }] } };
  const regions = resolveRegions(docWith(mesh), op, (m) => m, null, FLAT, mesh);
  const cl = generateToolpath({
    type: 'bore', name: 'bore', tool: FLAT, mesh, stock: { kind: 'box', min: [0, 0, 0], max: [40, 40, 20] }, regions,
    params: { topZ: 20, bottomZ: 0, clearanceHeight: 30, tolerance: 0.01, diameterTol: 0.5, entryGap: 1 },
  });
  let moves = 0;
  eachMove(cl, (opcode) => { if (opcode !== OP.RAPID) moves++; });
  assert.eq(moves, 0, 'nothing cut');
  assert.ok(/outside the picked regions/.test((cl.notes ?? []).map((n) => n.text).join(' ')), 'and it says why');
});

test('a hole picked to be avoided is avoided by a drill much smaller than it', async () => {
  invalidateFaces();
  const { mesh, holes } = await holePlate();
  const wide = (f) => f.max[0] - f.min[0];
  const twenty = holes.find((f) => Math.abs(wide(f) - 20) < 0.5);
  const centre = (f) => [(f.min[0] + f.max[0]) / 2, (f.min[1] + f.max[1]) / 2];
  const op = { id: 'op', type: 'drill', params: { tolerance: 0.01 }, regions: { include: [], avoid: [{ modelId: 'm', faceId: twenty.id }] } };
  const regions = resolveRegions(docWith(mesh), op, (m) => m, null, { ...DRILL, diameter: 3 }, mesh);
  const [cx, cy] = centre(twenty);
  // a ⌀3 drill's own radius, grown onto a ring a quarter of a millimetre wide, never reached the middle of a ⌀20
  assert.eq(regionAllowsPoint(regions, cx, cy, { radius: 1.5, tolerance: 0.01 }), false, 'the avoided hole');
  const other = holes.find((f) => Math.abs(wide(f) - 6) < 0.1);
  const [ox, oy] = centre(other);
  assert.eq(regionAllowsPoint(regions, ox, oy, { radius: 1.5, tolerance: 0.01 }), true, 'and not the one beside it');
});

// --- more than one pick ----------------------------------------------------------

test('a pick too narrow for the cutter stands beside one that is not, and is not dropped', () => {
  // a 40 mm floor and a 6 mm shoulder, for a ⌀12 cutter: the floor erodes to a
  // 28 mm square, the shoulder to nothing — and the shoulder was silently lost
  const box = (x0, y0, x1, y1) => [x0, y0, x1, y0, x1, y1, x0, y1];
  const regions = { include: [box(0, 0, 40, 40), box(50, 0, 56, 40)], avoid: [], cleared: [] };
  const out = applyRegionsToArea([box(-10, -10, 80, 60)], regions, { radius: 6, tolerance: 0.01 });
  const areas = out.map((l) => Math.abs(loopArea(l))).sort((a, b) => a - b);
  assert.eq(areas.length, 2, 'both picks are machined');
  assert.close(areas[0], 6 * 40, 1, 'the shoulder as it was');
  assert.close(areas[1], 28 * 28, 1, 'the floor eroded by the cutter');
});

// --- the whole path: pick a face of a rounded part and machine it ----------------

test('facing the picked top of a rounded block cuts over that top and nowhere else', () => {
  invalidateFaces();
  const mesh = makeRoundedPocketBlock();
  const faces = describeFaces(mesh);
  const rim = faces.filter((f) => f.up > 0.99 && Math.abs(f.max[2] - 16) < 1e-3).sort((a, b) => b.area - a.area)[0];
  const floor = faces.filter((f) => f.up > 0.99 && Math.abs(f.max[2] - 8) < 1e-3).sort((a, b) => b.area - a.area)[0];
  const tool = { ...FLAT, diameter: 6 };
  for (const [pick, type, params] of [
    [rim, 'face', { topZ: 17, bottomZ: 16 }],
    [floor, 'pocket', { topZ: 16, bottomZ: 8 }],
  ]) {
    const op = { id: 'op', type, params: { tolerance: 0.01 }, regions: { include: [{ modelId: 'm', faceId: pick.id }], avoid: [] } };
    const regions = resolveRegions(docWith(mesh), op, (m) => m, null, tool, mesh);
    const cl = generateToolpath({
      type, name: type, tool, mesh, stock: { kind: 'box', min: [-43, -28, 0], max: [43, 28, 17] }, regions,
      params: {
        clearanceHeight: 30, tolerance: 0.01, entryGap: 1, stepover: 0.4, stepdown: 4, ...params,
      },
    });
    const { faces: groups } = buildFaces(mesh);
    const where = offsetLoops(faceFootprint(mesh, groups, [pick.id]), 3.5, 0.05);
    let cut = 0;
    let beside = 0;
    let prev = null;
    eachMove(cl, (opcode, x, y, z, i, j, k, feed) => {
      if (prev && opcode === OP.LINE && feed !== 0) {
        cut++;
        if (!pointInLoops(where, x, y)) beside++;
      }
      prev = [x, y, z];
    });
    assert.ok(cut > 20, `${type} on the picked face cuts: ${(cl.notes ?? []).map((n) => n.text).join(' | ')}`);
    assert.eq(beside, 0, `${type}: every cutting move stays over the pick`);
  }
});

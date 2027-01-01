// What the 3D finishers do with the surface once they have it: where the rows
// stop, what happens at a wall, and which way they run. Measured against the drop
// cutter on the triangles and the part as a formula.
import { test, assert } from './runner.js';
import { generateToolpath } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { createDropCutter } from '../geom/drop-cutter.js';
import { surfaceProbe } from '../geom/heightmap.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import {
  makeRamp, makeBox, makeBoss, makePocketBlock, makeSteppedBore, makeRoundedPocketBlock, makeRevolved, makeMilled, rectLoop,
} from './fixtures.js';
import { walkLine } from '../engine/strategies/surface-passes.js';
import { simulateRemoval } from '../engine/simulate.js';
import { verifyRun } from '../engine/verify.js';

const BALL = { number: 1, type: 'ball', diameter: 6, flutes: 2, fluteLength: 24, spindleRpm: 9000, feedCut: 800, feedPlunge: 300 };
const FLAT = { ...BALL, type: 'flat' };
const BULL = { ...BALL, type: 'bull', diameter: 8, cornerRadius: 1.5 };
const ROUGH = [{ type: 'adaptive', tool: FLAT, params: { stockToLeave: 0.3, stepdown: 6, stepUp: 0.25 } }];

function finish(type, made, tool, over = {}, extra = {}) {
  const mesh = made.mesh ?? made;
  const min = [Infinity, Infinity, Infinity]; const max = [-Infinity, -Infinity, -Infinity];
  mesh.positions.forEach((v, n) => { min[n % 3] = Math.min(min[n % 3], v); max[n % 3] = Math.max(max[n % 3], v); });
  const stock = { kind: 'box', min, max };
  const cl = generateToolpath({
    type, name: type, tool, mesh, stock, ...extra,
    params: { ...defaultParamsFor(type, { stock, tool, modelBounds: { min, max } }), ...over },
  });
  const moves = [];
  let prev = null;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (prev) moves.push({ a: prev, b: [x, y, z], cut: op === OP.LINE && feed !== FEED.RAPID });
    prev = [x, y, z];
  });
  return { cl, moves, mesh, min, max };
}

/** How far the path goes below where the cutter may stand, at any point of any move. */
function deepest({ moves, mesh }, tool, allowance = 0) {
  // ten microns narrower: along a wall it is the way through it that is asked
  // about, and not which side of tangent a rounding fell
  const drop = createDropCutter(mesh, { ...tool, diameter: tool.diameter - 0.02 });
  let worst = 0;
  for (const { a, b } of moves) {
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 0.05));
    for (let n = 0; n <= steps; n++) {
      const t = n / steps;
      const at = drop(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
      if (at > -Infinity) worst = Math.max(worst, at + allowance - (a[2] + (b[2] - a[2]) * t));
    }
  }
  return worst;
}

test('nothing a finisher does, cutting or travelling, is a hundredth inside the part', () => {
  const parts = { rounded: makeRoundedPocketBlock(), bore: makeSteppedBore(), boss: makeBoss(), ramp: makeRamp(40, 40, 30) };
  for (const [name, made] of Object.entries(parts)) {
    for (const tool of [BALL, FLAT, BULL]) {
      for (const [type, over] of [['parallel3d', {}], ['parallel3d', { levelOnly: true }],
        ['parallel3d', { pattern: 'flow', stepover: 0.15 }],
        ['parallel3d', { pattern: 'oneway', angleAuto: false, angleDeg: 30 }], ['scallop', {}], ['pencil', {}]]) {
        if (type === 'scallop' && tool === FLAT) continue;
        const worst = deepest(finish(type, made, tool, over, { earlier: ROUGH }), tool);
        assert.ok(worst < 0.0105, `${name}/${type}/${tool.type} ${JSON.stringify(over)}: ${worst.toFixed(4)}mm`);
      }
    }
  }
});

test('on a slope the pass lies on the surface, not a cell of a raster above it', () => {
  const run = finish('parallel3d', makeRamp(40, 40, 20), BALL);
  const drop = createDropCutter(run.mesh, BALL);
  let worst = 0;
  let count = 0;
  for (const { a, b, cut } of run.moves) {
    const x = (a[0] + b[0]) / 2; const y = (a[1] + b[1]) / 2;
    if (!cut || x < 4 || x > 36 || y < 4 || y > 36) continue;
    worst = Math.max(worst, (a[2] + b[2]) / 2 - drop(x, y));
    count++;
  }
  assert.ok(count > 50, 'rows were cut');
  assert.ok(worst < 0.01, `it stands ${worst.toFixed(4)}mm off`);
});

test('a row ends at the edge of the face and not where the cutter has rolled off it', () => {
  const { moves } = finish('parallel3d', makeBox(40, 30, 10), BALL);
  let past = 0;
  for (const { b, cut } of moves) {
    if (cut) past = Math.max(past, -b[0], b[0] - 40, -b[1], b[1] - 30);
  }
  // half a stepover is 0.24, and a cell of the survey more
  assert.ok(past < 0.6, `${past.toFixed(2)}mm past the edge; a radius is 3`);
});

test('a wall is finished by one lap along its foot, not by going down it on every row', () => {
  const made = makePocketBlock({ size: 60, pocketSize: 40, height: 20, depth: 10 });
  const { moves } = finish('parallel3d', made, FLAT, {}, { earlier: ROUGH });
  let vertical = 0;
  let foot = 0;
  for (const { a, b, cut } of moves) {
    if (!cut) continue;
    const dz = Math.abs(b[2] - a[2]);
    if (dz > Math.hypot(b[0] - a[0], b[1] - a[1])) vertical += dz;
    // the pocket is 10 to 50, so its walls hold the axis to 13 and 47
    const along = (k) => [13, 47].some((w) => Math.abs(a[k] - w) < 0.02 && Math.abs(b[k] - w) < 0.02);
    if (a[2] < 10.01 && b[2] < 10.01) {
      if (along(0)) foot += Math.abs(b[1] - a[1]);
      else if (along(1)) foot += Math.abs(b[0] - a[0]);
    }
  }
  assert.ok(vertical < 40, `${vertical.toFixed(0)}mm up and down walls; eighty rows down and up two is 1600`);
  assert.ok(foot > 4 * 34 * 0.98, `${foot.toFixed(0)}mm of the ${4 * 34}mm round the foot`);
});

test('a ledge narrower than the cutter\'s radius is cut all the same', () => {
  // 2mm of ledge between a wall and a drop: no place of a ⌀6 cutter has its axis over it
  const outer = makePocketBlock({ size: 60, pocketSize: 40, height: 20, depth: 8 }).mesh;
  const p = Array.from(outer.positions);
  const indices = Array.from(outer.indices);
  // a well in the pocket floor, 2mm in from its walls: the floor's middle dropped
  const inner = makePocketBlock({ size: 40, pocketSize: 36, height: 12, depth: 6 }).mesh;
  const base = p.length / 3;
  for (let k = 0; k < inner.positions.length; k += 3) p.push(inner.positions[k] + 10, inner.positions[k + 1] + 10, inner.positions[k + 2]);
  for (const v of inner.indices) indices.push(v + base);
  // …and the pocket block's own floor taken away
  const kept = [];
  for (let t = 0; t < indices.length; t += 3) {
    const z = [0, 1, 2].map((k) => p[indices[t + k] * 3 + 2]);
    if (t < outer.indices.length && z.every((v) => Math.abs(v - 12) < 1e-6)) continue;
    kept.push(indices[t], indices[t + 1], indices[t + 2]);
  }
  const mesh = { positions: new Float32Array(p), indices: new Uint32Array(kept) };
  const { moves } = finish('parallel3d', mesh, FLAT, {}, { earlier: ROUGH });
  let ledge = 0;
  for (const { a, b, cut } of moves) {
    if (cut && Math.abs(a[2] - 12) < 0.01 && Math.abs(b[2] - 12) < 0.01) ledge += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  assert.ok(ledge > 130, `${ledge.toFixed(0)}mm along the ledge, which is 136mm round`);
});

test('the raster runs along a slope when it is left to choose, and as typed when it is not', () => {
  const heading = (run) => {
    let x = 0; let y = 0;
    for (const { a, b, cut } of run.moves) if (cut) { x += Math.abs(b[0] - a[0]); y += Math.abs(b[1] - a[1]); }
    return x > y ? 'x' : 'y';
  };
  // steep enough that crossed the wrong way a flat cutter's stairs are tall; it climbs along x
  const ramp = makeRamp(40, 40, 30);
  assert.eq(heading(finish('parallel3d', ramp, FLAT)), 'x');
  assert.eq(heading(finish('parallel3d', ramp, FLAT, { angleAuto: false, angleDeg: 90 })), 'y');
  // and a project from before there was a choice keeps the angle it was saved with
  assert.eq(heading(finish('parallel3d', ramp, FLAT, { angleAuto: undefined, angleDeg: 90 })), 'y');
});

test('scallop leaves no strip uncut down the middle, where its passes meet', () => {
  // a width that leaves nearly two spacings between the last two contours
  for (const w of [21, 21.5, 22, 22.5]) {
    const { moves } = finish('scallop', makeBox(40, w, 10), BALL, { scallopHeight: 0.05 });
    const spacing = 2 * Math.sqrt(2 * 3 * 0.05 - 0.05 ** 2);
    const at = [];
    for (const { a, b, cut } of moves) {
      if (cut && (a[0] - 20) * (b[0] - 20) <= 0 && a[0] !== b[0]) at.push(a[1] + ((b[1] - a[1]) * (20 - a[0])) / (b[0] - a[0]));
    }
    at.sort((p, q) => p - q);
    let widest = 0;
    for (let n = 1; n < at.length; n++) widest = Math.max(widest, at[n] - at[n - 1]);
    assert.ok(widest < spacing * 1.25, `${w}mm wide: ${widest.toFixed(2)}mm between two passes ${spacing.toFixed(2)} apart`);
  }
});

test('a jump in the surface is gone round by its corner, never across it', () => {
  const at = (s) => [s, 0, s < 3.217 ? 10 : 2, false];
  for (const [probe, high] of [[at, (x) => x < 3.217], [(s) => at(10 - s), (x) => x > 6.783]]) {
    const points = [];
    walkLine((s) => { const p = probe(s); return [s, 0, p[2], false]; }, 10, { coarse: 0.5, fine: 0.02, tolerance: 0.01 }, (p) => points.push(p));
    for (let n = 1; n < points.length; n++) {
      const [a, b] = [points[n - 1], points[n]];
      if (Math.abs(a[2] - b[2]) < 1e-9) continue;
      assert.close(a[0], b[0], 1e-9, 'straight down');
      assert.ok(!high(a[0]), 'on the low side of it');
    }
  }
});

test('behind a roughing pass a flat cutter takes level ground in wide rows, and leaves none of it', () => {
  // a pocket with corners rounder than the cutter, so that the floor's edge is met at every angle
  const made = makeRoundedPocketBlock({ w: 80, d: 50, pocketW: 50, pocketD: 30, pocketR: 6, depth: 8 });
  const length = (run) => run.moves.reduce((s, { a, b, cut }) => s + (cut ? Math.hypot(b[0] - a[0], b[1] - a[1]) : 0), 0);
  for (const tool of [FLAT, BULL]) {
    const wide = finish('parallel3d', made, tool, {}, { earlier: ROUGH });
    const close = finish('parallel3d', made, tool, { stepoverFlat: 0 }, { earlier: ROUGH });
    assert.ok(length(wide) < length(close) / 2, `${tool.type}: ${length(wide).toFixed(0)}mm against ${length(close).toFixed(0)}`);
    // with nothing roughed ahead of it the rows are as deep as the billet, and stay as asked
    assert.ok(length(finish('parallel3d', made, tool)) > length(close) * 0.8, 'close where the depth is not known');
    // every place the axis may stand at the floor's height: the level part of the
    // cutter has been over the ground under it
    const drop = createDropCutter(wide.mesh, tool);
    const level = tool.type === 'bull' ? tool.diameter / 2 - tool.cornerRadius : tool.diameter / 2;
    const ground = surfaceProbe(wide.mesh);
    const [x0, y0] = wide.min; const [x1, y1] = wide.max;
    let missed = 0;
    let asked = 0;
    for (let y = y0 + 0.5; y < y1; y += 1.1) {
      for (let x = x0 + 0.5; x < x1; x += 1.1) {
        const z = drop(x, y);
        // over the face itself, not out over the pocket with the rim on its edge
        if (Math.abs(z - ground(x, y)) > 1e-3) continue;
        asked++;
        const over = wide.moves.some(({ a, b, cut }) => {
          if (!cut || Math.abs(a[2] - z) > 0.006 || Math.abs(b[2] - z) > 0.006) return false;
          const dx = b[0] - a[0]; const dy = b[1] - a[1];
          const t = Math.min(1, Math.max(0, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1)));
          return Math.hypot(a[0] + dx * t - x, a[1] + dy * t - y) <= level;
        });
        if (!over) missed++;
      }
    }
    assert.ok(asked > 1000, `${asked} places asked`);
    assert.eq(missed, 0, `${tool.type}: places never cut`);
  }
});

test('level ground only: the floors and shelves are finished and the slopes are left alone', () => {
  // a cone cut short, standing on a disc: level on top and all round it, 51° between
  const made = makeRevolved([[0, 0], [30, 0], [30, 6], [18, 6], [10, 16], [0, 16]]);
  const tool = { ...FLAT, diameter: 12 };
  const run = finish('parallel3d', made, tool, { levelOnly: true }, { earlier: ROUGH });
  const whole = finish('parallel3d', made, tool, {}, { earlier: ROUGH });
  const length = ({ moves }) => moves.reduce((sum, { a, b, cut }) => sum + (cut ? Math.hypot(b[0] - a[0], b[1] - a[1]) : 0), 0);
  assert.ok(length(run) < 0.7 * length(whole), `${length(run).toFixed(0)}mm against ${length(whole).toFixed(0)}mm over all of it`);
  const flats = [6, 16];
  const level = run.moves.filter(({ a, b, cut }) => cut && Math.abs(a[2] - b[2]) < 1e-6);
  for (const { a } of level) assert.ok(flats.some((z) => Math.abs(a[2] - z) < 2e-3), `a pass at Z${a[2].toFixed(3)}, between the two floors`);
  // a turn from one row to the next may brush the foot of the slope and no more
  for (const { a, b, cut } of run.moves) {
    if (!cut || Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-6) continue;
    assert.ok(flats.some((z) => b[2] > z - 2e-3 && b[2] < z + 0.5), `a cut at Z${b[2].toFixed(2)}, up the slope`);
  }
  // every place on the two floors the cutter fits over has been under it
  for (const [z, from, to] of [[16, 0, 9.5], [6, 18.5, 29.5]]) {
    const passes = level.filter(({ a }) => Math.abs(a[2] - z) < 2e-3);
    for (let r = from; r <= to; r += 0.5) {
      for (let k = 0; k < 24; k++) {
        const x = r * Math.cos((k * Math.PI) / 12); const y = r * Math.sin((k * Math.PI) / 12);
        const near = passes.some(({ a, b }) => {
          const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
          const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * (b[0] - a[0]) + (y - a[1]) * (b[1] - a[1])) / l2)) : 0;
          return Math.hypot(a[0] + t * (b[0] - a[0]) - x, a[1] + t * (b[1] - a[1]) - y) < tool.diameter / 2 + 0.02;
        });
        assert.ok(near, `${r.toFixed(1)}mm out on the floor at Z${z} no pass went over it`);
      }
    }
  }
  // and what has none says that, and what to do, instead of "produced no passes"
  const none = finish('parallel3d', makeRamp(40, 40, 20), FLAT, { levelOnly: true }, { earlier: ROUGH });
  assert.eq(none.cl.count, 0);
  assert.ok(none.cl.notes.some((note) => note.level === 'warn' && /no level ground/.test(note.text)),
    none.cl.notes.map((note) => note.text).join(' / '));
  assert.ok(!none.cl.notes.some((note) => /buried across its width/.test(note.text)), 'nor is it warned off steps it never meets');
});

test('a shelf narrower than half the cutter is level ground too, and is cut from beside it', () => {
  const shelf = makeMilled([rectLoop(0, 0, 50, 40)], 14, [{ loops: [rectLoop(46, -1, 51, 41)], floor: 6 }]);
  const tool = { ...FLAT, diameter: 12 };
  const run = finish('parallel3d', shelf, tool, { levelOnly: true }, { earlier: ROUGH });
  const along = run.moves.filter(({ a, b, cut }) => cut && Math.abs(a[2] - 6) < 0.01 && Math.abs(b[2] - 6) < 0.01
    && Math.abs(a[0] - 52) < 0.02 && Math.abs(b[0] - 52) < 0.02).reduce((sum, { a, b }) => sum + Math.abs(b[1] - a[1]), 0);
  assert.ok(along > 38, `${along.toFixed(1)}mm along a shelf of 40`);
});

test('a part as large as its billet is finished right out to its edges', () => {
  // the lower edge of a slope is cut by the side of the cutter that hangs over it
  for (const [type, tool] of [['parallel3d', { ...FLAT, diameter: 12 }], ['parallel3d', BALL], ['scallop', BALL]]) {
    const run = finish(type, makeRamp(40, 40, 7), tool);
    const stock = { kind: 'box', min: run.min, max: run.max };
    const sim = simulateRemoval({ stock, ops: [{ cl: run.cl, tool }], maxCells: 60_000, logEvents: false });
    const { excess } = verifyRun({ sim, mesh: run.mesh, stock, tolerance: 0.15 });
    const most = excess.reduce((a, b) => Math.max(a, b), 0);
    assert.ok(most < 0.2, `${type} ${tool.type}: ${most.toFixed(2)}mm left standing`);
  }
});

test('a wall is finished along its foot whether or not the ground over it is finished already', () => {
  // the roughing left 0.3mm on the wall of a shelf, and the top it stands under is faced
  const shelf = makeMilled([rectLoop(0, 0, 50, 40)], 14, [{ loops: [rectLoop(30, -1, 51, 41)], floor: 6 }]);
  const everywhere = [rectLoop(-10, -10, 60, 50)];
  const faced = [{ z: 14, loops: everywhere, level: everywhere }];
  const along = (regions) => {
    const run = finish('parallel3d', shelf, FLAT, { levelOnly: true, restMachining: true }, { earlier: ROUGH, regions });
    // how much of the wall at x 30 the edge of the cutter has run along, down at the floor
    return run.moves.filter(({ a, b, cut }) => cut && Math.abs(a[2] - 6) < 0.01 && Math.abs(b[2] - 6) < 0.01
      && Math.abs(a[0] - 33) < 0.02 && Math.abs(b[0] - 33) < 0.02).reduce((sum, { a, b }) => sum + Math.abs(b[1] - a[1]), 0);
  };
  assert.ok(along(null) > 38, `${along(null).toFixed(1)}mm of a 40mm wall`);
  const regions = { include: [], avoid: [], cleared: faced, edgePaths: [] };
  assert.ok(along(regions) > 38, `behind a facing pass: ${along(regions).toFixed(1)}mm of it`);
});

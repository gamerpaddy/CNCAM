// The exact drop cutter against answers that owe it nothing: the plane worked out
// by hand, and every triangle searched point by point.
import { test, assert } from './runner.js';
import { loadSampleBuffer } from './samples.js';
import { parseSTL } from '../io/stl.js';
import { meshFromSoup } from '../geom/mesh.js';
import { createSetup } from '../doc/schema.js';
import { resolveSetup } from '../engine/setup.js';
import { computeStock } from '../engine/stock.js';
import { createDropCutter, cutterForm, TOUCH } from '../geom/drop-cutter.js';
import {
  makeRamp, makePocketBlock, makeMushroom, makeRoundedPocketBlock, makeBox, makeTube,
} from './fixtures.js';

const FLAT = { type: 'flat', diameter: 6 };
const BALL = { type: 'ball', diameter: 6 };
const BULL = { type: 'bull', diameter: 8, cornerRadius: 1.5 };
const VEE = { type: 'chamfer', diameter: 8, tipAngle: 90, tipDiameter: 1 };

const clearanceOf = ({ flat, corner, flank }) => (d) => {
  if (d <= flat) return 0;
  if (corner > 0) return corner - Math.sqrt(Math.max(0, corner ** 2 - (d - flat) ** 2));
  return (d - flat) * flank;
};

/** The tip height from every triangle searched: slow, and written differently. */
function searched(mesh, tool, x, y) {
  const { positions: p, indices } = mesh;
  const form = cutterForm(tool);
  const c = clearanceOf(form);
  let best = -Infinity;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, d] = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3];
    const at = (u, v) => {
      const w = 1 - u - v;
      const away = Math.hypot(w * p[a] + u * p[b] + v * p[d] - x, w * p[a + 1] + u * p[b + 1] + v * p[d + 1] - y);
      return away > form.radius ? -Infinity : w * p[a + 2] + u * p[b + 2] + v * p[d + 2] - c(away);
    };
    let bu = 0; let bv = 0; let bz = -Infinity;
    const N = 24;
    const look = (u, v) => { const z = at(u, v); if (z > bz) { bz = z; bu = u; bv = v; } };
    for (let i = 0; i <= N; i++) for (let j = 0; j <= N - i; j++) look(i / N, j / N);
    // the nearest point of each side as well: a corner of the triangle just under
    // the rim is narrower than the grid
    const nearest = (q, s, uv) => {
      const ex = p[s] - p[q]; const ey = p[s + 1] - p[q + 1];
      const along = ((x - p[q]) * ex + (y - p[q + 1]) * ey) / (ex * ex + ey * ey || 1);
      look(...uv(Math.min(1, Math.max(0, along))));
    };
    nearest(a, b, (k) => [k, 0]); nearest(b, d, (k) => [1 - k, k]); nearest(a, d, (k) => [0, k]);
    if (bz === -Infinity) continue;
    for (let h = 1 / N, q = 0; q < 200 && h > 1e-6; q++) {
      const [cu, cv, was] = [bu, bv, bz];
      for (let i = -5; i <= 5; i++) {
        for (let j = -5; j <= 5; j++) {
          const u = cu + (i * h) / 5; const v = cv + (j * h) / 5;
          if (u >= 0 && v >= 0 && u + v <= 1) look(u, v);
        }
      }
      if (!(bz > was)) h /= 3;
    }
    if (bz > best) best = bz;
  }
  return best;
}

test('on an inclined face every cutter stands exactly where trigonometry puts it', () => {
  const ramp = makeRamp(40, 40, 10);
  // which way it climbs is the fixture's business: read it off two points
  const vee = createDropCutter(ramp, { type: 'chamfer', diameter: 0.2, tipAngle: 30 });
  const gx = (vee(25, 20) - vee(15, 20)) / 10;
  const gy = (vee(20, 25) - vee(20, 15)) / 10;
  const g = Math.hypot(gx, gy);
  assert.ok(g > 0.1, 'the ramp climbs');
  const plane = vee(20, 20) - 0;
  const tip = createDropCutter(ramp, { type: 'chamfer', diameter: 0.1002, tipAngle: 30 })(20, 20);
  assert.close(plane, tip, 1e-6, 'a needle reads the plane itself');
  const cos = 1 / Math.sqrt(1 + g * g);
  assert.close(createDropCutter(ramp, BALL)(20, 20), plane + 3 * (1 / cos - 1), 1e-6, 'ball');
  assert.close(createDropCutter(ramp, FLAT)(20, 20), plane + 3 * g, 1e-4, 'flat');
  assert.close(createDropCutter(ramp, BULL)(20, 20), plane + 2.5 * g + 1.5 * (1 / cos - 1), 1e-6, 'bull');
});

test('it agrees with a search of every triangle, for every form of cutter', () => {
  const parts = {
    pocket: makePocketBlock(), mushroom: makeMushroom(), rounded: makeRoundedPocketBlock(),
    tube: makeTube(0, 0, 12, 7, 5),
  };
  let seed = 11;
  const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (const [name, made] of Object.entries(parts)) {
    const mesh = made.mesh ?? made;
    const p = mesh.positions;
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let k = 0; k < p.length; k += 3) {
      x0 = Math.min(x0, p[k]); x1 = Math.max(x1, p[k]); y0 = Math.min(y0, p[k + 1]); y1 = Math.max(y1, p[k + 1]);
    }
    for (const tool of [FLAT, BALL, BULL, VEE]) {
      const drop = createDropCutter(mesh, tool);
      for (let n = 0; n < 25; n++) {
        const x = x0 - 3 + random() * (x1 - x0 + 6);
        const y = y0 - 3 + random() * (y1 - y0 + 6);
        const want = searched(mesh, tool, x, y);
        const got = drop(x, y);
        if (want === -Infinity && got === -Infinity) continue;
        assert.ok(got > want - 2e-4, `${name}/${tool.type} at ${x},${y}: ${got} is below ${want}`);
        // the search can miss the best point of a sliver; the cutter cannot invent one
        assert.ok(got < want + 5e-3, `${name}/${tool.type} at ${x},${y}: ${got} is above ${want}`);
      }
    }
  }
});

test('tangent to a wall is clear of it, and it says what stopped it', () => {
  const box = makeBox(40, 40, 10);
  let top = -Infinity; let right = -Infinity; let left = Infinity;
  for (let k = 0; k < box.positions.length; k += 3) {
    top = Math.max(top, box.positions[k + 2]);
    right = Math.max(right, box.positions[k]); left = Math.min(left, box.positions[k]);
  }
  const mid = (box.positions[1] + box.positions[7]) / 2;
  const y = Number.isFinite(mid) ? mid : 0;
  const drop = createDropCutter(box, BALL);
  assert.eq(drop(right + 3, y), -Infinity, 'one radius off the wall there is nothing under it');
  assert.close(drop((left + right) / 2, y), top, 1e-9, 'on the top it stands on the top');
  assert.eq(drop.touch, TOUCH.FACE);
  assert.close(drop(right + 1, y), top - (3 - Math.sqrt(8)), 1e-9, 'past the edge it rolls down over it');
  assert.eq(drop.touch, TOUCH.CLIFF);
});

test('coming off the head of a slope there is no gap between the face and its edge', () => {
  const ramp = makeRamp(40, 40, 30);       // climbs along x to a cliff at 40
  for (const tool of [FLAT, BALL, BULL, VEE]) {
    const drop = createDropCutter(ramp, tool);
    const r = tool.diameter / 2;
    let before = drop(40 - r - 1, 20);
    for (let n = -2000; n <= 2000; n++) {
      const z = drop(40 - r + n * 1e-6, 20);
      assert.ok(z > before - 1, `${tool.type} falls to ${z} at ${n} millionths from tangent`);
      before = z;
    }
  }
});

test('nor beside a wall that leans by less than the hair, for a ball', async () => {
  // found on clamp1, where the ground below was reported 2mm under the answer
  const mesh = meshFromSoup(parseSTL(await loadSampleBuffer('clamp1.stl')));
  const { meshes } = resolveSetup(createSetup(), [mesh], computeStock);
  const drop = createDropCutter(meshes[0], { type: 'ball', diameter: 6.004 });
  const [x, y] = [-20.648850367865684, 10.202004054361971];
  const low = Math.min(drop(x - 5e-4, y), drop(x + 5e-4, y));
  assert.ok(drop(x, y) > low - 1e-3, `${drop(x, y)} between neighbours no lower than ${low}`);
});

test('a cutter whose silhouette is not convex is not answered for', () => {
  assert.eq(createDropCutter(makeBox(10, 10, 10), {
    type: 'threadmill', diameter: 8, pitch: 1.5, fluteLength: 12,
  }), null);
});

test('a dense mesh is asked about as quickly as a coarse one', () => {
  // a wavy sheet of 131,072 triangles
  const n = 256;
  const positions = new Float32Array((n + 1) * (n + 1) * 3);
  const indices = new Uint32Array(n * n * 6);
  for (let j = 0, k = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const x = i * 0.4; const y = j * 0.4;
      positions[k++] = x; positions[k++] = y; positions[k++] = 4 * Math.sin(x / 7) * Math.cos(y / 9);
    }
  }
  for (let j = 0, k = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      indices.set([a, a + 1, a + n + 2, a, a + n + 2, a + n + 1], k); k += 6;
    }
  }
  const started = performance.now();
  const drop = createDropCutter({ positions, indices }, BALL);
  let sum = 0;
  for (let y = 1; y < 101; y += 0.5) for (let x = 1; x < 101; x += 0.25) sum += drop(x, y);
  const took = performance.now() - started;
  assert.ok(Number.isFinite(sum));
  assert.ok(took < 4000, `80,000 questions of 131,072 triangles took ${took.toFixed(0)}ms`);
});

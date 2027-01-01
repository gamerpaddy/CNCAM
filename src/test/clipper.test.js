import { test, assert } from './runner.js';
import { offsetLoops, unionLoops, loopArea, loopsBounds } from '../geom/clipper.js';

const SQUARE = [0, 0, 1, 0, 1, 1, 0, 1]; // unit square, CCW

test('offset square outward by 1 (round joins)', () => {
  const out = offsetLoops([SQUARE], 1);
  assert.eq(out.length, 1);
  // area = 1 + perimeter*1 + pi*1^2
  assert.close(Math.abs(loopArea(out[0])), 5 + Math.PI, 0.05);
  const b = loopsBounds(out);
  assert.close(b.min[0], -1, 1e-3);
  assert.close(b.max[0], 2, 1e-3);
});

test('offset square inward shrinks it', () => {
  const out = offsetLoops([SQUARE], -0.25);
  assert.eq(out.length, 1);
  assert.close(Math.abs(loopArea(out[0])), 0.25, 1e-3);
});

test('offset inward past collapse yields nothing', () => {
  assert.eq(offsetLoops([SQUARE], -0.6).length, 0);
});

test('union of overlapping squares is one loop', () => {
  const shifted = [0.5, 0, 1.5, 0, 1.5, 1, 0.5, 1];
  const out = unionLoops([SQUARE, shifted]);
  assert.eq(out.length, 1);
  assert.close(Math.abs(loopArea(out[0])), 1.5, 1e-6);
});

test('offset handles reversed (CW) input the same', () => {
  const cw = [0, 0, 0, 1, 1, 1, 1, 0];
  const out = offsetLoops([cw], 1);
  assert.eq(out.length, 1);
  assert.close(Math.abs(loopArea(out[0])), 5 + Math.PI, 0.05);
});

test('an arc tolerance of nothing does not turn every round join into a hundred thousand steps', () => {
  // Clipper divides a round join into steps of π / acos(1 − tolerance / delta),
  // which grows without bound as the tolerance goes to zero. A contour whose
  // Tolerance field held 0, 1e-9 or a negative number never finished offsetting.
  const square = [0, 0, 20, 0, 20, 20, 0, 20];
  for (const tolerance of [0, -1, 1e-9, NaN]) {
    const started = Date.now();
    const out = offsetLoops([square], 3, tolerance);
    assert.ok(Date.now() - started < 2000, `tolerance ${tolerance} came back promptly`);
    const vertices = out.reduce((n, loop) => n + loop.length / 2, 0);
    assert.ok(vertices > 8 && vertices < 5000, `${vertices} vertices at tolerance ${tolerance}`);
  }
});

/** The library as it comes, beside the one geom/clipper.js has patched. */
async function plainLibrary() {
  const patched = globalThis.ClipperLib;
  await import('../../vendor/clipper/clipper.js?plain');
  const plain = globalThis.ClipperLib;
  globalThis.ClipperLib = patched;
  assert.ok(plain !== patched, 'a second copy of it');
  return { patched, plain };
}

/** Repeatable numbers from 0 to 1. */
function numbers(seed) {
  let s = seed;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

test('the steps of the sweep that were made quicker give what the library gives, point for point', async () => {
  const { patched, plain } = await plainLibrary();
  const rnd = numbers(3);
  const between = (a, b) => Math.round((a + rnd() * (b - a)) * (rnd() < 0.5 ? 1e5 : 1)) * (rnd() < 0.5 ? 1 : 1e5);
  const shape = (far) => {
    const [x, y] = [between(-40, 40) + far, between(-40, 40) + far];
    if (rnd() < 0.4) {
      const [w, h] = [Math.abs(between(1, 40)) + 1, Math.abs(between(1, 40)) + 1];
      return [[0, 0], [w, 0], [w, h], [0, h]].map(([dx, dy]) => ({ X: x + dx, Y: y + dy }));
    }
    if (rnd() < 0.5) {
      const r = 1e5 * (1 + rnd() * 20);
      return Array.from({ length: 36 }, (_, i) => ({ X: Math.round(x + r * Math.cos(i / 36 * 2 * Math.PI)), Y: Math.round(y + r * Math.sin(i / 36 * 2 * Math.PI)) }));
    }
    return Array.from({ length: 3 + Math.floor(rnd() * 20) }, () => ({ X: x + between(-20, 20), Y: y + between(-20, 20) }));
  };
  const clipped = (lib, kind, subject, clip) => {
    const clipper = new lib.Clipper();
    clipper.AddPaths(subject, lib.PolyType.ptSubject, true);
    clipper.AddPaths(clip, lib.PolyType.ptClip, true);
    const out = new lib.Paths();
    clipper.Execute(kind, out, lib.PolyFillType.pftNonZero, lib.PolyFillType.pftNonZero);
    return out;
  };
  const offset = (lib, paths, by, end) => {
    const co = new lib.ClipperOffset(2, 500);
    co.AddPaths(paths, lib.JoinType.jtRound, end);
    const out = new lib.Paths();
    co.Execute(out, by);
    return out;
  };
  const copy = (paths) => paths.map((path) => path.map(({ X, Y }) => ({ X, Y })));
  let points = 0;
  for (let i = 0; i < 300; i++) {
    // some of them so far out that the library would count in big integers
    const far = i % 3 === 0 ? 8e7 : 0;
    const a = Array.from({ length: 1 + (i % 7) }, () => shape(far));
    const b = Array.from({ length: 1 + (i % 4) }, () => shape(far));
    const does = [
      (lib) => clipped(lib, i % 4, copy(a), copy(b)),
      (lib) => offset(lib, clipped(lib, 1, copy(a), []), (i % 2 ? 1 : -1) * 2.5e5, lib.EndType.etClosedPolygon),
      (lib) => offset(lib, copy(a), 3e5, lib.EndType.etOpenRound),
    ][i % 3];
    const [quick, slow] = [JSON.stringify(does(patched)), JSON.stringify(does(plain))];
    assert.ok(quick === slow, `case ${i}: ${quick.slice(0, 120)} where the library gives ${slow.slice(0, 120)}`);
    points += quick.split('X').length - 1;
  }
  assert.ok(points > 5000, `${points} points compared`);
});

test('three points in a row are told from three that are not, however far out', () => {
  const { SlopesEqual4 } = globalThis.ClipperLib.ClipperBase;
  const rnd = numbers(5);
  let straight = 0;
  for (let i = 0; i < 20_000; i++) {
    const far = 10 ** (3 + rnd() * 8);
    const [dx, dy] = [Math.round((rnd() - 0.5) * far), Math.round((rnd() - 0.5) * far)];
    const [k, l] = [1 + Math.floor(rnd() * 9), 1 + Math.floor(rnd() * 9)];
    const a = { X: Math.round(rnd() * far), Y: Math.round(rnd() * far) };
    const b = { X: a.X + dx * k, Y: a.Y + dy * k };
    // on the line, or a grid step off it
    const c = { X: b.X + dx * l, Y: b.Y + dy * l + (i % 2) };
    const exact = BigInt(a.Y - b.Y) * BigInt(b.X - c.X) === BigInt(a.X - b.X) * BigInt(b.Y - c.Y);
    assert.eq(SlopesEqual4(a, b, c, far > 4e7), exact, JSON.stringify([a, b, c]));
    if (exact) straight++;
  }
  assert.ok(straight > 9000, `${straight} of them straight`);
});

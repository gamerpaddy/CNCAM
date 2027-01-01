// The room a part leaves in its billet: what stands open, what is closed in, and what
// a cutter does not get to. The parts are drawn here with round numbers, so every
// answer can be worked out on paper.

import { test, assert } from './runner.js';
import { readSpaces } from '../engine/spaces.js';
import { drawnChamfers } from '../engine/edge-breaks.js';
import { fitCircle } from '../engine/strategies/drill.js';
import { computeBounds } from '../geom/mesh.js';
import { makeMilled, makeRevolved, makeChamfered, rectLoop, circleLoop } from './fixtures.js';

const SIZES = [2, 3, 4, 5, 6, 8, 10, 12];
const read = (mesh, options = {}) => readSpaces(mesh, { bounds: computeBounds(mesh.positions), ...options });
const slab = (cuts, size = [80, 60], height = 20) => makeMilled([rectLoop(0, 0, ...size)], height, cuts);

test('a shelf is a step, a pocket is closed in and a window goes right through', () => {
  const spaces = read(slab([
    { loops: [rectLoop(60, -1, 81, 61)], floor: 12 },
    { loops: [rectLoop(5, 5, 25, 55, 4)], floor: 8 },
    { loops: [rectLoop(32, 10, 50, 50, 4)], floor: 0 },
  ]));
  assert.eq(spaces.steps.length, 1, JSON.stringify(spaces.steps));
  assert.close(spaces.steps[0].z, 12, 1e-6);
  assert.close(spaces.steps[0].area, 20 * 60, 1);
  assert.eq(spaces.pockets.length, 2);
  const [pocket, window] = [spaces.pockets.find((p) => !p.through), spaces.pockets.find((p) => p.through)];
  assert.close(pocket.z, 8, 1e-6, 'the pocket, at its own floor');
  assert.close(window.area, 18 * 40 - (4 - Math.PI) * 16, 1, 'the window, corners rounded');
});

test('a pocket that goes down in steps is one pocket, and it is as deep as its lowest floor', () => {
  const spaces = read(slab([
    { loops: [rectLoop(10, 10, 60, 50)], floor: 14 }, { loops: [rectLoop(20, 20, 40, 40)], floor: 6 },
  ]));
  assert.eq(spaces.pockets.length, 1);
  assert.close(spaces.pockets[0].z, 6, 1e-6);
  assert.close(spaces.pockets[0].area, 50 * 40, 1, 'as wide as its mouth');
});

test('drilled holes are read as though they were not there', () => {
  const mesh = slab([{ loops: [circleLoop(20, 30, 3)], floor: 0 }, { loops: [circleLoop(50, 30, 3)], floor: 5 }]);
  assert.eq(read(mesh).pockets.length, 2);
  const holes = [{ cx: 20, cy: 30, r: 3, top: 20, bottom: 0 }, { cx: 50, cy: 30, r: 3, top: 20, bottom: 5 }];
  assert.eq(read(mesh, { holes }).pockets.length, 0);
});

test('what a cutter leaves is a corner, a corner drawn sharp, or a gap, each with the size that clears it', () => {
  // a pocket with 4mm corners, one with sharp corners and a 6mm slot, all 8 deep
  const spaces = read(slab([
    { loops: [rectLoop(5, 5, 30, 35, 4)], floor: 12 },
    { loops: [rectLoop(38, 5, 63, 35)], floor: 12 },
    { loops: [rectLoop(5, 45, 60, 51, 3)], floor: 12 },
  ]));
  const needs = spaces.needs('closed', 12, SIZES);
  const by = (what) => needs.filter((n) => n.what === what);
  assert.eq(by('corner').length, 4);
  assert.ok(by('corner').every((n) => n.size === 8), `a 4mm corner takes a ⌀8: ${JSON.stringify(by('corner'))}`);
  assert.eq(by('sharp').length, 4);
  assert.ok(by('sharp').every((n) => n.size === null), 'nothing round makes a sharp corner');
  assert.eq(by('gap').length, 1);
  assert.close(by('gap')[0].width(), 6, 0.1);
  assert.eq(by('gap')[0].size, 5, 'with room for the chip beside it');
  assert.ok(needs.every((n) => Math.abs(n.depth - 8) < 1e-6), `each is 8 deep: ${needs.map((n) => n.depth)}`);
  // a cutter that fits everywhere leaves nothing but the sharp corners
  assert.eq(spaces.needs('closed', 5, SIZES).filter((n) => n.what !== 'sharp').length, 0);
});

test('a gap no cutter fits says so, and an open one counts with the open ground', () => {
  const spaces = read(slab([{ loops: [rectLoop(-1, 20, 81, 21.5)], floor: 12 }]));
  assert.eq(spaces.pockets.length, 0);
  const [gap, ...others] = spaces.needs('open', 12, SIZES);
  assert.eq(others.length, 0);
  assert.eq(gap.what, 'gap');
  assert.eq(gap.size, null, 'a 2mm cutter does not go down a 1.5mm slot');
  assert.close(gap.width(), 1.5, 0.1);
});

test('how much a cutter leaves is asked in the places the one before it left, and comes to the same', () => {
  const spaces = read(slab([
    { loops: [rectLoop(5, 5, 30, 35, 4)], floor: 12 }, { loops: [rectLoop(38, 5, 63, 35)], floor: 12 },
    { loops: [rectLoop(5, 45, 60, 51, 3)], floor: 12 },
  ]));
  for (const d of [3, 5, 8]) {
    const whole = spaces.volumeLeft('closed', d);
    const inPlaces = spaces.volumeLeft('closed', d, 12);
    assert.close(inPlaces, whole, 0.02 * spaces.volumeLeft('closed', 12) + 0.5, `⌀${d}`);
  }
});

test('between slopes there is no gap: ground that opens out on the way up is the finishing’s', () => {
  // a ring groove with sides at 45 degrees, 4mm wide at the bottom and 20 at the top
  const mesh = makeRevolved([[0, 0], [40, 0], [40, 20], [30, 20], [22, 12], [18, 12], [10, 20], [0, 20]], 96);
  assert.eq(read(mesh, { slopes: true }).needs('all', 12, SIZES).length, 0);
});

test('a rounded square is not a round hole, however round its corners make it look', () => {
  const corners = rectLoop(5, 5, 60, 55, 5);
  assert.eq(fitCircle(corners), null, 'all its points are as far from the middle as each other');
  for (const sides of [6, 8, 16, 48]) {
    const loop = Array.from({ length: sides * 2 }, (_, i) => (i % 2 ? Math.sin : Math.cos)((2 * Math.PI * (i >> 1)) / sides) * 7);
    const round = fitCircle(loop);
    assert.ok(round, `${sides} sides`);
    assert.close(round.r, 7, 0.01);
  }
  // and a circle some of whose sides are split in two is a circle still
  const split = [];
  for (let i = 0; i < 24; i++) {
    const [a, b] = [(2 * Math.PI * i) / 24, (2 * Math.PI * (i + 1)) / 24];
    split.push(5 * Math.cos(a), 5 * Math.sin(a));
    if (i % 3 === 0) split.push(2.5 * (Math.cos(a) + Math.cos(b)), 2.5 * (Math.sin(a) + Math.sin(b)));
  }
  assert.ok(fitCircle(split));
});

test('a chamfer is on an edge: the same face at the foot of a wall is not one', () => {
  const [edge, ...others] = drawnChamfers(makeChamfered(60, 40, 12, 1));
  assert.eq(others.length, 0);
  assert.close(edge.z, 12, 1e-6);
  assert.close(edge.width, 1, 1e-6);
  assert.close(edge.length, 2 * (60 + 40) - 4, 3);
  // round a boss: 1mm at 45 degrees between the floor and the wall
  const foot = makeRevolved([[0, 0], [20, 0], [20, 4], [11, 4], [10, 5], [10, 12], [0, 12]], 96);
  assert.eq(drawnChamfers(foot).length, 0);
  // and a countersink is one
  assert.eq(drawnChamfers(makeRevolved([[3, 0], [20, 0], [20, 10], [4, 10], [3, 9], [3, 0]], 96)).length, 1);
});

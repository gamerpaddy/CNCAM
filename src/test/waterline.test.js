// The waterline: where its loops run, which heights it cuts them at, and how it
// gets from one to the next.
//
// Everything is asked of the part's own triangles. A brute-force drop cutter,
// written here and sharing nothing with the one the strategy plans with, says how
// high the cutter is held at a point; a program is right when no move is under it,
// and finished when the slopes are cut as closely as the cusp asks.

import { test, assert } from './runner.js';
import { FEED, OP, eachMove } from '../engine/cl.js';
import { generateToolpath } from '../engine/toolpath.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { stepFor } from '../engine/strategies/waterline.js';
import { simulateRemoval } from '../engine/simulate.js';
import { createLevelContours } from '../geom/level-contours.js';
import { loopArea } from '../geom/clipper.js';
import { computeBounds } from '../geom/mesh.js';
import {
  makeBoss, makeBox, makeIslandPocket, makeMushroom, makePocketBlock, makeRamp, makeRevolved, makeRoundedBox,
  makeTwoPockets,
} from './fixtures.js';

const BALL = {
  number: 1, type: 'ball', name: '6mm ball', diameter: 6, flutes: 2,
  fluteLength: 24, spindleRpm: 9000, feedCut: 800, feedPlunge: 300,
};
const BULL = { ...BALL, type: 'bull', diameter: 8, cornerRadius: 1.5 };
const FLAT = { ...BALL, type: 'flat' };

function job(made, tool, { over = {}, margin = 2, roughed = true, regions } = {}) {
  const mesh = made.mesh ?? made;
  const { min, max } = computeBounds(mesh.positions);
  const stock = {
    min: [min[0] - margin, min[1] - margin, min[2]], max: [max[0] + margin, max[1] + margin, max[2] + 1],
  };
  const at = { stock, modelBounds: { min, max } };
  const params = { ...defaultParamsFor('waterline', { ...at, tool }), ...over };
  const earlier = roughed
    ? [{ type: 'adaptive', tool: FLAT, params: defaultParamsFor('adaptive', { ...at, tool: FLAT }) }] : [];
  const cl = generateToolpath({
    type: 'waterline', name: 'w', tool, mesh, stock, params, earlier, regions,
  });
  return { cl, mesh, stock, params };
}

function movesOf(cl) {
  const out = [];
  let from = null;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (from) out.push({ from, to: [x, y, z], feed, rapid: op === OP.RAPID || feed === FEED.RAPID });
    from = [x, y, z];
  });
  return out;
}

/** How high the cutter's underside is, `d` out from its axis. */
function profileOf({ type, diameter, cornerRadius }) {
  const corner = type === 'ball' ? diameter / 2 : type === 'bull' ? cornerRadius : 0;
  const flat = diameter / 2 - corner;
  return (d) => (d <= flat ? 0 : corner - Math.sqrt(Math.max(0, corner * corner - (d - flat) ** 2)));
}

/**
 * The part as points a fraction of a millimetre apart on every triangle, filed by
 * place: `heldAt(x, y)` is how high they hold the cutter. Points between the
 * samples hold it a hair higher, so it errs low by no more than `step` allows for.
 */
function pointsOf(mesh, tool, step = 0.12) {
  const profile = profileOf(tool);
  const r = tool.diameter / 2 - 1e-3;
  const cells = new Map();
  const { positions: p, indices } = mesh;
  for (let t = 0; t < indices.length; t += 3) {
    const v = [0, 1, 2].map((k) => Array.from(p.slice(indices[t + k] * 3, indices[t + k] * 3 + 3)));
    const plan = Math.abs((v[1][0] - v[0][0]) * (v[2][1] - v[0][1]) - (v[1][1] - v[0][1]) * (v[2][0] - v[0][0]));
    const longest = Math.max(...[[0, 1], [1, 2], [2, 0]].map(([a, b]) => Math.hypot(...v[a].map((c, k) => c - v[b][k]))));
    const n = Math.min(400, Math.ceil(longest / step));
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= n - i; j++) {
        // a wall is a line in plan, and only the top of it holds anything up
        if (plan < 1e-9 && i > 0 && j > 0 && i + j < n) continue;
        const [x, y, z] = [0, 1, 2].map((k) => v[0][k] + ((v[1][k] - v[0][k]) * i + (v[2][k] - v[0][k]) * j) / n);
        const key = `${Math.floor(x)},${Math.floor(y)}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(x, y, z);
      }
    }
  }
  return (x, y) => {
    let held = -Infinity;
    const reach = Math.ceil(r);
    for (let i = Math.floor(x) - reach; i <= Math.floor(x) + reach; i++) {
      for (let j = Math.floor(y) - reach; j <= Math.floor(y) + reach; j++) {
        const cell = cells.get(`${i},${j}`);
        if (!cell) continue;
        for (let k = 0; k < cell.length; k += 3) {
          if (cell[k + 2] <= held) continue;
          const d = Math.hypot(cell[k] - x, cell[k + 1] - y);
          if (d < r) held = Math.max(held, cell[k + 2] - profile(d));
        }
      }
    }
    return held;
  };
}

/** The deepest any move goes under where the part holds the cutter, measured across a wall and not down it. */
function deepestCut(cl, mesh, tool, every = 0.6) {
  const held = pointsOf(mesh, tool);
  let worst = 0;
  let at = null;
  for (const { from, to, rapid } of movesOf(cl)) {
    const n = Math.max(1, Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]) / every));
    for (let k = 1; k <= n; k++) {
      const [x, y, z] = [0, 1, 2].map((c) => from[c] + ((to[c] - from[c]) * k) / n);
      const under = held(x, y) - z;
      if (under <= worst + 0.006) continue;
      // beside a wall the height jumps: a point is only in it if it still is a hair away
      const clear = [0, 1, 2, 3, 4, 5, 6, 7].some((q) => (
        held(x + 0.006 * Math.cos((q * Math.PI) / 4), y + 0.006 * Math.sin((q * Math.PI) / 4)) <= z + 0.006));
      if (clear) continue;
      worst = under;
      at = { x, y, z, rapid };
    }
  }
  return { worst, at };
}

test('no move of a waterline goes into the part, whatever the cutter', () => {
  const parts = {
    ramp: makeRamp(24, 16, 10), rounded: makeRoundedBox(24, 18, 9, 3), mushroom: makeMushroom(), pocket: makePocketBlock(),
  };
  for (const [name, part] of Object.entries(parts)) {
    for (const tool of [BALL, BULL]) {
      const { cl, mesh } = job(part, tool);
      assert.ok(cl.count > 50, `${name}: only ${cl.count} moves`);
      const { worst, at } = deepestCut(cl, mesh, tool);
      assert.ok(worst === 0, `${tool.type} on ${name}: ${worst.toFixed(3)}mm in at ${JSON.stringify(at)}`);
    }
  }
});

test('the loops of a level are on the surface, and run right into a corner', () => {
  // The plane z = x/2: a ball on it stands with its centre 3mm off, so at tip
  // height z the line is at x = 2(z + 3) − 3√5
  const ramp = createLevelContours(makeRamp(40, 40, 20), BALL);
  for (const z of [4, 9.37, 15]) {
    const x = 2 * (z + 3) - 3 * Math.sqrt(5);
    const [loop] = ramp.at(z);
    let on = 0;
    for (let i = 0; i < loop.length; i += 2) {
      if (loop[i + 1] < 3 || loop[i + 1] > 37 || loop[i] > x + 1) continue;
      assert.close(loop[i], x, 2e-3, `the slope at Z${z}`);
      on++;
    }
    assert.ok(on > 50, `${on} points on the slope`);
  }
  // a square pocket: the cutter's centre goes to the very corner of a square a
  // radius smaller, which no line of the grid passes through
  const pocket = createLevelContours(makePocketBlock({ size: 40, pocketSize: 20 }).mesh, BALL).at(5);
  const hole = pocket.find((l) => loopArea(l) < 0);
  assert.close(Math.abs(loopArea(hole)), 14 * 14, 0.02, 'corners and all');
});

test('a step down leaves the cusp asked for, by the slope', () => {
  const step = (deg, r = 3) => stepFor((deg * Math.PI) / 180, r, 0.01);
  // a cusp h between passes s apart on a radius r is s²/8r
  for (const deg of [20, 45, 70]) {
    const along = step(deg) / Math.sin((deg * Math.PI) / 180);
    assert.close((along * along) / 24, 0.01, 1e-9, `${deg}°`);
  }
  assert.eq(step(90), Infinity, 'a wall with no draft is cleaned whole by every lap');
  assert.ok(step(89) > step(80), 'and one with a little nearly so');
  assert.eq(step(45, 0), 0.25, 'a cutter with no rounding leaves stairs whatever the step');
});

/** Cutting length by height, over the points `keep` says yes to. */
function lengthByLevel(cl, keep = () => true) {
  const by = new Map();
  for (const { from, to, feed, rapid } of movesOf(cl)) {
    if (rapid || feed !== FEED.CUT || Math.abs(from[2] - to[2]) > 1e-6) continue;
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const mid = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2, to[2]];
    if (!keep(mid)) continue;
    const key = Math.round(to[2] * 1000) / 1000;
    by.set(key, (by.get(key) ?? 0) + length);
  }
  return [...by].filter(([, l]) => l > 2).sort((a, b) => b[0] - a[0]);
}

test('the slope gets its cusp and the walls beside it are not cut again for it', () => {
  const { cl } = job(makeRamp(40, 40, 20), BALL);
  const gaps = (levels) => levels.slice(1).map(([z], i) => levels[i][0] - z);
  // over the face, clear of its ends; and along the tall wall at the back of it
  const slope = lengthByLevel(cl, ([x, y, z]) => y > 5 && y < 35 && x < 2 * z + 1 && z > 1 && z < 16);
  const wall = lengthByLevel(cl, ([x, , z]) => x > 42.9 && z > 1 && z < 16);
  const needs = stepFor(Math.atan(0.5), 3, 0.01);
  const worst = Math.max(...gaps(slope));
  assert.ok(worst <= needs * 1.01, `${worst.toFixed(3)}mm between passes on a slope that needs ${needs.toFixed(3)}`);
  assert.ok(wall.length * 3 < slope.length, `${wall.length} laps of the wall to ${slope.length} passes of the slope`);
  assert.ok(Math.max(...gaps(wall)) <= 1 + 1e-6, 'and those no more than the stepdown apart');
});

test('a coarser cusp is never more to cut, whatever the roughing left', () => {
  // A roughing pass in steps of 2.4mm leaves stairs on this cone, which are taken 0.3 at
  // a time whatever the cusp. Laps planned for the slope alone were halved for the stairs
  // to a hair over that, and halved again: twice as many as at a finer cusp.
  const cone = makeRevolved([[0, 0], [20, 0], [8, 24], [0, 24]], 48);
  const wide = { ...FLAT, diameter: 12 };
  const { min, max } = computeBounds(cone.positions);
  const stock = { min: [min[0] - 3, min[1] - 3, min[2]], max: [max[0] + 3, max[1] + 3, max[2] + 1] };
  const at = { stock, modelBounds: { min, max } };
  const earlier = [{ type: 'adaptive', tool: wide, params: { ...defaultParamsFor('adaptive', { ...at, tool: wide }), stepUp: 0.2 } }];
  const lengthAt = (cuspHeight) => {
    const params = { ...defaultParamsFor('waterline', { ...at, tool: BALL }), cuspHeight };
    const cl = generateToolpath({ type: 'waterline', name: 'w', tool: BALL, mesh: cone, stock, params, earlier });
    return lengthByLevel(cl).reduce((sum, [, length]) => sum + length, 0);
  };
  const lengths = [0.01, 0.015, 0.02, 0.03].map(lengthAt);
  for (let i = 1; i < lengths.length; i++) {
    assert.ok(lengths[i] < lengths[i - 1] * 1.03, `cut at each cusp, mm: ${lengths.map((l) => l.toFixed(0)).join(', ')}`);
  }
  // all round it at every 0.3mm: a quarter again for the ladder not coming out even
  const once = 24 / 0.3 * 2 * Math.PI * 16;
  assert.ok(lengths[0] < once * 1.25, `${lengths[0].toFixed(0)}mm where ${once.toFixed(0)} would be all of it`);
});

test('a flat cutter goes round what stands at each height, not round the foot of the part', () => {
  const cone = makeRevolved([[0, 0], [20, 0], [8, 12], [0, 12]], 90);
  for (const roughed of [true, false]) {
    const levels = lengthByLevel(job(cone, FLAT, { roughed }).cl);
    assert.ok(levels.length > 8, `${levels.length} levels`);
    for (const [z, length] of levels) {
      if (z > 11.9) continue;
      const round = 2 * Math.PI * (20 - z + 3);      // the cone at that height, and the cutter's radius
      assert.ok(Math.abs(length - round) < 0.06 * round + 2, `${length.toFixed(1)}mm round at Z${z}, and it is ${round.toFixed(1)} there`);
    }
  }
});

test('a waterline saved before it knew of a cusp is stepped down evenly, as it was', () => {
  const { cl } = job(makeRamp(40, 40, 20), BALL, { over: { cuspHeight: undefined, stepdown: 0.5 } });
  const zs = lengthByLevel(cl).map(([z]) => z);
  for (let i = 1; i < zs.length; i++) assert.close(zs[i - 1] - zs[i], 0.5, 2e-3, `after Z${zs[i - 1]}`);
  assert.ok(zs.length > 38, `${zs.length} levels of 20mm at 0.5`);
});

test('every floor is the height of a lap, so no wall is left standing at its foot', () => {
  const { mesh } = makeIslandPocket();
  const { cl } = job(mesh, BALL);
  const zs = lengthByLevel(cl).map(([z]) => z);
  const floors = new Set();
  const { positions: p, indices: t } = mesh;
  const { min, max } = computeBounds(p);
  for (let i = 0; i < t.length; i += 3) {
    const z = p[t[i] * 3 + 2];
    if (Math.abs(p[t[i + 1] * 3 + 2] - z) < 1e-6 && Math.abs(p[t[i + 2] * 3 + 2] - z) < 1e-6
      && z > min[2] + 0.1 && z < max[2] - 0.1) floors.add(z);
  }
  assert.ok(floors.size > 0, 'the part has floors');
  for (const floor of floors) {
    assert.ok(zs.some((z) => z >= floor && z < floor + 0.02), `a lap at the floor at Z${floor}: ${zs}`);
  }
});

test('one feature is finished before the next is begun, and nothing is lifted over between its laps', () => {
  const { mesh, boss, plate } = makeTwoPockets();
  const { cl } = job(mesh, BALL);
  const within = ({ min, max }) => ([x, y]) => x > min[0] && x < max[0] && y > min[1] && y < max[1];
  const cuts = movesOf(cl).filter(({ rapid, feed }) => !rapid && feed === FEED.CUT);
  for (const pocket of [boss, plate].map(within)) {
    const visits = cuts.filter(({ to }, i) => pocket(to) && !(i && pocket(cuts[i - 1].to))).length;
    assert.eq(visits, 1, 'the tool goes into a pocket once and comes out when it is done');
  }
  const ups = movesOf(cl).filter(({ from, to, rapid }) => rapid && to[2] > from[2] + 1e-6).length;
  assert.ok(ups <= 8, `${ups} lifts for the plate, the boss and their pockets, a dozen levels each`);
});

test('a billet nothing has roughed is not rapided through', () => {
  for (const part of [makeBoss(), makeIslandPocket()]) {
    const { cl, stock } = job(part, BALL, { roughed: false });
    for (const { from, to, rapid } of movesOf(cl)) {
      if (!rapid) continue;
      // up out of its own cut is the one rapid there is below the top of the metal
      const straightUp = to[2] > from[2] && Math.hypot(to[0] - from[0], to[1] - from[1]) < 1e-6;
      assert.ok(straightUp || Math.min(from[2], to[2]) >= stock.max[2] - 1e-6,
        `a rapid from ${from.map((v) => v.toFixed(1))} to ${to.map((v) => v.toFixed(1))}`);
    }
  }
});

test('a pocket the roughing cutter did not fit is stepped down lightly, and the walls it did reach are not', () => {
  // 6.4mm across: room for the ball, and not for the ⌀6 before it with its 0.3 all round
  const { mesh, pocket } = makePocketBlock({ size: 40, pocketSize: 6.4, height: 14, depth: 9 });
  const gapsOf = (levels) => levels.slice(1).map(([z], i) => levels[i][0] - z);
  const { cl } = job(mesh, BALL);
  // 0.4 square is all the way the ball's centre has round it, so count from the outside
  const within = ([x, y]) => x > pocket.min[0] && x < pocket.max[0] && y > pocket.min[1] && y < pocket.max[1];
  const zs = [...new Set(movesOf(cl).filter(({ to, rapid }) => !rapid && within(to)).map(({ to }) => Math.round(to[2] * 1000) / 1000))]
    .sort((a, b) => b - a).filter((z) => z < 13.9);
  const steps = zs.slice(1).map((z, i) => zs[i] - z);
  assert.ok(zs.length > 20, `${zs.length} heights in the pocket`);
  assert.ok(Math.max(...steps) <= 0.31, `${Math.max(...steps).toFixed(2)}mm at once into solid metal`);
  const outside = lengthByLevel(cl, (at) => !within(at));
  assert.ok(Math.max(...gapsOf(outside)) > 0.8, 'the outside is a skin, and taken in full laps');
});

test('a clamp is not touched, and only the ring that meets it is cut open', () => {
  const clamp = [-4, -4, 10, -4, 10, 5, -4, 5];
  const regions = { include: [], avoid: [clamp] };
  const { cl, stock } = job(makeBox(40, 30, 12), BALL, { regions });
  let near = Infinity;
  for (const { from, to } of movesOf(cl)) {
    for (let k = 0; k <= 20; k++) {
      const [x, y, z] = [0, 1, 2].map((c) => from[c] + ((to[c] - from[c]) * k) / 20);
      if (z >= stock.max[2]) continue;
      near = Math.min(near, Math.hypot(Math.max(clamp[0] - x, 0, x - clamp[2]), Math.max(clamp[1] - y, 0, y - clamp[5])));
    }
  }
  assert.ok(near >= 3 - 0.02, `the cutter's centre came within ${near.toFixed(2)}mm of the clamp`);
  assert.ok(lengthByLevel(cl).length >= 8, 'and the rest of the wall is cut');
});

test('beside a clamp each ring goes on from where the last one ended', () => {
  // The clamp takes a corner of every ring. The one end of a ring is a step along the
  // edge of the clamp from the same end of the next, and on the far side of the corner
  // the other: nothing to climb for, eighty times over.
  const clamp = [-4, -4, 10, -4, 10, 5, -4, 5];
  for (const tool of [BALL, FLAT]) {
    const held = job(makeRoundedBox(40, 30, 12, 4), tool, { regions: { include: [], avoid: [clamp] } });
    const climbs = movesOf(held.cl).filter(({ from, to, rapid }) => rapid && to[2] > from[2] + 1).length;
    const levels = lengthByLevel(held.cl).length;
    assert.ok(levels >= 20, `${levels} levels`);
    assert.ok(climbs <= levels / 4, `${tool.type}: up ${climbs} times over ${levels} levels`);
  }
});

test('with no roughing ahead of it a waterline comes down at feed, lead or no lead', () => {
  for (const leadType of ['none', 'arc', 'tangent']) {
    const over = { leadType, leadRadius: 3 };
    const { cl, stock } = job(makeBox(30, 24, 12), BALL, { roughed: false, margin: 3, over });
    assert.eq(crashes({ stock, ops: [{ cl, tool: BALL }] }), 0, `${leadType}: a rapid in metal`);
    if (leadType !== 'none') {
      assert.ok(cl.notes.some((n) => /lead is left off \d+ passes: it would have gone through metal beside the wall that nothing/.test(n.text)),
        cl.notes.map((n) => n.text).join(' / '));
    }
  }
  // and with the roughing there, the leads are
  const { cl } = job(makeBox(30, 24, 12), BALL, { margin: 3, over: { leadType: 'arc', leadRadius: 3 } });
  assert.ok(!cl.notes.some((n) => /lead is left off/.test(n.text)), cl.notes.map((n) => n.text).join(' / '));
});

/** How often a rapid of the last of these operations goes through what the ones before it left. */
function crashes({ stock, ops }) {
  return simulateRemoval({ stock: { kind: 'box', ...stock }, ops, maxCells: 60_000, logEvents: false }).rapidCut.count;
}

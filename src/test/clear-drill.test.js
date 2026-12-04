import { test, assert } from './runner.js';
import { generateToolpath, toolpathStats } from '../engine/toolpath.js';
import { concentricRings } from '../engine/rings.js';
import { loopArea } from '../geom/clipper.js';
import { eachMove, OP, FEED } from '../engine/cl.js';
import { cutLoopWithRamp } from '../engine/linking.js';
import { CLBuilder } from '../engine/cl.js';
import { fitCircle } from '../engine/strategies/drill.js';
import { makeBox, makeTube } from './fixtures.js';

const TOOL = {
  number: 1, diameter: 6, spindleRpm: 10000, feedCut: 800, feedPlunge: 300,
};

// --- ramp entry ---

test('ramp entry descends along the loop, then cuts a full perimeter', () => {
  const cl = new CLBuilder();
  cl.event('feeds', { cut: 800, plunge: 300 });
  const loop = [0, 0, 20, 0, 20, 20, 0, 20]; // 20mm square
  cutLoopWithRamp(cl, loop, 0, -2, 10);
  let rampMoves = 0, minZ = Infinity, plungeDrop = 0;
  eachMove(cl.finish(), (op, x, y, z, i, j, k, feed) => {
    if (feed === FEED.RAMP) rampMoves++;
    if (feed === FEED.PLUNGE) plungeDrop++;
    minZ = Math.min(minZ, z);
  });
  assert.ok(rampMoves >= 1, 'has ramp moves');
  assert.close(minZ, -2, 1e-6, 'reaches target depth');
  assert.eq(plungeDrop, 1, 'only the air move to material top is a plunge');
});

test('ramp angle 0 falls back to straight plunge', () => {
  const cl = new CLBuilder();
  cutLoopWithRamp(cl, [0, 0, 10, 0, 10, 10, 0, 10], 0, -2, 0);
  const out = cl.finish();
  let ramps = 0;
  eachMove(out, (op, x, y, z, i, j, k, feed) => { if (feed === FEED.RAMP) ramps++; });
  assert.eq(ramps, 0);
});

// --- clear2d ---

test('clear2d clears between stock and part, walls last', () => {
  const cl = generateToolpath({
    type: 'clear2d', name: 'rough', tool: TOOL,
    mesh: makeBox(20, 20, 10),
    stock: { min: [-10, -10, 0], max: [30, 30, 10] },
    params: { topZ: 10, bottomZ: 8, stepdown: 2, stepover: 0.5, stockToLeave: 0.5,
              clearanceHeight: 20, tolerance: 0.01, rampAngle: 0 },
  });
  assert.ok(cl.count > 20, 'produces passes');
  let minDistToPart = Infinity;
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (op !== OP.LINE || feed !== FEED.CUT) return;
    assert.close(z, 8, 1e-6, 'single depth');
    // distance from part footprint (0..20 square) in XY
    const dx = Math.max(0 - x, 0, x - 20);
    const dy = Math.max(0 - y, 0, y - 20);
    minDistToPart = Math.min(minDistToPart, Math.hypot(dx, dy));
  });
  // closest approach = radius + stockToLeave = 3.5
  assert.close(minDistToPart, 3.5, 0.05, 'respects stock to leave');
});

test('clear2d rapids travel above the stock, or a gap over ground its own level above cleared', () => {
  // This used to insist every travelling rapid was at clearance, which is a
  // stricter claim than safety needs and cost a full climb and descent between
  // every ring of every level — 36 of them on a 24mm-deep pocket. What has to
  // be true is that a travelling rapid is above everything the job is made of,
  // and the stock top is that height by definition. See crossingPlane.
  //
  // There is one lower height, and it is the one pocket and adaptive have: where
  // the whole of a link lies inside what the level above emptied, the tool goes
  // across a gap over *that* floor (strategies/clear2d.js `flyAt`) instead of
  // climbing out through ground that is no longer there — on a part 25mm deep
  // that was 252 climbs to clearance, 4.7m of rapid for nothing. It is a
  // rapid below the top of the stock and safe only because the metal under it
  // has gone, so the claim is checked against the material, not taken on trust:
  // engagement.test.js replays it. Here it is pinned to the two heights it may
  // be — above the stock, or exactly a gap over the floor of the level above.
  const stockTop = 10;
  const levelAboveFloor = 8;
  const cl = generateToolpath({
    type: 'clear2d', name: 'rough', tool: TOOL,
    mesh: makeBox(20, 20, 10),
    stock: { min: [-5, -5, 0], max: [25, 25, stockTop] },
    params: { topZ: 10, bottomZ: 6, stepdown: 2, stepover: 0.5, stockToLeave: 0,
              clearanceHeight: 20, entryGap: 1, tolerance: 0.01, rampAngle: 0 },
  });
  let prev = null;
  let travels = 0;
  let low = 0;
  eachMove(cl, (op, x, y, z) => {
    if (op === OP.RAPID && prev) {
      const moved = Math.hypot(x - prev.x, y - prev.y) > 1e-6;
      if (moved) {
        travels++;
        const at = Math.min(z, prev.z);
        if (at <= stockTop) low++;
        assert.ok(at > stockTop || Math.abs(at - (levelAboveFloor + 1)) < 1e-6,
          `a rapid travels at z=${at}, into ${stockTop}mm of stock`);
      }
    }
    prev = { x, y, z };
  });
  assert.ok(travels > 0, 'there are travelling rapids to check');
  assert.ok(low > 0, 'and the level below takes the low link where it can');

  // and a clamp in the setup raises the plane over it rather than giving it up:
  // the hops over the work still travel at a gap above the clamp (25mm), not at
  // clearance. The low links stay inside what the level above cleared, which is
  // as far from the jaw as the cutting itself goes — never nearer.
  const jaw = { min: [-5, -15], max: [25, -9] };
  const toJaw = (x, y) => Math.hypot(
    Math.max(jaw.min[0] - x, 0, x - jaw.max[0]), Math.max(jaw.min[1] - y, 0, y - jaw.max[1]));
  const clamped = generateToolpath({
    type: 'clear2d', name: 'rough', tool: TOOL,
    mesh: makeBox(20, 20, 10),
    stock: { min: [-5, -5, 0], max: [25, 25, stockTop] },
    fixtures: [{ kind: 'box', name: 'jaw', center: [10, -12], size: [30, 6], baseZ: 0, height: 25 }],
    params: { topZ: 10, bottomZ: 6, stepdown: 2, stepover: 0.5, stockToLeave: 0,
              clearanceHeight: 40, entryGap: 1, tolerance: 0.01, rampAngle: 0 },
  });
  let last = null;
  let hops = 0;
  let nearestCut = Infinity;
  let nearestLow = Infinity;
  eachMove(clamped, (op, x, y, z, i, j, k, feed) => {
    if (last && op === OP.LINE && feed !== FEED.RAPID) {
      nearestCut = Math.min(nearestCut, toJaw(x, y), toJaw(last.x, last.y));
    }
    if (op === OP.RAPID && last && Math.hypot(x - last.x, y - last.y) > 1e-6) {
      hops++;
      const at = Math.min(z, last.z);
      assert.ok(Math.max(z, last.z) < 40 - 1e-6, 'a hop does not climb to clearance');
      if (at < 26 - 1e-6) {
        // not over the clamp, so it is over the level above — and nowhere near the jaw
        assert.ok(Math.abs(at - (levelAboveFloor + 1)) < 1e-6,
          `a hop at z=${at} is neither over the clamp nor over the level above`);
        nearestLow = Math.min(nearestLow, toJaw(x, y), toJaw(last.x, last.y));
      }
    }
    last = { x, y, z };
  });
  assert.ok(hops > 0, 'there are hops to check');
  assert.ok(nearestLow >= nearestCut - 1e-6,
    `a low hop comes ${nearestLow.toFixed(2)}mm from the jaw, nearer than the cutting does (${nearestCut.toFixed(2)}mm)`);
});

// --- drill ---

test('fitCircle accepts circles and rejects squares', () => {
  const circle = [];
  for (let i = 0; i < 24; i++) {
    circle.push(5 + 3 * Math.cos((i / 24) * 2 * Math.PI), 7 + 3 * Math.sin((i / 24) * 2 * Math.PI));
  }
  const fit = fitCircle(circle);
  assert.ok(fit, 'circle fits');
  assert.close(fit.cx, 5, 1e-6);
  assert.close(fit.cy, 7, 1e-6);
  assert.close(fit.r, 3, 0.01);
  assert.eq(fitCircle([0, 0, 10, 0, 10, 10, 0, 10, 5, 5, 2, 8]), null, 'square-ish rejected');
});

test('drill finds the tube hole and emits a DRILL move', () => {
  const cl = generateToolpath({
    type: 'drill', name: 'holes', tool: TOOL, // Ø6 drill
    mesh: makeTube(15, 10, 10, 3, 8),         // hole Ø6 at (15,10)
    stock: { min: [0, 0, 0], max: [30, 20, 8] },
    params: { topZ: 8, bottomZ: -1, clearanceHeight: 15, entryGap: 2, peck: 2 },
  });
  const drills = [];
  eachMove(cl, (op, x, y, z, i, j) => {
    if (op === OP.DRILL) drills.push({ x, y, z, retract: i, peck: j });
  });
  assert.eq(drills.length, 1);
  assert.close(drills[0].x, 15, 0.05);
  assert.close(drills[0].y, 10, 0.05);
  assert.close(drills[0].z, -1, 1e-6, 'drills to bottomZ');
  assert.close(drills[0].retract, 10, 1e-6, 'retract 2 above top');
  assert.close(drills[0].peck, 2, 1e-6);
});

test('drill skips holes that do not match the tool diameter', () => {
  const cl = generateToolpath({
    type: 'drill', name: 'holes', tool: TOOL,   // Ø6 drill vs Ø10 hole
    mesh: makeTube(15, 10, 10, 5, 8),
    stock: { min: [0, 0, 0], max: [30, 20, 8] },
    params: { topZ: 8, bottomZ: -1, clearanceHeight: 15, peck: 0 },
  });
  let drills = 0;
  eachMove(cl, (op) => { if (op === OP.DRILL) drills++; });
  assert.eq(drills, 0);
});

test('drill takes its hole positions from a drawing when it is given one', () => {
  // A hole position is a thing you draw. Recognition off the solid is what a
  // modelled part gives, and it was the only thing drilling could read — so a
  // plate whose holes arrive as circles on a DXF could not be drilled at all,
  // while engraving and slotting had followed drawings all along.
  const circle = (cx, cy, r, n = 64) => {
    const points = [];
    for (let i = 0; i <= n; i++) {          // closed: the first point repeats
      const a = (i / n) * Math.PI * 2;
      points.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
    }
    return { points, closed: true };
  };
  const drawing = [
    circle(8, 8, 3),
    circle(22, 12, 3),
    { points: [0, 0, 30, 20], closed: false },      // a line is not a hole
    circle(15, 4, 6),                               // and ⌀12 is not this drill
  ];
  const cl = generateToolpath({
    type: 'drill', tool: TOOL, mesh: makeBox(30, 20, 8),
    stock: { min: [0, 0, 0], max: [30, 20, 8] },
    params: { topZ: 8, bottomZ: 0, clearanceHeight: 15, entryGap: 2 },
    drawing,
  });
  const drills = [];
  eachMove(cl, (op, x, y, z) => { if (op === OP.DRILL) drills.push([x, y, z]); });
  assert.eq(drills.length, 2, 'the two ⌀6 circles, and neither the line nor the ⌀12');
  const at = drills.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).sort().join(' ');
  assert.eq(at, '22.0,12.0 8.0,8.0', 'at the centres they were drawn at');
});

test('and says so when the drawing has no circles in it', () => {
  const cl = generateToolpath({
    type: 'drill', tool: TOOL, mesh: makeBox(30, 20, 8),
    stock: { min: [0, 0, 0], max: [30, 20, 8] },
    params: { topZ: 8, bottomZ: 0, clearanceHeight: 15 },
    drawing: [{ points: [0, 0, 30, 20], closed: false }],
  });
  let drills = 0;
  eachMove(cl, (op) => { if (op === OP.DRILL) drills++; });
  assert.eq(drills, 0);
  assert.ok(cl.notes.some((n) => /no circles in the drawing/.test(n.text)),
    `said why: ${JSON.stringify(cl.notes)}`);
});

// --- round stock with a bore in it ---

/** A tube standing on the origin plate: ⌀80 outside, `bore` inside, centred at (60, 15). */
function tubeAround(top, bore) {
  return {
    kind: bore > 0 ? 'tube' : 'cylinder', min: [20, -25, 0], max: [100, 55, top],
    cylinder: { diameter: 80, innerDiameter: bore, height: top, center: [60, 15], baseZ: 0 },
  };
}

test('the last ring of a band is one pass, not a string of slivers', () => {
  // Two concentric polygons — a groove round a boss, round stock round a round
  // part — meet on a circle, and at the very last hair of the erosion the
  // offsetter hands back that circle as a speck at every vertex (96 loops of
  // 0.0002mm² here), not a loop. Each speck was a pass with a descent of its own.
  const circle = (radius, clockwise, phase = 0) => {
    const loop = [];
    for (let i = 0; i < 96; i++) {
      const a = ((clockwise ? -i : i) / 96) * 2 * Math.PI + phase;
      loop.push(radius * Math.cos(a), radius * Math.sin(a));
    }
    return loop;
  };
  for (const [outer, inner] of [[13.7, 5.6], [18.8, 12.5], [25.6, 14.8], [43, 1]]) {
    const rings = concentricRings([circle(outer, false), circle(inner, true, 0.03)], 3.6, 0.01, 3);
    const last = rings[rings.length - 1];
    assert.ok(rings.length >= 2, `${outer}/${inner} is eroded at all`);
    assert.eq(last.length, 1, `the last ring of ${outer}/${inner} is ${last.length} loops`);
    assert.ok(loopArea(last[0]) > 0, 'and it is a loop, wound the way a ring is');
  }
});

test('a bore in round stock does not double what clearing round it costs', () => {
  const clear = (bore) => generateToolpath({
    type: 'clear2d', name: 'rough', tool: TOOL, mesh: makeBox(40, 30, 10),
    stock: tubeAround(11, bore),
    params: { topZ: 11, bottomZ: 0, stepdown: 4, stepover: 0.6, stockToLeave: 0,
              clearanceHeight: 25, entryGap: 1, tolerance: 0.01, rampAngle: 3 },
  });
  const solid = toolpathStats(clear(0));
  const bored = toolpathStats(clear(8));
  // Measured: 6097 blocks solid, 46301 with the bore, 23175mm of cutting against 10692.
  assert.ok(bored.cutLength < 1.15 * solid.cutLength,
    `${bored.cutLength.toFixed(0)}mm of cutting round a bore, ${solid.cutLength.toFixed(0)}mm without`);
  assert.ok(clear(8).count < 2 * clear(0).count, 'and nowhere near twice the blocks');
});

test('adaptive clearing round a bore does not spiral back over what it has cut', () => {
  const adaptive = (bore) => generateToolpath({
    type: 'adaptive', name: 'rough', tool: TOOL, mesh: makeBox(40, 30, 10),
    stock: tubeAround(11, bore),
    params: { topZ: 11, bottomZ: 0, stepdown: 4, stockToLeave: 0, clearanceHeight: 25,
              entryGap: 1, tolerance: 0.01, rampAngle: 3, engagement: 0.15 },
  });
  const solid = toolpathStats(adaptive(0));
  for (const bore of [8, 16]) {
    const bored = toolpathStats(adaptive(bore));
    // A bore takes material away, so it cannot cost more cutting than the billet
    // without one. Measured before: 21023mm with a ⌀8 bore against 15144 solid —
    // the bore's own rings were refused ("no cleared space beside them"), and the
    // metal round it was opened by a seeded spiral across the rings already cut.
    assert.ok(bored.cutLength <= solid.cutLength,
      `⌀${bore} bore: ${bored.cutLength.toFixed(0)}mm of cutting against ${solid.cutLength.toFixed(0)} solid`);
  }
});

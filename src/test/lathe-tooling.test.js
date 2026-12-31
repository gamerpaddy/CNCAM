// Lathe tooling and the operations that need it.
//
// The thread running through all of these is that a lathe is not a mill with
// different words. A lathe tool is not a solid of revolution, the work it holds
// is bar rather than a billet, what holds it takes away a Z rather than a patch
// of table, and half its operations work outward from the inside where every
// sign is reversed. Each of those was once implemented as "milling, but", and
// each produced a confident picture of the wrong thing.

import { test, assert } from './runner.js';
import {
  insertOutline, parseInsertCode, latheToolOutline, isLatheTool, insertIcOf,
  INSERT_SHAPES, INSERT_LETTERS, toolPose, effectiveLead, cornerAngleOf,
  insertEngagement, recommendedDepthOfCut, cuttingEdgeLength, polygonCornerAngle, insertReach,
} from '../engine/insert.js';
import {
  toolSections, latheReachOf, bladeHalfWidth, tipLengthOf,
} from '../engine/tool-geometry.js';
import { toolFromPreset, allPresets, machineCanHold } from '../doc/tool-library.js';
import { computeStock, isRoundStock, deriveCylinder } from '../engine/stock.js';
import { createFixture, chuckLimit } from '../engine/fixtures.js';
import {
  boreProfile, hasBore, barFromStock, turningProfile, drillOversize, radiusAtZ, PROFILE_STEP,
} from '../engine/lathe.js';
import { generateToolpath, TURNING_OPS, toolpathStats } from '../engine/toolpath.js';
import { CLBuilder, FEED, OP, eachMove } from '../engine/cl.js';
import { simulateTurning, SimulationPlayback, turnPositionAt } from '../engine/simulate.js';
import { threadCutFinding } from '../engine/backplot.js';
import { threadFormDepth, threadInfeed } from '../engine/strategies/turning.js';
import { createOperation } from '../doc/schema.js';
import { defaultParamsFor } from '../engine/op-defaults.js';
import { pickToolFor } from '../engine/tool-match.js';
import { makeShaft, makeTube, makeSteppedBore, makeRevolved } from './fixtures.js';

const preset = (name) => allPresets().find((t) => t.name === name);
const tool = (name, number = 1) => toolFromPreset(preset(name), number);

/** Every point the tool feeds to, as [radius, 0, z] — see engine/lathe.js. */
function cutPoints(cl) {
  const pts = [];
  eachMove(cl, (op, x, y, z, i, j, k, feed) => {
    if (op === OP.LINE && feed !== FEED.RAPID) pts.push([x, y, z]);
  });
  return pts;
}

// --- insert geometry -------------------------------------------------------

test('an insert is the size its inscribed circle says, whatever its shape', () => {
  for (const letter of INSERT_LETTERS) {
    const { points } = insertOutline(letter, 12, 0.8);
    // the incircle touches every edge, so the nearest edge is at exactly IC/2
    let nearest = Infinity;
    for (let i = 0; i < points.length; i++) {
      const [x0, y0] = points[i];
      const [x1, y1] = points[(i + 1) % points.length];
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len = Math.hypot(dx, dy) || 1;
      nearest = Math.min(nearest, Math.abs(dx * y0 - dy * x0) / len);
    }
    // a round insert is its own incircle, and chording it puts the edges a
    // hair inside — everything else lands on the nose
    const tolerance = letter === 'R' ? 0.05 : 0.001;
    assert.ok(Math.abs(nearest - 6) < tolerance,
      `${letter} has an inscribed circle of ${nearest.toFixed(3)}, expected 6`);
  }
});

test('a sharper corner reaches further out of the same inscribed circle', () => {
  // This is the whole trade the shape letter encodes: a V insert gets into a
  // corner a C cannot, and is a long thin spike doing it.
  const reach = (letter) => {
    const { points } = insertOutline(letter, 12, 0.4);
    return Math.max(...points.map(([x, y]) => Math.hypot(x, y)));
  };
  const order = ['S', 'C', 'T', 'D', 'V'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(reach(order[i]) > reach(order[i - 1]),
      `${order[i]} (${INSERT_SHAPES[order[i]].cornerAngle}°) should reach further `
      + `than ${order[i - 1]} (${INSERT_SHAPES[order[i - 1]].cornerAngle}°)`);
  }
  assert.ok(reach('R') < reach('S'), 'and a round insert reaches least of all');
});

test('every insert shape draws a different outline', () => {
  const seen = new Set();
  for (const letter of INSERT_LETTERS) {
    const key = insertOutline(letter, 12, 0.4).points
      .map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
    assert.ok(!seen.has(key), `${letter} draws the same shape as another letter`);
    seen.add(key);
  }
});

test('an ISO designation is read for the three parts of it that are geometry', () => {
  const tnmg = parseInsertCode('TNMG160408');
  assert.eq(tnmg.insert, 'T');
  assert.eq(tnmg.insertIc, 9.6);
  assert.eq(tnmg.noseRadius, 0.8);

  const wnmg = parseInsertCode('WNMG080408');
  assert.eq(wnmg.insert, 'W');
  assert.eq(wnmg.insertIc, 12.7, 'a trigon\'s edge and its inscribed circle are not the same number');
  assert.eq(parseInsertCode('VNMG160404').noseRadius, 0.4);
  // the thickness field takes a letter on the thinner inserts
  assert.eq(parseInsertCode('CCMT09T304').insert, 'C');
  assert.eq(parseInsertCode('CCMT09T304').noseRadius, 0.4);
  // a round insert has no nose radius to quote: the edge is the radius
  assert.eq(parseInsertCode('RCMT1204M0').insert, 'R');
  assert.eq(parseInsertCode('RCMT1204M0').noseRadius, 6);
  assert.eq(parseInsertCode('6mm end mill'), null, 'and junk is rejected');
  assert.eq(parseInsertCode(''), null);
});

test('the nose radius is capped by the insert it is on', () => {
  // a 4mm nose on an IC 6 insert is not a rounded corner, it is a different
  // shape — and one that would swallow the corner it was drawn on
  const { points } = insertOutline('V', 6, 4);
  const reach = Math.max(...points.map(([x, y]) => Math.hypot(x, y)));
  assert.ok(Number.isFinite(reach) && reach > 0, 'the outline survives an absurd nose');
  assert.ok(points.length > 4, 'and is still a rounded polygon rather than a point');
});

// --- a lathe tool is not a milling cutter ----------------------------------

test('a lathe tool has no collet shank and no spindle holder invented for it', () => {
  for (const p of allPresets()) {
    const t = toolFromPreset(p, 1);
    if (!isLatheTool(t.type)) continue;
    assert.eq(t.shank.length, 0, `${t.name} was given a shank`);
    assert.eq(t.holder.length, 0, `${t.name} was given a holder`);
    // and the silhouette the reach check evaluates is the insert, not a
    // revolved end mill with a 40mm holder over it
    const sections = toolSections(t);
    assert.eq(sections.length, 1, `${t.name} revolves into more than its own insert`);
    assert.eq(sections[0].kind, 'cutting');
  }
});

test('a lathe tool is drawn as an insert and a holder that trails the cut', () => {
  const rougher = tool('CNMG 120408 rougher');
  const sections = latheToolOutline(rougher);
  assert.eq(sections.length, 2);
  assert.ok(sections.some((s) => s.kind === 'insert'));
  const holder = sections.find((s) => s.kind === 'holder');

  // A right-hand tool cuts travelling toward −Z, so its holder must sit at +Z,
  // in metal it has already removed. Drawn the other way it is permanently
  // buried in stock the tool has not reached — which is what "the tool sinks
  // into the model" was.
  const holderZ = holder.points.reduce((sum, [z]) => sum + z, 0) / holder.points.length;
  assert.ok(holderZ > 0, `the holder trails at Z${holderZ.toFixed(1)}, it should be positive`);

  const left = latheToolOutline({ ...rougher, hand: 'L' });
  const leftHolder = left.find((s) => s.kind === 'holder');
  const leftZ = leftHolder.points.reduce((sum, [z]) => sum + z, 0) / leftHolder.points.length;
  assert.ok(leftZ < 0, 'and a left-hand tool trails the other way');
});

test('the lead angle lays the major cutting edge where it says', () => {
  // The edge that lies along the bar sits (90 − lead)° off the axis: 0° for a 90°
  // tool (pure OD turning, edge along the bar), swinging up as the lead falls
  // toward a facing tool. Past 90° the tool leads with its nose and *relieves*
  // its end edge for clearance rather than tilting the other way and driving that
  // edge below the cutting corner — so the drawing folds back at 90 and a 95° tool
  // is posed like the 85° one, its trailing edge 5° clear of the finished surface
  // instead of 5° into it. A sharp corner (no nose fillet) so the tip's two
  // neighbours are the straight edges themselves.
  for (const lead of [45, 62.5, 90, 95, 107]) {
    const t = {
      type: 'turning', insert: 'C', insertIc: 12, noseRadius: 0, hand: 'R', leadAngle: lead, mountAngle: 0,
    };
    const insert = latheToolOutline(t, { holderLength: 20 }).find((s) => s.kind === 'insert').points;
    let ti = 0;
    let td = Infinity;
    insert.forEach((p, i) => { const d = Math.hypot(p[0], p[1]); if (d < td) { td = d; ti = i; } });
    const tip = insert[ti];
    const edgeAngle = (p) => Math.atan2(p[1] - tip[1], p[0] - tip[0]) * 180 / Math.PI;
    const lean = lead > 90 ? 180 - lead : lead;
    const want = 90 - lean;
    const edges = [insert[(ti - 1 + insert.length) % insert.length], insert[(ti + 1) % insert.length]]
      .map(edgeAngle);
    const major = edges.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
    assert.close(major, want, 1.5, `lead ${lead}: edge at ${major.toFixed(1)}° off the bar, want ${want}`);
    // the invariant the whole pose exists to keep: the cutting corner is the
    // innermost point of the insert, so nothing dips below it into the part. This
    // is what a lead past 90° used to break — the trailing edge sank ~1.3mm past
    // the nose toward the axis and the insert floated off the work.
    const minRadius = insert.reduce((lo, p) => (p[1] < lo ? p[1] : lo), Infinity);
    assert.ok(tip[1] <= minRadius + 1e-6,
      `lead ${lead}: the nose (x=${tip[1].toFixed(3)}) must be the innermost point, not ${minRadius.toFixed(3)}`);
  }
});

test('a mount angle clocks the whole tool and moves the effective lead with it', () => {
  const base = {
    type: 'turning', insert: 'C', insertIc: 12, noseRadius: 0.4, hand: 'R', leadAngle: 95,
  };
  const rot = (t) => toolPose(t).rotationDeg;
  // mounting 5° clocks the pose by 5° and takes 5° off the lead the cut sees
  assert.close(rot({ ...base, mountAngle: 5 }) - rot(base), 5, 1e-9, 'the pose turns with the block');
  assert.close(effectiveLead({ ...base, mountAngle: 5 }), 90, 1e-9, 'a 95° tool mounted +5 cuts at 90');
  assert.close(effectiveLead({ ...base, mountAngle: -5 }), 100, 1e-9, 'and −5 the other way');
  // a bigger ground lead sweeps a C-insert tool further back
  assert.ok(rot({ ...base, leadAngle: 95 }) < rot({ ...base, leadAngle: 45 }), 'more lead, more sweep');
});

test('a custom insert takes its corner angle from the tool, not from a letter', () => {
  assert.eq(cornerAngleOf({ insert: 'X', insertAngle: 47 }), 47);
  assert.eq(cornerAngleOf({ insert: 'C' }), 80, 'a lettered insert keeps its own angle');
  // and it draws as a rhombus of that angle: a sharper corner reaches further
  // out of the same inscribed circle, exactly as the lettered shapes do
  const reach = (angle) => {
    const o = insertOutline('X', 12, 0, 6, angle);
    return Math.max(...o.points.map(([x, y]) => Math.hypot(x, y)));
  };
  assert.ok(reach(35) > reach(100), 'a 35° custom corner reaches further than a 100° one');
});

// --- engagement: where the insert meets the work, and how much of it ---------

test('a deeper cut engages more of the cutting edge, and past a limit is flagged', () => {
  const t = { type: 'turning', insert: 'C', insertIc: 12.7, noseRadius: 0.8, hand: 'R', leadAngle: 95 };
  const apMax = recommendedDepthOfCut(t);
  assert.ok(apMax > 1 && apMax < cuttingEdgeLength(t),
    `a sane max depth of cut, got ${apMax.toFixed(2)} on a ${cuttingEdgeLength(t).toFixed(1)}mm edge`);

  const light = insertEngagement(t, 0.5);
  const heavy = insertEngagement(t, apMax * 0.9);
  assert.ok(heavy.engagedLength > light.engagedLength, 'more depth, more edge in the cut');
  assert.ok(!light.overloaded && !heavy.overloaded, 'a cut inside the limit is not flagged');
  assert.ok(insertEngagement(t, apMax * 1.3).overloaded, 'and one past it is');

  // the engaged edge starts at the nose contact (the origin) and climbs to the
  // depth of cut — that is what "where it engages" means
  const e = insertEngagement(t, 2);
  assert.close(Math.hypot(e.edge[0][0], e.edge[0][1]), 0, 1e-6, 'the cut starts at the nose');
  assert.close(e.edge[1][1], 2, 0.05, 'and reaches the depth of cut');
});

test('a sharper insert is held to a shallower cut than a strong one', () => {
  const ic = 12.7;
  const strong = recommendedDepthOfCut({ type: 'turning', insert: 'S', insertIc: ic, noseRadius: 0.8, leadAngle: 75 });
  const mid = recommendedDepthOfCut({ type: 'turning', insert: 'C', insertIc: ic, noseRadius: 0.8, leadAngle: 95 });
  const sharp = recommendedDepthOfCut({ type: 'turning', insert: 'V', insertIc: ic, noseRadius: 0.4, leadAngle: 93 });
  assert.ok(strong > mid && mid > sharp,
    `a square should take more than a rhombus than a V: ${strong.toFixed(1)} ${mid.toFixed(1)} ${sharp.toFixed(1)}`);
});

test('a boring bar engages inward, an OD tool outward', () => {
  // The removed stock sits above the nose for an OD tool (it cuts down to size)
  // and below it for a boring bar (it opens a hole outward). The engaged edge
  // has to follow, or the whole reading is inside-out.
  const od = insertEngagement({ type: 'turning', insert: 'C', insertIc: 12, noseRadius: 0.4, leadAngle: 95 }, 2);
  const bore = insertEngagement({ type: 'boring', insert: 'C', insertIc: 6.35, noseRadius: 0.4, leadAngle: 92 }, 1);
  assert.ok(od.edge[1][1] > 0, 'the OD tool climbs into stock above its nose');
  assert.ok(bore.edge[1][1] < 0, 'the boring bar into stock below it');
});

test('the roughing pass warns when the stepdown would break the insert', () => {
  // A finishing insert asked to rough: the stepdown is far past what its edge
  // can take, and the operation should say so rather than emit a program that
  // snaps the corner off.
  const heavy = generate('turnRough', {
    topZ: SHAFT_STOCK.max[2], bottomZ: SHAFT_STOCK.min[2] + 2, stepdown: 6,
  }, 'DCMT 070204 finishing');
  assert.ok(heavy.notes.some((n) => n.level === 'warn' && /break/.test(n.text)),
    'a 6mm stepdown on a small finishing insert must warn');

  // and a sensible cut on a rougher says nothing about breaking
  const ok = generate('turnRough', {
    topZ: SHAFT_STOCK.max[2], bottomZ: SHAFT_STOCK.min[2] + 2, stepdown: 1.5,
  }, 'CNMG 120408 rougher');
  assert.ok(!ok.notes.some((n) => /break/.test(n.text)),
    'a 1.5mm cut on a big rougher is fine');
});

// --- custom insert shapes ----------------------------------------------------

test('a hand-drawn custom insert is measured from its own polygon', () => {
  // vertex 0 is the cutting corner; a roughly-square outline has a ~90° corner
  const square = [[0, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]].slice();
  const kite = [[0, -1.4], [0.6, -0.2], [0.4, 0.9], [-0.4, 0.9], [-0.6, -0.2]];
  assert.close(polygonCornerAngle([[0, -1], [1, 0], [0, 1], [-1, 0]]), 90, 1,
    'a square-cornered rhombus reads 90°');

  const tool = { type: 'turning', insert: 'X', insertIc: 12, noseRadius: 0.4, hand: 'R', leadAngle: 95, customPoints: kite };
  // the outline draws, the engagement works, and the corner angle comes from the
  // drawing rather than from the tool's fallback insertAngle
  assert.eq(cornerAngleOf(tool), polygonCornerAngle(kite));
  assert.ok(cornerAngleOf(tool) !== 60, 'not the rhombus fallback angle');
  const sections = latheToolOutline(tool);
  assert.ok(sections.find((s) => s.kind === 'insert').points.length > 4, 'a real filleted outline');
  assert.ok(recommendedDepthOfCut(tool) > 0 && insertEngagement(tool, 2).engagedLength > 0);

  // with no polygon, 'X' still falls back to a rhombus of insertAngle
  assert.eq(cornerAngleOf({ insert: 'X', insertAngle: 47 }), 47);
});

test('a custom insert keeps its cutting point at the origin, and the engagement agrees', () => {
  // The drawing brings the tool's cutting point to the origin. A hand-drawn
  // insert whose lowest point is not the corner the user marked used to float
  // the whole tool off the axis — and the engagement, which assumed vertex 0,
  // then measured from a point that was not even touching the work.
  const odd = {
    type: 'turning', insert: 'X', insertIc: 12, noseRadius: 0.3, hand: 'R', leadAngle: 95,
    customPoints: [[0, -1], [0.6, -0.2], [0.5, 0.9], [-0.5, 0.9], [-0.9, -1.3]],
  };
  const insert = latheToolOutline(odd).find((s) => s.kind === 'insert').points;
  let tip = insert[0];
  for (const p of insert) if (Math.hypot(p[0], p[1]) < Math.hypot(tip[0], tip[1])) tip = p;
  assert.close(Math.hypot(tip[0], tip[1]), 0, 1e-6, 'the drawn tip sits on the origin');

  const e = insertEngagement(odd, 2);
  assert.close(Math.hypot(e.edge[0][0], e.edge[0][1]), 0, 1e-6,
    'and the engagement starts from that same point');
  assert.ok(e.engagedLength > 0 && e.engagedLength < 10, 'with a sane engaged length');
});

test('a degenerate custom outline falls back rather than blowing up to metres', () => {
  // Three points in a line have no inscribed circle; scaling that to the IC used
  // to produce a 3600mm "tool". It must fall back to a real insert instead.
  const line = {
    type: 'turning', insert: 'X', insertIc: 12, noseRadius: 0.3, leadAngle: 95,
    customPoints: [[0, -1], [0.01, 0], [0, 1]],
  };
  assert.ok(cuttingEdgeLength(line) < 20, `edge length ${cuttingEdgeLength(line).toFixed(1)}mm is sane`);
  assert.ok(recommendedDepthOfCut(line) > 0 && recommendedDepthOfCut(line) < 12, 'and a sane max depth');
  const insert = latheToolOutline(line).find((s) => s.kind === 'insert').points;
  const span = Math.max(...insert.map((p) => Math.hypot(p[0], p[1])));
  assert.ok(span < 30, `the drawn insert is ${span.toFixed(1)}mm, not metres`);
});

test('a custom insert survives the trip through the tool library', () => {
  const pts = [[0, -1], [0.7, -0.1], [0.4, 0.9], [-0.4, 0.9], [-0.7, -0.1]];
  const built = toolFromPreset({
    name: 'custom form tool', type: 'turning', insert: 'X', insertIc: 10,
    noseRadius: 0.4, customPoints: pts,
  }, 3);
  assert.ok(Array.isArray(built.customPoints) && built.customPoints.length === 5,
    'the drawn outline is kept on the tool');
  assert.eq(cornerAngleOf(built), polygonCornerAngle(pts));
  // a tool that never had one keeps null rather than an invented shape
  assert.eq(toolFromPreset({ type: 'turning', insert: 'C', insertIc: 12 }, 1).customPoints, null);
});

test('two tools of a different lead angle are drawn as different tools', () => {
  // The complaint this answers: every turning tool came out the same wedge. The
  // insert orientation now follows the lead, so a 62° profiler and a 95° turner
  // are not the same drawing.
  const outline = (lead) => latheToolOutline({
    type: 'turning', insert: 'C', insertIc: 12, noseRadius: 0.8, leadAngle: lead,
  }).find((s) => s.kind === 'insert').points;
  const a = outline(62.5);
  const b = outline(95);
  const moved = a.some((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1]) > 0.5);
  assert.ok(moved, 'the two inserts no longer draw on top of each other');
});

test('a boring bar reaches into a hole, and says how far', () => {
  const bar = tool('S12M CCMT 06 bar ⌀12');
  assert.eq(bar.type, 'boring');
  assert.ok(bar.minBore > bar.diameter, 'it needs a hole bigger than itself to fit in');
  assert.eq(latheReachOf(bar), bar.maxDepth);
  // an external tool has no such limit; it is not down a hole
  assert.eq(latheReachOf(tool('CNMG 120408 rougher')), Infinity);
});

test('a lathe holds a drill, because that is what puts a hole down the axis', () => {
  assert.ok(machineCanHold('drill', 'turn'), 'a drill goes in the tailstock');
  assert.ok(machineCanHold('drill', 'mill'), 'and in the spindle');
  assert.ok(!machineCanHold('flat', 'turn'), 'but an end mill does not');
  assert.ok(!machineCanHold('turning', 'mill'), 'and an insert is not a milling cutter');
});

// --- stock ------------------------------------------------------------------

test('round stock resolves as round even before it has been sized', () => {
  const { mesh } = makeShaft();
  // A setup that says "bar" and has not been given a diameter still means bar.
  // Falling through to a box made a lathe setup plan against a rectangular
  // billet and draw one, while the panel said cylinder.
  const stock = computeStock([mesh], { kind: 'cylinder', cylinder: null });
  assert.eq(stock.kind, 'cylinder');
  assert.ok(stock.cylinder.diameter > 30, 'and sized to the part it will be cut from');
});

test('a bar is longer than the part at both ends, for different reasons', () => {
  const { mesh, zMin, zMax } = makeShaft();
  const derived = deriveCylinder([mesh]);
  const stock = computeStock([mesh], { kind: 'cylinder', cylinder: derived });
  // something to face
  assert.ok(stock.max[2] > zMax + 0.5,
    'the bar should stand proud of the free end so facing has something to cut');
  // something to hold
  assert.ok(zMin - stock.min[2] > 10,
    'and reach past the part so the chuck has something to grip');
});

test('a tube is a bar with a hole in it, and the hole is not material', () => {
  const tube = makeTube(0, 0, 20, 8, 50);
  const stock = computeStock([tube], {
    kind: 'tube',
    cylinder: { diameter: 44, innerDiameter: 14, height: 52, align: 'center', offset: [0, 0, 0] },
  });
  assert.eq(stock.kind, 'tube');
  assert.ok(isRoundStock(stock));
  assert.eq(stock.cylinder.innerDiameter, 14);

  const bar = barFromStock(stock, turningProfile(tube));
  assert.eq(bar.radius, 22);
  assert.eq(bar.innerRadius, 7);

  // solid bar reports no bore, so nothing downstream needs a second case
  const solid = computeStock([tube], {
    kind: 'cylinder',
    cylinder: { diameter: 44, height: 52, align: 'center', offset: [0, 0, 0] },
  });
  assert.eq(barFromStock(solid, turningProfile(tube)).innerRadius, 0);
});

test('a bore is only a bore where the part actually has one', () => {
  const tube = makeTube(0, 0, 20, 8, 50);
  const bored = boreProfile(tube);
  assert.ok(hasBore(bored), 'a tube has a bore');
  const inner = Math.max(...bored.r);
  assert.ok(Math.abs(inner - 8) < 0.5, `bore radius read as ${inner.toFixed(2)}, expected 8`);

  // A solid shaft must not report one. Its end faces are surfaces spanning
  // every radius from the axis outward, and reading the minimum there would
  // call the whole part a hole.
  const { mesh } = makeShaft();
  assert.ok(!hasBore(boreProfile(mesh)), 'a solid shaft has no bore anywhere');
});

// --- the chuck --------------------------------------------------------------

test('a chuck takes away a Z, not a patch of the table', () => {
  const chuck = createFixture('chuck');
  chuck.faceZ = -80;
  chuck.jawLength = 20;
  const limit = chuckLimit([chuck]);
  assert.eq(limit.z, -60, 'the tool cannot pass the front of the jaws');
  assert.eq(limit.mode, 'outside');

  assert.eq(chuckLimit([]), null, 'and a setup with no chuck has no limit');
  assert.eq(chuckLimit([{ ...chuck, enabled: false }]), null, 'a disabled one imposes none');

  // A collet grips all round with nothing standing out, so the limit is the
  // face itself rather than the face plus jaws.
  assert.eq(chuckLimit([{ ...chuck, chuckMode: 'collet' }]).z, -80);
});

test('a turning pass stops at the jaws and says so', () => {
  const { mesh } = makeShaft();
  const stock = computeStock([mesh], {
    kind: 'cylinder',
    cylinder: { diameter: 32, height: 62, align: 'center', offset: [0, 0, 0] },
  });
  const chuck = createFixture('chuck');
  chuck.faceZ = stock.min[2];
  chuck.jawLength = 20;

  const params = { ...createOperation('turnRough').params, topZ: stock.max[2], bottomZ: stock.min[2], stepdown: 2 };
  const cl = generateToolpath({
    type: 'turnRough', name: 'rough', params, tool: tool('CNMG 120408 rougher'),
    stock, mesh, fixtures: [chuck],
  });
  assert.ok(cl.notes.some((n) => n.level === 'warn' && /in the way/.test(n.text)),
    'a pass aimed behind the jaws must say so rather than generate as asked');

  // and nothing it emits goes past them
  const limit = chuckLimit([chuck]).z;
  let deepest = Infinity;
  for (let n = 0; n < cl.count; n++) deepest = Math.min(deepest, cl.moves[n * 8 + 3]);
  assert.ok(deepest >= limit - 1e-6,
    `the toolpath reaches Z${deepest.toFixed(2)}, past the jaws at Z${limit}`);
});

test('gripping a bore blocks the bore and leaves the outside clear', () => {
  const chuck = createFixture('chuck');
  chuck.chuckMode = 'inside';
  chuck.faceZ = -80;
  chuck.jawLength = 20;
  const { mesh } = makeShaft();
  const stock = computeStock([mesh], {
    kind: 'cylinder',
    cylinder: { diameter: 32, height: 62, align: 'center', offset: [0, 0, 0] },
  });
  const params = { ...createOperation('turnRough').params, topZ: stock.max[2], bottomZ: stock.min[2], stepdown: 2 };
  const cl = generateToolpath({
    type: 'turnRough', name: 'rough', params, tool: tool('CNMG 120408 rougher'),
    stock, mesh, fixtures: [chuck],
  });
  assert.ok(!cl.notes.some((n) => /in the way/.test(n.text)),
    'jaws inside the part do not block a cut on the outside of it');
});

test('nothing of the tool goes behind the jaws, whichever point of it the CL names', () => {
  // The chuck's keep-out is a bound on the tool, and the CL names one point of
  // it. Held by that point, a finishing pass ended with half its nose behind
  // the jaw face — 0.4mm with a DCMT, 0.8mm with a CNMG — and retracted along
  // the face with it there; a threading pass ran its flank 0.75mm into the
  // jaws at rapid; and a part-off in front of them put half its blade behind.
  const { mesh } = makeShaft();
  const stock = computeStock([mesh], { kind: 'cylinder', cylinder: deriveCylinder([mesh]) });
  const chuck = {
    ...createFixture('chuck'), faceZ: -10, jawLength: 20, clampDiameter: stock.cylinder.diameter,
  };
  const face = chuckLimit([chuck]).z;
  const run = (type, name, over) => {
    const t = tool(name);
    const op = createOperation(type);
    Object.assign(op.params, defaultParamsFor(type, {
      stock, modelBounds: { min: [0, 0, 0], max: [0, 0, 60] }, tool: t,
    }), over);
    const cl = generateToolpath({ type, name: type, params: op.params, tool: t, stock, mesh, fixtures: [chuck] });
    // how far the tool stands out toward the chuck from the point the CL names
    const reach = t.type === 'parting' || t.type === 'threading' ? bladeHalfWidth(t) : t.noseRadius ?? 0;
    let nearest = Infinity;
    eachMove(cl, (op2, x, y, z) => { if (op2 !== OP.DRILL) nearest = Math.min(nearest, z - reach); });
    const warned = (re) => cl.notes.some((n) => n.level === 'warn' && re.test(n.text));
    return { cl, behind: face - nearest, warned };
  };
  const cases = [
    ['turnRough', 'CNMG 120408 rougher', { bottomZ: 0 }],
    ['turnFinish', 'DCMT 070204 finishing', { bottomZ: 0 }],
    ['turnFinish', 'CNMG 120408 rougher', { bottomZ: 0 }],
    ['turnFinish', 'DCMT 070204 finishing', { bottomZ: face + 0.2 }, /nose runs into/],
    ['turnGroove', '3mm parting blade', { topZ: 16, bottomZ: 5, grooveRadius: 13 }],
    ['turnThread', '16ER AG60 threading', { topZ: 35, bottomZ: 0, threadStartRadius: 15 },
      /no run-out space: the jaws/],
    ['turnThread', '16ER AG60 threading',
      { topZ: 35, bottomZ: face, threadStartRadius: 15, threadHand: 'left' },
      /no run-in space: the jaws/],
    ['turnPart', '3mm parting blade', { bottomZ: face + 3 }],
    ['turnPart', '3mm parting blade', { bottomZ: face + 4, partWiden: 2 }, /widened by 1mm/],
  ];
  for (const [type, name, over, says] of cases) {
    const { cl, behind, warned } = run(type, name, over);
    const what = `${type} ${JSON.stringify(over)} with a ${name}`;
    assert.ok(cl.count > 0 && Number.isFinite(behind), `${what} cut nothing`);
    assert.ok(behind <= 1e-6, `${what}: the tool reaches ${behind.toFixed(3)}mm behind the jaw face`);
    if (says) assert.ok(warned(says), `${what} did not say the jaws cut it short`);
  }
  // and a part-off whose slot cannot fit in front of the jaws is refused
  const tight = run('turnPart', '3mm parting blade', { bottomZ: face + 2 });
  assert.ok(tight.warned(/into Chuck/), 'a 3mm slot 2mm in front of the jaws is refused');
  assert.ok(!Number.isFinite(tight.behind), 'and cuts nothing');
});

// --- the new operations -----------------------------------------------------

const shaft = makeShaft();
// The bar the app would actually give this part: sized to it, proud of the free
// end so facing has something to cut, and long enough behind it to be held.
// Building one by hand here would test the operations against stock no lathe
// setup ever arrives with.
const SHAFT_STOCK = computeStock([shaft.mesh], {
  kind: 'cylinder',
  cylinder: deriveCylinder([shaft.mesh]),
});

function generate(type, overrides = {}, toolName = 'CNMG 120408 rougher') {
  const op = createOperation(type);
  Object.assign(op.params, defaultParamsFor(type, {
    stock: SHAFT_STOCK,
    modelBounds: { min: [0, 0, shaft.zMin], max: [0, 0, shaft.zMax] },
  }), overrides);
  return generateToolpath({
    type, name: type, params: op.params, tool: tool(toolName),
    stock: SHAFT_STOCK, mesh: shaft.mesh, fixtures: [],
  });
}

test('every turning strategy generates something from its own defaults', () => {
  const toolFor = {
    turnFace: 'CNMG 120408 rougher',
    turnRough: 'CNMG 120408 rougher',
    turnFinish: 'DCMT 070204 finishing',
    turnGroove: '3mm parting blade',
    turnThread: '16ER AG60 threading',
    turnDrill: '8mm drill',
    turnBore: 'S08K CCMT 04 bar ⌀8',
    turnPart: '3mm parting blade',
  };
  for (const type of TURNING_OPS) {
    // A command is in both machines' lists and is not a turning strategy: it
    // has no cutter, no defaults and no moves, because it is a block of G-code
    // somebody typed. See engine/strategies/command.js.
    if (type === 'command') continue;
    assert.ok(toolFor[type], `${type} has no cutter named in this test`);
    const cl = generate(type, {}, toolFor[type]);
    // Boring is the one that legitimately produces nothing on a solid shaft —
    // there is no hole to open up — and it must say why rather than fail quietly.
    if (type === 'turnBore') {
      assert.ok(cl.notes.some((n) => n.level === 'warn' && /solid/.test(n.text)),
        'boring a solid part must explain that there is no hole to bore');
      continue;
    }
    assert.ok(cl.count > 0, `${type} emitted no moves from its own defaults`);
  }
});

test('a groove is walked out in overlapping plunges of the blade it has', () => {
  const cl = generate('turnGroove', {
    topZ: shaft.zMax - 2, bottomZ: shaft.zMax - 10, grooveRadius: 5, peck: 0,
  }, '3mm parting blade');
  const note = cl.notes.find((n) => /plunge/.test(n.text));
  assert.ok(note, 'grooving should report how many plunges it took');
  // 8mm of groove with a 3mm blade cannot be one plunge
  assert.ok(/[2-9] plunge/.test(note.text), `only one plunge: ${note.text}`);

  // and a groove narrower than the blade is refused rather than cut oversize
  const narrow = generate('turnGroove', {
    topZ: shaft.zMax - 2, bottomZ: shaft.zMax - 3, grooveRadius: 5,
  }, '3mm parting blade');
  assert.ok(narrow.notes.some((n) => n.level === 'warn' && /cannot fit/.test(n.text)));
});

test('threading shares the chip area out, not the depth', () => {
  // Every pass at the same depth increment removes more metal than the one
  // before it, because the groove widens as it deepens. Equal *depths* would
  // put several times the load of the first pass on the last one.
  assert.ok(Math.abs(threadFormDepth(1.5) - 0.92) < 0.005, 'ISO external form depth');
  assert.ok(threadFormDepth(1.5, true) < threadFormDepth(1.5), 'internal is shallower');

  const passes = 6;
  const cl = generate('turnThread', {
    topZ: shaft.zMax, bottomZ: shaft.zMax - 15, threadPitch: 1.5, threadPasses: passes,
    threadStartRadius: 8, threadFirstDepth: 0, threadSpringPasses: 0,
  }, '16ER AG60 threading');

  // the radius each pass cuts at, in order
  const depths = [];
  for (let n = 0; n < cl.count; n++) {
    const o = n * 8;
    if (cl.moves[o] === 1) depths.push(8 - cl.moves[o + 1]);   // OP.LINE
  }
  assert.eq(depths.length, passes, 'one cutting pass per depth');
  for (let i = 1; i < depths.length; i++) {
    assert.ok(depths[i] > depths[i - 1], 'each pass goes deeper than the last');
    const step = depths[i] - depths[i - 1];
    const prev = i > 1 ? depths[i - 1] - depths[i - 2] : Infinity;
    assert.ok(step <= prev + 1e-9,
      'and each step is no bigger than the one before — the load stays level');
  }
});

test('the first threading bite is capped, and the pass count grows to suit', () => {
  // Sharing the area out equally makes the *first* pass the deepest one there
  // is — 41% of the whole form in six passes, which is what "it goes to full
  // depth on the first pass" looks like on screen and at the machine.
  const depth = threadFormDepth(1.5);
  const bare = threadInfeed({ depth, passes: 6, firstDepth: 0 });
  assert.eq(bare.length, 6, 'the count is the count when nothing caps it');
  assert.ok(bare[0] / depth > 0.4, `an uncapped first pass takes ${bare[0].toFixed(3)}mm`);

  const capped = threadInfeed({ depth, passes: 6, firstDepth: 0.25, spring: 1 });
  assert.ok(capped[0] <= 0.25 + 1e-9, `first bite ${capped[0].toFixed(3)}mm is over the cap`);
  assert.ok(capped.length > 6, 'passes were added rather than the cap being ignored');
  assert.close(capped[capped.length - 1], depth, 1e-9, 'and it still reaches full depth');
  assert.close(capped[capped.length - 2], depth, 1e-9, 'the last one being a spring pass');

  // equal depth per pass is the other end of the same dial
  const flat = threadInfeed({ depth, passes: 4, degression: 1, firstDepth: 0 });
  assert.close(flat[0], depth / 4, 1e-9, 'degression 1 is equal depth per pass');
});

test('a left-hand thread is cut the other way along the bar', () => {
  const params = {
    topZ: shaft.zMax, bottomZ: shaft.zMax - 15, threadPitch: 1.5, threadPasses: 4,
    threadStartRadius: 8, threadFirstDepth: 0, threadSpringPasses: 0,
  };
  const runs = (hand) => {
    const cl = generate('turnThread', { ...params, threadHand: hand }, '16ER AG60 threading');
    const out = [];
    let prev = null;
    for (let n = 0; n < cl.count; n++) {
      const o = n * 8;
      // The synchronised cut only. A thread with no run-in space also emits a
      // radial *feed* to depth — an OP.LINE that does not move along Z at all —
      // and counting that as a pass reads as a pass going nowhere.
      const isCut = cl.moves[o] === 1 && cl.moves[o + 7] === FEED.CUT;
      if (isCut && prev !== null) out.push(cl.moves[o + 3] - prev);
      prev = cl.moves[o + 3];
    }
    return out.filter((d) => Math.abs(d) > 1e-6);
  };
  assert.ok(runs('right').every((d) => d < 0), 'a right-hand pass runs toward the chuck');
  assert.ok(runs('left').every((d) => d > 0), 'a left-hand pass runs out toward the free end');
});

test('boring works outward from the hole that is there', () => {
  const tube = makeTube(0, 0, 20, 8, 50);
  const stock = computeStock([tube], {
    kind: 'tube',
    cylinder: { diameter: 44, innerDiameter: 12, height: 52, align: 'center', offset: [0, 0, 0] },
  });
  const bar = tool('S08K CCMT 04 bar ⌀8');
  const params = {
    ...createOperation('turnBore').params,
    topZ: stock.max[2], bottomZ: stock.max[2] - 30, stepdown: 0.8, stockToLeave: 0.2,
  };
  const cl = generateToolpath({
    type: 'turnBore', name: 'bore', params, tool: bar, stock, mesh: tube, fixtures: [],
  });
  assert.ok(cl.count > 0, 'a tube gives boring something to do');

  // every cutting radius is inside the wall and outside the pilot
  let smallest = Infinity;
  let largest = 0;
  for (let n = 0; n < cl.count; n++) {
    const o = n * 8;
    if (cl.moves[o] !== 1) continue;
    smallest = Math.min(smallest, cl.moves[o + 1]);
    largest = Math.max(largest, cl.moves[o + 1]);
  }
  assert.ok(largest < 20, 'boring never cuts outside the part');
  assert.ok(smallest > 0, 'and never through the axis');
});

test('boring on solid bar takes its pilot from the part, not from a fraction', () => {
  // A boring bar cannot start from solid, so something opened the hole first —
  // and on a stepped bore that something is a drill the size of the narrowest
  // parallel section. What the fallback used to say instead was `target * 0.4`:
  // on a ⌀20/⌀12 bore it announced a ⌀8 pilot, and where the bar needed a ⌀12
  // hole it then refused to cut because of a number it had invented itself.
  //
  // ⌀20 for the first 20mm in from the free end, ⌀12 the rest of the way.
  const part = makeSteppedBore();
  const stock = computeStock([part], {
    kind: 'cylinder',
    cylinder: { diameter: 44, height: 50, align: 'center', offset: [0, 0, 0] },
  });
  const bar = tool('S08K CCMT 04 bar ⌀8');       // needs a ⌀10 hole
  const cl = generateToolpath({
    type: 'turnBore',
    name: 'bore',
    params: {
      ...createOperation('turnBore').params,
      topZ: stock.max[2], bottomZ: stock.min[2], stepdown: 0.8, stockToLeave: 0.2,
    },
    tool: bar,
    stock,
    mesh: part,
    fixtures: [],
  });
  const note = cl.notes.map((n) => n.text).join(' ');
  assert.ok(cl.count > 0, `it must open the ⌀20 out of the ⌀12 that is there — ${note}`);
  assert.ok(/from ⌀12\.00/.test(note), `the pilot is the part's own ⌀12: ${note}`);
  // and no pass may start inside the drilled hole
  for (const [radius] of cutPoints(cl)) {
    assert.ok(radius >= 5.9, `a pass at ⌀${(radius * 2).toFixed(2)} is inside the pilot`);
  }
});

test('boring stops short of the shoulder at the bottom of a counterbore', () => {
  // The bore profile is eroded by a sample so it is never *over*stated — a bore
  // read larger than it is, is a bar cutting the wall it was meant to leave. It
  // took the largest of three samples instead of the smallest, so at every step
  // the wide section reached one sample down into the narrow one: a pass that
  // said "leaving 0.2mm on" cut 0.13mm into the finished shoulder of a ⌀16
  // counterbore on the test shaft.
  const part = makeSteppedBore();          // ⌀20 down to Z30, then the ⌀12 pilot
  const stock = computeStock([part], {
    kind: 'cylinder',
    cylinder: { diameter: 44, height: 50, align: 'center', offset: [0, 0, 0] },
  });
  const bar = tool('S08K CCMT 04 bar ⌀8');
  const nose = bar.noseRadius ?? 0.4;
  const cl = generateToolpath({
    type: 'turnBore',
    name: 'bore',
    params: {
      ...createOperation('turnBore').params,
      topZ: stock.max[2], bottomZ: 20, stepdown: 0.8, stockToLeave: 0.2,
    },
    tool: bar,
    stock,
    mesh: part,
    fixtures: [],
  });
  assert.ok(cl.count > 0, 'it bores');
  // how far the nose reaches into the finished part below the step
  let into = 0;
  for (const [x, , z] of cutPoints(cl)) {
    for (let k = 0; k < 72; k++) {
      const a = (k / 72) * Math.PI * 2;
      const r = x + nose * Math.cos(a);
      const zz = z + nose * Math.sin(a);
      if (zz < 30 && r > 6) into = Math.max(into, Math.min(r - 6, 30 - zz));
    }
  }
  assert.ok(into < 1e-3, `the bar reaches ${into.toFixed(3)}mm into the shoulder it was to leave`);
});

test('a drill wider than the bore it goes down says it cuts that bore oversize', () => {
  // The default pick was the biggest drill in the rack, and a ½" drill went down
  // the test shaft's ⌀12 pilot without a word — 0.7mm off a finished diameter.
  const part = makeSteppedBore();          // ⌀20 to Z30, ⌀12 below it
  const stock = computeStock([part], {
    kind: 'cylinder',
    cylinder: { diameter: 44, height: 50, align: 'center', offset: [0, 0, 0] },
  });
  const drillOf = (diameter) => ({
    ...tool('10mm drill'), diameter, name: `${diameter}mm drill`,
  });
  const drill = (diameter) => generateToolpath({
    type: 'turnDrill',
    name: 'drill',
    params: { ...createOperation('turnDrill').params, topZ: stock.max[2], bottomZ: 5 },
    tool: drillOf(diameter),
    stock,
    mesh: part,
    fixtures: [],
  });
  const warned = (cl) => cl.notes.some((n) => n.level === 'warn' && /oversize/.test(n.text));
  assert.ok(warned(drill(12.7)), 'a ½" drill in a ⌀12 bore is said to be oversize');
  assert.ok(!warned(drill(12)), 'a ⌀12 drill fits it exactly');
  assert.ok(!warned(drill(10)), 'and a ⌀10 leaves metal to bore');

  const profile = boreProfile(part, { samples: 600 });
  const { oversize, bore } = drillOversize(profile, { diameter: 12.7 }, 50, 5);
  assert.close(bore, 12, 1e-6, 'the narrowest bore it passes is the pilot');
  assert.close(oversize, 0.7, 1e-6, 'and it opens it by 0.7');
});

test('a boring bar refuses a hole it cannot fit down', () => {
  const tube = makeTube(0, 0, 20, 8, 50);
  const stock = computeStock([tube], {
    kind: 'tube',
    cylinder: { diameter: 44, innerDiameter: 8, height: 52, align: 'center', offset: [0, 0, 0] },
  });
  const bar = tool('S16Q DCMT 07 bar ⌀16');    // needs a ⌀21 hole
  const params = {
    ...createOperation('turnBore').params,
    topZ: stock.max[2], bottomZ: stock.max[2] - 20,
  };
  const cl = generateToolpath({
    type: 'turnBore', name: 'bore', params, tool: bar, stock, mesh: tube, fixtures: [],
  });
  assert.eq(cl.count, 0, 'it must not generate a path it cannot run');
  assert.ok(cl.notes.some((n) => n.level === 'warn' && /needs a/.test(n.text)));
});

// --- the simulation ---------------------------------------------------------

test('the turning simulation says how deep a cut each pass takes', () => {
  // The lathe half of the milling load reading. There is no radial *width* to
  // hold a lathe tool to — the tool is a corner, not a disc — so the number
  // that decides whether the cut is heavy is the depth of cut, which is how far
  // the bar's radius drops under the insert.
  const at = (stepdown) => {
    const cl = generate('turnRough', {
      topZ: SHAFT_STOCK.max[2], bottomZ: SHAFT_STOCK.min[2] + 2, stepdown,
    });
    const bar = barFromStock(SHAFT_STOCK, turningProfile(shaft.mesh));
    return simulateTurning({ bar, ops: [{ cl, tool: tool('CNMG 120408 rougher') }] }).load;
  };
  const light = at(0.5);
  const heavy = at(2);
  assert.ok(light.peakDepth > 0, 'a roughing pass cuts something');
  assert.ok(light.peakDepth <= 0.5 + 0.25,
    `a 0.5mm depth of cut reads ${light.peakDepth.toFixed(2)}mm`);
  assert.ok(heavy.peakDepth > light.peakDepth,
    `${heavy.peakDepth.toFixed(2)}mm at a 2mm setting against `
    + `${light.peakDepth.toFixed(2)}mm at 0.5 — the reading follows the setting`);
  assert.ok(heavy.peakDepth <= 2 + 0.3, `and stays inside it: ${heavy.peakDepth.toFixed(2)}mm`);
});

test('turning removes the metal where the tool is, not all at once', () => {
  // A roughing pass is one CL move sixty millimetres long. Recording one event
  // step for it made the whole length of bar vanish on a single frame, which is
  // a picture of a diameter changing rather than of turning.
  const cl = generate('turnRough', {
    topZ: SHAFT_STOCK.max[2], bottomZ: SHAFT_STOCK.min[2] + 2, stepdown: 1.5,
  });
  const bar = barFromStock(SHAFT_STOCK, turningProfile(shaft.mesh));
  const sim = simulateTurning({ bar, ops: [{ cl, tool: tool('CNMG 120408 rougher') }] });

  assert.ok(sim.stepCount > cl.count * 5,
    `${sim.stepCount} steps for ${cl.count} moves — the moves are not being walked`);

  const withEvents = new Set();
  for (let i = 0; i < sim.eventCount; i++) withEvents.add(sim.evStep[i]);
  assert.ok(withEvents.size > 50,
    `metal comes off on only ${withEvents.size} steps — it is still arriving in lumps`);

  // and the diameter at one point along the bar comes down in stages
  const playback = new SimulationPlayback(sim);
  const probe = Math.floor(sim.count * 0.85);
  const radii = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    playback.seek(Math.floor(sim.stepCount * f));
    return playback.current[probe];
  });
  for (let i = 1; i < radii.length; i++) {
    assert.ok(radii[i] <= radii[i - 1] + 1e-6, 'the bar never grows back');
  }
  assert.ok(radii[0] - radii[radii.length - 1] > 1, 'and it does come down');
  assert.ok(radii[2] < radii[0] - 0.5 && radii[2] > radii[4] + 0.1,
    'halfway through the program the part is halfway roughed, not finished');
});

test('the simulation tracks where the tool actually was', () => {
  // Subdividing means a step is no longer a move, so the cutter cannot be found
  // by indexing into the CL — the record carries its own track instead.
  const cl = generate('turnRough', { stepdown: 2 });
  const ops = [{ cl, tool: tool('CNMG 120408 rougher') }];
  const bar = barFromStock(SHAFT_STOCK, turningProfile(shaft.mesh));
  const sim = simulateTurning({ bar, ops });

  assert.eq(sim.trackX.length, sim.stepCount + 1, 'one tool position per step');
  assert.eq(sim.trackZ.length, sim.trackX.length);
  for (const step of [0, Math.floor(sim.stepCount / 2), sim.stepCount]) {
    const at = turnPositionAt(sim, ops, step);
    assert.ok(at && Number.isFinite(at.position[0]) && Number.isFinite(at.position[2]),
      `no tool position at step ${step}`);
    assert.ok(at.tool, 'and it knows which tool is cutting');
  }
});

test('drilling and boring open a hole rather than doing nothing', () => {
  // The surface used to be the outside of the bar alone, so a drill worked
  // inside a solid that had no inside and left no mark at all.
  const cl = generate('turnDrill', {
    topZ: shaft.zMax, bottomZ: shaft.zMax - 25, peck: 3,
  }, '8mm drill');
  const bar = barFromStock(SHAFT_STOCK, turningProfile(shaft.mesh));
  const sim = simulateTurning({ bar, ops: [{ cl, tool: tool('8mm drill') }] });
  assert.eq(sim.initial.length, sim.count * 2, 'the surface is an outside and a bore');

  const playback = new SimulationPlayback(sim);
  playback.seek(sim.stepCount);
  const zAt = (z) => Math.round((z - sim.zMin) / sim.dz);
  const drilled = sim.count + zAt(shaft.zMax - 10);
  const beyond = sim.count + zAt(shaft.zMax - 40);
  assert.ok(Math.abs(playback.current[drilled] - 4) < 0.6,
    `the hole should be ⌀8 where the drill reached, got ⌀${(playback.current[drilled] * 2).toFixed(2)}`);
  assert.eq(playback.current[beyond], 0, 'and there should be no hole past the bottom of it');
});

test('a new turning operation arrives holding a cutter that can do the job', () => {
  const rack = [
    tool('CNMG 120408 rougher', 1),
    tool('DCMT 070204 finishing', 2),
    tool('3mm parting blade', 3),
    tool('16ER AG60 threading', 4),
    tool('8mm drill', 5),
    tool('S08K CCMT 04 bar ⌀8', 6),
  ];
  const expected = {
    turnFace: 'turning',
    turnRough: 'turning',
    turnFinish: 'turning',
    turnGroove: 'parting',
    turnThread: 'threading',
    turnDrill: 'drill',
    turnBore: 'boring',
    turnPart: 'parting',
  };
  for (const [type, family] of Object.entries(expected)) {
    const picked = pickToolFor(type, rack);
    assert.ok(picked, `${type} was given no cutter at all`);
    assert.eq(picked.type, family, `${type} should reach for a ${family} tool`);
  }
  // a blade cannot turn a profile, so it is never offered for one
  assert.eq(pickToolFor('turnRough', [tool('3mm parting blade', 1)]), null);
});

test('the insert size is read from the insert, not from a diameter it has not got', () => {
  const t = tool('WNMG 080408 rougher');
  assert.eq(insertIcOf(t), 12.7);
  // an old project's tool has no insertIc; the diameter field was already
  // being used for the insert size, so that is what it falls back to
  assert.eq(insertIcOf({ type: 'turning', diameter: 9.525 }), 9.525);
});

test('a thread with no run-in space says so instead of plunging into the bar', () => {
  // The reported repro: rough to size, then thread on one of the diameters.
  // The diameter runs on past the thread, so `Top Z + two pitches` — where the
  // tool has to be at full form depth before the synchronised pass starts — is
  // inside solid stock. Every pass rapided to depth there.
  const params = {
    topZ: shaft.zMax - 5, bottomZ: shaft.zMax - 20, threadPitch: 1.5,
    threadFirstDepth: 0, threadSpringPasses: 0,
  };
  const cl = generate('turnThread', params, '16ER AG60 threading');
  const said = cl.notes.filter((n) => n.level === 'warn').map((n) => n.text).join(' ');
  assert.ok(/run-in space/.test(said), `expected a run-in warning, got: ${said}`);

  // and nothing rapids to depth: the moves that reach thread depth are feeds
  const major = 8;
  let rapidsToDepth = 0;
  for (let n = 0; n < cl.count; n++) {
    const o = n * 8;
    if (cl.moves[o] === 0 && cl.moves[o + 1] < major - 0.05) rapidsToDepth++;
  }
  assert.eq(rapidsToDepth, 0, `${rapidsToDepth} rapids end inside the ⌀16 shaft`);

  // Threading at the end of the bar has the room, and says nothing.
  const clean = generate('turnThread', {
    ...params, topZ: shaft.zMax, bottomZ: shaft.zMax - 15,
  }, '16ER AG60 threading');
  assert.ok(!clean.notes.some((n) => n.level === 'warn' && /run-in/.test(n.text)),
    'a thread that starts at the end of the bar has its run-in');
});

test('an internal thread at the mouth of a bore has its run-in', () => {
  // The mirror of the case above, and the one the first fix got wrong. Past the
  // end of the part there is nothing at all — which is the commonest run-in
  // there is — but the *bore* also reads zero out there, so testing the hole
  // without testing whether the part is even present read open air as solid and
  // warned about a thread with all the space in the world.
  const tube = makeTube(0, 0, 20, 10, 50);
  const cl = generateToolpath({
    type: 'turnThread', name: 't', tool: tool('16ER AG60 threading'), mesh: tube,
    stock: {
      kind: 'cylinder', min: [-20, -20, 0], max: [20, 20, 50],
      cylinder: { diameter: 40, height: 50, center: [0, 0] },
    },
    params: {
      topZ: 50, bottomZ: 35, clearanceX: 0, clearanceHeight: 50, entryGap: 1,
      tolerance: 0.05, threadPitch: 1.5, threadInternal: true, threadStartRadius: 10,
      threadFirstDepth: 0, threadSpringPasses: 0,
    },
  });
  const said = cl.notes.filter((n) => n.level === 'warn').map((n) => n.text).join(' ');
  assert.ok(!/run-in/.test(said), `it has the room, but said: ${said}`);

  // and the run-out is not refused either. Past the thread the hole carries on
  // at the diameter the thread starts from, which is not in the tool's way: the
  // tool is already at depth and already cutting, and a pitch and a half more of
  // the same bore is what a run-out *is*. Only something standing proud of the
  // thread's own crest stops it — see the test below.
  assert.ok(!/run-out/.test(said), `the bore carries on, but said: ${said}`);
});

test('a run-out that would hit a shoulder is refused, and says which shoulder', () => {
  // The other half of the rule above. The tool comes out of the thread at full
  // form depth, so a step standing proud of the thread's crest is metal it
  // cannot pass — and unlike the plain cylinder, no amount of carrying on turns
  // that into more thread.
  const shaft = makeShaft({ bigDiameter: 40, smallDiameter: 24, length: 60, stepAt: 25 });
  const cl = generateToolpath({
    type: 'turnThread', name: 't', tool: tool('16ER AG60 threading'), mesh: shaft.mesh,
    stock: {
      kind: 'cylinder', min: [-20, -20, 0], max: [20, 20, 60],
      cylinder: { diameter: 40, height: 60, center: [0, 0] },
    },
    // threaded down the ⌀24 toward the shoulder at Z35, ending right on it
    params: {
      topZ: 60, bottomZ: 36, clearanceX: 25, clearanceHeight: 70, entryGap: 1,
      tolerance: 0.05, threadPitch: 1.5, threadFirstDepth: 0.25, threadSpringPasses: 0,
    },
  });
  const said = cl.notes.filter((n) => n.level === 'warn').map((n) => n.text).join(' ');
  assert.ok(/run-out/.test(said), `expected the shoulder to stop it: ${said}`);
  assert.ok(/⌀40/.test(said), `and to say what is in the way: ${said}`);
});

test('the finishing pass comes in from beyond the end of the bar, not through the ring roughing left', () => {
  // Roughing stops at the first diameter the work rises to meet, so a free end
  // smaller than the stock behind it keeps a ring round it, and the rapid in to
  // a millimetre off the profile at the end plane went through the ring, 0.8mm
  // deep with a nose half buried in it. A tenth of random shafts did it.
  const { mesh, stock } = turnedPart([[0, 0], [19.6, 0], [19.6, 6.5], [22.3, 6.5], [17.7, 13.2],
    [17.7, 18.6], [15.3, 24], [15.3, 26.6], [11.6, 29.2], [11.6, 42.5], [9.9, 42.5], [9.9, 48],
    [4.8, 48], [2, 61], [8.1, 72.1], [0, 72.1]]);
  const bar = barFromStock(stock, turningProfile(mesh));
  const { sim } = runJob(bar, withLinks([
    turnOp('turnFace', 'CNMG 120408 rougher', 1, mesh, stock),
    turnOp('turnRough', 'CNMG 120408 rougher', 1, mesh, stock, { stepdown: 3, stockToLeave: 0 }),
    turnOp('turnFinish', 'DCMT 070204 finishing', 2, mesh, stock, { stockToLeave: 0 }),
  ]), 2500);
  assert.eq(sim.rapidCut.count, 0,
    `${sim.rapidCut.count} rapids through metal, ${sim.rapidCut.depth.toFixed(2)}mm deep`);
});

test('a coarse thread stops half a pitch from a shoulder, as far as its groove reaches', () => {
  // The run-out was judged on the insert's own half-width (0.75), and the
  // simulation cuts the groove half a pitch either side: a pitch-2 thread was
  // stopped 0.97mm off the shoulder at Z35 and took 2.5mm out of its edge.
  const shaftPart = makeShaft({ bigDiameter: 40, smallDiameter: 24, length: 60, stepAt: 25 }).mesh;
  const stock = computeStock([shaftPart], { kind: 'cylinder', cylinder: deriveCylinder([shaftPart]) }, 'turn');
  const bar = barFromStock(stock, turningProfile(shaftPart));
  const thread = turnOp('turnThread', '16ER AG60 threading', 3, shaftPart, stock,
    { topZ: 60, bottomZ: 37, threadPitch: 2 });
  const zs = cutPoints(thread.cl).map((p) => p[2]);
  assert.ok(Math.min(...zs) >= 35 + 1 - 0.05,
    `the pass runs to Z${Math.min(...zs).toFixed(2)}, a pitch-2 groove reaches 1mm past it`);
  const { sim } = runJob(bar, withLinks([
    turnOp('turnFace', 'CNMG 120408 rougher', 1, shaftPart, stock),
    turnOp('turnRough', 'CNMG 120408 rougher', 1, shaftPart, stock),
    turnOp('turnFinish', 'DCMT 070204 finishing', 2, shaftPart, stock),
    thread,
  ]));
  assert.eq(sim.threadCut.count, 0,
    `${sim.threadCut.count} passes took more than a thread, up to ${sim.threadCut.depth.toFixed(2)}mm`);
});

test('a blade is plunged no deeper than it stands out of its holder, and not into air', () => {
  // Parting a ⌀57 bar with a blade that reaches 25mm — and a 2mm grooving tool
  // that reaches 6 — plunged the holder into the bar, with nothing said; a
  // part-off at a Z past the end of the bar was reported as done.
  const part = makeRevolved([[0, 0], [28, 0], [28, 40], [0, 40]]);
  const stock = computeStock([part], { kind: 'cylinder', cylinder: deriveCylinder([part]) }, 'turn');
  const lowest = (cl) => Math.min(...cutPoints(cl).map((p) => p[0]));
  const said = (cl) => cl.notes.filter((n) => n.level === 'warn').map((n) => n.text).join(' | ');
  const bar = stock.cylinder.diameter / 2;

  const off = turnOp('turnPart', '3mm parting blade', 5, part, stock, { bottomZ: 20 });
  assert.ok(lowest(off.cl) >= bar - 25 - 1e-6, `the blade went to X${lowest(off.cl).toFixed(2)}, 25mm is all it reaches`);
  assert.ok(/reaches 25mm/.test(said(off.cl)), `and it says so: ${said(off.cl)}`);

  const groove = turnOp('turnGroove', '2mm grooving tool', 5, part, stock,
    { topZ: 30, bottomZ: 26, grooveRadius: 14 });
  assert.ok(lowest(groove.cl) >= 28 - 6 - 1e-6, `the groove went to X${lowest(groove.cl).toFixed(2)}, 6mm is all it reaches`);
  assert.ok(/reaches/.test(said(groove.cl)), `and it says so: ${said(groove.cl)}`);

  const air = turnOp('turnPart', '3mm parting blade', 5, part, stock, { bottomZ: 100 });
  assert.eq(air.cl.count, 0, 'a part-off past the end of the bar cuts nothing');
  assert.ok(/outside the bar/.test(said(air.cl)), `and says why: ${said(air.cl)}`);
});

/** Thread a revolved part, and what it said. */
function threadOn(outline, params, { toolName = '16ER AG60 threading', diameter = 32 } = {}) {
  const zMax = Math.max(...outline.map(([, z]) => z));
  const cl = generateToolpath({
    type: 'turnThread', name: 't', tool: tool(toolName), mesh: makeRevolved(outline),
    stock: {
      kind: 'cylinder', min: [-diameter / 2, -diameter / 2, 0], max: [diameter / 2, diameter / 2, zMax],
      cylinder: { diameter, height: zMax, center: [0, 0] },
    },
    params: {
      clearanceX: diameter / 2 + 5, clearanceHeight: zMax + 10, entryGap: 1, tolerance: 0.05,
      threadPitch: 1.5, threadFirstDepth: 0.25, threadSpringPasses: 0, ...params,
    },
  });
  const warned = cl.notes.filter((n) => n.level === 'warn').map((n) => n.text).join(' ');
  return { cl, warned };
}

test('a run-out stopped past a relief groove names the shoulder, not the groove', () => {
  // A ⌀20 thread down to a 2mm relief groove at ⌀17.2, with a ⌀30 shoulder
  // beyond it. The pass wants its centre in the groove and its flank reaches
  // the shoulder, so the shoulder is what stops it. The warning quoted the part
  // at the point the centre *wanted* — "the part stands ⌀17.20 there, proud of
  // the thread's own ⌀20.00", which is neither true nor any help.
  const { warned } = threadOn(
    [[0, 0], [15, 0], [15, 38], [8.6, 38], [8.6, 40], [10, 40], [10, 60], [0, 60]],
    { topZ: 60, bottomZ: 40 },
  );
  assert.ok(/run-out/.test(warned), `the shoulder is in the flank's way: ${warned}`);
  assert.ok(/⌀30\.00/.test(warned), `and it is the ⌀30 shoulder: ${warned}`);
  assert.ok(!/⌀17\.20/.test(warned), `not the groove the centre wanted: ${warned}`);
  const z = Number(/at Z([\d.]+)/.exec(warned)?.[1]);
  assert.ok(Math.abs(z - 38) < 0.4, `at the shoulder's face, Z38: said Z${z}`);
});

test('a thread at the free end of a long part has its run-in', () => {
  // The profile answers its last sample for half a sample past the end of the
  // part, and a 200mm part's half sample is longer than the 0.1mm the run-in
  // walk steps by — so the air past the free end read as metal, the run-in was
  // refused, and the tool rapided to full depth at the end face on every pass.
  const outline = [[0, 0], [15, 0], [15, 170], [10, 170], [10, 200], [0, 200]];
  const { cl, warned } = threadOn(outline, { topZ: 200, bottomZ: 180 });
  assert.ok(!/run-in/.test(warned), `the end of the bar is air: ${warned}`);
  let from = -Infinity;
  eachMove(cl, (op, x, y, z) => { if (op === OP.RAPID && x < 10) from = Math.max(from, z); });
  assert.ok(from > 200 + 1.5, `the tool goes to depth past the end, not at Z${from.toFixed(2)}`);
});

test('a left-hand thread started from a relief groove has its run-in', () => {
  // Threading out from a groove is how a thread is cut up to a shoulder. The
  // profile smears the thread's own crest a sample or two into the groove, and
  // the run-in read that as metal: "no run-in space", and a plunge to full
  // depth at the very end of the thread with the insert's flank over the crest.
  const { cl, warned } = threadOn(
    [[0, 0], [15, 0], [15, 35], [8.6, 35], [8.6, 40], [10, 40], [10, 60], [0, 60]],
    { topZ: 60, bottomZ: 40, threadHand: 'left' },
  );
  assert.ok(!/run-in/.test(warned), `the 5mm groove is room enough: ${warned}`);
  let from = Infinity;
  eachMove(cl, (op, x, y, z) => { if (x < 9.5) from = Math.min(from, z); });
  assert.ok(from < 40 - 2.5 && from > 35 + 0.7,
    `each pass starts in the groove, clear of both walls: Z${from.toFixed(2)}`);
});

test('an internal thread says what the hole is doing, not the outside of the bar', () => {
  // A ⌀20 bore stepping down to a ⌀12 pilot at Z30, in a ⌀40 bar. The warning
  // read the outer profile — "the part stands ⌀40.00 there, proud of the
  // thread's own ⌀20.00" — for a tool that is inside the hole.
  const bored = [[6, 0], [20, 0], [20, 50], [10, 50], [10, 30], [6, 30], [6, 0]];
  const { warned } = threadOn(bored, {
    topZ: 50, bottomZ: 31, threadInternal: true, threadStartRadius: 10,
  }, { toolName: '16IR AG60 internal thread', diameter: 40 });
  assert.ok(/run-out/.test(warned), `the pilot stops the run-out: ${warned}`);
  assert.ok(/hole is ⌀12\.00/.test(warned), `and it is the ⌀12 pilot: ${warned}`);
  assert.ok(!/⌀40/.test(warned), `not the outside of the bar: ${warned}`);
});

test('an internal thread with no start radius is cut in the hole, not at the outside of the part', () => {
  // The diameter an internal thread is cut on was read off the outer profile
  // when none was typed: a ⌀20 bore in a ⌀40 bar was threaded at ⌀40, the
  // insert driven 11mm into the wall by its first pass. Every other test of
  // internal threads typed the start radius in, which is why nothing saw it.
  const bored = [[6, 0], [20, 0], [20, 50], [10, 50], [10, 30], [6, 30], [6, 0]];
  const { cl } = threadOn(bored, { topZ: 50, bottomZ: 34, threadInternal: true },
    { toolName: '16IR AG60 internal thread', diameter: 40 });
  const widest = Math.max(...cutPoints(cl).map((p) => p[0]));
  assert.ok(widest > 10 && widest < 11.2, `the thread is cut out to X${widest.toFixed(2)} of a hole of X10`);

  // and a part with no hole in that range has nothing to thread
  const solid = threadOn([[0, 0], [20, 0], [20, 50], [0, 50]], { topZ: 50, bottomZ: 34, threadInternal: true },
    { toolName: '16IR AG60 internal thread', diameter: 40 });
  assert.eq(solid.cl.count, 0, 'a solid bar is not threaded');
  assert.ok(/no bore found/.test(solid.warned), `and it says why: ${solid.warned}`);
});

test('a thread on a plain bar runs out past its own end', () => {
  // The reported case: a thread part-way along a cylinder that carries on. The
  // work "comes up to meet the tool" at exactly the diameter the thread is cut
  // into, which is not a shoulder and never was — refusing the run-out there
  // stopped every pass dead on the last full thread.
  const bar = makeTube(0, 0, 18.085, 0, 40);
  const cl = generateToolpath({
    type: 'turnThread', name: 't', tool: tool('16ER AG60 threading'), mesh: bar,
    stock: {
      kind: 'cylinder', min: [-19, -19, 0], max: [19, 19, 40],
      cylinder: { diameter: 38, height: 40, center: [0, 0] },
    },
    params: {
      topZ: 40, bottomZ: 30.6, clearanceX: 25, clearanceHeight: 50, entryGap: 1,
      tolerance: 0.05, threadPitch: 3, threadFirstDepth: 0.25, threadSpringPasses: 1,
    },
  });
  const said = cl.notes.filter((n) => n.level === 'warn').map((n) => n.text).join(' ');
  assert.ok(!/run-out/.test(said), `the bar carries on, but said: ${said}`);

  // and the passes really do reach past the end of the thread
  const zs = cutPoints(cl).map((p) => p[2]);
  assert.ok(Math.min(...zs) < 30.6 - 1, `run-out reached Z${Math.min(...zs).toFixed(2)}`);
});

test('a threading pass is timed at pitch × rpm, not at the insert feed', () => {
  // A threading insert carries a slow feedrate and a threading pass does not use
  // it: the carriage is locked to the encoder and advances one pitch per rev.
  // Timing 3mm of pitch at 400rpm as if it were 60mm/min is where "a simple
  // short thread says 52 minutes" came from.
  const bar = makeTube(0, 0, 18.085, 0, 40);
  const insert = { ...tool('16ER AG60 threading'), spindleRpm: 400, feedCut: 60, feedPlunge: 40 };
  const cl = generateToolpath({
    type: 'turnThread', name: 't', tool: insert, mesh: bar,
    stock: {
      kind: 'cylinder', min: [-19, -19, 0], max: [19, 19, 40],
      cylinder: { diameter: 38, height: 40, center: [0, 0] },
    },
    params: {
      topZ: 40, bottomZ: 30.6, clearanceX: 25, clearanceHeight: 50, entryGap: 1,
      tolerance: 0.05, threadPitch: 3, threadFirstDepth: 0.25, threadSpringPasses: 1,
      spindleRpm: 400, feedCut: 60, feedPlunge: 40,
    },
  });
  const stats = toolpathStats(cl, 3000);
  // the synchronised passes are the bulk of the cutting, at 3 × 400 = 1200mm/min
  const atInsertFeed = (stats.cutLength / 60) * 60;
  assert.ok(stats.seconds < atInsertFeed / 5,
    `${stats.seconds.toFixed(0)}s for ${stats.cutLength.toFixed(0)}mm — that is the insert's feed, `
    + 'not the spindle\'s');
  assert.ok(stats.seconds > (stats.cutLength / 1200) * 60 * 0.5, 'and not free either');
});

test('a threading schedule cannot be expanded without bound', () => {
  // The pass count is derived from a *squared* ratio, so a careful first-bite
  // cap on a coarse form multiplies into a number no control would accept: a
  // 5mm form at a 0.01mm first bite asked for 250,000 passes, which is a hang
  // rather than a cycle.
  const many = threadInfeed({ depth: 5, passes: 6, firstDepth: 0.01 });
  assert.ok(many.length <= 200, `${many.length} passes`);
  assert.ok(many.every(Number.isFinite), 'and every depth is a number');
  assert.close(many[many.length - 1], 5, 1e-9, 'and it still reaches full depth');

  // the ordinary schedules are nowhere near the cap
  assert.eq(threadInfeed({ depth: threadFormDepth(1.5), passes: 6, firstDepth: 0.25 }).length, 14);
});

// --- the whole job, run through the turning simulation ----------------------
//
// A rapid that takes metal is the one finding that stops a program being run,
// and on a lathe it was both missed and invented: facing nicked the corner of
// every bar it started on, and a thread that ran out into the bar reported
// fourteen crashes that were the insert leaving its own groove.

/** Simulate operations in order on a bar; `rapidCut` and the finished surface. */
function runJob(bar, ops, samples = 3000) {
  const sim = simulateTurning({ bar, ops, samples });
  const playback = new SimulationPlayback(sim);
  playback.seek(sim.stepCount);
  const grid = playback.current;
  const at = (z) => Math.round((z - sim.zMin) / sim.dz);
  return {
    sim,
    od: (z) => grid[at(z)],
    bore: (z) => grid[sim.count + at(z)],
  };
}

/** One turning operation on a part, from the operation's own defaults. */
function turnOp(type, toolName, number, mesh, stock, overrides = {}) {
  const t = tool(toolName, number);
  const op = createOperation(type);
  let zMin = Infinity;
  let zMax = -Infinity;
  for (let i = 2; i < mesh.positions.length; i += 3) {
    zMin = Math.min(zMin, mesh.positions[i]);
    zMax = Math.max(zMax, mesh.positions[i]);
  }
  Object.assign(op.params, defaultParamsFor(type, {
    stock, modelBounds: { min: [0, 0, zMin], max: [0, 0, zMax] }, tool: t,
  }), overrides);
  const cl = generateToolpath({
    type, name: type, params: op.params, tool: t, stock, mesh, fixtures: [],
  });
  return { cl, tool: t };
}

/** A tube of stock with a bore, as the setup would describe one. */
function tubeStock(diameter, innerDiameter, height) {
  const r = diameter / 2;
  return {
    kind: 'tube', min: [-r, -r, 0], max: [r, r, height],
    cylinder: { diameter, innerDiameter, height, center: [0, 0] },
  };
}

test('facing comes in with the whole nose clear of the bar', () => {
  // The rapid in stopped the nose *centre* half a millimetre off the bar, so an
  // 0.8mm nose was a quarter of a millimetre into the corner of the raw bar on
  // every pass — and a round insert's 5mm nose, at the clearance radius, stood
  // inside the bar before it had moved.
  const bar = barFromStock(SHAFT_STOCK, turningProfile(shaft.mesh));
  for (const name of ['CNMG 120408 rougher', 'SNMG 120408 facing', 'RCMT 1003 copying']) {
    const face = turnOp('turnFace', name, 1, shaft.mesh, SHAFT_STOCK);
    const rough = turnOp('turnRough', name, 1, shaft.mesh, SHAFT_STOCK);
    const { sim } = runJob(bar, [face, rough]);
    assert.eq(sim.rapidCut.count, 0,
      `${name}: ${sim.rapidCut.count} rapids through metal, ${sim.rapidCut.depth.toFixed(3)}mm deep`);
  }
});

test('facing a tube faces right up to the bore', () => {
  // Stopped a nose radius short of the hole, as if the hole were a stub to be
  // left, facing left a ring of the nose's own height at the mouth of the bore
  // — which the boring bar's first approach then went through at rapid.
  const tube = makeTube(0, 0, 20, 6, 50, 64);
  const stock = tubeStock(42, 12, 51);
  const bar = barFromStock(stock, turningProfile(tube));
  const face = turnOp('turnFace', 'CNMG 120408 rougher', 1, tube, stock, { topZ: 51, bottomZ: 50 });
  const { od, sim } = runJob(bar, [face]);
  // the end of the tube, just outside the bore: faced to Z50, not left standing
  let standing = 0;
  for (let i = 0; i < sim.count; i++) {
    const z = sim.zMin + i * sim.dz;
    if (z > 50 + 0.02 && z < 51 && od(z) > 6 + 0.02) standing = Math.max(standing, z - 50);
  }
  assert.ok(standing < 0.05, `a ring ${standing.toFixed(2)}mm tall is left at the bore`);
});

test('boring gives every step of a bore a pass of its own', () => {
  // The ladder stepped out from the pilot by the stepdown and never landed on
  // the middle diameter of a ⌀30/⌀20/⌀12 bore: 18.4 fitted it, 20.0 did not,
  // and the ⌀20 was left 0.8mm a side under a note saying 0.2.
  const part = makeRevolved([[6, 0], [22, 0], [22, 50], [15, 50], [15, 40], [10, 40],
    [10, 20], [6, 20], [6, 0]]);
  const bore = turnOp('turnBore', 'S08K CCMT 04 bar ⌀8', 1, part, tubeStock(45, 12, 51),
    { bottomZ: 20, finishPasses: 0 });
  const { bore: hole } = runJob({ radius: 22.5, innerRadius: 6, zMin: 0, zMax: 51 }, [bore]);
  for (const [z, want] of [[45, 15 - 0.2], [30, 10 - 0.2]]) {
    assert.ok(Math.abs(hole(z) - want) < 0.05,
      `at Z${z} the bore is ⌀${(2 * hole(z)).toFixed(2)}, wanted ⌀${(2 * want).toFixed(2)}`);
  }
});

test('boring says what it reached, and names the groove it cannot', () => {
  // A groove in the wall is the widest point of a grooved bore, so "from ⌀12 to
  // ⌀22.60" was said of a hole bored to ⌀19.60 — and nothing said the groove
  // was left for a grooving tool.
  const part = makeRevolved([[6, 0], [22, 0], [22, 50], [10, 50], [10, 28], [11.5, 28],
    [11.5, 25], [6, 25], [6, 0]]);
  const { cl } = turnOp('turnBore', 'S08K CCMT 04 bar ⌀8', 1, part, tubeStock(45, 12, 51),
    { bottomZ: 20 });
  const said = cl.notes.map((n) => n.text).join(' | ');
  assert.ok(/to ⌀20\.00/.test(said), `the passes reach ⌀20.00: ${said}`);
  assert.ok(!/to ⌀2[23]/.test(said), `and do not claim the groove: ${said}`);
  assert.ok(/⌀23\.00 at Z26\.50 is not bored/.test(said), `and name it: ${said}`);
});

test('a bore comes out at its drawn size: taper, corner radius, shoulder and all', () => {
  // Every pass was parallel to the axis and stopped the stock to leave short, and
  // no other operation goes inside a hole: 0.2mm stayed on each wall of every bore
  // the app cut, and a taper was left as a flight of steps.
  const corner = Array.from({ length: 9 }, (_, i) => {
    const a = ((i / 8) * Math.PI) / 2;
    return [8 - (1 - Math.cos(a)), 21 - Math.sin(a)];
  });
  const part = makeRevolved([[6, 0], [22, 0], [22, 50], [10, 50], [8, 40], [8, 21], ...corner,
    [6, 20], [6, 0]]);
  const stock = tubeStock(45, 12, 51);
  const cut = (finishPasses) => {
    const op = turnOp('turnBore', 'S08K CCMT 04 bar ⌀8', 1, part, stock, { bottomZ: 20, finishPasses });
    return { ...op, ...runJob({ radius: 22.5, innerRadius: 6, zMin: 0, zMax: 50 }, [op]) };
  };
  const { bore: hole, sim, cl } = cut(1);
  assert.eq(sim.rapidCut.count, 0, `${sim.rapidCut.count} rapids through metal`);
  for (const [z, want] of [[48, 9.6], [44, 8.8], [41, 8.2], [35, 8], [24, 8]]) {
    assert.ok(Math.abs(hole(z) - want) < 0.03,
      `at Z${z} the bore is ⌀${(2 * hole(z)).toFixed(3)}, drawn ⌀${(2 * want).toFixed(3)}`);
  }
  // the shoulder: at its face, and the hole behind it untouched
  assert.ok(hole(20.1) > 7 && hole(19.9) < 6.01, `the shoulder is at ${hole(20.1).toFixed(2)} / ${hole(19.9).toFixed(2)}`);
  assert.ok(/1 finishing pass along the bore/.test(cl.notes.map((n) => n.text).join(' ')), 'and says so');
  // …and asked for none, it leaves what it was told to leave
  const left = cut(0);
  assert.ok(Math.abs(left.bore(30) - 7.8) < 0.03, `with no finishing pass ⌀${(2 * left.bore(30)).toFixed(2)}`);
  // two are the same path twice
  assert.ok(cut(2).cl.count > cl.count, 'a second one is a spring pass');
});

test('a hole that goes through is bored through', () => {
  // The bar stopped with the front of its nose at the part's last face, so the
  // round of the nose left a ring there as thick as all that had been bored, which
  // the parting blade then left on the part.
  const part = makeRevolved([[8, 0], [22, 0], [22, 30], [8, 30], [8, 0]]);
  const stock = tubeStock(45, 12, 45);
  stock.min[2] = -14;
  stock.max[2] = 31;
  const op = turnOp('turnBore', 'S08K CCMT 04 bar ⌀8', 1, part, stock, { bottomZ: 0 });
  const { bore: hole } = runJob({ radius: 22.5, innerRadius: 6, zMin: -14, zMax: 30 }, [op]);
  assert.ok(Math.abs(hole(0.05) - 8) < 0.03, `at the far face the bore is ⌀${(2 * hole(0.05)).toFixed(2)}`);
  assert.ok(hole(-1.5) < 6.01, 'and the bar behind the part is left alone');

  // Behind a drill that stops at the face there is solid metal in the way of the
  // bar, so it stops too, and says how much deeper the drill has to go.
  const bar = { kind: 'cylinder', min: [-22.5, -22.5, -14], max: [22.5, 22.5, 30],
    cylinder: { diameter: 45, innerDiameter: 0, height: 44, center: [0, 0] } };
  const boreTool = tool('S08K CCMT 04 bar ⌀8', 2);
  const drilled = (bottomZ) => generateToolpath({
    type: 'turnBore', tool: boreTool, stock: bar, mesh: part, fixtures: [],
    params: { ...createOperation('turnBore').params, topZ: 30, bottomZ: 0, stepdown: 0.8, finishPasses: 1, stockToLeave: 0.2 },
    earlier: [{ type: 'turnDrill', tool: tool('10mm drill', 3), params: { topZ: 30, bottomZ } }],
  });
  const lowest = (cl) => {
    let z = Infinity;
    eachMove(cl, (_, __, ___, at) => { z = Math.min(z, at); });
    return z;
  };
  assert.ok(lowest(drilled(-6)) < 0, 'drilled past the end, it goes past the end');
  const short = drilled(-3.1);
  assert.ok(lowest(short) >= 0.39, `behind a drill that stops at the face it went to Z${lowest(short).toFixed(2)}`);
  assert.ok(short.notes.some((n) => n.level === 'warn' && /drill 0\.\d+mm deeper/.test(n.text)),
    short.notes.map((n) => n.text).join(' | '));
});

test('boring and grooving in a tube start inside the hole, and nothing rapids into it', () => {
  // The boring bar's first approach put its nose 0.26mm past the pilot's wall
  // at rapid, and internal grooving took its "bore" from the *outside* of the
  // part less a millimetre — ⌀42 in a ⌀44 tube — so it rapided to X19, nine
  // millimetres inside the wall, and plunged out through the outside.
  const part = makeRevolved([[6, 0], [22, 0], [22, 50], [10, 50], [10, 32], [12, 32],
    [12, 29], [10, 29], [10, 20], [6, 20], [6, 0]]);
  const stock = tubeStock(45, 12, 51);
  const face = turnOp('turnFace', 'CNMG 120408 rougher', 1, part, stock);
  const bore = turnOp('turnBore', 'S08K CCMT 04 bar ⌀8', 2, part, stock,
    { bottomZ: 20, stockToLeave: 0 });
  const groove = turnOp('turnGroove', '3mm internal grooving', 3, part, stock, {
    topZ: 32, bottomZ: 29, grooveRadius: 12, grooveInternal: true, stockToLeave: 0,
  });
  const said = groove.cl.notes.map((n) => n.text).join(' | ');
  assert.ok(/2\.00mm deep to ⌀24\.00/.test(said), `groove: ${said}`);
  // Anywhere along the tube, that is: the operation starts and finishes at home,
  // outside the bar and in front of its end, which is where no tool can hit it.
  let widest = 0;
  eachMove(groove.cl, (op, x, y, z) => { if (z - 1.5 < 51) widest = Math.max(widest, x); });
  assert.ok(widest <= 12 + 1e-6, `the blade goes out to X${widest}, past the ⌀24 floor`);
  const { sim, bore: hole, od } = runJob({ radius: 22.5, innerRadius: 6, zMin: 0, zMax: 51 },
    [face, bore, groove]);
  assert.eq(sim.rapidCut.count, 0, `${sim.rapidCut.count} rapids through metal`);
  assert.ok(Math.abs(hole(30.5) - 12) < 0.05, `the groove is ⌀${(2 * hole(30.5)).toFixed(2)}`);
  assert.ok(Math.abs(od(30.5) - 22.5) < 1e-6, 'and the outside of the tube is untouched');
});

test('a boring bar comes into a tube inside the hole that is there', () => {
  // Bored straight after sawing, with the end not faced, the first approach is
  // made beside the end of the tube. It rapided to half a millimetre short of
  // the first pass, which with a 0.4mm nose is the nose 0.26mm into the tube's
  // own bore at traverse speed; now it stops with the nose still in the hole
  // and feeds the rest.
  const part = makeRevolved([[6, 0], [22, 0], [22, 50], [10, 50], [10, 20], [6, 20], [6, 0]]);
  const bore = turnOp('turnBore', 'S08K CCMT 04 bar ⌀8', 1, part, tubeStock(45, 12, 51),
    { bottomZ: 20 });
  const { sim } = runJob({ radius: 22.5, innerRadius: 6, zMin: 0, zMax: 51 }, [bore]);
  assert.eq(sim.rapidCut.count, 0,
    `${sim.rapidCut.count} rapids through metal, ${sim.rapidCut.depth.toFixed(3)}mm deep`);
});

/** A job's operations with the G0 the post writes between each pair put back in. */
function withLinks(ops) {
  const out = [];
  let from = null;
  for (const op of ops) {
    if (!op.cl.count) continue;
    const d = op.cl.moves;
    const first = d[0] === OP.DRILL ? [0, d[4]] : [d[1], d[3]];
    if (from) {
      const b = new CLBuilder();
      b.rapid(from[0], 0, from[1]);
      b.rapid(first[0], 0, first[1]);
      out.push({ cl: b.finish({ exact: true }), tool: op.tool, link: true });
    }
    out.push(op);
    const o = (op.cl.count - 1) * 8;
    from = d[o] === OP.DRILL ? [0, d[o + 4]] : [d[o + 1], d[o + 3]];
  }
  return out;
}

test('every lathe operation starts and finishes clear of the bar, so the move between two cannot cross it', () => {
  // The post writes one straight G0 from where an operation stopped to where the
  // next one starts, with the turret indexed in between. Each operation used to
  // stop wherever its last cut left it and start with a rapid straight to its
  // first: a boring bar stopped in the mouth of its bore and the rougher after
  // it was dragged across the faced end, 12.7mm deep at rapid; a finishing pass
  // stopped at the chuck end and a centre drill after it went diagonally
  // through the whole bar; an internal thread stopped in its hole and the
  // rougher after it went out through the wall.
  const part = makeRevolved([[6, 0], [22, 0], [22, 50], [10, 50], [10, 28], [11.5, 28],
    [11.5, 25], [6, 25], [6, 0]]);
  const stock = computeStock([part], { kind: 'cylinder', cylinder: deriveCylinder([part]) }, 'turn');
  const bar = barFromStock(stock, turningProfile(part));
  const ops = [
    turnOp('turnFace', 'CNMG 120408 rougher', 1, part, stock),
    turnOp('turnDrill', '8mm drill', 2, part, stock),
    turnOp('turnBore', 'S08K CCMT 04 bar ⌀8', 3, part, stock),
    turnOp('turnGroove', '3mm internal grooving', 4, part, stock,
      { topZ: 28, bottomZ: 25, grooveRadius: 11.5, grooveInternal: true }),
    turnOp('turnThread', '16IR AG60 internal thread', 5, part, stock,
      { topZ: 50, bottomZ: 29, threadInternal: true, threadStartRadius: 10 }),
    turnOp('turnRough', 'CNMG 120408 rougher', 1, part, stock),
    turnOp('turnFinish', 'DCMT 070204 finishing', 6, part, stock),
    turnOp('turnGroove', '2mm grooving tool', 7, part, stock, { topZ: 20, bottomZ: 17, grooveRadius: 20 }),
    turnOp('turnThread', '16ER AG60 threading', 8, part, stock, { topZ: 50, bottomZ: 35 }),
    turnOp('turnPart', '3mm parting blade', 9, part, stock),
  ];
  for (const { cl, tool: t } of ops) {
    assert.ok(cl.count > 0, `${t.name} cut nothing: ${cl.notes.map((n) => n.text).join(' | ')}`);
    // whatever of the tool reaches past the point the CL names
    const reach = t.type === 'parting' || t.type === 'threading' ? bladeHalfWidth(t) : t.noseRadius ?? 0;
    const d = cl.moves;
    const o = (cl.count - 1) * 8;
    for (const [x, z] of [[d[1], d[3]], [d[o + 1], d[o + 3]]]) {
      assert.ok(x - reach >= bar.radius + 2 && z - reach >= bar.zMax + 2,
        `${t.name} starts or finishes at X${x.toFixed(2)} Z${z.toFixed(2)} — `
        + `not clear of a ⌀${(bar.radius * 2).toFixed(1)} bar ending at Z${bar.zMax}`);
    }
  }
  // …and the whole job, in that order and with every move between two of its
  // operations, runs without a rapid through metal
  const { sim } = runJob(bar, withLinks(ops));
  assert.eq(sim.rapidCut.count, 0,
    `${sim.rapidCut.count} rapids through metal, ${sim.rapidCut.depth.toFixed(2)}mm deep`);
  // …and its two threads are cut in the bore and the neck the operations before
  // them left for them
  assert.eq(sim.threadCut.count, 0,
    `${sim.threadCut.count} threading passes take more than a thread, `
    + `${sim.threadCut.depth.toFixed(2)}mm at the worst`);
  assert.eq(threadCutFinding(sim, ops), null, 'and there is nothing to report');
});

test('a thread cut before the metal it is cut in is taken away is reported', () => {
  // The path of a thread is a perfectly good thread whatever is under it, so
  // put ahead of the boring it is a synchronised feed through six millimetres
  // of steel, no rapid anywhere, and the file reads the same as the right one.
  // It is the simulation that knows what the insert meets.
  const part = makeRevolved([[6, 0], [22, 0], [22, 50], [10, 50], [10, 28], [11.5, 28],
    [11.5, 25], [6, 25], [6, 0]]);
  const stock = computeStock([part], { kind: 'cylinder', cylinder: deriveCylinder([part]) }, 'turn');
  const bar = barFromStock(stock, turningProfile(part));
  const make = (order) => order.map((kind, i) => {
    const number = i + 1;
    let op;
    if (kind === 'face') op = turnOp('turnFace', 'CNMG 120408 rougher', number, part, stock);
    else if (kind === 'drill') op = turnOp('turnDrill', '8mm drill', number, part, stock);
    else if (kind === 'bore') op = turnOp('turnBore', 'S08K CCMT 04 bar ⌀8', number, part, stock);
    else {
      op = turnOp('turnThread', '16IR AG60 internal thread', number, part, stock,
        { topZ: 50, bottomZ: 29, threadInternal: true, threadStartRadius: 10 });
    }
    return { ...op, name: kind === 'thread' ? 'Internal thread' : kind };
  });
  const wrong = withLinks(make(['face', 'drill', 'thread']));
  const { sim } = runJob(bar, wrong);
  assert.eq(sim.rapidCut.count, 0, 'no rapid is involved, which is the point');
  assert.ok(sim.threadCut.count > 0, 'a pass takes more than a thread');
  assert.ok(sim.threadCut.depth > 3, `and a great deal more: ${sim.threadCut.depth.toFixed(2)}mm`);
  const found = threadCutFinding(sim, wrong);
  assert.ok(found, 'reported');
  assert.eq(found.level, 'warn', 'as a warning');
  assert.ok(/threading pass in Internal thread/.test(found.text), `in the operation: ${found?.text}`);
  assert.ok(/1\.5mm pitch/.test(found.text), `at its pitch: ${found?.text}`);
  assert.ok(/order of the operations/.test(found.text), `and says what to look at: ${found?.text}`);

  const right = withLinks(make(['face', 'drill', 'bore', 'thread']));
  const clean = runJob(bar, right).sim;
  assert.eq(clean.threadCut.count, 0, 'bored first, every pass is a thread');
  assert.eq(threadCutFinding(clean, right), null, 'and there is nothing to say');
});

test('and an outside thread on a shaft that was never turned down to it', () => {
  const shaftPart = makeShaft({ bigDiameter: 40, smallDiameter: 24, length: 60, stepAt: 25 }).mesh;
  const stock = computeStock([shaftPart], { kind: 'cylinder', cylinder: deriveCylinder([shaftPart]) }, 'turn');
  const bar = barFromStock(stock, turningProfile(shaftPart));
  const build = (withTurning) => {
    const ops = [turnOp('turnFace', 'CNMG 120408 rougher', 1, shaftPart, stock)];
    if (withTurning) {
      ops.push(turnOp('turnRough', 'CNMG 120408 rougher', 1, shaftPart, stock));
      ops.push(turnOp('turnFinish', 'DCMT 070204 finishing', 2, shaftPart, stock));
    }
    ops.push(turnOp('turnThread', '16ER AG60 threading', 3, shaftPart, stock, { topZ: 60, bottomZ: 36 }));
    return ops;
  };
  const wrong = runJob(bar, withLinks(build(false))).sim;
  assert.ok(wrong.threadCut.count > 0, 'a ⌀24 thread cut into a ⌀40 bar');
  assert.ok(wrong.threadCut.depth > 6, `is ${wrong.threadCut.depth.toFixed(2)}mm deep in a pass`);
  const right = runJob(bar, withLinks(build(true))).sim;
  assert.eq(right.threadCut.count, 0,
    `turned down first, no pass takes more than a thread (${right.threadCut.depth.toFixed(2)}mm)`);
});

test('an internal groove at a bored shoulder is fed onto it, not rapided', () => {
  // A boring bar stops each pass against the groove's far wall with its nose,
  // leaving a ridge as tall as the nose between passes. The blade used to step
  // its face onto that wall at rapid — 0.44mm into the ridges.
  const part = makeRevolved([[6, 0], [22, 0], [22, 50], [10, 50], [10, 28], [11.5, 28],
    [11.5, 25], [6, 25], [6, 0]]);
  const stock = computeStock([part], { kind: 'cylinder', cylinder: deriveCylinder([part]) }, 'turn');
  const bar = barFromStock(stock, turningProfile(part));
  const groove = turnOp('turnGroove', '3mm internal grooving', 4, part, stock,
    { topZ: 28, bottomZ: 25, grooveRadius: 11.5, grooveInternal: true });
  // No rapid brings the blade into the groove's span from outside it: once it
  // is in there it may back out of a plunge along the path it just cut, and
  // that is all. `inSpan` is the blade overlapping Z25–28 beyond the ⌀16 the
  // bar travels down the bore at.
  const inSpan = (x, z) => x > 8 + 1e-6 && z - 1.5 < 28 - 1e-6 && z + 1.5 > 25 + 1e-6;
  let was = null;
  eachMove(groove.cl, (op, x, y, z) => {
    if (op === OP.RAPID && was && !inSpan(...was)) {
      assert.ok(!inSpan(x, z), `a rapid to X${x.toFixed(2)} Z${z.toFixed(2)} puts the blade in the groove`);
    }
    was = [x, z];
  });
  const { sim, bore } = runJob(bar, [
    turnOp('turnFace', 'CNMG 120408 rougher', 1, part, stock),
    turnOp('turnDrill', '8mm drill', 2, part, stock),
    turnOp('turnBore', 'S08K CCMT 04 bar ⌀8', 3, part, stock),
    groove,
  ]);
  assert.eq(sim.rapidCut.count, 0, `${sim.rapidCut.count} rapids through metal`);
  // and it was simulated in the bore, where it cut the groove
  assert.ok(Math.abs(bore(26.5) - 11.5) < 0.05, `the groove is ⌀${(2 * bore(26.5)).toFixed(2)}`);
});

test('boring starts from the hole the drill ahead of it made, not the one it guesses', () => {
  // With nothing to go on, boring takes the part's narrowest section as the
  // hole that is already there — ⌀12 on this part. The default drill is the
  // biggest in the rack that does not oversize the bore, which is rarely the
  // bore's own size, and from a ⌀10 hole the first pass took the whole
  // difference in one bite as well as its own 0.8mm.
  const part = makeRevolved([[6, 0], [22, 0], [22, 50], [10, 50], [10, 28], [11.5, 28],
    [11.5, 25], [6, 25], [6, 0]]);
  const stock = computeStock([part], { kind: 'cylinder', cylinder: deriveCylinder([part]) }, 'turn');
  const bar = barFromStock(stock, turningProfile(part));
  const face = turnOp('turnFace', 'CNMG 120408 rougher', 1, part, stock);
  const drillTool = tool('10mm drill', 2);
  const drillParams = { topZ: 50, bottomZ: -5 };
  const drill = turnOp('turnDrill', '10mm drill', 2, part, stock, drillParams);
  const earlier = [{ type: 'turnDrill', tool: drillTool, params: { ...drill.cl && drillParams } }];
  const boreTool = tool('S08K CCMT 04 bar ⌀8', 3);
  const bore = (given) => {
    const op = createOperation('turnBore');
    Object.assign(op.params, defaultParamsFor('turnBore', {
      stock, modelBounds: { min: [0, 0, 0], max: [0, 0, 50] }, tool: boreTool,
    // the levels alone: a finishing pass faces the shoulders, a few tenths along the
    // bar and as far across as the shoulder is wide
    }), { bottomZ: 0, finishPasses: 0 });
    return { cl: generateToolpath({
      type: 'turnBore', params: op.params, tool: boreTool, stock, mesh: part, fixtures: [], earlier: given,
    }), tool: boreTool };
  };
  const heaviest = (ops) => {
    let deepest = 0;
    const sim = simulateTurning({ bar, ops, samples: 3000 });
    // the bore's own passes, each walked along the bar: how far the hole grows
    const from = sim.opEnds[ops.length - 2];
    for (let s = from; s < sim.stepCount; s++) deepest = Math.max(deepest, sim.stepDepth[s] ?? 0);
    return { deepest, sim };
  };
  const told = heaviest([face, drill, bore(earlier)]);
  assert.eq(told.sim.rapidCut.count, 0, `${told.sim.rapidCut.count} rapids through metal`);
  assert.ok(told.deepest <= 0.8 + 0.05, `told of the ⌀10 hole, the deepest pass is ${told.deepest.toFixed(2)}mm`);
  const guessed = heaviest([face, drill, bore(undefined)]);
  assert.ok(guessed.deepest > 1.2, `guessing ⌀12 it was ${guessed.deepest.toFixed(2)}mm — the harness has lost its point`);

  // A bar that does not fit the hole that is really there is refused, not
  // driven into it: this one needs ⌀10, and a ⌀8 drill ahead of it is not that.
  const narrow = bore([{ type: 'turnDrill', tool: tool('8mm drill', 4), params: drillParams }]);
  assert.eq(narrow.cl.count, 0, 'it bores through a hole it does not fit');
  assert.ok(narrow.cl.notes.some((n) => /needs a ⌀10 hole/.test(n.text)), 'and says why');

  // …and it stops where the drilled hole stops being full size
  const short = bore([{ type: 'turnDrill', tool: drillTool, params: { topZ: 50, bottomZ: 30 } }]);
  let lowest = Infinity;
  eachMove(short.cl, (op, x, y, z) => { if (op === OP.LINE) lowest = Math.min(lowest, z); });
  assert.ok(lowest >= 30 + tipLengthOf(drillTool) - 1e-6,
    `it bores to Z${lowest.toFixed(2)}, below the full diameter of a hole drilled to Z30`);
  assert.ok(short.cl.notes.some((n) => /cannot cut into solid/.test(n.text)), 'and says so');
});

test('a centre drill starts feeding in front of an unfaced bar, not inside it', () => {
  // Its R plane was measured from the part's end: with the default millimetre
  // left on the bar to face, that is exactly the end of the bar, and with any
  // more it is inside it — and a drill rapids to R.
  const part = makeRevolved([[3, 0], [15, 0], [15, 60], [3, 60], [3, 0]]);
  for (const extra of [1, 4]) {
    const stock = computeStock([part], {
      kind: 'cylinder', cylinder: { ...deriveCylinder([part]), offset: [0, 0, extra] },
    }, 'turn');
    const bar = barFromStock(stock, turningProfile(part));
    const drill = turnOp('turnDrill', '6mm drill', 1, part, stock);
    let r = null;
    eachMove(drill.cl, (op, x, y, z, i, j, k, feed, n) => { if (op === OP.DRILL) r = n; });
    assert.ok(r != null, 'it drills');
    const retract = drill.cl.moves[r * 8 + 4];
    assert.ok(retract >= bar.zMax + 1 - 1e-6,
      `R is Z${retract.toFixed(2)} on a bar ending at Z${bar.zMax.toFixed(2)}`);
    const { sim } = runJob(bar, [drill]);
    assert.eq(sim.rapidCut.count, 0, `${sim.rapidCut.count} rapids through metal with ${extra}mm to face`);
  }
});

/** A finishing pass on the shaft, told what was done ahead of it - or nothing (`undefined`). */
function finishAfter(earlier, toolName, stock = SHAFT_STOCK) {
  const t = tool(toolName, 1);
  const op = createOperation('turnFinish');
  Object.assign(op.params, defaultParamsFor('turnFinish', {
    stock, modelBounds: { min: [0, 0, shaft.zMin], max: [0, 0, shaft.zMax] }, tool: t,
  }));
  const cl = generateToolpath({
    type: 'turnFinish', name: 'turnFinish', params: op.params, tool: t, stock,
    mesh: shaft.mesh, fixtures: [], earlier,
  });
  return { cl, tool: t, params: op.params };
}

const sameMoves = (a, b) => a.count === b.count
  && a.moves.every((v, i) => v === b.moves[i]);

test('a finishing pass does not rapid into an end of the bar nothing has faced', () => {
  // The pass starts on the Z of the profile, with the nose centre there, and a
  // bar that stands past it is in the way of the whole nose. The rapid in to a
  // millimetre off the profile went through it: a round insert's 5mm nose was
  // 6.2mm into the bar left proud, at traverse. The end has to come off, and
  // nothing in the pass can do that - but it can come in from clear air, at
  // the feed, and say what is missing.
  const bar = barFromStock(SHAFT_STOCK, turningProfile(shaft.mesh));
  for (const name of ['DCMT 070204 finishing', 'RCMT 1003 copying']) {
    const told = finishAfter([], name);
    assert.ok(told.cl.notes.some((n) => n.level === 'warn' && /still stands .*mm past where this pass starts/.test(n.text)),
      `${name}: says the end is not faced: ${JSON.stringify(told.cl.notes)}`);
    assert.ok(/Face the bar back to Z60/.test(told.cl.notes.map((n) => n.text).join(' ')),
      'and to where');
    const { sim } = runJob(bar, [told]);
    assert.eq(sim.rapidCut.count, 0,
      `${name}: ${sim.rapidCut.count} rapids through metal, ${sim.rapidCut.depth.toFixed(2)}mm deep`);
    // the way in is a feed all the way from outside the bar
    let firstCut = null;
    eachMove(told.cl, (op, x, y, z, i, j, k, feed, n) => {
      if (firstCut == null && op === OP.LINE && feed !== FEED.RAPID) firstCut = { n, x };
    });
    const at = firstCut.n * 8;
    assert.ok(told.cl.moves[(firstCut.n - 1) * 8 + 1] > bar.radius + 1,
      `${name}: it starts feeding from outside the bar, at R${told.cl.moves[(firstCut.n - 1) * 8 + 1].toFixed(1)}`);
    assert.ok(told.cl.moves[at] === OP.LINE, 'from there it is a cut');
  }
});

test('with the end faced ahead of it a finishing pass comes in at rapid, as before', () => {
  // Face, rough, finish is the ordinary job, and the finish in it must not
  // acquire a slow approach or a warning it has no reason for.
  const bar = barFromStock(SHAFT_STOCK, turningProfile(shaft.mesh));
  const face = { type: 'turnFace', tool: tool('CNMG 120408 rougher', 2), params: { topZ: bar.zMax, bottomZ: shaft.zMax } };
  for (const name of ['DCMT 070204 finishing', 'RCMT 1003 copying']) {
    const faced = finishAfter([face], name);
    assert.ok(!faced.cl.notes.some((n) => /still stands/.test(n.text)), `${name}: nothing to say`);
    // the same program as one that was not told anything - the rapid approach
    assert.ok(sameMoves(faced.cl, finishAfter(undefined, name).cl), `${name}: unchanged`);
    // a face that stops short of the radius the pass starts at leaves the end standing
    const stub = finishAfter([{ ...face, params: { ...face.params, faceToRadius: 12 } }], name);
    assert.ok(stub.cl.notes.some((n) => /still stands/.test(n.text)), `${name}: a stub in the way`);
    // and one that stops short of the profile's end in Z is not the end
    const short = finishAfter([{ ...face, params: { ...face.params, bottomZ: shaft.zMax + 0.5 } }], name);
    assert.ok(short.cl.notes.some((n) => /still stands 0\.5mm/.test(n.text)), `${name}: 0.5mm proud`);
  }
});

test('a finishing pass that is not told what came before is left as it was', () => {
  // A caller that does not say what was done ahead is not a caller with nothing
  // done ahead. The operation is asked in isolation in a good many places.
  const alone = finishAfter(undefined, 'RCMT 1003 copying');
  assert.ok(!alone.cl.notes.some((n) => /still stands/.test(n.text)), 'no claim either way');
});

test('an internal thread is simulated in the bore, not on the outside', () => {
  // The simulator knew a boring bar worked inside and a threading insert did
  // not — "16IR" and "16ER" are the same type — so an internal thread in a ⌀40
  // tube turned the tube's outside down to ⌀20, left the bore alone, and
  // reported 831 rapids through metal.
  const tube = makeTube(0, 0, 20, 10, 50, 64);
  const thread = turnOp('turnThread', '16IR AG60 internal thread', 1, tube, tubeStock(40, 20, 50), {
    topZ: 50, bottomZ: 30, threadInternal: true, threadStartRadius: 10, threadPitch: 1.5,
  });
  const { sim, od, bore: hole } = runJob({ radius: 20, innerRadius: 10, zMin: 0, zMax: 50 },
    [thread], 2000);
  assert.eq(sim.rapidCut.count, 0, `${sim.rapidCut.count} rapids through metal`);
  let outside = Infinity;
  let deepest = 0;
  for (let i = 0; i < sim.count; i++) {
    const z = sim.zMin + i * sim.dz;
    outside = Math.min(outside, od(z));
    if (z > 31 && z < 49) deepest = Math.max(deepest, hole(z));
  }
  assert.ok(outside > 20 - 1e-6, `the outside was cut to ⌀${(2 * outside).toFixed(2)}`);
  assert.ok(deepest > 10 + threadFormDepth(1.5, true) - 0.02,
    `the thread's root is at ⌀${(2 * deepest).toFixed(2)}`);
});

test('a thread that runs out into the bar is not a crash', () => {
  // The run-out ends at full depth in the diameter the thread is cut on, and
  // the insert leaves radially up its own groove. The simulation drew the
  // insert as a flat blade off the synchronised pass, so that retract "cut" the
  // flanks the pass had just left: fourteen rapids through metal on the
  // default thread of the test shaft, reported as a crash.
  const bar = barFromStock(SHAFT_STOCK, turningProfile(shaft.mesh));
  const ops = [
    turnOp('turnFace', 'CNMG 120408 rougher', 1, shaft.mesh, SHAFT_STOCK),
    turnOp('turnRough', 'CNMG 120408 rougher', 1, shaft.mesh, SHAFT_STOCK),
    turnOp('turnFinish', 'DCMT 070204 finishing', 2, shaft.mesh, SHAFT_STOCK),
  ];
  for (const pitch of [1.25, 1.5, 2]) {
    const thread = turnOp('turnThread', '16ER AG60 threading', 3, shaft.mesh, SHAFT_STOCK,
      { threadPitch: pitch });
    const { sim } = runJob(bar, [...ops, thread]);
    assert.eq(sim.rapidCut.count, 0,
      `pitch ${pitch}: ${sim.rapidCut.count} rapids, ${sim.rapidCut.depth.toFixed(3)}mm deep`);
  }
});

// --- the insert is not only its nose -----------------------------------------

/**
 * How far the body of the insert, in the pose the tool is drawn in, goes into
 * the part while the nose centre is driven along `cl` — the deepest of every
 * point of the insert's underside at every point along every move.
 */
function bodyGouge(cl, t, mesh) {
  const hull = insertReach(t);
  // on the grid the pass was planned on: a shoulder is a step, and which sample
  // it falls on decides how deep a body a sample away from it is "in" the part
  const profile = turningProfile(mesh, { samples: 600, maxStep: PROFILE_STEP });
  const lowest = (dz) => {
    for (let i = 0; i + 1 < hull.length; i++) {
      if (dz >= hull[i][0] && dz <= hull[i + 1][0]) {
        const span = hull[i + 1][0] - hull[i][0];
        return span < 1e-9 ? hull[i][1]
          : hull[i][1] + ((hull[i + 1][1] - hull[i][1]) * (dz - hull[i][0])) / span;
      }
    }
    return Infinity;
  };
  let worst = 0;
  let prev = null;
  eachMove(cl, (op, x, y, z) => {
    if (prev) {
      const n = Math.max(1, Math.ceil(Math.hypot(x - prev[0], z - prev[1]) / 0.25));
      for (let k = 0; k <= n; k++) {
        const r = prev[0] + ((x - prev[0]) * k) / n;
        const zc = prev[1] + ((z - prev[1]) * k) / n;
        for (let dz = hull[0][0]; dz <= hull[hull.length - 1][0]; dz += 0.1) {
          // the part is known to a sample, so a face is forgiven that much in Z
          const at = zc + dz;
          const depth = Math.min(radiusAtZ(profile, at - PROFILE_STEP),
            radiusAtZ(profile, at), radiusAtZ(profile, at + PROFILE_STEP)) - (r + lowest(dz));
          if (depth > worst) worst = depth;
        }
      }
    }
    prev = [x, z];
  });
  return worst;
}

function turnedPart(outline) {
  const mesh = makeRevolved(outline);
  const stock = computeStock([mesh], { kind: 'cylinder', cylinder: deriveCylinder([mesh]) });
  return { mesh, stock };
}

test('the insert reaches as far back along the bar as its corner leaves room for', () => {
  // The underside of the insert behind the nose is the edge a back-taper has to
  // clear. On a 95° holder it is what is left of the corner once the end edge is
  // laid at the lead: 5° for the 80° insert of a roughing tool, 30° for the 55°
  // of a profiling one, and 50° for the 35° of a copy tool. Every one of them
  // used to be drawn, engaged and planned at 5°.
  const slope = (name, lead = 95) => {
    const t = { ...tool(name), leadAngle: lead };
    const hull = insertReach(t);
    // the longest straight edge of the underside: the one that trails off the nose
    let best = [0, 0, 0];
    for (let i = 0; i + 1 < hull.length; i++) {
      const length = Math.hypot(hull[i + 1][0] - hull[i][0], hull[i + 1][1] - hull[i][1]);
      if (length > best[0]) best = [length, hull[i + 1][1] - hull[i][1], hull[i + 1][0] - hull[i][0]];
    }
    return Math.atan2(best[1], best[2]) * 180 / Math.PI;
  };
  assert.close(slope('CNMG 120408 rougher'), 5, 1.5, '80° insert at 95°');
  assert.close(slope('DCMT 070204 finishing'), 30, 2, '55° insert at 95°');
  assert.close(slope('VNMG 160404 profiling'), 50, 2, '35° insert at 95°');
  // and the nose is the lowest point there is: the hull is measured from its centre
  for (const name of ['CNMG 120408 rougher', 'DCMT 070204 finishing', 'RCMT 1003 copying']) {
    const t = tool(name);
    const lowest = Math.min(...insertReach(t).map(([, r]) => r));
    assert.close(lowest, -t.noseRadius, 0.02, `${name}: lowest metal a nose radius under the centre`);
  }
});

test('a finishing pass keeps the body of the insert out of a taper that falls away toward the chuck', () => {
  // ⌀16 at the chuck, ⌀32 at the free end, and between them a taper at 28° to
  // the bar. Walking toward the chuck the surface falls away behind the nose,
  // faster than the 5° edge of a roughing insert trails off it — so the nose
  // followed the profile and the edge went 5mm into the taper. A 55° insert,
  // which trails at 30°, can follow it.
  const { mesh, stock } = turnedPart([[0, 0], [8, 0], [8, 10], [16, 25], [16, 40], [0, 40]]);
  const bar = { stockToLeave: 0 };
  const rough = turnOp('turnFinish', 'CNMG 120408 rougher', 1, mesh, stock, bar);
  const profiling = turnOp('turnFinish', 'DCMT 070204 finishing', 1, mesh, stock, bar);
  const gouge = bodyGouge(rough.cl, rough.tool, mesh);
  assert.ok(gouge < 0.02, `the 80° insert went ${gouge.toFixed(2)}mm into the taper`);
  assert.ok(bodyGouge(profiling.cl, profiling.tool, mesh) < 0.02, 'and the 55° one stayed out of it too');
  // the one that cannot reach says so, and the one that can does not
  assert.ok(rough.cl.notes.some((n) => n.level === 'warn' && /cannot follow/.test(n.text)),
    `held-off finishing was not reported: ${rough.cl.notes.map((n) => n.text)}`);
  assert.ok(!profiling.cl.notes.some((n) => /cannot follow/.test(n.text)),
    'the profiling insert follows the taper, so it has nothing to report');
  // and the profiling insert does follow it, rather than keeping out of the way:
  // its nose centre is within a nose radius or so of the taper's own surface
  const profile = turningProfile(mesh, { samples: 2000 });
  const cuts = cutPoints(profiling.cl);
  let sampled = 0;
  for (let i = 0; i + 1 < cuts.length; i++) {
    const [x0, , z0] = cuts[i];
    const [x1, , z1] = cuts[i + 1];
    for (let k = 0; k <= 10; k++) {
      const z = z0 + ((z1 - z0) * k) / 10;
      const x = x0 + ((x1 - x0) * k) / 10;
      if (z < 12 || z > 23) continue;
      sampled++;
      const r = radiusAtZ(profile, z);
      assert.ok(x - r < profiling.tool.noseRadius * 2 + 0.5,
        `Z${z.toFixed(1)}: nose at ${x.toFixed(2)} over a ${r.toFixed(2)} taper`);
    }
  }
  assert.ok(sampled > 0, 'the profiling pass has moves on the taper');
});

test('a chamfer on the chuck end of a part is not cut by an edge that cannot trail off it', () => {
  // 45° at the end of the part nearest the chuck: the diameter falls away
  // toward the chuck at 45°, which no 5° trailing edge can follow. The nose
  // went down it with the edge 0.9mm into the diameter above.
  const { mesh, stock } = turnedPart([[0, 0], [14, 0], [15, 1], [15, 38], [14, 39], [14, 40], [0, 40]]);
  const rough = turnOp('turnFinish', 'CNMG 120408 rougher', 1, mesh, stock, { stockToLeave: 0 });
  const gouge = bodyGouge(rough.cl, rough.tool, mesh);
  assert.ok(gouge < 0.02, `the insert went ${gouge.toFixed(2)}mm into the diameter`);
});

test('roughing stops short of a shoulder by what the tool leans into it, not by its nose alone', () => {
  // A tool whose end edge leans forward — a 62° lead, a tool bought to turn
  // toward a shoulder at an angle — reaches into the shoulder by the height of
  // the cut times the lean, and the pass stopped a nose radius off it as if it
  // were square.
  const { mesh, stock } = turnedPart([[0, 0], [16, 0], [16, 20], [8, 20], [8, 40], [0, 40]]);
  for (const lead of [62, 75, 95]) {
    const t = { ...tool('CNMG 120408 rougher'), leadAngle: lead };
    const op = createOperation('turnRough');
    Object.assign(op.params, defaultParamsFor('turnRough', {
      stock, modelBounds: { min: [0, 0, 0], max: [0, 0, 40] }, tool: t,
    }), { stockToLeave: 0.3 });
    const cl = generateToolpath({
      type: 'turnRough', name: 'rough', params: op.params, tool: t, stock, mesh, fixtures: [],
    });
    assert.ok(cl.count > 0, `lead ${lead} roughs`);
    // the allowance is 0.3, and nothing may be cut into the part beyond it
    const gouge = bodyGouge(cl, t, mesh);
    assert.ok(gouge < 0.02, `lead ${lead}: the tool went ${gouge.toFixed(2)}mm into the shoulder`);
  }
});

test('a stretch of the part that every roughing level is stopped short of is said, not left to the finish', () => {
  // ⌀20 for the first 15mm behind a ⌀32 flange: each roughing pass comes in from
  // the free end and the flange stops it, so the spigot is untouched — and the
  // operation reported "N roughing passes from ⌀33 to ⌀20.6" and nothing else,
  // with 6mm of radius standing for the pass that follows.
  const { mesh, stock } = turnedPart([[0, 0], [10, 0], [10, 15], [16, 15], [16, 35], [12, 35], [12, 50], [0, 50]]);
  const rough = turnOp('turnRough', 'CNMG 120408 rougher', 1, mesh, stock, { stockToLeave: 0.3 });
  const text = rough.cl.notes.filter((n) => n.level === 'warn').map((n) => n.text).join(' | ');
  assert.ok(/⌀20\.00 from Z0 to Z1[45][.0-9]* is not roughed/.test(text), `the spigot was not named: ${text}`);
  // and the finishing insert, which cannot get behind the flange either, says
  // it stays out of the stretch its body would cut into, rather than driving the
  // nose down the spigot with the edge through the flange
  const finish = turnOp('turnFinish', 'DCMT 070204 finishing', 2, mesh, stock, { stockToLeave: 0 });
  assert.ok(finish.cl.notes.some((n) => /cannot follow/.test(n.text)),
    `finishing did not say it stayed out: ${finish.cl.notes.map((n) => n.text)}`);
  assert.ok(bodyGouge(finish.cl, finish.tool, mesh) < 0.02, 'and nothing of it is in the part');

  // an ordinary shaft, with the big diameter nearest the chuck, has nothing to say
  const plain = turnedPart([[0, 0], [16, 0], [16, 20], [10, 20], [10, 40], [0, 40]]);
  const quiet = turnOp('turnRough', 'CNMG 120408 rougher', 1, plain.mesh, plain.stock, { stockToLeave: 0.3 });
  assert.ok(!quiet.cl.notes.some((n) => /not roughed/.test(n.text)), 'a plain shoulder is not reported');
});

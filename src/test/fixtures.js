// Shared test geometry.

import { meshFromSoup } from '../geom/mesh.js';
import { unionLoops, diffLoops, normalizedLoops } from '../geom/clipper.js';

/**
 * Tube (cylinder with a coaxial through-hole) centered at (cx, cy), from z=0
 * to z=h. Slicing it yields an outer circle + an inner hole loop — used for
 * drill hole-recognition tests.
 */
export function makeTube(cx, cy, outerR, innerR, h, segments = 24) {
  const soup = [];
  const ring = (r, i) => {
    const a = (i / segments) * Math.PI * 2;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  const quad = (a, b, c, e) => soup.push(...a, ...b, ...c, ...a, ...c, ...e);
  for (let i = 0; i < segments; i++) {
    const [ox0, oy0] = ring(outerR, i), [ox1, oy1] = ring(outerR, i + 1);
    const [ix0, iy0] = ring(innerR, i), [ix1, iy1] = ring(innerR, i + 1);
    quad([ox0, oy0, 0], [ox1, oy1, 0], [ox1, oy1, h], [ox0, oy0, h]); // outer wall
    quad([ix0, iy0, 0], [ix0, iy0, h], [ix1, iy1, h], [ix1, iy1, 0]); // inner wall
    quad([ox0, oy0, h], [ox1, oy1, h], [ix1, iy1, h], [ix0, iy0, h]); // top annulus
    quad([ox0, oy0, 0], [ix0, iy0, 0], [ix1, iy1, 0], [ox1, oy1, 0]); // bottom annulus
  }
  return meshFromSoup(new Float32Array(soup));
}

/**
 * Axis-aligned box soup spanning min → max, as a flat vertex array.
 *
 * Every face wound so its normal points **out** of the box. That is not what
 * "cyclic order" gives you: three of the six faces are traversed the same way
 * round as the face opposite them, and the same way round seen from outside
 * means opposite normals. Bottom, back and left were all inward, so a box was
 * half inside-out — a signed volume that came out right, and edges that did not
 * pair up.
 *
 * It matters because winding is not decoration here. `geom/slice.js` orients
 * every segment by its triangle's normal to decide which loops are outers and
 * which are holes, and with mixed normals a slice of the pocket block came back
 * with both loops wound the same way — so non-zero fill swallowed the pocket
 * and the slice measured 1600mm² of solid where the part has 1200. Nothing
 * downstream noticed (the drill finds its holes whatever the winding, checked
 * by flipping every triangle), but the suite was testing the engine against
 * meshes no CAD system would ever hand it.
 */
function boxSoup([x0, y0, z0], [x1, y1, z1]) {
  // corners passed in cyclic order; quad (a,b,c,e) → triangles (a,b,c) + (a,c,e),
  // so q(a,e,c,b) is the same quad wound the other way
  const q = (a, b, c, e) => [...a, ...b, ...c, ...a, ...c, ...e];
  const v = (x, y, z) => [x, y, z];
  return [
    ...q(v(x0, y0, z0), v(x0, y1, z0), v(x1, y1, z0), v(x1, y0, z0)),   // bottom, −Z
    ...q(v(x0, y0, z1), v(x1, y0, z1), v(x1, y1, z1), v(x0, y1, z1)),   // top, +Z
    ...q(v(x0, y0, z0), v(x1, y0, z0), v(x1, y0, z1), v(x0, y0, z1)),   // front, −Y
    ...q(v(x0, y1, z0), v(x0, y1, z1), v(x1, y1, z1), v(x1, y1, z0)),   // back, +Y
    ...q(v(x0, y0, z0), v(x0, y0, z1), v(x0, y1, z1), v(x0, y1, z0)),   // left, −X
    ...q(v(x1, y0, z0), v(x1, y1, z0), v(x1, y1, z1), v(x1, y0, z1)),   // right, +X
  ];
}

/**
 * A round boss standing on a square plate — the outside of a thread, which is
 * the one round feature that is not a hole.
 *
 * The plate is what makes it a boss rather than a bar: below `plateHeight` the
 * slice is the plate's square outline, and only above it does the circle stand
 * on its own. A finder that looks for round loops of *material* has to see one
 * feature here and not two, and has to put its base at the plate.
 *
 * @returns { mesh, cx, cy, diameter, base, top }
 */
export function makeBoss({
  plate = 60, plateHeight = 10, diameter = 20, height = 12,
  center = [0, 0], segments = 64,
} = {}) {
  const [cx, cy] = center;
  const r = diameter / 2;
  const base = plateHeight;
  const top = plateHeight + height;
  const soup = [...boxSoup([cx - plate / 2, cy - plate / 2, 0],
    [cx + plate / 2, cy + plate / 2, base])];
  const ring = (i) => {
    const a = (i / segments) * Math.PI * 2;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  for (let i = 0; i < segments; i++) {
    const [x0, y0] = ring(i);
    const [x1, y1] = ring(i + 1);
    soup.push(x0, y0, base, x1, y1, base, x1, y1, top);
    soup.push(x0, y0, base, x1, y1, top, x0, y0, top);
    soup.push(cx, cy, top, x0, y0, top, x1, y1, top);
  }
  return {
    mesh: meshFromSoup(new Float32Array(soup)), cx, cy, diameter, base, top,
  };
}

/** Axis-aligned box mesh from (0,0,0) to (w,d,h). */
export function makeBox(w, d, h) {
  return meshFromSoup(new Float32Array(boxSoup([0, 0, 0], [w, d, h])));
}

/**
 * A wedge rising steadily along +X: z = (x / w) * h over a w × d footprint.
 * A single consistent slope, so "did the pass follow the slope or cut across
 * it?" has an unambiguous answer.
 */
export function makeRamp(w = 40, d = 40, h = 10) {
  const q = (a, b, c, e) => [...a, ...b, ...c, ...a, ...c, ...e];
  const v = (x, y, z) => [x, y, z];
  const soup = [
    ...q(v(0, 0, 0), v(w, 0, 0), v(w, d, 0), v(0, d, 0)),   // base
    ...q(v(0, 0, 0), v(w, 0, h), v(w, d, h), v(0, d, 0)),   // sloped top
    ...q(v(w, 0, 0), v(w, d, 0), v(w, d, h), v(w, 0, h)),   // tall end
    ...q(v(0, 0, 0), v(w, 0, 0), v(w, 0, h), v(0, 0, 0)),   // front skirt
    ...q(v(0, d, 0), v(w, d, 0), v(w, d, h), v(0, d, 0)),   // back skirt
  ];
  return meshFromSoup(new Float32Array(soup));
}

/**
 * A block with a rectangular pocket sunk into its top. The pocket is a genuine
 * enclosed void — surrounded on all sides — which is what pocketing has to find.
 *
 * @returns { mesh, pocket, top } with pocket as { min: [x,y], max: [x,y] }
 */
export function makePocketBlock({ size = 40, pocketSize = 20, height = 10, depth = 6 } = {}) {
  const inset = (size - pocketSize) / 2;
  const pocket = {
    min: [inset, inset],
    max: [inset + pocketSize, inset + pocketSize],
  };
  const floorZ = height - depth;
  const soup = pocketedBoxSoup([0, 0, 0], [size, size, height], pocket, floorZ);
  return { mesh: meshFromSoup(new Float32Array(soup)), pocket, top: height, floorZ };
}

/**
 * A pocket with an island left standing in it: a block with a rectangular
 * pocket and a boss, as tall as the block, rising from the pocket floor.
 *
 * The island is what makes it a different part from the plain pocket. The
 * pocket's shadow has a hole in it, and the boss sits inside that hole as an
 * outer of its own — so anything that reads "the enclosed void" off the shadow
 * has to know that the void is the hole *less* the boss.
 *
 * The boss stands on the floor as a box of its own, so its base lies in the
 * floor face: coincident, opposite-facing, and enclosing nothing.
 *
 * @returns { mesh, pocket, island, top, floorZ } — pocket and island as { min, max }
 */
export function makeIslandPocket({
  size = [70, 60], pocket = { min: [10, 10], max: [60, 50] },
  island = { min: [25, 22], max: [45, 38] }, height = 12, depth = 8,
} = {}) {
  const floorZ = height - depth;
  const soup = [
    ...pocketedBoxSoup([0, 0, 0], [size[0], size[1], height], pocket, floorZ),
    ...boxSoup([island.min[0], island.min[1], floorZ], [island.max[0], island.max[1], height]),
  ];
  return { mesh: meshFromSoup(new Float32Array(soup)), pocket, island, top: height, floorZ };
}

/**
 * A plate with a pocket in it, and a boss standing on the plate with a pocket
 * of its own: two pockets whose mouths are at different heights.
 *
 * The pair is the point. The boss's pocket is cut first, from the top; the
 * plate's is a pocket only below the plate's top face, and until then the
 * billet stands over it as high as it stands anywhere — nothing about the
 * boss's pocket having been cut says anything about the metal over this one.
 *
 * @returns { mesh, boss, plate } — each pocket as { min: [x,y], max: [x,y], floorZ }
 */
export function makeTwoPockets() {
  const plate = { min: [40, 10], max: [54, 30], floorZ: 4 };
  const boss = { min: [10, 12], max: [26, 28], floorZ: 14 };
  const soup = [
    ...pocketedBoxSoup([0, 0, 0], [60, 40, 10], plate, plate.floorZ),
    ...pocketedBoxSoup([4, 6, 10], [32, 34, 20], boss, boss.floorZ),
  ];
  return { mesh: meshFromSoup(new Float32Array(soup)), boss, plate };
}

/**
 * A box from `min` to `max` with a rectangular pocket sunk into its top down to
 * `floorZ`, as a flat vertex array.
 *
 * Every face wound so its normal points out of the *material* — which for the
 * pocket walls means into the pocket, because the metal is on the outside of
 * them. See boxSoup for why that is not decoration: a slice reads the winding
 * to tell an outer from a hole, and this block sliced above its floor came
 * back with both loops the same way round, so the pocket vanished into the
 * fill and the slice measured 1600mm² where the part has 1200.
 */
function pocketedBoxSoup([x0, y0, z0], [x1, y1, z1], { min: [px0, py0], max: [px1, py1] }, floorZ) {
  const q = (a, b, c, e) => [...a, ...b, ...c, ...a, ...c, ...e];
  const v = (x, y, z) => [x, y, z];
  return [
    ...q(v(x0, y0, z0), v(x0, y1, z0), v(x1, y1, z0), v(x1, y0, z0)),        // base, −Z
    ...q(v(x0, y0, z0), v(x1, y0, z0), v(x1, y0, z1), v(x0, y0, z1)),        // outer walls
    ...q(v(x0, y1, z0), v(x0, y1, z1), v(x1, y1, z1), v(x1, y1, z0)),
    ...q(v(x0, y0, z0), v(x0, y0, z1), v(x0, y1, z1), v(x0, y1, z0)),
    ...q(v(x1, y0, z0), v(x1, y1, z0), v(x1, y1, z1), v(x1, y0, z1)),
    // top face as four strips around the pocket mouth
    ...q(v(x0, y0, z1), v(x1, y0, z1), v(x1, py0, z1), v(x0, py0, z1)),
    ...q(v(x0, py1, z1), v(x1, py1, z1), v(x1, y1, z1), v(x0, y1, z1)),
    ...q(v(x0, py0, z1), v(px0, py0, z1), v(px0, py1, z1), v(x0, py1, z1)),
    ...q(v(px1, py0, z1), v(x1, py0, z1), v(x1, py1, z1), v(px1, py1, z1)),
    // pocket walls and floor
    ...q(v(px0, py0, floorZ), v(px0, py0, z1), v(px1, py0, z1), v(px1, py0, floorZ)),
    ...q(v(px0, py1, floorZ), v(px1, py1, floorZ), v(px1, py1, z1), v(px0, py1, z1)),
    ...q(v(px0, py0, floorZ), v(px0, py1, floorZ), v(px0, py1, z1), v(px0, py0, z1)),
    ...q(v(px1, py0, floorZ), v(px1, py0, z1), v(px1, py1, z1), v(px1, py1, floorZ)),
    ...q(v(px0, py0, floorZ), v(px1, py0, floorZ), v(px1, py1, floorZ), v(px0, py1, floorZ)),
  ];
}

/**
 * A block with a pocket and a round through-hole a stated distance from one of
 * its walls — two features close enough to be confused for each other and far
 * enough apart that no cutter working on one reaches the other.
 *
 * That gap is the whole fixture. A region is a place on the part, and what gets
 * restricted is where the *tool* may be, so every list is moved by a tool number
 * before it is used; pick the wrong number and features this far apart start
 * changing each other. See engine/op-reach.js.
 *
 * The top is tessellated as a grid with the pocket mouth left out and the hole's
 * annulus landing on the grid's own vertices, so it welds into a single flat
 * face rather than a field of T-junctions.
 *
 * @returns { mesh, pocket, hole, top, floorZ, gap }
 *   pocket as { min: [x, y], max: [x, y] }, hole as { x, y, r }
 */
export function makePocketAndHole({
  size = 60, pocketSize = 20, height = 10, depth = 6, holeR = 3, gap = 5, step = 2,
} = {}) {
  const inset = (size - pocketSize) / 2;
  const pocket = { min: [inset, inset], max: [inset + pocketSize, inset + pocketSize] };
  // a tile of whole grid squares round the hole, wide enough to hold the circle
  const tile = Math.ceil((holeR + step) / step) * step;
  const hole = { x: pocket.max[0] + gap + holeR, y: size / 2, r: holeR };
  const floorZ = height - depth;
  const q = (a, b, c, e) => [...a, ...b, ...c, ...a, ...c, ...e];
  const v = (x, y, z) => [x, y, z];
  const [px0, py0] = pocket.min;
  const [px1, py1] = pocket.max;
  const soup = [
    ...q(v(0, 0, 0), v(size, 0, 0), v(size, 0, height), v(0, 0, height)),
    ...q(v(size, 0, 0), v(size, size, 0), v(size, size, height), v(size, 0, height)),
    ...q(v(size, size, 0), v(0, size, 0), v(0, size, height), v(size, size, height)),
    ...q(v(0, size, 0), v(0, 0, 0), v(0, 0, height), v(0, size, height)),
    // pocket walls and floor
    ...q(v(px0, py0, floorZ), v(px1, py0, floorZ), v(px1, py0, height), v(px0, py0, height)),
    ...q(v(px1, py1, floorZ), v(px0, py1, floorZ), v(px0, py1, height), v(px1, py1, height)),
    ...q(v(px0, py1, floorZ), v(px0, py0, floorZ), v(px0, py0, height), v(px0, py1, height)),
    ...q(v(px1, py0, floorZ), v(px1, py1, floorZ), v(px1, py1, height), v(px1, py0, height)),
    ...q(v(px0, py0, floorZ), v(px1, py0, floorZ), v(px1, py1, floorZ), v(px0, py1, floorZ)),
  ];

  // the hole: its wall, and the annulus tying the circle to the grid round it
  const ring = [];
  const n = (8 * tile) / step;
  for (let i = 0; i < n; i++) {
    const t = (i / n) * 4;                    // 0..4, one unit per side of the tile
    const side = Math.floor(t);
    const f = (t - side) * 2 - 1;             // -1..1 along that side
    const [ux, uy] = [[1, f], [-f, 1], [-1, -f], [f, -1]][side];
    ring.push([hole.x + ux * tile, hole.y + uy * tile]);
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a = (i / n) * Math.PI * 2;
    const b = (j / n) * Math.PI * 2;
    const p = [hole.x + holeR * Math.cos(a), hole.y + holeR * Math.sin(a)];
    const s = [hole.x + holeR * Math.cos(b), hole.y + holeR * Math.sin(b)];
    soup.push(...q(v(p[0], p[1], 0), v(p[0], p[1], height), v(s[0], s[1], height), v(s[0], s[1], 0)));
    soup.push(...q(v(p[0], p[1], height), v(ring[i][0], ring[i][1], height),
      v(ring[j][0], ring[j][1], height), v(s[0], s[1], height)));
    soup.push(...q(v(p[0], p[1], 0), v(s[0], s[1], 0),
      v(ring[j][0], ring[j][1], 0), v(ring[i][0], ring[i][1], 0)));
  }

  const covered = (x, y) => (x >= px0 && x < px1 && y >= py0 && y < py1)
    || (x >= hole.x - tile && x < hole.x + tile && y >= hole.y - tile && y < hole.y + tile);
  for (let x = 0; x < size; x += step) {
    for (let y = 0; y < size; y += step) {
      if (covered(x, y)) continue;
      soup.push(...q(v(x, y, height), v(x + step, y, height),
        v(x + step, y + step, height), v(x, y + step, height)));
      soup.push(...q(v(x, y, 0), v(x, y + step, 0), v(x + step, y + step, 0), v(x + step, y, 0)));
    }
  }
  return { mesh: meshFromSoup(new Float32Array(soup)), pocket, hole, top: height, floorZ, gap };
}

/**
 * Mushroom: a narrow post carrying a wider cap that overhangs it on all sides.
 * The overhang is the point — at any z inside the post the part's cross-section
 * is just the post, but a vertical cutter is blocked by the cap footprint, so
 * this is the shape that catches keepout computed from a bare slice.
 *
 * @returns { mesh, post, cap } with post/cap as { min: [x,y], max: [x,y] }
 */
export function makeMushroom({
  postSize = 10, capSize = 30, postHeight = 10, capHeight = 5, center = [20, 20],
} = {}) {
  const [cx, cy] = center;
  const rect = (s) => ({ min: [cx - s / 2, cy - s / 2], max: [cx + s / 2, cy + s / 2] });
  const post = rect(postSize);
  const cap = rect(capSize);
  const soup = [
    ...boxSoup([post.min[0], post.min[1], 0], [post.max[0], post.max[1], postHeight]),
    ...boxSoup([cap.min[0], cap.min[1], postHeight],
      [cap.max[0], cap.max[1], postHeight + capHeight]),
  ];
  return { mesh: meshFromSoup(new Float32Array(soup)), post, cap, postHeight, capHeight };
}

/**
 * A stepped block: a small box sitting on a bigger one. Narrow at the top,
 * wide at the bottom.
 *
 * The footprint of this part is not the same at every depth, which is the whole
 * point — it is the shape that tells a contour following the *part's* outline
 * apart from one following the profile at each level. On a plain box the two
 * are identical and every test passes either way.
 *
 * @returns { mesh, base, top, baseHeight, topHeight }
 */
export function makeStepped({ base = 40, top = 20, baseHeight = 10, topHeight = 10 } = {}) {
  const inset = (base - top) / 2;
  const soup = [
    ...boxSoup([0, 0, 0], [base, base, baseHeight]),
    ...boxSoup([inset, inset, baseHeight],
      [inset + top, inset + top, baseHeight + topHeight]),
  ];
  return {
    mesh: meshFromSoup(new Float32Array(soup)),
    base, top, baseHeight, topHeight,
    height: baseHeight + topHeight,
  };
}

/**
 * A stepped shaft on the Z axis: a small diameter at the free (+Z) end and a
 * bigger one behind it. The turning fixture.
 *
 * `groove` cuts a square recess into the big diameter — `{ z, width, radius }`.
 * A recess is the one profile feature a turning pass cannot reach, whichever
 * end it comes from, because a bigger diameter stands in front of it on both
 * sides; a plain step has no such thing and every test on one passes whether
 * that is understood or not.
 *
 * @returns { mesh, bigR, smallR, zMin, zStep, zMax, groove }
 */
/**
 * A bar with a two-diameter bore in one end: the counterbore that boring opens
 * and the drilled hole it opens it from.
 *
 * The pair is the point. A single-diameter bore says nothing about what was
 * there before it, and what turnBore has to work out on solid stock is exactly
 * that — see boreSmallestRadius in strategies/turning.js.
 */
export function makeSteppedBore({
  outerDiameter = 44, boreDiameter = 20, pilotDiameter = 12,
  length = 50, boreDepth = 20, segments = 48,
} = {}) {
  const soup = [];
  const q = (a, b, c, e) => soup.push(...a, ...b, ...c, ...a, ...c, ...e);
  const at = (r, i, z) => {
    const a = (i / segments) * Math.PI * 2;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const R = outerDiameter / 2;
  const bore = boreDiameter / 2;
  const pilot = pilotDiameter / 2;
  // the bore is open at z = length and the pilot runs on to the far end
  for (let i = 0; i < segments; i++) {
    const o0 = at(R, i, 0);
    const o1 = at(R, i + 1, 0);
    const b0 = at(bore, i, 0);
    const b1 = at(bore, i + 1, 0);
    const p0 = at(pilot, i, 0);
    const p1 = at(pilot, i + 1, 0);
    const z = (v, zz) => [v[0], v[1], zz];
    q(z(o0, 0), z(o1, 0), z(o1, length), z(o0, length));              // outside
    q(z(o0, length), z(o1, length), z(b1, length), z(b0, length));    // end face
    q(z(b0, length), z(b1, length), z(b1, length - boreDepth), z(b0, length - boreDepth));
    q(z(b0, length - boreDepth), z(b1, length - boreDepth),           // step down to the pilot
      z(p1, length - boreDepth), z(p0, length - boreDepth));
    q(z(p0, length - boreDepth), z(p1, length - boreDepth), z(p1, 0), z(p0, 0));
    q([0, 0, 0], z(p0, 0), z(p1, 0), [0, 0, 0]);                      // far end capped
    q([0, 0, 0], z(o1, 0), z(o0, 0), [0, 0, 0]);
  }
  return meshFromSoup(new Float32Array(soup));
}

/**
 * A solid of revolution about Z, from its outline in the (radius, Z) plane.
 *
 * The outline is walked from the axis at one end, round the outside and back
 * to the axis at the other; a through bore is an outline that closes on itself
 * without ever reaching the axis. Walked that way every face comes out wound
 * outward (see boxSoup) — the bore's faces point at the axis, which is out of
 * the metal.
 *
 * For the turned features makeShaft cannot draw: a relief groove at the end of
 * a thread, a shoulder beyond it, a bore that steps down to a pilot.
 */
export function makeRevolved(outline, segments = 64) {
  const soup = [];
  const at = (r, i, z) => {
    const a = (i / segments) * Math.PI * 2;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  for (let k = 0; k + 1 < outline.length; k++) {
    const [r0, z0] = outline[k];
    const [r1, z1] = outline[k + 1];
    for (let i = 0; i < segments; i++) {
      const a = at(r0, i, z0);
      const b = at(r0, i + 1, z0);
      const c = at(r1, i + 1, z1);
      const e = at(r1, i, z1);
      // a corner on the axis makes the quad a triangle
      if (r0 > 0) soup.push(...a, ...b, ...c);
      if (r1 > 0) soup.push(...a, ...c, ...e);
    }
  }
  return meshFromSoup(new Float32Array(soup));
}

export function makeShaft({
  bigDiameter = 30, smallDiameter = 16, length = 60, stepAt = 25, segments = 48,
  groove = null,
} = {}) {
  const soup = [];
  const q = (a, b, c, e) => soup.push(...a, ...b, ...c, ...a, ...c, ...e);
  const ring = (r, i, z) => {
    const a = (i / segments) * Math.PI * 2;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const bigR = bigDiameter / 2;
  const smallR = smallDiameter / 2;
  const zStep = length - stepAt;

  // the big diameter, as the runs of it a groove leaves behind
  const gz0 = groove ? groove.z - groove.width / 2 : 0;
  const gz1 = groove ? groove.z + groove.width / 2 : 0;
  const bigRuns = groove ? [[0, gz0], [gz1, zStep]] : [[0, zStep]];

  for (let i = 0; i < segments; i++) {
    const [bx0, by0] = ring(bigR, i, 0);
    const [bx1, by1] = ring(bigR, i + 1, 0);
    const [sx0, sy0] = ring(smallR, i, 0);
    const [sx1, sy1] = ring(smallR, i + 1, 0);
    for (const [za, zb] of bigRuns) {
      q([bx0, by0, za], [bx1, by1, za], [bx1, by1, zb], [bx0, by0, zb]);
    }
    if (groove) {
      const [gx0, gy0] = ring(groove.radius, i, 0);
      const [gx1, gy1] = ring(groove.radius, i + 1, 0);
      q([bx0, by0, gz0], [bx1, by1, gz0], [gx1, gy1, gz0], [gx0, gy0, gz0]);   // wall
      q([gx0, gy0, gz0], [gx1, gy1, gz0], [gx1, gy1, gz1], [gx0, gy0, gz1]);   // floor
      q([gx0, gy0, gz1], [gx1, gy1, gz1], [bx1, by1, gz1], [bx0, by0, gz1]);   // wall
    }
    // the shoulder
    q([bx0, by0, zStep], [bx1, by1, zStep], [sx1, sy1, zStep], [sx0, sy0, zStep]);
    // the small diameter out to the free end
    q([sx0, sy0, zStep], [sx1, sy1, zStep], [sx1, sy1, length], [sx0, sy0, length]);
    // both ends capped
    q([0, 0, 0], [bx0, by0, 0], [bx1, by1, 0], [0, 0, 0]);
    q([0, 0, length], [sx0, sy0, length], [sx1, sy1, length], [0, 0, length]);
  }
  return {
    mesh: meshFromSoup(new Float32Array(soup)),
    bigR, smallR, zMin: 0, zStep, zMax: length, groove,
  };
}

/**
 * A w × d × h box from z = 0 with every edge rounded to `r` — the shape that
 * came back from face recovery as one face, the whole object.
 *
 * `steps` is how many triangles turn a quarter of a fillet (so each turns
 * 90 / steps degrees); the flat faces and the fillets share their grid lines, so
 * the faces are exactly what a CAD export of the same part would give: 6 flats,
 * 12 fillets, 8 spherical corners.
 */
export function makeRoundedBox(w, d, h, r, steps = 4) {
  const half = [w / 2, d / 2, h / 2];
  const perHalf = Math.max(1, Math.round(steps / 2));
  const stations = half.map((a) => {
    const out = [];
    for (let k = perHalf; k >= 0; k--) out.push(-(a - r) - r * Math.tan((k * Math.PI) / 4 / perHalf));
    for (let k = 0; k <= perHalf; k++) out.push((a - r) + r * Math.tan((k * Math.PI) / 4 / perHalf));
    return out;
  });
  // a point on the cube's surface onto the rounded box
  const round = (p) => {
    const inner = p.map((v, i) => Math.max(-(half[i] - r), Math.min(half[i] - r, v)));
    const dir = p.map((v, i) => v - inner[i]);
    const len = Math.hypot(...dir);
    return inner.map((v, i) => v + (r * dir[i]) / len);
  };
  const soup = [];
  for (let axis = 0; axis < 3; axis++) {
    const u = (axis + 1) % 3;
    const v = (axis + 2) % 3;
    for (const sign of [-1, 1]) {
      for (let i = 0; i + 1 < stations[u].length; i++) {
        for (let j = 0; j + 1 < stations[v].length; j++) {
          const at = (a, b) => {
            const p = [0, 0, 0];
            p[axis] = sign * half[axis];
            p[u] = stations[u][a];
            p[v] = stations[v][b];
            const q = round(p);
            return [q[0], q[1], q[2] + half[2]];
          };
          const q = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
          // wound so the normal points out of the box on both sides
          const c = sign < 0 ? [q[0], q[3], q[2], q[1]] : q;
          soup.push(...c[0], ...c[1], ...c[2], ...c[0], ...c[2], ...c[3]);
        }
      }
    }
  }
  return meshFromSoup(new Float32Array(soup));
}

/** The corners of a w × d rectangle rounded to r, counter-clockwise, `seg` steps a corner. */
function roundedRectangle(w, d, r, seg) {
  const pts = [];
  const corners = [[w / 2 - r, d / 2 - r, 0], [-w / 2 + r, d / 2 - r, 90],
    [-w / 2 + r, -d / 2 + r, 180], [w / 2 - r, -d / 2 + r, 270]];
  for (const [x, y, from] of corners) {
    for (let i = 0; i <= seg; i++) {
      const a = ((from + (90 * i) / seg) * Math.PI) / 180;
      pts.push([x + r * Math.cos(a), y + r * Math.sin(a)]);
    }
  }
  return pts;
}

/**
 * A block with rounded corners and a rounded pocket in its top: eleven kinds of
 * face a click can land on — the rim, the pocket floor, the bottom, and for each
 * of the block and the pocket four flat walls and four rounded corners.
 */
export function makeRoundedPocketBlock({
  w = 80, d = 50, height = 16, r = 8, pocketW = 50, pocketD = 24, pocketR = 5, depth = 8, seg = 6,
} = {}) {
  const outer = roundedRectangle(w, d, r, seg);
  const inner = roundedRectangle(pocketW, pocketD, pocketR, seg);
  const floorZ = height - depth;
  const soup = [];
  // a triangle wound so its normal points the way `want` does
  const tri = (a, b, c, want) => {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    if (n[0] * want[0] + n[1] * want[1] + n[2] * want[2] < 0) soup.push(...a, ...c, ...b);
    else soup.push(...a, ...b, ...c);
  };
  for (let i = 0; i < outer.length; i++) {
    const j = (i + 1) % outer.length;
    const [p, q, pi, qi] = [outer[i], outer[j], inner[i], inner[j]];
    const out = [q[1] - p[1], -(q[0] - p[0]), 0];
    const pocketIn = [-(qi[1] - pi[1]), qi[0] - pi[0], 0];
    tri([p[0], p[1], 0], [q[0], q[1], 0], [q[0], q[1], height], out);
    tri([p[0], p[1], 0], [q[0], q[1], height], [p[0], p[1], height], out);
    tri([p[0], p[1], height], [q[0], q[1], height], [qi[0], qi[1], height], [0, 0, 1]);
    tri([p[0], p[1], height], [qi[0], qi[1], height], [pi[0], pi[1], height], [0, 0, 1]);
    tri([pi[0], pi[1], height], [qi[0], qi[1], height], [qi[0], qi[1], floorZ], pocketIn);
    tri([pi[0], pi[1], height], [qi[0], qi[1], floorZ], [pi[0], pi[1], floorZ], pocketIn);
    tri([0, 0, floorZ], [pi[0], pi[1], floorZ], [qi[0], qi[1], floorZ], [0, 0, 1]);
    tri([0, 0, 0], [p[0], p[1], 0], [q[0], q[1], 0], [0, 0, -1]);
  }
  return meshFromSoup(new Float32Array(soup));
}

/** A rectangle as a loop, its corners rounded to `r`: [x0, y0, x1, y1, …], counter-clockwise. */
export function rectLoop(x0, y0, x1, y1, r = 0, segments = 8) {
  if (!(r > 0)) return [x0, y0, x1, y0, x1, y1, x0, y1];
  const out = [];
  for (const [cx, cy, from] of [[x1 - r, y0 + r, -90], [x1 - r, y1 - r, 0], [x0 + r, y1 - r, 90], [x0 + r, y0 + r, 180]]) {
    for (let i = 0; i <= segments; i++) {
      const a = ((from + (90 * i) / segments) * Math.PI) / 180;
      out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
    }
  }
  return out;
}

/** A circle as a loop, counter-clockwise. */
export function circleLoop(cx, cy, r, segments = 48) {
  const out = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  return out;
}

/**
 * A prismatic part out of flat layers, one standing on the next: steps, shelves,
 * pockets, windows and slots, whatever their outline.
 *
 * @param base the outline of the block, as loops
 * @param height its height; it stands on Z0
 * @param cuts what is taken out of it from the top, `[{ loops, floor }]` — `floor`
 *   the Z it goes down to, 0 for right through
 */
export function makeMilled(base, height, cuts) {
  const heights = [...new Set([0, height, ...cuts.map((c) => c.floor)])].sort((a, b) => a - b);
  // the section of each layer: the block less everything cut at least that deep
  const sections = [];
  for (let n = 0; n + 1 < heights.length; n++) {
    const through = cuts.filter((c) => c.floor <= heights[n] + 1e-9).flatMap((c) => unionLoops(c.loops));
    const section = through.length ? diffLoops(base, unionLoops(through)) : unionLoops(base);
    sections.push({ z0: heights[n], z1: heights[n + 1], loops: normalizedLoops(section) });
  }
  const soup = [];
  const quad = (a, b, c, d) => soup.push(...a, ...b, ...c, ...a, ...c, ...d);
  for (const { z0, z1, loops } of sections) {
    for (const loop of loops) {
      for (let i = 0, n = loop.length / 2; i < n; i++) {
        const j = (i + 1) % n;
        const a = [loop[i * 2], loop[i * 2 + 1]];
        const b = [loop[j * 2], loop[j * 2 + 1]];
        quad([...a, z0], [...b, z0], [...b, z1], [...a, z1]);
      }
    }
  }
  const cap = (loops, z, up) => {
    for (const [a, b, c, d] of trapezoids(loops)) {
      const at = ([x, y]) => [x, y, z];
      if (up) quad(at(a), at(b), at(c), at(d)); else quad(at(d), at(c), at(b), at(a));
    }
  };
  for (let n = 0; n <= sections.length; n++) {
    const below = sections[n - 1]?.loops ?? [];
    const above = sections[n]?.loops ?? [];
    const z = heights[n];
    if (below.length) cap(above.length ? diffLoops(below, above) : below, z, true);
    if (above.length) cap(below.length ? diffLoops(above, below) : above, z, false);
  }
  return meshFromSoup(new Float32Array(soup));
}

/** Loops cut into trapezoids with level tops and bottoms, corners counter-clockwise. */
function trapezoids(loops) {
  const ys = [...new Set(loops.flatMap((l) => l.filter((_, i) => i % 2 === 1)))].sort((a, b) => a - b);
  const out = [];
  for (let n = 0; n + 1 < ys.length; n++) {
    const [y0, y1] = [ys[n], ys[n + 1]];
    if (y1 - y0 < 1e-9) continue;
    const mid = (y0 + y1) / 2;
    const sides = [];
    for (const loop of loops) {
      for (let i = 0, m = loop.length / 2; i < m; i++) {
        const j = (i + 1) % m;
        const ay = loop[i * 2 + 1]; const by = loop[j * 2 + 1];
        if ((ay < mid) === (by < mid)) continue;
        const ax = loop[i * 2]; const bx = loop[j * 2];
        const at = (y) => ax + ((bx - ax) * (y - ay)) / (by - ay);
        sides.push({ low: at(y0), high: at(y1), mid: at(mid) });
      }
    }
    sides.sort((a, b) => a.mid - b.mid);
    for (let k = 0; k + 1 < sides.length; k += 2) {
      out.push([[sides[k].low, y0], [sides[k + 1].low, y0], [sides[k + 1].high, y1], [sides[k].high, y1]]);
    }
  }
  return out;
}

/**
 * A plate with a chamfer drawn all round its top edge, and with `pocket` a square
 * pocket whose rim has the same one: 45 degrees, `width` across seen from above.
 */
export function makeChamfered(w, d, h, width, { pocket = false, depth = 6 } = {}) {
  const soup = [];
  const quad = (a, b, c, e) => soup.push(...a, ...b, ...c, ...a, ...c, ...e);
  const ring = (x0, y0, x1, y1, z) => [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]];
  const band = (lo, hi, inward = false) => {
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      if (inward) quad(lo[j], lo[i], hi[i], hi[j]); else quad(lo[i], lo[j], hi[j], hi[i]);
    }
  };
  const base = ring(0, 0, w, d, 0);
  const wall = ring(0, 0, w, d, h - width);
  const top = ring(width, width, w - width, d - width, h);
  quad(base[3], base[2], base[1], base[0]);
  band(base, wall);
  band(wall, top);
  if (!pocket) quad(...top);
  else {
    const [x0, y0, x1, y1] = [w * 0.3, d * 0.3, w * 0.7, d * 0.7];
    const floor = ring(x0, y0, x1, y1, h - depth);
    const rim = ring(x0, y0, x1, y1, h - width);
    const mouth = ring(x0 - width, y0 - width, x1 + width, y1 + width, h);
    quad(...floor);
    band(floor, rim, true);
    band(rim, mouth, true);
    band(top, mouth);
  }
  return meshFromSoup(new Float32Array(soup));
}

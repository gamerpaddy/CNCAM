// The exact drop cutter: how low a cutter's tip may stand at (x, y) before it
// touches the triangles themselves.
//
// The raster drop cutter in heightmap.js answers from a grid of heights. Its
// cells are dilated by one so that it can never report too low, and the question
// is rounded to the nearest of them, so on a slope it answers high: by 0.014 to
// 0.041mm on a 27 degree face at the grid a ⌀6 ball was given, where the pass had
// been asked for a cusp of 0.01. No grid is fine enough to buy that back, because
// the error is a cell times the slope and the cells go with the square.
//
// So the triangles are asked. A cutter seen from its axis is a height c(d) above
// the tip at distance d, flat, ball, bull-nose and cone alike, and it is *convex*:
// it never rises more slowly further out. The tip can therefore stand at
//
//     max over the part's points p under the cutter of   z(p) − c(|p − axis|)
//
// and over one triangle that is the maximum of a concave function, which is
// either at the one place inside it where the cutter's flank is parallel to it,
// or on one of its edges — and on an edge it is concave again, so its best
// point, held to the ends of the edge, is the answer there, ends included.
//
// An edge that is a valley or lies in a flat face is never the answer without a
// face beside it being the same answer (stepping off it into the face that rises
// can only gain), so those are left out; a vertex is the end of an edge and needs
// no test of its own.
//
// What makes it quick is the order it asks in. The plan is cut into tiles that
// know the highest point in them; the tiles are walked outward from the axis, and
// one whose highest point less the cutter's clearance at its nearest corner
// cannot beat the answer so far is not opened. The first guess is what the last
// question touched, which is nearly always what this one touches.

import { cuttingPoints, cuttingRadiusOf } from '../engine/tool-geometry.js';

/**
 * What a contact is. A cliff is an edge the part drops away from on one side, or
 * the wall below it: the cutter resting there is on its way past the surface
 * rather than on it.
 */
export const TOUCH = { NONE: 0, FACE: 1, RIDGE: 2, CLIFF: 3 };
/**
 * How steep, as rise over run, a face is before it is a wall (89 degrees), and
 * before the edge at its head is a cliff (79). A vertical wall from CAD leans by
 * a few hundredths of a degree either way — clamp1's outside walls do — and is a
 * wall all the same.
 */
const WALL = 57;
const HEAD = 5;

/** Tangent to a wall is clear of it: the cutter is taken this much narrower, mm. */
const HAIR = 2e-5;
/** How far outside a triangle a contact may fall and still be on it, mm. */
const ON = 1e-6;
const MAX_TILES = 400_000;

/**
 * The cutter's underside as this file wants it, or null for a silhouette that is
 * not convex (a thread mill) or not a cutter's at all.
 *
 * `flat` is how far out from the axis the bottom is level, `corner` the radius of
 * the rounding from there to the full radius (0 for none) and `flank` the rise
 * per mm of a cone from there on (0 for none).
 */
export function cutterForm(tool) {
  const radius = cuttingRadiusOf(tool);
  if (tool?.type === 'ball') return { radius, flat: 0, corner: radius, flank: 0 };
  if (tool?.type === 'bull' && tool.cornerRadius > 0) {
    const corner = Math.min(tool.cornerRadius, radius);
    return { radius, flat: radius - corner, corner, flank: 0 };
  }
  // the rest are straight lines: level, then perhaps one cone, then the flutes
  const points = cuttingPoints(tool, 4);
  if (points.length === 3 && points[1][1] === 0) return { radius, flat: points[1][0], corner: 0, flank: 0 };
  if (points.length === 4 && points[1][1] === 0 && points[2][0] >= radius - 1e-9) {
    const run = points[2][0] - points[1][0];
    if (run > 1e-9 && points[2][1] > 0) {
      return { radius, flat: points[1][0], corner: 0, flank: points[2][1] / run };
    }
    if (points[2][1] === 0) return { radius, flat: radius, corner: 0, flank: 0 };
  }
  return null;
}

/**
 * @param mesh { positions, indices }
 * @returns null when the cutter's form is not one this can answer for, else
 *   `drop(x, y)` => the lowest legal tip height, −Infinity where nothing is under
 *   the cutter. After a call `drop.touch` holds what stopped it (TOUCH).
 */
export function createDropCutter(mesh, tool) {
  const form = cutterForm(tool);
  if (!form) return null;
  const { flat, corner, flank } = form;
  const r = form.radius - HAIR;
  const rSq = r * r;
  // where a rounded corner ends, a hair in from vertical
  const cornerSq = corner * corner;

  const clearance = (d) => {
    if (d <= flat) return 0;
    if (corner > 0) {
      const u = d - flat;
      return u >= corner ? corner : corner - Math.sqrt(cornerSq - u * u);
    }
    return (d - flat) * flank;
  };

  const model = readMesh(mesh, form, clearance);
  const {
    faces, edges, cliff, tileStart, tileItems, tileTops, tileMax, tile, cols, rows, x0, y0, faceCount,
  } = model;

  // the tiles round the axis, nearest first, with the least clearance the cutter
  // has over any of each wherever in the middle tile the axis stands
  const reach = Math.ceil(r / tile);
  const ring = [];
  for (let dj = -reach; dj <= reach; dj++) {
    for (let di = -reach; di <= reach; di++) {
      const near = Math.hypot(Math.max(0, Math.abs(di) - 1), Math.max(0, Math.abs(dj) - 1)) * tile;
      if (near <= r) ring.push([di, dj, near, clearance(near)]);
    }
  }
  ring.sort((a, b) => (a[2] - b[2]) || (Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1])));
  const ringDi = Int32Array.from(ring, (o) => o[0]);
  const ringDj = Int32Array.from(ring, (o) => o[1]);
  const ringLow = Float64Array.from(ring, (o) => o[3]);
  const ringCount = ring.length;

  /** The tip height an item alone allows at (x, y), or −Infinity. */
  const allows = (item, x, y) => {
    if (item < faceCount) {
      const o = item * FACE_STRIDE;
      const px = x + faces[o];
      const py = y + faces[o + 1];
      if (px * faces[o + 7] + py * faces[o + 8] + faces[o + 9] < -ON) return -Infinity;
      if (px * faces[o + 10] + py * faces[o + 11] + faces[o + 12] < -ON) return -Infinity;
      if (px * faces[o + 13] + py * faces[o + 14] + faces[o + 15] < -ON) return -Infinity;
      let z = faces[o + 3] + faces[o + 4] * px + faces[o + 5] * py;
      if (z > faces[o + 6]) z = faces[o + 6];
      return z - faces[o + 2];
    }
    const o = (item - faceCount) * EDGE_STRIDE;
    const ux = edges[o + 3];
    const uy = edges[o + 4];
    const wx = x - edges[o];
    const wy = y - edges[o + 1];
    const across = wx * uy - wy * ux;
    const offSq = across * across;
    if (offSq >= rSq) return -Infinity;
    const foot = wx * ux + wy * uy;       // where along the edge the axis stands
    const half = Math.sqrt(rSq - offSq);  // and how far either way it is under the cutter
    const lo = foot > half ? foot - half : 0;
    const hi = foot + half < edges[o + 5] ? foot + half : edges[o + 5];
    if (lo > hi) return -Infinity;
    const m = edges[o + 6];
    // the best place along it, from the foot, if the edge had no ends
    let t;
    if (corner > 0 && flat === 0) {
      t = foot + half * m * edges[o + 7];
    } else if (m === 0) {
      t = foot;
    } else {
      t = foot + bestAlong(m, offSq, half);
    }
    if (t < lo) t = lo; else if (t > hi) t = hi;
    const z = edges[o + 2] + m * t;
    const s = t - foot;
    const d = Math.sqrt(offSq + s * s);
    if (d <= flat) return z;
    if (corner > 0) {
      const u = d - flat;
      return u >= corner ? z - corner : z - corner + Math.sqrt(cornerSq - u * u);
    }
    return z - (d - flat) * flank;
  };

  /**
   * How far along an edge that climbs `m` the contact stands from the foot of the
   * axis: where the flank's own rise along it is `m`. Written out for a ball at
   * the call; a cone has one form as well, and a rounded corner is the root of a
   * quartic, bracketed and closed in on.
   */
  const bestAlong = (m, offSq, half) => {
    const up = m > 0 ? m : -m;
    const from = flat * flat > offSq ? Math.sqrt(flat * flat - offSq) : 0;
    let s = half;
    if (flank > 0) {
      if (up < flank) s = Math.max(from, Math.min(half, Math.sqrt(offSq / (flank * flank - up * up)) * up));
    } else if (corner > 0) {
      let a = from;
      let b = half;
      s = (a + b) / 2;
      for (let n = 0; n < 40; n++) {
        const d = Math.sqrt(offSq + s * s);
        const u = d - flat;
        const v = Math.sqrt(Math.max(1e-18, cornerSq - u * u));
        const slope = u > 0 ? (u / v) * (s / d) : 0;
        if (slope < up) a = s; else b = s;
        if (b - a < 1e-7) break;
        // Newton on the slope, held to the bracket
        const bend = (cornerSq / (v * v * v)) * (s / d) * (s / d) + (u > 0 ? (u / v) * (offSq / (d * d * d)) : 0);
        const next = s + (up - slope) / Math.max(1e-9, bend);
        s = next > a && next < b ? next : (a + b) / 2;
        if (Math.abs(next - s) < 1e-9 && Math.abs(up - slope) < 1e-8) break;
      }
    }
    return m > 0 ? s : -s;
  };

  let last = -1;
  const drop = (x, y) => {
    let best = -Infinity;
    let item = -1;
    if (last >= 0) {
      best = allows(last, x, y);
      if (best > -Infinity) item = last;
    }
    const ci = Math.floor((x - x0) / tile);
    const cj = Math.floor((y - y0) / tile);
    for (let n = 0; n < ringCount; n++) {
      const i = ci + ringDi[n];
      const j = cj + ringDj[n];
      if (i < 0 || j < 0 || i >= cols || j >= rows) continue;
      const at = j * cols + i;
      let low = ringLow[n];
      if (tileMax[at] - low <= best) continue;
      // it might: ask again with how near the tile really is
      const left = x0 + i * tile; const below = y0 + j * tile;
      const ex = x < left ? left - x : x > left + tile ? x - left - tile : 0;
      const ey = y < below ? below - y : y > below + tile ? y - below - tile : 0;
      const away = Math.sqrt(ex * ex + ey * ey);
      if (away > r) continue;
      low = clearance(away);
      if (tileMax[at] - low <= best) continue;
      for (let k = tileStart[at], end = tileStart[at + 1]; k < end; k++) {
        if (tileTops[k] - low <= best) break;     // highest first, so the rest are no better
        const z = allows(tileItems[k], x, y);
        if (z > best) { best = z; item = tileItems[k]; }
      }
    }
    if (item >= 0) last = item;
    drop.touch = item < 0 ? TOUCH.NONE : cliff[item] ? TOUCH.CLIFF
      : item < faceCount ? TOUCH.FACE : TOUCH.RIDGE;
    return best;
  };
  drop.touch = TOUCH.NONE;
  drop.form = form;
  return drop;
}

// contact offset x, y and the clearance there; the plane as z = a + b·x + c·y; the
// highest corner; then three sides as distances, positive inside
const FACE_STRIDE = 16;
// one end x, y, z; the direction in plan; the length in plan; the climb per mm;
// and 1/√(1 + climb²), which is all a ball needs besides
const EDGE_STRIDE = 8;

/** The triangles and the edges that can stop a cutter, filed by tile. */
function readMesh(mesh, form, clearance) {
  const { positions: p, indices } = mesh;
  const count = Math.floor(indices.length / 3);
  const faces = [];
  const faceTri = [];
  const cliff = [];           // by item, faces first: whether touching it is TOUCH.CLIFF
  // Every edge once: the triangle that brought it, or −1 when it is settled. The
  // mesh is welded, so two triangles share an edge exactly when they share its
  // ends; one that is not has each edge twice, which costs time and no accuracy.
  const verts = p.length / 3;
  const seen = new EdgeTable(count * 2);
  const plan = new Float64Array(count * 3);   // slope x, slope y, plan area (signed, doubled)
  for (let t = 0; t < count; t++) {
    const a = indices[t * 3] * 3; const b = indices[t * 3 + 1] * 3; const c = indices[t * 3 + 2] * 3;
    const abx = p[b] - p[a]; const aby = p[b + 1] - p[a + 1]; const abz = p[b + 2] - p[a + 2];
    const acx = p[c] - p[a]; const acy = p[c + 1] - p[a + 1]; const acz = p[c + 2] - p[a + 2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    const long = Math.sqrt(Math.max(abx * abx + aby * aby, acx * acx + acy * acy,
      (acx - abx) * (acx - abx) + (acy - aby) * (acy - aby)));
    // narrower in plan than a ten-millionth: its edges say all there is to say
    if (!(Math.abs(nz) > 1e-7 * long)) { plan[t * 3 + 2] = 0; continue; }
    const gx = -nx / nz;
    const gy = -ny / nz;
    plan[t * 3] = gx; plan[t * 3 + 1] = gy; plan[t * 3 + 2] = nz;
    const steep = Math.sqrt(gx * gx + gy * gy);
    // how far out the flank is as steep as this face: uphill from the axis
    let out = 0;
    if (steep > 1e-9) {
      if (form.corner > 0) out = form.flat + form.corner * (steep / Math.sqrt(1 + steep * steep));
      else if (form.flank > 0 && steep < form.flank) out = form.flat;
      else out = form.radius;
      // No further than the edges reach, the same hair short of the full radius. A
      // face that reached further said "past me" at places beside its head where the
      // edge still said "not yet", and the cutter fell through between the two: 30mm
      // for a flat one off a slope, 2mm for a ball beside a wall leaning by a hair.
      if (out > form.radius - HAIR) out = form.radius - HAIR;
    }
    const ox = steep > 1e-9 ? (gx / steep) * out : 0;
    const oy = steep > 1e-9 ? (gy / steep) * out : 0;
    const flip = nz > 0 ? 1 : -1;
    const side = (q, s) => {
      const ex = p[s] - p[q]; const ey = p[s + 1] - p[q + 1];
      const len = Math.sqrt(ex * ex + ey * ey) || 1;
      const sx = (-ey / len) * flip; const sy = (ex / len) * flip;
      faces.push(sx, sy, -(sx * p[q] + sy * p[q + 1]));
    };
    faces.push(ox, oy, clearance(out), p[a + 2] - gx * p[a] - gy * p[a + 1], gx, gy,
      Math.max(p[a + 2], p[b + 2], p[c + 2]));
    side(a, b); side(b, c); side(c, a);
    faceTri.push(t);
    cliff.push(steep > WALL ? 1 : 0);
  }

  const edges = [];
  const addEdge = (va, vb, isCliff) => {
    const a = va * 3; const b = vb * 3;
    const dx = p[b] - p[a]; const dy = p[b + 1] - p[a + 1]; const dz = p[b + 2] - p[a + 2];
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1e-7) {
      // straight up: its top end, as an edge of no length
      const top = dz > 0 ? b : a;
      edges.push(p[top], p[top + 1], p[top + 2], 1, 0, 0, 0, 1);
    } else {
      const m = dz / len;
      edges.push(p[a], p[a + 1], p[a + 2], dx / len, dy / len, len, m, 1 / Math.sqrt(1 + m * m));
    }
    cliff.push(isCliff ? 1 : 0);
  };
  const across = (t, va, vb) => {
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k];
      if (v !== va && v !== vb) return v * 3;
    }
    return va * 3;
  };
  for (let t = 0; t < count; t++) {
    for (let k = 0; k < 3; k++) {
      const va = indices[t * 3 + k];
      const vb = indices[t * 3 + (k + 1) % 3];
      if (va === vb) continue;
      const lo = va < vb ? va : vb;
      const hi = va < vb ? vb : va;
      const other = seen.meet(lo * verts + hi, t);
      if (other < 0) continue;            // first time, or one already settled twice
      const areaT = plan[t * 3 + 2];
      const areaO = plan[other * 3 + 2];
      // a line drawn on a wall: whatever stands at the top of the wall is above it
      if (areaT === 0 && areaO === 0) continue;
      const a = lo * 3; const b = hi * 3;
      if (areaT === 0 || areaO === 0) {
        // the foot of a wall is under the wall; the head of one is a cliff
        const w = across(areaT === 0 ? t : other, va, vb);
        if (p[w + 2] > Math.max(p[a + 2], p[b + 2])) continue;
        addEdge(lo, hi, true);
        continue;
      }
      const ex = p[b] - p[a]; const ey = p[b + 1] - p[a + 1];
      const ct = across(t, va, vb);
      const co = across(other, va, vb);
      const st = ex * (p[ct + 1] - p[a + 1]) - ey * (p[ct] - p[a]);
      const so = ex * (p[co + 1] - p[a + 1]) - ey * (p[co] - p[a]);
      // both faces on one side of it: the part folds back under itself there
      if ((st > 0) === (so > 0)) { addEdge(lo, hi, true); continue; }
      const over = p[a + 2] + plan[t * 3] * (p[co] - p[a]) + plan[t * 3 + 1] * (p[co + 1] - p[a + 1]);
      if (p[co + 2] >= over) continue;    // a valley, or no edge at all
      const steepest = Math.max(Math.hypot(plan[t * 3], plan[t * 3 + 1]),
        Math.hypot(plan[other * 3], plan[other * 3 + 1]));
      addEdge(lo, hi, steepest > HEAD);
    }
  }
  // the edges only one triangle has: the rim of a sheet
  seen.each((key) => addEdge(Math.floor(key / verts), key % verts, true));

  const faceCount = faceTri.length;
  const edgeCount = cliff.length - faceCount;

  // --- the tiles ---
  const min = [Infinity, Infinity];
  const max = [-Infinity, -Infinity];
  for (let k = 0; k < p.length; k += 3) {
    if (p[k] < min[0]) min[0] = p[k];
    if (p[k] > max[0]) max[0] = p[k];
    if (p[k + 1] < min[1]) min[1] = p[k + 1];
    if (p[k + 1] > max[1]) max[1] = p[k + 1];
  }
  if (!(max[0] >= min[0])) { min[0] = 0; min[1] = 0; max[0] = 0; max[1] = 0; }
  const spanX = max[0] - min[0];
  const spanY = max[1] - min[1];
  const tile = Math.max(form.radius / 4, 1e-3, Math.sqrt((spanX * spanY) / MAX_TILES), Math.max(spanX, spanY) / 4000);
  const x0 = min[0] - tile * 1e-3;
  const y0 = min[1] - tile * 1e-3;
  const cols = Math.floor((max[0] - x0) / tile) + 1;
  const rows = Math.floor((max[1] - y0) / tile) + 1;
  const F = Float64Array.from(faces);
  const E = Float64Array.from(edges);

  // counted, then filled: the same walk twice, so nothing is held per tile
  const tileStart = new Int32Array(cols * rows + 1);
  let items = null;
  let tops = null;
  let fillAt = null;
  const hair = tile * 1e-6;
  const put = (at, item, top) => {
    if (!items) { tileStart[at + 1]++; return; }
    const k = fillAt[at]++;
    items[k] = item;
    tops[k] = top;
  };
  const tileOf = (v, o, n) => { const k = Math.floor((v - o) / tile); return k < 0 ? 0 : k >= n ? n - 1 : k; };
  const walk = () => {
    for (let f = 0; f < faceCount; f++) {
      const t = faceTri[f];
      const a = indices[t * 3] * 3; const b = indices[t * 3 + 1] * 3; const c = indices[t * 3 + 2] * 3;
      const o = f * FACE_STRIDE;
      const i0 = tileOf(Math.min(p[a], p[b], p[c]) - hair, x0, cols);
      const i1 = tileOf(Math.max(p[a], p[b], p[c]) + hair, x0, cols);
      const j0 = tileOf(Math.min(p[a + 1], p[b + 1], p[c + 1]) - hair, y0, rows);
      const j1 = tileOf(Math.max(p[a + 1], p[b + 1], p[c + 1]) + hair, y0, rows);
      const gx = F[o + 4]; const gy = F[o + 5];
      const alone = i0 === i1 && j0 === j1;
      for (let j = j0; j <= j1; j++) {
        const ty = y0 + (j + 0.5) * tile;
        for (let i = i0; i <= i1; i++) {
          if (alone) { put(j * cols + i, f, F[o + 6]); continue; }
          const tx = x0 + (i + 0.5) * tile;
          // off the outside of any one side by the whole tile: not in it
          let off = false;
          for (let s = 7; s < 16; s += 3) {
            const reach = (Math.abs(F[o + s]) + Math.abs(F[o + s + 1])) * tile * 0.5 + hair;
            if (tx * F[o + s] + ty * F[o + s + 1] + F[o + s + 2] < -reach) { off = true; break; }
          }
          if (off) continue;
          // no higher here than its plane gets over this tile
          const plane = F[o + 3] + gx * tx + gy * ty + (Math.abs(gx) + Math.abs(gy)) * (tile * 0.5 + hair);
          put(j * cols + i, f, Math.min(F[o + 6], plane));
        }
      }
    }
    for (let e = 0; e < edgeCount; e++) {
      const o = e * EDGE_STRIDE;
      const ax = E[o]; const ay = E[o + 1]; const az = E[o + 2];
      const ux = E[o + 3]; const uy = E[o + 4]; const len = E[o + 5]; const m = E[o + 6];
      const bx = ax + ux * len; const by = ay + uy * len;
      const i0 = tileOf(Math.min(ax, bx) - hair, x0, cols);
      const i1 = tileOf(Math.max(ax, bx) + hair, x0, cols);
      const j0 = tileOf(Math.min(ay, by) - hair, y0, rows);
      const j1 = tileOf(Math.max(ay, by) + hair, y0, rows);
      const highest = Math.max(az, az + m * len);
      const wide = (Math.abs(ux) + Math.abs(uy)) * tile * 0.5 + hair;
      for (let j = j0; j <= j1; j++) {
        const ty = y0 + (j + 0.5) * tile;
        for (let i = i0; i <= i1; i++) {
          const tx = x0 + (i + 0.5) * tile;
          if (Math.abs((tx - ax) * uy - (ty - ay) * ux) > wide) continue;
          const mid = az + m * ((tx - ax) * ux + (ty - ay) * uy) + Math.abs(m) * wide;
          put(j * cols + i, faceCount + e, Math.min(highest, mid));
        }
      }
    }
  };
  walk();
  for (let n = 0; n < cols * rows; n++) tileStart[n + 1] += tileStart[n];
  items = new Int32Array(tileStart[cols * rows]);
  tops = new Float64Array(items.length);
  fillAt = tileStart.slice(0, cols * rows);
  walk();

  // highest first within each tile
  const tileMax = new Float64Array(cols * rows).fill(-Infinity);
  for (let at = 0; at < cols * rows; at++) {
    const from = tileStart[at];
    const to = tileStart[at + 1];
    if (to === from) continue;
    if (to - from > 1) sortByTop(items, tops, from, to);
    tileMax[at] = tops[from];
  }
  return {
    faces: F, edges: E, cliff: Uint8Array.from(cliff), faceCount,
    tileStart, tileItems: items, tileTops: tops, tileMax, tile, cols, rows, x0, y0,
  };
}

/** Sort a stretch of two arrays by the second, highest first. */
function sortByTop(items, tops, from, to) {
  if (to - from <= 24) {
    for (let i = from + 1; i < to; i++) {
      const top = tops[i]; const item = items[i];
      let j = i - 1;
      while (j >= from && tops[j] < top) { tops[j + 1] = tops[j]; items[j + 1] = items[j]; j--; }
      tops[j + 1] = top; items[j + 1] = item;
    }
    return;
  }
  const order = Array.from({ length: to - from }, (_, n) => n + from).sort((a, b) => tops[b] - tops[a]);
  const t = order.map((n) => tops[n]);
  const k = order.map((n) => items[n]);
  for (let n = 0; n < order.length; n++) { tops[from + n] = t[n]; items[from + n] = k[n]; }
}

/**
 * Which triangle an edge was last seen on, by a number for the edge: open
 * addressing over flat arrays, because a mesh of a million triangles has a
 * million and a half of them and a Map of those is most of a second.
 */
class EdgeTable {
  constructor(expected) {
    let size = 64;
    while (size < expected * 2) size *= 2;
    this.mask = size - 1;
    this.keys = new Float64Array(size).fill(-1);
    this.tris = new Int32Array(size);
  }

  /** The triangle waiting at this edge, which is then settled; −1 when none was. */
  meet(key, tri) {
    let at = (Math.imul(key % 4294967291, 2654435761) >>> 7) & this.mask;
    while (this.keys[at] !== -1) {
      if (this.keys[at] === key) {
        const other = this.tris[at];
        // a third triangle on one edge starts the count again, so it is still kept
        this.tris[at] = other < 0 ? tri : -1;
        return other;
      }
      at = (at + 1) & this.mask;
    }
    this.keys[at] = key;
    this.tris[at] = tri;
    return -1;
  }

  /** The edges still waiting for a second triangle. */
  each(fn) {
    for (let at = 0; at <= this.mask; at++) if (this.keys[at] !== -1 && this.tris[at] >= 0) fn(this.keys[at]);
  }
}

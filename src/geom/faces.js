// Pickable faces: the unit a user clicks on in the viewport.
//
// A raycast hits one triangle, but nobody wants to select triangles — they want
// "that pocket floor" or "that boss top". CAD imports already carry B-rep face
// ranges from the occt worker, so those are used directly. Meshes without them
// (STL, OBJ) get faces recovered by flooding across shared edges while the
// normal holds steady, which recovers flats and gentle curves as single faces.

import { projectTriangleBand } from './silhouette.js';
import { unionLoops, bufferOpenPaths } from './clipper.js';

const DEFAULT_BREAK_ANGLE = 25; // degrees of normal change that ends a face
/**
 * Triangles within this many degrees of a patch's own normal are one flat patch.
 *
 * Measured against the patch's *first* triangle and not against each triangle's
 * neighbour. A neighbour-to-neighbour test passes any fillet turning less than
 * the tolerance a step, however far the steps add up to: a corner tessellated at
 * a fifth of a degree a step was "flat" all the way round, and so was the wall it
 * ran into.
 *
 * And it is tight, because a patch is only a useful measure of a flat if it is
 * one. A window a degree wide on a finely tessellated curve is several strips
 * across at one place and one strip at the next, and two such windows side by
 * side are very unlike in width without being anything but the same curve. Real
 * flats agree to a few thousandths of a degree.
 */
const PATCH_ANGLE = 0.15;
/**
 * Two flat patches this many times as wide as each other, across the line they
 * meet at, may be a floor and the fillet beside it rather than two strips of one
 * curve — see the flood in buildFaces, and `patchesUnlike` for the other half of
 * the question.
 *
 * The strips of one tessellated curve are within a few per cent of each other's
 * width, and a floor or a wall is five or ten times the strip of the fillet beside
 * it. The old rule compared *areas* at eight, which is two and a half again as a
 * width, and a wall and a fillet in the ratio of 7.6 to 1 slipped under it: the
 * wall and all four of its corners came back as one face.
 */
const WIDTH_RATIO = 2.5;
/** How many triangles of a patch are looked at to say how far it reaches. */
const WIDTH_SAMPLE = 400;

/**
 * Group a mesh's triangles into faces.
 * @returns { faceOfTriangle: Int32Array, faces: number[][] } triangle indices per face
 */
export function buildFaces(mesh, { breakAngleDeg = DEFAULT_BREAK_ANGLE } = {}) {
  const triCount = mesh.indices.length / 3;
  const faceOfTriangle = new Int32Array(triCount).fill(-1);
  const faces = [];

  if (mesh.faceRanges?.length) {
    // `first` and `last` are **triangle** numbers and `last` is inclusive —
    // occt-import-js's own shape, written straight through by the occt worker.
    // This used to read `range.start` and `range.count` and divide them by 3, as
    // though a range were an offset into the index array. Neither field exists,
    // so every bound came out NaN, every range matched no triangles, and the
    // "anything the ranges missed" sweep below handed back one face per
    // triangle: a picked cube face was a *triangle* of a cube face, and a STEP
    // import — the one format that knows what its faces are — picked worse than
    // an STL, whose faces the flood fill recovers correctly.
    for (const range of mesh.faceRanges) {
      const tris = [];
      const start = Math.max(0, Math.floor(range.first));
      const end = Math.min(triCount - 1, Math.floor(range.last));
      for (let t = start; t <= end; t++) {
        if (faceOfTriangle[t] !== -1) continue;
        faceOfTriangle[t] = faces.length;
        tris.push(t);
      }
      if (tris.length) faces.push(tris);
    }
    // anything the ranges missed still needs to be pickable
    for (let t = 0; t < triCount; t++) {
      if (faceOfTriangle[t] === -1) { faceOfTriangle[t] = faces.length; faces.push([t]); }
    }
    return { faceOfTriangle, faces };
  }

  const normals = triangleNormals(mesh);
  const adjacency = buildAdjacency(mesh, triCount);
  const cosBreak = Math.cos((breakAngleDeg * Math.PI) / 180);
  // A fillet tessellated finely enough turns a few degrees per triangle, and a
  // flood that only asks whether *neighbours* agree to within 25° walks straight
  // from the flat top, round the corner and down the wall: a plate with rounded
  // corners came back as one face, which nothing could pick a part of. What
  // separates a floor from the rim beside it is not the angle at any one edge —
  // that is the same few degrees as between two strips of the rim — but that the
  // floor is one flat patch several times as wide as anything it touches. So a
  // flood does not cross from a flat patch into one very much narrower, or back,
  // where narrower is measured across the line they meet at. Strips of one
  // curved surface are all about the same width, and a cylinder or a cone stays
  // whole.
  const patch = flatPatches(mesh, adjacency, normals, triCount);
  const verdicts = new Map(); // "p_q" -> whether the two are too unlike to be one surface
  const unlike = (t, n) => {
    const p = patch.of[t];
    const q = patch.of[n];
    const key = p < q ? `${p}_${q}` : `${q}_${p}`;
    let answer = verdicts.get(key);
    if (answer === undefined) {
      answer = patchesUnlike(mesh, patch, normals, t, n, (breakAngleDeg * Math.PI) / 180);
      verdicts.set(key, answer);
    }
    return answer;
  };

  for (let seed = 0; seed < triCount; seed++) {
    if (faceOfTriangle[seed] !== -1) continue;
    const id = faces.length;
    const tris = [];
    const stack = [seed];
    faceOfTriangle[seed] = id;

    while (stack.length) {
      const t = stack.pop();
      tris.push(t);
      for (const n of adjacency[t] ?? []) {
        if (faceOfTriangle[n] !== -1) continue;
        const dot = normals[t * 3] * normals[n * 3]
          + normals[t * 3 + 1] * normals[n * 3 + 1]
          + normals[t * 3 + 2] * normals[n * 3 + 2];
        if (dot < cosBreak) continue;
        if (patch.of[t] !== patch.of[n] && unlike(t, n)) continue;
        faceOfTriangle[n] = id;
        stack.push(n);
      }
    }
    faces.push(tris);
  }
  return { faceOfTriangle, faces };
}

/**
 * The mesh's pickable *edges*: the creases between two faces.
 *
 * A face is what you point at to say "this surface"; an edge is what you point
 * at to say "break this corner", and a chamfer is about the second. Picking the
 * face and inferring its boundary works — it is what chamfer does — but it
 * chamfers the whole boundary, and a part usually wants three of its twelve
 * edges broken and not the other nine.
 *
 * An edge here is one continuous crease between the *same pair of faces*: walk
 * every triangle pair whose two triangles belong to different faces, take the
 * edge they share, and join those segments up where they meet at a vertex. That
 * gives the loop round a boss top as one edge and each side of a slot as its
 * own, which is the granularity a click means.
 *
 * @returns { edges, edgeOfSegment } — `edges[i].segments` is a list of
 *   [vertexA, vertexB]; `edgeOfSegment` maps an "a_b" vertex key to its edge id
 */
export function buildEdges(mesh, faces, faceOfTriangle) {
  const { indices } = mesh;
  const triCount = indices.length / 3;
  const byEdge = new Map();
  for (let t = 0; t < triCount; t++) {
    for (let e = 0; e < 3; e++) {
      const a = indices[t * 3 + e];
      const b = indices[t * 3 + ((e + 1) % 3)];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const found = byEdge.get(key);
      if (found === undefined) byEdge.set(key, { a: Math.min(a, b), b: Math.max(a, b), tris: [t] });
      else found.tris.push(t);
    }
  }

  // the creases: a shared edge whose two triangles are in different faces, and
  // a boundary edge with only one triangle (an open mesh, or the rim of a sheet)
  const creases = [];
  for (const seg of byEdge.values()) {
    const [t0, t1] = seg.tris;
    const f0 = faceOfTriangle[t0];
    const f1 = t1 === undefined ? -1 : faceOfTriangle[t1];
    if (t1 !== undefined && f0 === f1) continue;
    creases.push({ ...seg, pair: f1 < 0 ? `${f0}_open` : `${Math.min(f0, f1)}_${Math.max(f0, f1)}` });
  }

  // join creases into chains: same face pair, and meeting at a vertex. Union by
  // vertex within a pair, which is what makes the rim of a boss one edge rather
  // than thirty-two.
  const groupOf = new Map();       // `${pair}@${vertex}` -> group id
  const parent = [];
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (i, j) => { const a = find(i); const b = find(j); if (a !== b) parent[b] = a; };
  creases.forEach((seg, i) => {
    parent[i] = i;
    for (const v of [seg.a, seg.b]) {
      const key = `${seg.pair}@${v}`;
      const other = groupOf.get(key);
      if (other === undefined) groupOf.set(key, i);
      else union(other, i);
    }
  });

  const byRoot = new Map();
  creases.forEach((seg, i) => {
    const root = find(i);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(seg);
  });

  const edges = [];
  const edgeOfSegment = new Map();
  for (const segs of byRoot.values()) {
    const id = edges.length;
    edges.push({ segments: segs.map((s) => [s.a, s.b]), faces: segs[0].pair });
    for (const s of segs) edgeOfSegment.set(`${s.a}_${s.b}`, id);
  }
  return { edges, edgeOfSegment };
}

/**
 * Which edge a click on a triangle meant: the crease of that triangle nearest
 * the point that was hit.
 *
 * A raycast lands on a face, not on a line, so "the edge you clicked" is the
 * crease bounding that triangle that the hit point is closest to. Returns null
 * when the triangle has no crease on it — clicking the middle of a large flat
 * is not a way of asking for one of its distant corners.
 */
export function edgeAtPoint(mesh, edgeOfSegment, triangleIndex, point) {
  const { positions, indices } = mesh;
  let best = null;
  let bestDistance = Infinity;
  for (let e = 0; e < 3; e++) {
    const a = indices[triangleIndex * 3 + e];
    const b = indices[triangleIndex * 3 + ((e + 1) % 3)];
    const key = `${Math.min(a, b)}_${Math.max(a, b)}`;
    const id = edgeOfSegment.get(key);
    if (id === undefined) continue;
    const d = pointToSegment(point, positions, a * 3, b * 3);
    if (d < bestDistance) { bestDistance = d; best = id; }
  }
  return best;
}

function pointToSegment([px, py, pz], positions, a, b) {
  const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
  const bx = positions[b], by = positions[b + 1], bz = positions[b + 2];
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = dx * dx + dy * dy + dz * dz;
  const t = len > 0
    ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / len))
    : 0;
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t), pz - (az + dz * t));
}

/**
 * The XY band a picked edge stands for, as closed loops in setup space.
 *
 * The segments are joined end to end first, so a crease that runs round a boss
 * comes out as one polyline rather than thirty-two two-point ones — otherwise
 * the round ends of the band show up as scallops along a straight edge.
 *
 * @param halfWidth how wide either side of the line the region reaches. It has
 *   to cover the tool centre's standoff from the edge, which is the operation's
 *   business, so the caller passes it.
 */
export function edgeFootprint(mesh, edges, edgeIds, halfWidth) {
  const paths = [];
  for (const id of edgeIds) {
    const edge = edges[id];
    if (!edge) continue;
    for (const chain of chainSegments(edge.segments)) {
      const flat = [];
      for (const v of chain) flat.push(mesh.positions[v * 3], mesh.positions[v * 3 + 1]);
      if (flat.length >= 4) paths.push(flat);
    }
  }
  return paths.length ? bufferOpenPaths(paths, halfWidth) : [];
}

/**
 * The picked edges as what they actually are: polylines in space.
 *
 * `edgeFootprint` flattens them into an XY band, which is all a *filter* needs —
 * and it is the reason a chamfer on a sloped edge came out in the wrong place,
 * or nowhere at all. A band says where the edge is in plan and nothing about how
 * far down it is, so the pass fell back to slicing the part at one Z: on an edge
 * that spirals down a bore, that plane crosses it at a single point and the
 * operation reported that it had nothing to cut. The height is not a detail of
 * the edge, it is half of it.
 *
 * @returns [[x, y, z, x, y, z, …]] in the coordinates of the mesh passed in
 */
export function edgePolylines(mesh, edges, edgeIds) {
  const out = [];
  for (const id of edgeIds) {
    const edge = edges[id];
    if (!edge) continue;
    for (const chain of chainSegments(edge.segments)) {
      const flat = [];
      for (const v of chain) {
        flat.push(mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]);
      }
      if (flat.length >= 6) out.push(flat);
    }
  }
  return out;
}

/** Join [a, b] segments into runs of vertices, following shared endpoints. */
function chainSegments(segments) {
  const neighbours = new Map();
  const add = (v, w) => {
    if (!neighbours.has(v)) neighbours.set(v, []);
    neighbours.get(v).push(w);
  };
  for (const [a, b] of segments) { add(a, b); add(b, a); }

  const used = new Set();
  const key = (a, b) => `${Math.min(a, b)}_${Math.max(a, b)}`;
  const chains = [];
  // start from an end (one neighbour) where there is one, so an open crease is
  // walked from its end rather than from the middle; closed rims start anywhere
  const starts = [...neighbours.keys()].sort(
    (v, w) => neighbours.get(v).length - neighbours.get(w).length,
  );
  for (const start of starts) {
    for (const first of neighbours.get(start)) {
      if (used.has(key(start, first))) continue;
      const chain = [start];
      let prev = start;
      let at = first;
      for (;;) {
        used.add(key(prev, at));
        chain.push(at);
        const next = (neighbours.get(at) ?? []).find((v) => !used.has(key(at, v)));
        if (next === undefined) break;
        prev = at;
        at = next;
      }
      chains.push(chain);
    }
  }
  return chains;
}

/**
 * Connected runs of triangles that lie in one plane (to PATCH_ANGLE of the first
 * one), as `of[t]` — the patch of triangle t — and `tris[p]`, the triangles of
 * patch p.
 *
 * The bigger triangles start the patches. A patch is grown from its seed's
 * normal, and a sliver's normal is the least reliable one in the mesh — a
 * triangle a few hundredths of a millimetre across has an angle good to a
 * fraction of a degree at best — so a patch seeded from one can come out a hair
 * off the plane the rest of its face lies in and cut that face in two. Those
 * triangles seed last. Not a sort: a mesh can have millions of them, and "bigger
 * than the average" is all it takes to put a sliver after the faces it sits in.
 */
function flatPatches(mesh, adjacency, normals, triCount) {
  const { positions, indices } = mesh;
  const cosFlat = Math.cos((PATCH_ANGLE * Math.PI) / 180);
  const of = new Int32Array(triCount).fill(-1);
  const tris = [];
  const areas = new Float64Array(triCount);
  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    areas[t] = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  let mean = 0;
  for (let t = 0; t < triCount; t++) mean += areas[t];
  mean /= Math.max(1, triCount);
  for (let seed = 0; seed < triCount * 2; seed++) {
    // the first pass takes the triangles at least as big as the average, the
    // second whatever is left
    const t0 = seed % triCount;
    if (of[t0] !== -1 || (areas[t0] >= mean) !== (seed < triCount)) continue;
    const id = tris.length;
    const rx = normals[t0 * 3], ry = normals[t0 * 3 + 1], rz = normals[t0 * 3 + 2];
    const members = [];
    const stack = [t0];
    of[t0] = id;
    while (stack.length) {
      const t = stack.pop();
      members.push(t);
      for (const n of adjacency[t]) {
        if (of[n] !== -1) continue;
        const dot = normals[n * 3] * rx + normals[n * 3 + 1] * ry + normals[n * 3 + 2] * rz;
        if (dot < cosFlat) continue;
        of[n] = id;
        stack.push(n);
      }
    }
    tris.push(members);
  }
  return { of, tris };
}

/**
 * Whether the flat patches of triangles `t` and `n`, which share an edge, are
 * two surfaces and not one.
 *
 * A patch's width here is how far it reaches from the line the two meet at: the
 * farthest of its vertices from that line. A strip of a tessellated curve is as
 * wide as the strip next to it, and a floor is not as wide as the fillet round
 * it — which tells them apart where the turn cannot, because the turn between
 * them is the same few degrees either way.
 *
 * Width alone is too much to ask, though. A surface that curves gently and
 * unevenly — a swept jaw, a lofted face — is tessellated in strips four and five
 * times as wide as one another, and splitting it at every one of them leaves a
 * face nobody can pick. What makes the floor a floor is that it is wide *for the
 * curve beside it*: that curve turns by θ across a strip of width w, so it has
 * radius about w/θ, and a patch of width W would turn through W·θ/w if it were
 * another piece of that curve. When that is more than a face is allowed to turn
 * between neighbours (the break angle), the flat cannot be a strip of it. A floor
 * beside a fillet of a few degrees a step is thirty times as wide and well past
 * that; a jaw whose strips turn a degree and a half is not, at five times.
 */
function patchesUnlike(mesh, patch, normals, t, n, breakRad) {
  const { positions, indices } = mesh;
  // the same plane, to the tolerance a patch is: two halves of one flat that the
  // patches' windows happened to cut apart, not two surfaces
  const dot = normals[t * 3] * normals[n * 3] + normals[t * 3 + 1] * normals[n * 3 + 1]
    + normals[t * 3 + 2] * normals[n * 3 + 2];
  if (dot >= Math.cos((PATCH_ANGLE * Math.PI) / 180)) return false;
  const turn = Math.acos(Math.max(-1, Math.min(1, dot)));
  const own = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
  const other = new Set([indices[n * 3], indices[n * 3 + 1], indices[n * 3 + 2]]);
  const shared = own.filter((v) => other.has(v));
  if (shared.length < 2) return false;
  const ax = positions[shared[0] * 3], ay = positions[shared[0] * 3 + 1], az = positions[shared[0] * 3 + 2];
  let dx = positions[shared[1] * 3] - ax;
  let dy = positions[shared[1] * 3 + 1] - ay;
  let dz = positions[shared[1] * 3 + 2] - az;
  const len = Math.hypot(dx, dy, dz);
  if (!(len > 0)) return false;
  dx /= len; dy /= len; dz /= len;

  const reach = (members) => {
    const stride = Math.max(1, Math.ceil(members.length / WIDTH_SAMPLE));
    let far = 0;
    for (let i = 0; i < members.length; i += stride) {
      for (let k = 0; k < 3; k++) {
        const v = indices[members[i] * 3 + k] * 3;
        const wx = positions[v] - ax, wy = positions[v + 1] - ay, wz = positions[v + 2] - az;
        const along = wx * dx + wy * dy + wz * dz;
        const d = Math.hypot(wx - along * dx, wy - along * dy, wz - along * dz);
        if (d > far) far = d;
      }
    }
    return far;
  };
  const a = reach(patch.tris[patch.of[t]]);
  const b = reach(patch.tris[patch.of[n]]);
  const lo = Math.min(a, b);
  if (!(lo > 0)) return true;
  const ratio = Math.max(a, b) / lo;
  return ratio > WIDTH_RATIO && ratio * turn > breakRad;
}

function triangleNormals(mesh) {
  const { positions, indices } = mesh;
  const out = new Float32Array(indices.length);
  for (let t = 0; t < indices.length / 3; t++) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const abx = positions[b] - positions[a];
    const aby = positions[b + 1] - positions[a + 1];
    const abz = positions[b + 2] - positions[a + 2];
    const acx = positions[c] - positions[a];
    const acy = positions[c + 1] - positions[a + 1];
    const acz = positions[c + 2] - positions[a + 2];
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const l = Math.hypot(nx, ny, nz) || 1;
    out[t * 3] = nx / l; out[t * 3 + 1] = ny / l; out[t * 3 + 2] = nz / l;
  }
  return out;
}

function buildAdjacency(mesh, triCount) {
  const byEdge = new Map();
  const adjacency = Array.from({ length: triCount }, () => []);
  const { indices } = mesh;
  for (let t = 0; t < triCount; t++) {
    for (let e = 0; e < 3; e++) {
      const a = indices[t * 3 + e];
      const b = indices[t * 3 + ((e + 1) % 3)];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const other = byEdge.get(key);
      if (other === undefined) byEdge.set(key, t);
      else { adjacency[t].push(other); adjacency[other].push(t); }
    }
  }
  return adjacency;
}

/**
 * Steeper than this and a face is a wall rather than a floor.
 *
 * The number is |nz| of the face normal, so it is the cosine of the tilt from
 * horizontal: 0.25 is 75.5°. A 45° chamfer face is a floor — the cutter can run
 * over it — and anything approaching vertical is not.
 */
const WALL_COS = 0.25;

/**
 * XY footprint of the given faces, as closed loops in setup space.
 * This is the shape a strategy's include/avoid filter works against.
 *
 * **A wall casts no shadow.** Its projection is a line, so the honest area of a
 * picked vertical face is zero — and that is what came back: picking the riser
 * of a step, or the walls of a pocket, produced no loops at all. `avoid` then
 * kept the cutter out of nowhere, and `include` was worse than useless, because
 * an empty include list read downstream as "no restriction" and machined the
 * whole part (see engine/regions.js). Both silently. On `clamp1.stl` the five
 * vertical faces of fourteen resolved to nothing, and a sixth — near-vertical —
 * to 2mm² of hairline sliver that the tool-radius offset then wiped out.
 *
 * So a wall is given the width it is machined at instead: `wallBand` either
 * side of the line it projects to. The caller sizes that, because it depends on
 * what the region *means* — a wall you are machining is reached by a cutter
 * whose centre stands off it, and a wall you are avoiding is one the cutter must
 * stay clear of. See app/regions-ui.js.
 *
 * @param options.wallBand half-width for near-vertical triangles; 0 keeps the
 *   old area-only behaviour, which is what a caller measuring a *shadow* wants
 */
export function faceFootprint(mesh, faces, faceIds, { wallBand = 0 } = {}) {
  const { positions, indices } = mesh;
  const loops = [];
  const walls = [];
  for (const id of faceIds) {
    for (const t of faces[id] ?? []) {
      const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
      const tri = [
        [positions[a], positions[a + 1], positions[a + 2]],
        [positions[b], positions[b + 1], positions[b + 2]],
        [positions[c], positions[c + 1], positions[c + 2]],
      ];
      // The geometric normal, not the mesh's: a smoothed vertex normal says
      // what the surface looks like, and this question is about what the
      // triangle covers.
      if (wallBand > 0 && Math.abs(triangleCosZ(tri)) < WALL_COS) {
        walls.push(longestProjectedSpan(tri));
        continue;
      }
      const loop = projectTriangleBand(tri, -Infinity, Infinity);
      if (loop) loops.push(loop);
    }
  }
  if (walls.length) loops.push(...bufferOpenPaths(chainSpans(walls), wallBand));
  return loops.length ? unionLoops(loops) : [];
}

/**
 * Join wall spans end to end into polylines, dropping the duplicates.
 *
 * A wall of a finely tessellated part is thousands of slivers, each a span a few
 * hundredths of a millimetre long, and the offsetter is run once per path: a
 * 35,000-triangle face took over a minute to give its footprint, a hang in the
 * Generate that asked for it. The spans of one wall lie end to end, so one
 * polyline replaces a thousand of them and the band is the same shape.
 *
 * @param spans [[x0, y0, x1, y1], …]
 * @returns flat [x, y, x, y, …] polylines
 */
function chainSpans(spans) {
  const key = (x, y) => `${Math.round(x * 1e4)},${Math.round(y * 1e4)}`;
  const seen = new Set();
  const segs = [];
  for (const [x0, y0, x1, y1] of spans) {
    const a = key(x0, y0), b = key(x1, y1);
    if (a === b) continue;
    const id = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(id)) continue;
    seen.add(id);
    segs.push([x0, y0, x1, y1, a, b]);
  }
  const at = new Map();                     // endpoint -> the spans that have it
  segs.forEach((sg, i) => {
    for (const k of [sg[4], sg[5]]) { if (!at.has(k)) at.set(k, []); at.get(k).push(i); }
  });
  const used = new Uint8Array(segs.length);
  const out = [];
  // the next unused span at an endpoint, and the end of it that is not that endpoint
  const step = (k) => {
    for (const i of at.get(k) ?? []) {
      if (used[i]) continue;
      used[i] = 1;
      const sg = segs[i];
      return sg[4] === k ? [sg[2], sg[3], sg[5]] : [sg[0], sg[1], sg[4]];
    }
    return null;
  };
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const sg = segs[i];
    const line = [sg[0], sg[1], sg[2], sg[3]];
    // grow from the far end, then from the near one
    for (const [grow, k0] of [[(x, y) => line.push(x, y), sg[5]], [(x, y) => line.unshift(x, y), sg[4]]]) {
      let k = k0;
      for (let next = step(k); next; next = step(k)) { grow(next[0], next[1]); k = next[2]; }
    }
    out.push(line);
  }
  return out;
}

/** |nz| of a triangle's own normal — 1 flat, 0 vertical. */
function triangleCosZ([p, q, s]) {
  const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2];
  const vx = s[0] - p[0], vy = s[1] - p[1], vz = s[2] - p[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  return len > 0 ? nz / len : 0;
}

/**
 * The line a wall triangle projects to: its two projected corners furthest
 * apart. The third lies on that line to within the sliver's own width, which is
 * what being a wall means.
 */
function longestProjectedSpan([p, q, s]) {
  const flat = [[p[0], p[1]], [q[0], q[1]], [s[0], s[1]]];
  let best = [0, 1];
  let far = -1;
  for (const [i, j] of [[0, 1], [1, 2], [2, 0]]) {
    const d = Math.hypot(flat[i][0] - flat[j][0], flat[i][1] - flat[j][1]);
    if (d > far) { far = d; best = [i, j]; }
  }
  return [flat[best[0]][0], flat[best[0]][1], flat[best[1]][0], flat[best[1]][1]];
}

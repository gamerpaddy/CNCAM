// Z-plane slicing: mesh × (z = const) → closed 2D loops.
// Segments are oriented by the triangle normal (t = n × ẑ), so on a mesh with
// consistent outward winding, outer loops come out CCW and holes CW — which is
// what clipper.js's non-zero fill expects. Loops are in CNCAM flat format
// [x0, y0, x1, y1, ...], implicitly closed.

const QUANT = 1e-3; // endpoint stitch tolerance (mm)
/** How far apart two ends may be and still be one, where a cell's edge runs between them, mm. */
const SAME = QUANT / 4;
/** Cells along Y in one number with cells along X. */
const ROW = 2 ** 27;

export function sliceMeshZ(mesh, z) {
  const { positions, indices } = mesh;
  const segments = [];

  for (let t = 0; t < indices.length; t += 3) {
    const pts = [];
    for (let e = 0; e < 3; e++) {
      const a = indices[t + e] * 3;
      const b = indices[t + ((e + 1) % 3)] * 3;
      const za = positions[a + 2], zb = positions[b + 2];
      if ((za < z) === (zb < z)) continue; // edge doesn't cross the plane
      const f = (z - za) / (zb - za);
      pts.push([
        positions[a] + (positions[b] - positions[a]) * f,
        positions[a + 1] + (positions[b + 1] - positions[a + 1]) * f,
      ]);
    }
    if (pts.length !== 2) continue;

    // orient the segment along t = n_tri × ẑ = (ny, -nx)
    const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
    const abx = positions[b] - positions[a], aby = positions[b + 1] - positions[a + 1], abz = positions[b + 2] - positions[a + 2];
    const acx = positions[c] - positions[a], acy = positions[c + 1] - positions[a + 1], acz = positions[c + 2] - positions[a + 2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const dx = pts[1][0] - pts[0][0], dy = pts[1][1] - pts[0][1];
    if (dx * ny - dy * nx < 0) pts.reverse();
    segments.push(pts);
  }
  return stitch(segments);
}

/**
 * Which ends are one point: a number for each place, the same for every end at it.
 *
 * By the cell it falls in, and by the cells beside that one where it falls near
 * their edge. Two triangles that share an edge work out where it crosses the plane
 * from either end of it, and the answers differ in the last bit; rounded, that is
 * nothing, unless the place is exactly half way between two cells. On a part drawn
 * in round numbers it often is: a 70mm wall 8mm high cut at 0.01 is crossed at
 * 0.0875, and the outline of the whole part was dropped for it.
 */
function placeFinder() {
  const cells = new Map();
  const places = [];
  return (p) => {
    const i = Math.round(p[0] / QUANT);
    const j = Math.round(p[1] / QUANT);
    const own = cells.get(i * ROW + j);
    if (own !== undefined) return own;
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        const id = cells.get((i + di) * ROW + j + dj);
        if (id === undefined) continue;
        const [x, y] = places[id];
        if (Math.abs(x - p[0]) <= SAME && Math.abs(y - p[1]) <= SAME) return id;
      }
    }
    cells.set(i * ROW + j, places.length);
    places.push(p);
    return places.length - 1;
  };
}

/**
 * Chain segments into closed loops by endpoint matching. Prefers following
 * segment direction (keeps orientation); falls back to reversed segments so
 * meshes with imperfect winding still stitch. Open chains are dropped.
 */
function stitch(segments) {
  const placeOf = placeFinder();
  const ends = segments.map((seg) => [placeOf(seg[0]), placeOf(seg[1])]);
  const adjacency = new Map(); // place -> [{ seg, end }], `seg` its number
  ends.forEach((pair, seg) => pair.forEach((place, end) => {
    if (!adjacency.has(place)) adjacency.set(place, []);
    adjacency.get(place).push({ seg, end });
  }));

  const used = new Uint8Array(segments.length);
  const loops = [];

  for (let seed = 0; seed < segments.length; seed++) {
    if (used[seed]) continue;
    used[seed] = 1;
    const loop = [segments[seed][0]];
    const start = ends[seed][0];
    let tip = segments[seed][1];
    let at = ends[seed][1];

    while (at !== start) {
      const candidates = (adjacency.get(at) ?? []).filter((c) => !used[c.seg]);
      // prefer a segment that starts here (forward direction)
      const next = candidates.find((c) => c.end === 0) ?? candidates[0];
      if (!next) break; // open chain — drop
      used[next.seg] = 1;
      loop.push(tip);
      tip = segments[next.seg][1 - next.end];
      at = ends[next.seg][1 - next.end];
    }

    if (loop.length >= 3 && at === start) {
      const flat = new Array(loop.length * 2);
      for (let i = 0; i < loop.length; i++) {
        flat[i * 2] = loop[i][0];
        flat[i * 2 + 1] = loop[i][1];
      }
      loops.push(flat);
    }
  }
  return loops;
}

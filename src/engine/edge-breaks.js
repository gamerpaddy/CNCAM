// The chamfers that are drawn on the part: which edges have one, how wide, at what
// angle.
//
// A chamfer is a small flat face leaning between a level one and a wall. Seen as a
// slope it is a surface to finish, and a ball going back and forth over a millimetre
// of it round a whole plate took six minutes; a chamfer mill run once along the edge
// takes seconds and leaves the face it was drawn with. Seen as nothing, a chamfer
// pass measured the edge from what the chamfer had left of the top and cut a second
// one inside it. Both start with knowing that it is there.
//
// Read from the triangles. The faces of one chamfer all lean by the same angle and
// all run from the same height to the same height, whichever way they look and
// however many there are, so that is what they are gathered by.

import { surfaceProbe } from '../geom/heightmap.js';

/** The widest one that is an edge break, seen from above, mm. Wider is a face of its own. */
export const WIDEST_BREAK = 4;
/** The narrowest worth a cutter, mm. */
const NARROWEST_BREAK = 0.1;
/** Two heights are one, mm, and two angles are one, degrees. */
const SAME_HEIGHT = 0.01;
const SAME_ANGLE = 1;
/** How far past its edges a face is looked at to see what it lies between, mm. */
const BESIDE = 0.1;
/** The room the tip of the cutter needs under the chamfer, mm: a wall, not a floor. */
const ROOM_UNDER = 0.35;

/**
 * @param mesh the part, in the setup's own space
 * @param options.z only those whose top edge is at this height
 * @param options.slopes the leaning faces when they have been found already; see
 *   slopedFaces
 * @returns [{ z, bottom, width, angle, plan, length, faces }], the highest first: `z`
 *   the edge it breaks, `bottom` where the wall under it starts, `width` seen from
 *   above, `angle` the lean of the face from level in degrees, `plan` its area seen
 *   from above in mm², `length` how far it runs, near enough, and `faces` which of
 *   `slopes` it is made of
 */
export function drawnChamfers(mesh, { z = null, slopes = slopedFaces(mesh) } = {}) {
  const found = [];
  const surface = surfaceProbe(mesh);
  for (const face of slopes) {
    if (z != null && Math.abs(face.hi - z) > SAME_HEIGHT) continue;
    if (face.angle < 20 || face.angle > 75) continue;
    const width = (face.hi - face.lo) / Math.tan((face.angle * Math.PI) / 180);
    if (width > WIDEST_BREAK || width < NARROWEST_BREAK) continue;
    // Level above it and a wall below. A face at the foot of a wall leans the same way
    // and lies between the same two heights as one on an edge, and there is no cutter
    // that comes down on it from the side.
    const up = (face.hi - face.cz) / (face.hi - face.lo) * width + BESIDE;
    const down = width - up + 2 * BESIDE;
    const over = surface(face.cx - face.dx * up, face.cy - face.dy * up);
    const under = surface(face.cx + face.dx * down, face.cy + face.dy * down);
    if (over > face.hi + SAME_HEIGHT || over < face.hi - ROOM_UNDER || under > face.lo - ROOM_UNDER) continue;
    const same = found.find((c) => Math.abs(c.z - face.hi) <= SAME_HEIGHT
      && Math.abs(c.bottom - face.lo) <= SAME_HEIGHT && Math.abs(c.angle - face.angle) <= SAME_ANGLE);
    if (same) { same.plan += face.plan; same.faces.push(face); }
    else {
      found.push({
        z: face.hi, bottom: face.lo, width, angle: face.angle, plan: face.plan, faces: [face],
      });
    }
  }
  for (const c of found) c.length = c.plan / c.width;
  return found.sort((a, b) => b.z - a.z);
}

/**
 * Every face that leans, and is not under another, a triangle at a time: `{ angle, lo,
 * hi, plan, cx, cy, cz, dx, dy }` — the angle from level in degrees, `plan` its area
 * seen from above, its middle, and which way down is, as a unit vector.
 *
 * "Not under another" is asked of the surface itself — the highest one is read at the
 * middle of the triangle — and not of its winding, which nothing here trusts: a part
 * mirrored by a setup's orientation has every triangle turned inside out.
 *
 * @param options.from,to the angles that count, degrees
 * @param options.most read no more than about this many triangles, each then standing
 *   for the ones passed over. A chamfer is a handful of triangles that are all there,
 *   so a caller after chamfers does not set it.
 */
export function slopedFaces(mesh, { from = 2, to = 88, most = Infinity } = {}) {
  const { positions, indices } = mesh;
  const count = indices.length / 3;
  const stride = Math.max(1, Math.floor(count / most));
  const probe = surfaceProbe(mesh);
  const out = [];
  for (let t = 0; t < count; t += stride) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const size = Math.hypot(nx, ny, nz);
    if (!(size > 1e-12)) continue;
    const angle = (Math.acos(Math.min(1, Math.abs(nz) / size)) * 180) / Math.PI;
    if (angle < from || angle > to) continue;
    const cx = (positions[a] + positions[b] + positions[c]) / 3;
    const cy = (positions[a + 1] + positions[b + 1] + positions[c + 1]) / 3;
    const cz = (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3;
    if (Math.abs(probe(cx, cy) - cz) > 0.05) continue;
    // the side of the triangle that looks up leans the way it goes down
    const side = Math.sign(nz) / Math.hypot(nx, ny);
    out.push({
      angle, cx, cy, cz, dx: nx * side, dy: ny * side,
      lo: Math.min(positions[a + 2], positions[b + 2], positions[c + 2]),
      hi: Math.max(positions[a + 2], positions[b + 2], positions[c + 2]),
      plan: (Math.abs(nz) / 2) * stride,
    });
  }
  return out;
}

// Drilled holes, closed over for the passes that mill the rest of the part.
//
// A roughing pass has no idea that a hole is going to be drilled. It is a way down that
// the cutter fits, so it goes down it — with a ⌀5 cutter into every ⌀6 on the plate, a
// helix each, ten times as long as the drill takes — and a finishing ball does the same
// after it, into holes that nothing has opened yet. The answer in a shop is to cap the
// holes in the model before the milling is programmed, and this is that: a disc over the
// mouth of each one, on the copy of the part the strategy is given. Everything that
// reads the part from above, which every milling strategy does one way or another, then
// goes over a hole as over the surface it is in.

import { computeBounds, flatLevels } from '../geom/mesh.js';
import { findHoles } from './strategies/drill.js';

/** The milling strategies that can be told to leave the drilled holes. */
export const LEAVES_DRILLED = new Set([
  'contour2d', 'pocket', 'clear2d', 'adaptive', 'parallel3d', 'scallop', 'waterline', 'pencil',
]);

/** A hole this much over the size asked for is still that size, mm. */
const OVER = 0.05;
/** How near a level face a mouth has to be found to be in it, mm: the scan halves its way to a hundredth. */
const IN_THE_FACE = 0.03;
/** The disc reaches this far over the rim, so that no sliver of the hole shows beside it, mm. */
const LAP = 0.02;
const SIDES = 48;

/** mesh → Map(diameter → capped mesh): every operation of a setup asks for the same one */
const kept = new WeakMap();

/**
 * The part with every round hole up to this diameter closed at its mouth.
 *
 * @param mesh the part, in the setup's own space
 * @param upTo the largest diameter that is drilled, mm
 * @returns the mesh itself when it has no such hole
 */
export function capHoles(mesh, upTo) {
  if (!(upTo > 0) || !mesh?.positions?.length) return mesh;
  const known = kept.get(mesh) ?? new Map();
  if (!known.has(upTo)) known.set(upTo, capped(mesh, upTo));
  kept.set(mesh, known);
  return known.get(upTo);
}

function capped(mesh, upTo) {
  const bounds = computeBounds(mesh.positions);
  const holes = findHoles(mesh, { topZ: bounds.max[2], bottomZ: bounds.min[2], bounds })
    .filter((h) => h.r * 2 <= upTo + OVER);
  if (!holes.length) return mesh;
  // Level with the face the hole is in, to the last digit: a hundredth above it and the
  // cap is one more level for the roughing to stop at and a bump for the ball to climb.
  const levels = flatLevels(mesh);
  const mouthOf = (h) => {
    const near = levels.filter((l) => Math.abs(l.z - h.top) <= IN_THE_FACE)
      .sort((a, b) => Math.abs(a.z - h.top) - Math.abs(b.z - h.top))[0];
    return near ? near.z : h.top - IN_THE_FACE;   // on a slope, just under where the rim is whole
  };
  const points = [];
  const faces = [];
  const base = mesh.positions.length / 3;
  for (const h of holes) {
    const z = mouthOf(h);
    const centre = base + points.length / 3;
    points.push(h.cx, h.cy, z);
    for (let i = 0; i < SIDES; i++) {
      const a = (2 * Math.PI * i) / SIDES;
      // measured to the middle of a side, so that the flats clear the rim too
      const r = (h.r + LAP) / Math.cos(Math.PI / SIDES);
      points.push(h.cx + r * Math.cos(a), h.cy + r * Math.sin(a), z);
      faces.push(centre, centre + 1 + i, centre + 1 + ((i + 1) % SIDES));
    }
  }
  const positions = new Float32Array(mesh.positions.length + points.length);
  positions.set(mesh.positions);
  positions.set(points, mesh.positions.length);
  const indices = new Uint32Array(mesh.indices.length + faces.length);
  indices.set(mesh.indices);
  indices.set(faces, mesh.indices.length);
  return { ...mesh, positions, indices };
}

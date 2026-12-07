// Face picking: turn viewport clicks into an operation's machining regions.
//
// Pick mode is app state, not document state — it is a transient way of
// editing, so it lives here and is cleared whenever the selection changes.
// Clicks toggle, so clicking a picked face again removes it.
//
// Face groups are derived from the mesh and cached per model: recovering them
// walks the whole adjacency graph, which is far too slow to redo on every click.

import {
  buildFaces, buildEdges, faceFootprint, edgeFootprint, edgePolylines, edgeAtPoint,
} from '../geom/faces.js';
import { fixtureKeepouts, resolveFixtures } from '../engine/fixtures.js';
import { clearedStack, deductedBefore } from '../engine/rest.js';
import { depthLevelsFor } from '../engine/stock.js';
import { regionReachFor, POINT_OPS } from '../engine/op-reach.js';
import { offsetLoops, unionWithHoles, unionLoops } from '../geom/clipper.js';

export const PICK_MODES = ['include', 'avoid'];

/**
 * What a click selects. Faces are the default because most operations are
 * about a surface; edges exist because chamfering is not — it is about the line
 * between two surfaces, and picking the face to get its whole boundary breaks
 * twelve corners when the part wanted three.
 */
export const PICK_KINDS = ['face', 'edge'];

export const PICK_KIND_LABELS = {
  face: 'Faces',
  edge: 'Edges',
};

/**
 * How wide a picked edge's region is, either side of the line.
 *
 * The tool centre stands off the edge by the operation's own offset, so the
 * band has to reach at least that far or the pass it is meant to select falls
 * outside it. Chamfer grows the include region by its offset already (see
 * strategies/chamfer.js), so this only has to be wide enough not to be a
 * rounding error on a coarse mesh.
 */
const EDGE_BAND = 0.25;

/**
 * The hair that keeps a wall's band off its own boundary.
 *
 * Eroding a 2r band by r leaves the centres exactly a radius from the wall —
 * which is exactly where the pass that machines it runs, and exactly the edge
 * of the area the strategy has to cut. Two regions that meet along a line
 * intersect in a line, and a line has no area: picking the wall of a pocket
 * with a ⌀12 cutter cut the one level above the part and nothing below it,
 * where the unrestricted pass runs the full depth. So the band is opened by a
 * hair past what touches the wall, and the tangent ring falls inside it.
 * Measured on the test plate: the threshold is 2r + stock-to-leave + 0.02, for
 * every allowance tried.
 */
const WALL_TANGENCY = 0.1;

const OVERLAY_COLORS = { include: 0x62b681, avoid: 0xd2625b };

const faceCache = new Map(); // modelId -> { mesh, groups }

export function facesFor(modelId, mesh) {
  const cached = faceCache.get(modelId);
  if (cached && cached.mesh === mesh) return cached.groups;
  const groups = buildFaces(mesh);
  faceCache.set(modelId, { mesh, groups });
  return groups;
}

const edgeCache = new Map(); // modelId -> { mesh, edges }

/** The creases, built from the faces and cached the same way and for the same
 * reason: it is an adjacency walk, and a click must not pay for one. */
export function edgesFor(modelId, mesh) {
  const cached = edgeCache.get(modelId);
  if (cached && cached.mesh === mesh) return cached.edges;
  const { faces, faceOfTriangle } = facesFor(modelId, mesh);
  const edges = buildEdges(mesh, faces, faceOfTriangle);
  edgeCache.set(modelId, { mesh, edges });
  return edges;
}

export function invalidateFaces(modelId) {
  if (modelId) { faceCache.delete(modelId); edgeCache.delete(modelId); } else {
    faceCache.clear();
    edgeCache.clear();
  }
}

/**
 * Region entries are { modelId, faceId } or { modelId, edgeId }; compared by
 * value, not identity. A face 3 and an edge 3 are different things, so the key
 * has to carry which — comparing on the number alone would have picking an edge
 * silently remove a face.
 */
function sameRef(a, b) {
  return a.modelId === b.modelId && a.faceId === b.faceId && a.edgeId === b.edgeId;
}

/**
 * What a face is, well enough to know it again: its triangle count and its area.
 *
 * A pick is stored as a face *number*, and the numbers are the order the face
 * recovery happened to find the faces in. Change the recovery (it has been
 * improved more than once), edit the part, or import its next revision, and
 * number 17 is a different face — or none. The pick used to follow the number in
 * silence, so "machine only this face" became "machine only some other face", or,
 * with no face 17 left, no restriction at all. The signature is what says the
 * number still means what it did.
 */
export function faceSignature(mesh, tris) {
  const { positions, indices } = mesh;
  let area = 0;
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  return `${tris.length}:${area.toFixed(1)}`;
}

const staleCache = new WeakMap(); // ref -> { mesh, stale }

/**
 * Whether a pick points at something that is no longer there: a face or edge
 * number the model has not got, or a face that is not the one that was picked.
 * A model that has gone altogether is a different problem, reported on its own
 * (op-status.js).
 */
export function pickIsStale(doc, ref) {
  const mesh = doc.meshes.get(ref.modelId);
  if (!mesh) return false;
  const cached = staleCache.get(ref);
  if (cached && cached.mesh === mesh) return cached.stale;
  let stale = false;
  if (ref.edgeId != null) {
    stale = !edgesFor(ref.modelId, mesh).edges[ref.edgeId];
  } else if (ref.faceId != null) {
    const tris = facesFor(ref.modelId, mesh).faces[ref.faceId];
    // a pick made before faces carried a signature has only the number to go by
    stale = !tris || (ref.sig != null && ref.sig !== faceSignature(mesh, tris));
  }
  staleCache.set(ref, { mesh, stale });
  return stale;
}

/**
 * Toggle whatever the click landed on in the op's region list.
 * A pick can only be in one list, so adding to one drops it from the other.
 *
 * @param kind 'face' | 'edge'
 */
export function togglePicked(doc, op, mode, hit, kind = 'face') {
  const mesh = doc.meshes.get(hit.modelId);
  if (!mesh) return null;

  let ref = null;
  if (kind === 'edge') {
    const { edgeOfSegment } = edgesFor(hit.modelId, mesh);
    const at = hit.localPoint ?? hit.point;
    const edgeId = at ? edgeAtPoint(mesh, edgeOfSegment, hit.triangleIndex, at) : null;
    // Clicking the middle of a face in edge mode is not a request for one of
    // its far corners — it is a miss, and saying so beats guessing.
    if (edgeId == null) return { missed: true };
    ref = { modelId: hit.modelId, edgeId };
  } else {
    const { faceOfTriangle } = facesFor(hit.modelId, mesh);
    const faceId = faceOfTriangle[hit.triangleIndex];
    if (faceId === undefined || faceId < 0) return null;
    ref = { modelId: hit.modelId, faceId, sig: faceSignature(mesh, facesFor(hit.modelId, mesh).faces[faceId]) };
  }

  const other = mode === 'include' ? 'avoid' : 'include';
  const list = (op.regions[mode] ?? []).filter((x) => !sameRef(x, ref));
  const added = list.length === (op.regions[mode] ?? []).length;

  doc.updateItem(op.regions, {
    [mode]: added ? [...list, ref] : list,
    [other]: (op.regions[other] ?? []).filter((x) => !sameRef(x, ref)),
  }, added ? `add ${mode} ${kind}` : `remove ${mode} ${kind}`);

  return { faceId: ref.faceId, edgeId: ref.edgeId, kind, added };
}

/** All triangle indices for a mode's picked faces, grouped by model. */
function trianglesByModel(doc, op, mode) {
  const byModel = new Map();
  for (const ref of op.regions?.[mode] ?? []) {
    if (ref.faceId == null) continue;
    const mesh = doc.meshes.get(ref.modelId);
    if (!mesh) continue;
    const { faces } = facesFor(ref.modelId, mesh);
    const tris = faces[ref.faceId];
    if (!tris) continue;
    if (!byModel.has(ref.modelId)) byModel.set(ref.modelId, { mesh, triangles: [] });
    // not push(...tris): one flat face of a big mesh is more triangles than a
    // call can take as arguments
    const into = byModel.get(ref.modelId).triangles;
    for (let i = 0; i < tris.length; i++) into.push(tris[i]);
  }
  return byModel;
}

/**
 * The picked edges as 3D line segments, grouped by model.
 *
 * Drawn as lines rather than as the triangles either side of them, because the
 * triangles either side are the *faces* — highlighting those would make an edge
 * pick look exactly like two face picks, which is the one thing the mode exists
 * to distinguish.
 */
function edgeLinesByModel(doc, op, mode) {
  const byModel = new Map();
  for (const ref of op.regions?.[mode] ?? []) {
    if (ref.edgeId == null) continue;
    const mesh = doc.meshes.get(ref.modelId);
    if (!mesh) continue;
    const { edges } = edgesFor(ref.modelId, mesh);
    const edge = edges[ref.edgeId];
    if (!edge) continue;
    if (!byModel.has(ref.modelId)) byModel.set(ref.modelId, { mesh, points: [] });
    const { points } = byModel.get(ref.modelId);
    for (const [a, b] of edge.segments) {
      points.push(
        mesh.positions[a * 3], mesh.positions[a * 3 + 1], mesh.positions[a * 3 + 2],
        mesh.positions[b * 3], mesh.positions[b * 3 + 1], mesh.positions[b * 3 + 2],
      );
    }
  }
  return byModel;
}

/** Repaint region overlays for the selected operation (or clear them). */
export function syncRegionOverlays(doc, viewport) {
  viewport.clearRegionOverlays();
  if (doc.selection?.kind !== 'op') return;
  const op = doc.findSelected();
  if (!op?.regions) return;

  for (const mode of PICK_MODES) {
    for (const [modelId, { mesh, triangles }] of trianglesByModel(doc, op, mode)) {
      viewport.setRegionOverlay(`${mode}:${modelId}`, modelId, mesh, triangles,
        OVERLAY_COLORS[mode]);
    }
    for (const [modelId, { points }] of edgeLinesByModel(doc, op, mode)) {
      viewport.setEdgeOverlay(`${mode}-edge:${modelId}`, modelId, points,
        OVERLAY_COLORS[mode]);
    }
  }
}

/**
 * Resolve an op's picked faces into 2D loops for the generator.
 * `transform` maps model space into setup space, so regions land in the same
 * frame as the toolpaths.
 */
/**
 * What the operations above this one in the same setup have already cleared.
 *
 * Read off their generated toolpaths, so it says what the program *does* rather
 * than what the settings imply. Two consequences, both of them deliberate:
 *
 *   * An operation with no toolpath yet contributes nothing, and the pass is
 *     generated as though it were first — which is the old behaviour, and the
 *     safe direction to fail in.
 *   * Regenerating one operation after changing an earlier one is not enough;
 *     the later one has to be regenerated too. Generation does them in order
 *     for exactly this reason — see actions/program.js.
 *
 * Disabled operations are skipped, because a disabled operation is not going to
 * run and its ground is still standing.
 */
function clearedByEarlier(doc, op, setup, mesh, tool, stock) {
  if (!setup) return [];
  const earlier = [];
  // Which passes count is rest.js's to say: all of them with rest machining
  // on, and the facing ones regardless for a roughing pass.
  for (const previous of deductedBefore(op, setup.operations)) {
    const cl = doc.toolpaths.get(previous.id);
    const previousTool = doc.project.tools.find((t) => t.id === previous.toolId);
    if (cl && previousTool) earlier.push({ cl, tool: previousTool });
  }
  if (earlier.length === 0) return [];
  // One area per depth this operation is going to cut at, because how much has
  // already come off depends entirely on how deep you ask. Asking once, at the
  // operation's own Bottom Z, was the whole of the old fault: at the bottom of
  // a part nothing has been cleared but the margin outside it, so the deduction
  // was a ring round the outside and every shallow level — where the earlier
  // pass really had taken everything — got none. Switching rest machining on
  // then made the program *longer*, because the pass had to route round that
  // ring at each level: measured on the step plate, an identical ⌀12 pass
  // repeated with rest machining on cut 11054mm against the 6310mm of the pass
  // it was supposed to be cleaning up after.
  // …at the levels the strategy will really cut at, which for an adaptive pass
  // include the fine levels of its step-up passes: those above the first level
  // it cuts itself are where a facing pass is what has been cleared.
  const params = op.params;
  const levels = new Set(depthLevelsFor(params, mesh, tool));
  const step = Math.round(Math.max(0, params.stepUp ?? 0) * tool.diameter * 1000) / 1000;
  if (op.type === 'adaptive' && step > 0.05) {
    for (const z of depthLevelsFor({ ...params, stepdown: step }, mesh, tool)) levels.add(z);
  }
  return clearedStack(earlier, [...levels], { tolerance: op.params.tolerance ?? 0.01, stock });
}

/**
 * How wide the band round a picked wall has to be, for each list.
 *
 * A wall projects to a line, so it only becomes a region once it has a width —
 * and the right width is not the same for the two lists, because
 * `engine/regions.js` adjusts them in opposite directions.
 *
 *   include is eroded by the tool radius, because the usual picked face is one
 *     the cutter runs *over*. A wall is one it runs *beside*: the centres that
 *     machine it are the ones within a radius of it. Half-width 2r erodes to
 *     exactly that, so "cut only along this step" means the cutter may be
 *     anywhere it touches the step and nowhere else.
 *
 *   avoid is grown by the tool radius, which is already the whole adjustment a
 *     keep-out needs — the cutter then clears the wall by whatever the band
 *     itself is. A hair is enough, and the same hair a picked edge uses.
 *
 * The erosion is what makes 2r right, so a pass that *grows* the include list
 * instead is not entitled to it. A chamfer stands its cutter off the edge of
 * what was picked and grows the region by that standoff (see
 * engine/op-reach.js), and 2r there is 2r of slack: a ⌀12 chamfer mill on a
 * pocket wall selected a band twelve millimetres either side of it, caught the
 * rim of a hole 5mm away in the pocket's own pick, and chamfered a hole nobody
 * had asked for. Marking the line is all such a pass needs from the band.
 */
function wallBandFor(mode, includeGrow, params) {
  if (!(mode === 'include' && includeGrow < 0)) return EDGE_BAND;
  // The pass that machines a wall does not run with its axis a radius from it:
  // it stands off by whatever it is leaving on as well. Both distances have to
  // be inside the band, or the one ring that touches the wall is the one ring
  // the erosion drops. See WALL_TANGENCY.
  const allowance = Math.max(0, params?.stockToLeave ?? 0);
  return Math.max(includeGrow * -2 + allowance + WALL_TANGENCY, EDGE_BAND);
}

/**
 * A region with no area, standing for a pick that has none.
 *
 * "Machine only here" with nothing resolved from "here" is no restriction at
 * all as far as the engine can tell, because an empty include list is how a
 * program with no picks looks — so a face that came to no footprint (every
 * triangle of it edge-on or degenerate) machined the whole part, which is the
 * one thing a pick may not do. A list with this in it is not empty, and nothing
 * can be inside it, so the pass cuts nothing and says the picks have no
 * footprint: see engine/regions.js regionRefusal.
 */
const NOTHING = [0, 0, 0, 0, 0, 0];

/**
 * What a picked region encloses, for an operation that works at points.
 *
 * A drill, a bore or a thread mill is not confined to a face by running over it;
 * it is asked whether a hole's centre is in it, and a hole is picked by its wall,
 * which is a ring, or by the face it is drilled in, which has the hole cut out of
 * it. Neither has the hole's centre in its area. The area enclosed does: the disc
 * inside a ring, the face with its holes filled. See engine/regions.js
 * regionAllowsPoint.
 */
function enclosedBy(loops) {
  const outers = unionWithHoles(loops).map((piece) => piece.outer);
  return outers.length > 1 ? unionLoops(outers) : outers;
}

export function resolveRegions(doc, op, transformMeshFn, setup = null, tool = null, mesh = null,
  stock = null) {
  // `edgePaths` is the picked edges as they are — polylines in space, in
  // machining order. The three loop lists are filters, and a filter is flat by
  // nature; an operation that runs *along* what was picked needs the height too.
  // See geom/faces.js:edgePolylines.
  const out = {
    include: [], avoid: [], cleared: [], edgePaths: [],
  };
  let any = false;
  // What this operation's cutter reaches, which is what every list below is
  // sized against — see engine/op-reach.js.
  const { cutRadius, includeGrow } = regionReachFor(op, tool);
  const tolerance = op.params?.tolerance ?? 0.01;
  const atPoints = POINT_OPS.has(op.type);

  const cleared = clearedByEarlier(doc, op, setup, mesh, tool, stock);
  if (cleared.length) { out.cleared.push(...cleared); any = true; }

  // The setup's clamps are already in setup space — they were measured off the
  // machine, not derived from the model — so they go straight in. They apply to
  // every operation: a clamp does not care which pass is running.
  //
  // What it is not is a face on the part. Every keep-out is grown downstream by
  // how far the operation *cuts* from its axis, which is the right question to
  // ask of a surface that must come out unmachined and the wrong one to ask of
  // a lump of steel bolted to the table: a clamp stands proud of the work, and
  // what has to miss it is the whole cutter, cone or no cone. So the difference
  // between the two is added here, where both numbers are known. It is zero for
  // every strategy whose cutter takes material off at its full radius, which is
  // all of them but the chamfer.
  const body = Math.max(0, (tool?.diameter ?? 0) / 2);
  // An imported vice or chuck keeps the tool out of what stands above the
  // bottom of the stock — its jaws, not the bed the part is sitting on. See
  // engine/fixtures.js fixtureKeepouts.
  const clamps = fixtureKeepouts(
    resolveFixtures(setup?.fixtures, doc.fixtureMeshes), stock?.min?.[2] ?? -Infinity,
  );
  if (clamps.length) {
    out.avoid.push(...(body > cutRadius + 1e-9
      ? offsetLoops(clamps, body - cutRadius, tolerance)
      : clamps));
    any = true;
  }

  if (!op.regions) return any ? out : null;

  for (const mode of PICK_MODES) {
    const byModel = new Map();
    for (const ref of op.regions[mode] ?? []) {
      if (!byModel.has(ref.modelId)) byModel.set(ref.modelId, { faceIds: [], edgeIds: [] });
      const entry = byModel.get(ref.modelId);
      if (ref.edgeId != null) entry.edgeIds.push(ref.edgeId);
      else if (ref.faceId != null) entry.faceIds.push(ref.faceId);
    }
    for (const [modelId, { faceIds, edgeIds }] of byModel) {
      const mesh = doc.meshes.get(modelId);
      if (!mesh) continue;
      // One placement, or several: a setup with copies of the part has the same
      // pick on every one of them — the face is picked once, on the original, and
      // every copy has it. The copies' meshes share the original's vertex order,
      // so the same face and edge ids index them.
      for (const placed of [].concat(transformMeshFn(mesh))) {
        if (faceIds.length) {
          const { faces } = facesFor(modelId, mesh);
          const loops = faceFootprint(placed, faces, faceIds,
            { wallBand: wallBandFor(mode, includeGrow, op.params) });
          const kept = atPoints ? enclosedBy(loops) : loops;
          if (kept.length) { out[mode].push(...kept); any = true; } else if (mode === 'include') {
            out.include.push(NOTHING); any = true;
          }
        }
        if (edgeIds.length) {
          // The edges are indexed against the model's own mesh, and the band is
          // built from the *placed* one — same vertex numbering, setup-space
          // coordinates. Mixing those up puts the region where the part was
          // before the setup moved it.
          const { edges } = edgesFor(modelId, mesh);
          const loops = edgeFootprint(placed, edges, edgeIds, EDGE_BAND);
          const kept = atPoints ? enclosedBy(loops) : loops;
          if (kept.length) { out[mode].push(...kept); any = true; } else if (mode === 'include') {
            out.include.push(NOTHING); any = true;
          }
          // Only the ones picked to *machine*. An edge picked to avoid is a
          // keep-out, and a keep-out is exactly the flat band above.
          if (mode === 'include') {
            const paths = edgePolylines(placed, edges, edgeIds);
            if (paths.length) { out.edgePaths.push(...paths); any = true; }
          }
        }
      }
    }
  }
  return any ? out : null;
}

export function regionCount(op, mode) {
  return op?.regions?.[mode]?.length ?? 0;
}

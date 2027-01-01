// Where a finishing raster has any business being, and in what order to go there.
//
// A drop cutter answers everywhere the cutter hangs over the part, and a raster
// that follows the answer from one side of the box to the other does three
// things that finish nothing:
//
//   - it runs on past the edge of a face until the cutter has rolled right off
//     it: one radius at both ends of every row, and a radius' worth of rows
//     either side, 8% of the pass on a 100 x 70 plate with a ⌀6 ball;
//   - it goes down every wall it meets and up the next, a stepover apart. That is
//     the slowest way there is to finish a wall: on clamp1 a third of the pass
//     was spent on it, most of it at the plunge feed, and a wall that ran *along*
//     the rows was not touched at all;
//   - and it walks over holes.
//
// So the cutter's positions are sorted by what it rests on (geom/drop-cutter.js
// TOUCH). On a face, or on the edge between two, it is finishing. On the head of
// a wall with nothing under its own axis it is on its way past, and the row stops
// there. The rows then fall into fields, each worked from one side to the other,
// and the feet of the walls — where a field ends because the cutter has met one —
// are run along once, one radius off, which finishes the wall and the strip of
// floor the rows left beside it together.

/** What the cutter is doing at a place. */
export const DOING = { NOTHING: 0, FINISHING: 1, PASSING: 2 };

/**
 * Walk a straight line over the surface, looking closely only where the surface
 * does something: the points in between are asked for where the straight line
 * between two of them would leave it by more than the tolerance.
 *
 * Two ends that agree with their middle stand for the span. Where one end is off
 * the surface the edge between them is closed in on; where the surface jumps (a
 * flat cutter coming off a step) the path goes along at the higher level and then
 * straight down, never across the corner.
 *
 * @param probeAt s => [x, y, z | null, offLimits]
 * @param emit called with every point kept, the breaks (z null) among them
 */
export function walkLine(probeAt, length, { coarse, fine, tolerance }, emit) {
  // half of it, so that what the simplifier then takes off still fits
  const slack = tolerance / 2;
  const refine = (s0, p0, s1, p1) => {
    const z0 = p0[2];
    const z1 = p1[2];
    if (z0 === null && z1 === null) { emit(p1); return; }
    const span = s1 - s0;
    if (span <= fine) {
      if (z0 !== null && z1 !== null && Math.abs(z1 - z0) > 3 * span + slack) {
        emit(z1 < z0 ? [p1[0], p1[1], z0, p1[3]] : [p0[0], p0[1], z1, p0[3]]);
      }
      emit(p1);
      return;
    }
    const sm = (s0 + s1) / 2;
    const pm = probeAt(sm);
    if (z0 !== null && z1 !== null && pm[2] !== null && Math.abs(pm[2] - (z0 + z1) / 2) <= slack) {
      // Where all three are one height they are a floor. Anywhere else the middle
      // alone is fooled by a curve that crosses the chord there: rolling off the
      // rim of test-slope's dome it hid 0.03mm either side of itself.
      if (Math.abs(z1 - z0) < 1e-6 && Math.abs(pm[2] - z0) < 1e-6) { emit(pm); emit(p1); return; }
      const pa = probeAt((s0 + sm) / 2);
      const pb = probeAt((sm + s1) / 2);
      if (pa[2] !== null && pb[2] !== null && Math.abs(pa[2] - (z0 + pm[2]) / 2) <= slack
        && Math.abs(pb[2] - (pm[2] + z1) / 2) <= slack) {
        emit(pa); emit(pm); emit(pb); emit(p1);
        return;
      }
    }
    refine(s0, p0, sm, pm);
    refine(sm, pm, s1, p1);
  };
  let s0 = 0;
  let p0 = probeAt(0);
  emit(p0);
  const steps = Math.max(1, Math.ceil(length / coarse));
  for (let n = 1; n <= steps; n++) {
    const s1 = (length * n) / steps;
    const p1 = probeAt(s1);
    refine(s0, p0, s1, p1);
    s0 = s1;
    p0 = p1;
  }
}

/**
 * A path drawn in plan, laid over the surface chord by chord.
 *
 * @param heightAt (x, y) => [x, y, z | null, offLimits]
 * @param walk what `walkLine` takes
 * @returns the pieces it comes to, broken where there is nothing to cut; `whole`
 *   on the array says that it was not broken at all
 */
export function laidOver(plan, heightAt, walk) {
  const pieces = [];
  let path = [];
  let whole = true;
  const close = () => { if (path.length > 1) pieces.push(path); path = []; };
  for (let n = 1; n < plan.length; n++) {
    const ax = plan[n - 1][0]; const ay = plan[n - 1][1];
    const dx = plan[n][0] - ax; const dy = plan[n][1] - ay;
    const length = Math.hypot(dx, dy);
    if (length < 1e-9) continue;
    let first = true;
    walkLine((s) => heightAt(ax + (dx * s) / length, ay + (dy * s) / length), length, walk, (p) => {
      // where one chord ends the next begins, and it has been said
      const said = first && path.length > 0;
      first = false;
      if (said) return;
      if (p[2] === null) { whole = false; close(); } else path.push(p);
    });
  }
  close();
  pieces.whole = whole;
  return pieces;
}

/**
 * The surface on a grid, with what the cutter is doing at each node.
 *
 * Coarse on purpose. Nothing is cut from it: it says which side of a line to look
 * on, how steep the ground is, and roughly where the walls are, and every number
 * that reaches the path is asked of the drop cutter again.
 *
 * @returns `{ nx, ny, x0, y0, h, z, doing, done }` — `done` the height of the ground
 *   that is left out because it is finished already, where there is any
 */
export function surveySurface({ visit, box, step }) {
  const width = Math.max(1e-6, box.max[0] - box.min[0]);
  const depth = Math.max(1e-6, box.max[1] - box.min[1]);
  const h = Math.max(step / 2, Math.sqrt((width * depth) / 150_000));
  // one node more all round, so that every field is closed
  const nx = Math.ceil(width / h) + 3;
  const ny = Math.ceil(depth / h) + 3;
  const x0 = box.min[0] - h;
  const y0 = box.min[1] - h;
  const z = new Float32Array(nx * ny).fill(NaN);
  const doing = new Uint8Array(nx * ny);
  let done = null;
  for (let j = 1; j < ny - 1; j++) {
    for (let i = 1; i < nx - 1; i++) {
      const p = visit(x0 + i * h, y0 + j * h);
      const k = j * nx + i;
      if (p[2] === null) {
        if (p[4] !== undefined) (done ??= new Float32Array(nx * ny).fill(NaN))[k] = p[4];
        continue;
      }
      z[k] = p[2];
      doing[k] = visit.doing;
    }
  }
  return { nx, ny, x0, y0, h, z, doing, done };
}

/** How high what the cutter would meet at a node stands, when it is not ground to finish. */
const standing = ({ z, doing, done }, k) => (doing[k] === DOING.PASSING ? z[k] : done ? done[k] : NaN);

/**
 * How far past the edge of a face a row still has to run: half a stepover, or the
 * strip beside the last row inside is left with a cusp up to four times the one
 * asked for. Marked as the height of the face it belongs to, because the ground
 * half a stepover from an edge may be the wall above it as well as the drop.
 */
export function marginOf(survey, reach) {
  const { nx, ny, h, z, doing } = survey;
  const margin = new Float32Array(nx * ny).fill(NaN);
  const n = Math.max(1, Math.floor(reach / h + 1e-9));
  const from = [];
  for (let dj = -n; dj <= n; dj++) {
    for (let di = -n; di <= n; di++) if (di * di + dj * dj <= n * n + 1e-9 && (di || dj)) from.push([di * di + dj * dj, di, dj]);
  }
  from.sort((a, b) => a[0] - b[0]);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (doing[k] === DOING.FINISHING) continue;
      for (const [, di, dj] of from) {
        const ii = i + di;
        const jj = j + dj;
        if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
        const m = jj * nx + ii;
        if (doing[m] === DOING.FINISHING) { margin[k] = z[m]; break; }
      }
    }
  }
  return margin;
}

/**
 * Which rows of the raster a level floor can do without, for a cutter with a flat
 * end: it leaves no cusp there, so rows as far apart as its flat is wide, less a
 * lap, finish the floor as well as rows a stepover apart.
 *
 * Every `every`th row is kept, and the one half way between two of those where the
 * floor ends before the next: from the edge of the floor to the nearest kept row is
 * then never more than half of `every`, which the flat covers.
 *
 * @param levelAt (x, y, z) => whether the cutter there stands on the floor itself —
 *   the height being the same all round is not enough: resting its rim on the edge
 *   of a plateau a cutter is level too, and what is under it is the slope
 * @returns (x, y, line) => true where this row may be left out
 */
export function spareRows({ survey, slopes, levelAt, step, every, heading }) {
  const { nx, ny, h, x0, y0, z, doing } = survey;
  const flat = new Uint8Array(nx * ny);
  for (let j = 1; j < ny - 1; j++) {
    for (let i = 1; i < nx - 1; i++) {
      const k = j * nx + i;
      if (doing[k] !== DOING.FINISHING || Math.abs(slopes.gx[k]) + Math.abs(slopes.gy[k]) > 1e-4) continue;
      let same = true;
      for (const d of [1, -1, nx, -nx]) if (doing[k + d] === DOING.FINISHING && Math.abs(z[k + d] - z[k]) > 1e-4) same = false;
      if (same && levelAt(x0 + i * h, y0 + j * h, z[k])) flat[k] = 1;
    }
  }
  // …and the rim of it: the nodes beside it at its own height, which are cut with it
  // and would otherwise keep a crumb of every row at both ends
  const rings = Math.max(2, Math.ceil(step / h));
  for (let ring = 0; ring < rings; ring++) {
    const more = [];
    for (let j = 1; j < ny - 1; j++) {
      for (let i = 1; i < nx - 1; i++) {
        const k = j * nx + i;
        if (flat[k] || doing[k] === DOING.NOTHING) continue;
        for (const d of [1, -1, nx, -nx]) {
          if (flat[k + d] && Math.abs(z[k + d] - z[k]) < 1e-3) { more.push(k); break; }
        }
      }
    }
    if (!more.length) break;
    for (const k of more) flat[k] = 1;
  }
  const nodeAt = (x, y) => {
    const i = Math.round((x - x0) / h);
    const j = Math.round((y - y0) / h);
    return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : j * nx + i;
  };
  const vx = -Math.sin(heading) * step;
  const vy = Math.cos(heading) * step;
  /** Is it one floor all the way from here to `rows` rows over? */
  const reaches = (x, y, k, rows) => {
    const way = Math.sign(rows);
    for (let n = 1; n <= Math.abs(rows); n++) {
      const m = nodeAt(x + vx * n * way, y + vy * n * way);
      if (m < 0 || !flat[m] || Math.abs(z[m] - z[k]) > 1e-3) return false;
    }
    return true;
  };
  const half = every / 2;
  return (x, y, line) => {
    const past = ((line % every) + every) % every;
    if (past === 0) return false;
    const k = nodeAt(x, y);
    if (k < 0 || !flat[k]) return false;
    if (past === half) return reaches(x, y, k, half) && reaches(x, y, k, -half);
    // between two half ways: the nearer kept row, and the half-way one past it, must
    // be on this same floor, or this one is what is left at its edge
    const back = past < half ? past : past - half;
    return reaches(x, y, k, -back) || reaches(x, y, k, half - back);
  };
}

/**
 * Where the cutter hangs over a hole or a slot too narrow to let it in, and the
 * height to go over it at: NaN everywhere else.
 *
 * There is nothing there to finish, and leaving it out leaves whatever the
 * roughing could not get at either: a skin as thick as its allowance, standing
 * proud over every bolt hole. A round cutter coming no nearer than the rim does not
 * reach the middle of it. A flat one does, from either side.
 */
export function bridgesOf(survey, radius) {
  const { nx, ny, h, z, doing } = survey;
  const over = new Float32Array(nx * ny).fill(NaN);
  const n = Math.ceil((2 * radius) / h);
  const side = (i, j, di, dj) => {
    for (let k = 1; k <= n; k++) {
      const ii = i + di * k;
      const jj = j + dj * k;
      if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) return null;
      const m = jj * nx + ii;
      if (doing[m] === DOING.FINISHING) return [z[m], k];
      if (doing[m] === DOING.NOTHING) return null;
    }
    return null;
  };
  for (let j = 1; j < ny - 1; j++) {
    for (let i = 1; i < nx - 1; i++) {
      const at = j * nx + i;
      if (doing[at] !== DOING.PASSING) continue;
      for (const [di, dj] of [[1, 0], [0, 1]]) {
        const a = side(i, j, di, dj);
        if (!a || a[0] < z[at] - 1e-6) continue;
        const b = side(i, j, -di, -dj);
        if (!b || b[0] < z[at] - 1e-6 || (a[1] + b[1] - 2) * h > 2 * radius) continue;
        // the two rims at one height, near enough, or it is a step and not a hole
        if (Math.abs(a[0] - b[0]) > (a[1] + b[1]) * h * 0.1) continue;
        over[at] = (a[0] * b[1] + b[0] * a[1]) / (a[1] + b[1]);
        break;
      }
    }
  }
  return over;
}

/** The slope of the tool's own surface at each node it finishes at, as two fields. */
export function slopesOf(survey) {
  const { nx, ny, h, z, doing } = survey;
  const gx = new Float32Array(nx * ny);
  const gy = new Float32Array(nx * ny);
  const on = (k) => doing[k] === DOING.FINISHING;
  // the smaller of the two sides where both are there: a step beside a node is
  // not the slope at it
  const along = (k, d) => {
    const a = on(k + d) ? (z[k + d] - z[k]) / h : NaN;
    const b = on(k - d) ? (z[k] - z[k - d]) / h : NaN;
    if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : b;
    if (Number.isNaN(b)) return a;
    if (Math.abs(a - b) < 0.5) return (a + b) / 2;
    return Math.abs(a) < Math.abs(b) ? a : b;
  };
  for (let j = 1; j < ny - 1; j++) {
    for (let i = 1; i < nx - 1; i++) {
      const k = j * nx + i;
      if (!on(k)) continue;
      gx[k] = along(k, 1);
      gy[k] = along(k, nx);
    }
  }
  return { gx, gy };
}

/**
 * The boundary between where the cutter finishes and where it does not, as runs
 * of crossings, the finishing side on the left: marching squares over a yes or no.
 *
 * Each crossing is `[inside node, outside node]`; its place is found by whoever
 * wants it, because half way between the two is good enough to choose an angle by
 * and nothing like good enough to cut along.
 *
 * @returns [{ closed, crossings: Int32Array-like [in, out, in, out, …] }]
 */
export function edgesOf({ nx, ny, doing }) {
  const on = (i, j) => doing[j * nx + i] === DOING.FINISHING;
  // edge ids: 2k from node k to the one on its right, 2k+1 to the one above it
  const next = new Map();
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const code = (on(i, j) ? 1 : 0) | (on(i + 1, j) ? 2 : 0) | (on(i + 1, j + 1) ? 4 : 0) | (on(i, j + 1) ? 8 : 0);
      if (code === 0 || code === 15) continue;
      const k = j * nx + i;
      const e = [2 * k, 2 * (k + 1) + 1, 2 * (k + nx), 2 * k + 1];
      for (const [a, b] of SQUARES[code]) next.set(e[a], e[b]);
    }
  }
  const loops = [];
  for (const start of [...next.keys()]) {
    if (!next.has(start)) continue;
    const crossings = [];
    let edge = start;
    while (next.has(edge)) {
      const k = edge >> 1;
      const m = edge & 1 ? k + nx : k + 1;
      if (doing[k] === DOING.FINISHING) crossings.push(k, m); else crossings.push(m, k);
      const to = next.get(edge);
      next.delete(edge);
      edge = to;
    }
    loops.push(crossings);
  }
  return loops;
}
// which side of a square leads to which, high side on the left (0 below, 1 right, 2 above, 3 left)
export const SQUARES = [[], [[0, 3]], [[1, 0]], [[1, 3]], [[2, 1]], [[0, 1], [2, 3]], [[2, 0]], [[2, 3]],
  [[3, 2]], [[0, 2]], [[3, 0], [1, 2]], [[1, 2]], [[3, 1]], [[0, 1]], [[3, 0]], []];

/**
 * The angle a raster over this surface is quickest at, in degrees.
 *
 * What a pass costs is its length over its feed and what it stops for: how many
 * rows a slope needs when it is crossed at that angle, how far the rows climb,
 * how much of their descent is held to the plunge feed, and how many ends they
 * have. All four are read off the survey, so trying twenty angles costs less than
 * one row. The setup's own axes are kept unless something beats them by a
 * hundredth: a raster square to the table is the one people expect.
 *
 * @param rowsFor how many rows ground that climbs this steeply across them would
 *   need in place of each one, to come out as asked. None are added; it is what
 *   crossing a slope the wrong way is counted at against running along it.
 */
export function quickestAngle({ survey, slopes, edges, step, rowsFor, feedCut = 800, feedPlunge = 300 }) {
  const { nx, h, x0, y0, doing } = survey;
  const { gx, gy } = slopes;
  // the ground by how it slopes: a flat is one entry however large it is
  const bins = new Map();
  for (let k = 0; k < doing.length; k++) {
    if (doing[k] !== DOING.FINISHING) continue;
    const key = Math.round(gx[k] * 10) * 4096 + Math.round(gy[k] * 10);
    const bin = bins.get(key);
    if (bin) bin.n++; else bins.set(key, { n: 1, gx: gx[k], gy: gy[k] });
  }
  // the outline, a few nodes at a time so that a diagonal reads as one
  const sides = [];
  const weight = new Map();
  const at = (loop, n) => {
    const a = loop[n]; const b = loop[n + 1];
    return [x0 + (((a % nx) + (b % nx)) / 2) * h, y0 + ((Math.floor(a / nx) + Math.floor(b / nx)) / 2) * h];
  };
  for (const loop of edges) {
    const count = loop.length / 2;
    const stride = Math.max(1, Math.min(6, Math.floor(count / 8)));
    for (let n = 0; n < count; n += stride) {
      const [ax, ay] = at(loop, n * 2);
      const [bx, by] = at(loop, ((n + stride) % count) * 2);
      const dx = bx - ax; const dy = by - ay;
      sides.push(dx, dy);
      const angle = (Math.round((Math.atan2(dy, dx) * 180) / Math.PI) + 360) % 180;
      weight.set(angle, (weight.get(angle) ?? 0) + Math.hypot(dx, dy));
    }
  }
  const common = [...weight.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([angle]) => angle);
  const candidates = [...new Set([0, 90, ...common, 15, 30, 45, 60, 75, 105, 120, 135, 150, 165])];
  const cut = feedCut / 60;
  // two square corners and a stepover between them: see engine/motion.js
  const END = 0.1;
  let best = 0;
  let least = Infinity;
  for (const angle of candidates) {
    const c = Math.cos((angle * Math.PI) / 180);
    const s = Math.sin((angle * Math.PI) / 180);
    let seconds = 0;
    for (const bin of bins.values()) {
      const climb = Math.abs(bin.gx * c + bin.gy * s);
      const long = Math.sqrt(1 + climb * climb);
      const across = -bin.gx * s + bin.gy * c;
      const rows = rowsFor(Math.abs(across));
      const down = Math.max(1, (climb / long) * (feedCut / Math.max(1, feedPlunge)));
      seconds += ((bin.n * h * h) / step) * rows * long * ((1 + down) / 2) / cut;
    }
    let ends = 0;
    for (let n = 0; n < sides.length; n += 2) ends += Math.abs(sides[n] * s - sides[n + 1] * c);
    seconds += (ends / step) * END;
    if (seconds < least * (angle === 0 || least === Infinity ? 1 : 0.99)) { least = seconds; best = angle; }
  }
  return best;
}

/**
 * The survey with the ledges in it: ground along the foot of a wall that is
 * narrower than the cutter's radius. The cutter's axis can never stand over it, so
 * by what is under the axis it is passing everywhere along it, and it is the only
 * way there is to cut the ledge at all.
 *
 * @returns the survey itself when there are none
 */
function withLedges(survey) {
  const { nx, ny, h, z, doing } = survey;
  let ledge = null;
  for (let j = 1; j < ny - 1; j++) {
    for (let i = 1; i < nx - 1; i++) {
      const k = j * nx + i;
      if (doing[k] !== DOING.PASSING) continue;
      for (const d of [1, -1, nx, -nx]) {
        // further up in one step than rolling over an edge takes it
        if (standing(survey, k + d) - z[k] > 6 * h + 0.2) {
          ledge ??= new Uint8Array(nx * ny);
          ledge[k] = 1;
          break;
        }
      }
    }
  }
  if (!ledge) return survey;
  return { ...survey, ledge, doing: doing.map((v, k) => (ledge[k] ? DOING.FINISHING : v)) };
}

/**
 * The feet of the walls: along the edge of every field that ends because the
 * cutter has met something standing over it, one radius off, once.
 *
 * The survey says which nodes the edge runs between and the drop cutter where: it
 * is closed in on along each grid line to a thousandth. What comes back is held
 * `hair` clear of it, since a cutter exactly tangent to a wall and one a micron
 * inside it are the difference between the floor and the top of the wall.
 *
 * @param visit (x, y) => [x, y, z | null, offLimits], leaving `visit.doing`
 * @returns [{ points: [x, y, z][], closed }]
 */
export function wallFeet({ visit, survey: seen, radius, tolerance }) {
  const survey = withLedges(seen);
  const { nx, x0, y0, h, z, doing } = survey;
  const edges = edgesOf(survey);
  const hair = Math.min(0.006, tolerance);
  const stands = Math.max(0.05, tolerance * 2);
  const X = (k) => x0 + (k % nx) * h;
  const Y = (k) => y0 + Math.floor(k / nx) * h;
  // on the field's own ground at (x, y): finishing, and not up on something else
  const floorAt = (x, y, from) => {
    const p = visit(x, y);
    return p[2] !== null && visit.doing === DOING.FINISHING && p[2] < from + 6 * h ? p[2] : null;
  };
  // on a ledge the axis is over the drop, and the height alone has to tell
  const ledgeAt = (x, y, from) => {
    const p = visit(x, y);
    return p[2] !== null && p[2] < from + 2 * h ? p[2] : null;
  };
  const out = [];
  for (const loop of edges) {
    const count = loop.length / 2;
    // one crossing at a time: its place, or null where it is not at a wall
    const spots = [];
    let walls = 0;
    for (let n = 0; n < count; n++) {
      const a = loop[n * 2]; const b = loop[n * 2 + 1];
      if (!(standing(survey, b) > z[a] + stands)) { spots.push(null); continue; }
      let lo = 0;
      let hi = 1;
      const ax = X(a); const ay = Y(a); const dx = X(b) - ax; const dy = Y(b) - ay;
      while ((hi - lo) * h > 0.001) {
        const t = (lo + hi) / 2;
        if ((survey.ledge?.[a] ? ledgeAt : floorAt)(ax + dx * t, ay + dy * t, z[a]) !== null) lo = t; else hi = t;
      }
      spots.push([ax + dx * lo, ay + dy * lo, z[a], survey.ledge?.[a] ?? 0]);
      walls++;
    }
    if (walls < 2) continue;
    // the stretches between the breaks; a loop with none is one closed stretch
    const stretches = [];
    const first = spots.indexOf(null);
    if (first < 0) stretches.push({ line: spots, closed: true });
    else {
      let line = [];
      for (let n = 1; n <= count; n++) {
        const spot = spots[(first + n) % count];
        if (spot) line.push(spot);
        else if (line.length) { stretches.push({ line, closed: false }); line = []; }
      }
    }
    for (const { line, closed } of stretches) {
      const ground = line.some((spot) => spot[3]) ? ledgeAt : floorAt;
      const pieces = settle(cornered(line, closed, h, ground), closed, hair, ground);
      for (const lap of pieces) {
        let long = 0;
        for (let n = 1; n < lap.length; n++) long += Math.hypot(lap[n][0] - lap[n - 1][0], lap[n][1] - lap[n - 1][1]);
        if (long < radius * 0.5) continue;
        out.push({ points: lap, closed: closed && pieces.length === 1 });
      }
    }
  }
  return out;
}

/**
 * The crossings fall either side of an inside corner and the line between them
 * cuts it off by most of a cell. Where the two sides, carried on, meet on ground
 * the cutter may stand on, that is the corner.
 */
function cornered(line, closed, h, floorAt) {
  const n = line.length;
  if (n < 4) return line;
  const out = [];
  const last = closed ? n : n - 1;
  for (let i = 0; i < n; i++) {
    out.push(line[i]);
    if (i >= last || (!closed && (i < 1 || i + 2 >= n))) continue;
    const p = line[(i + n - 1) % n]; const a = line[i];
    const b = line[(i + 1) % n]; const q = line[(i + 2) % n];
    const ux = a[0] - p[0]; const uy = a[1] - p[1];
    const vx = b[0] - q[0]; const vy = b[1] - q[1];
    const cross = ux * vy - uy * vx;
    const size = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    if (!(Math.abs(cross) > 0.2 * size)) continue;
    const t = ((b[0] - a[0]) * vy - (b[1] - a[1]) * vx) / cross;
    const s = ((b[0] - a[0]) * uy - (b[1] - a[1]) * ux) / cross;
    if (!(t > 0 && s > 0)) continue;
    const x = a[0] + ux * t; const y = a[1] + uy * t;
    if (Math.hypot(x - a[0], y - a[1]) > 1.5 * h || Math.hypot(x - b[0], y - b[1]) > 1.5 * h) continue;
    // a hair short of it, where both walls are clear
    const cx = (a[0] + b[0]) / 2; const cy = (a[1] + b[1]) / 2;
    const back = 0.003 / Math.max(1e-9, Math.hypot(cx - x, cy - y));
    const kx = x + (cx - x) * back; const ky = y + (cy - y) * back;
    const z = floorAt(kx, ky, a[2]);
    if (z !== null) out.push([kx, ky, z]);
  }
  return out;
}

/**
 * The lap itself: a hair off the wall, straight where the wall is straight, and
 * at every point the height the drop cutter gives there.
 */
function settle(line, closed, hair, floorAt) {
  const n = line.length;
  const moved = line.map((p, i) => {
    const a = line[closed ? (i + n - 1) % n : Math.max(0, i - 1)];
    const b = line[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
    // the field is on the left: that way is off the wall
    const tx = b[0] - a[0]; const ty = b[1] - a[1];
    const len = Math.hypot(tx, ty) || 1;
    return [p[0], p[1], p[2], -ty / len, tx / len];
  });
  if (closed) moved.push(moved[0]);
  return heldOff(moved, hair, floorAt);
}

/**
 * A line held a hair off whatever it runs along, chord by chord.
 *
 * A point that comes out up the wall after all is moved off it a little at a time, off
 * both walls in a corner, and where no little is enough — a slit of floor the cutter
 * fits into at the nodes and not between them — the line is broken rather than driven
 * across.
 *
 * @param moved [x, y, z, nx, ny][] — a place, its height, and the way off the wall
 * @param floorAt (x, y, z) => the height there, or null where the cutter would be up
 *   on something else than the ground at `z`
 * @returns the pieces of the line, one where nothing broke it: [x, y, z][][]
 */
export function heldOff(moved, hair, floorAt) {
  const place = ([x, y, z, nx, ny]) => {
    for (const [ux, uy] of [[nx, ny], [nx - ny, ny + nx], [nx + ny, ny - nx]]) {
      for (const off of [hair, 2 * hair, 4 * hair, 8 * hair, 16 * hair]) {
        const at = [x + ux * off, y + uy * off];
        const floor = floorAt(at[0], at[1], z);
        if (floor !== null) return [at[0], at[1], floor];
      }
    }
    return null;
  };
  const kept = [];
  let n = 0;
  for (const p of straightened(moved, hair / 2)) {
    const at = place(p);
    const to = moved.indexOf(p, n);
    // Two points say all there is to a straight side — until there is no place for one
    // of them, and the whole side would go with it. Then the ones between speak as well.
    if (kept.length && !(at && kept[kept.length - 1].at)) {
      for (const q of moved.slice(n, to)) kept.push({ p: q, at: place(q) });
    }
    kept.push({ p, at });
    n = to + 1;
  }
  const pieces = [];
  let out = [];
  const cut = () => { if (out.length > 1) pieces.push(out); out = []; };
  const between = (p, q, a, b, depth) => {
    // is the chord on the floor half way along? if not, the wall bulges there
    if (depth <= 0 || Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.02) return;
    const m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, Math.max(p[2], q[2]), (p[3] + q[3]) / 2, (p[4] + q[4]) / 2];
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const floor = floorAt(mid[0], mid[1], m[2]);
    if (floor !== null && Math.abs(floor - (a[2] + b[2]) / 2) <= hair) {
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.5) return;
      const c = [mid[0], mid[1], floor];
      between(p, m, a, c, depth - 1);
      between(m, q, c, b, depth - 1);
      return;
    }
    const c = floor !== null ? [mid[0], mid[1], floor] : place(m);
    if (!c) { cut(); return; }
    between(p, m, a, c, depth - 1);
    out.push(c);
    between(m, q, c, b, depth - 1);
  };
  let before = null;
  let from = null;
  for (const { p, at } of kept) {
    if (!at) { cut(); before = null; continue; }
    if (before) between(from, p, before, at, 9);
    out.push(at);
    before = at;
    from = p;
  }
  cut();
  return pieces;
}

/** Douglas–Peucker in plan: the points of `line` that say something. */
export function straightened(line, tolerance) {
  const n = line.length;
  if (n < 3) return line;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const ax = line[a][0]; const ay = line[a][1];
    const dx = line[b][0] - ax; const dy = line[b][1] - ay;
    const lenSq = dx * dx + dy * dy;
    let worst = tolerance * tolerance;
    let at = -1;
    for (let k = a + 1; k < b; k++) {
      const wx = line[k][0] - ax; const wy = line[k][1] - ay;
      let t = lenSq > 0 ? (wx * dx + wy * dy) / lenSq : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = (wx - dx * t) ** 2 + (wy - dy * t) ** 2;
      if (d > worst) { worst = d; at = k; }
    }
    if (at < 0) continue;
    keep[at] = 1;
    stack.push([a, at], [at, b]);
  }
  return line.filter((_, k) => keep[k]);
}

/**
 * The order rows are cut in: a field at a time, each from one side to the other.
 *
 * From the end of a row the next is the nearest end of a row beside it, one way
 * and then, when that way is done, not back across what has been cut but on to
 * another field. Which one is started next is the nearest that has nothing uncut
 * on one side of it, so a field is entered at its edge and never split down the
 * middle.
 *
 * @param rows [{ line, path }] — `line` the row's number, `path` its points in the
 *   direction of the raster
 * @param reach how far the next row may start from the end of this one
 * @param skip how many rows on the next one may be, where some are left out
 * @returns the paths in order, turned round where that is the way they are cut
 */
export function inFields(rows, { reach, skip = 1, oneWay = false, along }) {
  const lines = new Map();
  for (const row of rows) {
    const p = row.path;
    row.from = along(p[0]);
    row.to = along(p[p.length - 1]);
    if (!lines.has(row.line)) lines.set(row.line, []);
    lines.get(row.line).push(row);
  }
  const beside = (row, side) => {
    for (let n = 1; n <= skip; n++) {
      const there = (lines.get(row.line + side * n) ?? [])
        .filter((other) => other.from <= row.to && other.to >= row.from);
      // the first row met is the next one, cut already or not
      if (there.length) return there.filter((other) => !other.done);
    }
    return [];
  };
  const away = (row, at) => {
    const head = row.path[0];
    const tail = row.path[row.path.length - 1];
    const a = Math.hypot(head[0] - at[0], head[1] - at[1]);
    const b = oneWay ? Infinity : Math.hypot(tail[0] - at[0], tail[1] - at[1]);
    return a <= b ? [a, false] : [b, true];
  };
  const out = [];
  let at = null;
  let left = rows.length;
  let row = null;
  let side = 1;
  while (left > 0) {
    let next = null;
    let flip = false;
    if (row) {
      for (const way of [side, -side]) {
        let nearest = reach;
        for (const other of beside(row, way)) {
          const [d, turned] = oneWay ? [0, false] : away(other, at);
          if (d <= nearest) { nearest = d; next = other; flip = turned; }
        }
        if (next) { side = way; break; }
      }
    }
    if (!next) {
      let nearest = Infinity;
      let inside = Infinity;
      let fallback = null;
      for (const other of rows) {
        if (other.done) continue;
        const [d, turned] = at ? away(other, at) : [0, false];
        if (d >= nearest && d >= inside) continue;
        const up = beside(other, 1).length > 0;
        const down = beside(other, -1).length > 0;
        if (up && down) {
          if (d < inside) { inside = d; fallback = [other, turned]; }
        } else if (d < nearest) {
          nearest = d; next = other; flip = turned; side = up ? 1 : -1;
        }
        if (!at && next) break;
      }
      if (!next) [next, flip] = fallback;
    }
    next.done = true;
    left--;
    const path = flip ? next.path.slice().reverse() : next.path;
    out.push(path);
    row = next;
    at = path[path.length - 1];
  }
  return out;
}


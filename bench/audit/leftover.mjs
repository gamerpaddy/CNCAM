// Where metal is left standing after a pass, as a picture and a table.
//
//   node bench/audit/leftover.mjs parallel3d ball test-slope out.png [--raw] [--set=key=value]
//
// The part from above. Grey is ground nothing was asked about (no part there, or
// a wall); green is within 0.02mm of the part, then yellow to 0.05, orange to
// 0.15, red to 0.5 and blue for anything deeper; magenta is metal gone from the
// part itself. `lib.js compare` is the same reading as one line of numbers. A ball
// always leaves a band of red along the foot of a wall: it does not fit there.
import {
  TOOLS, Material, measure, compare, loadPart, generate, writePng,
} from './lib.js';
import { defaultParamsFor } from '../../src/engine/op-defaults.js';

const args = process.argv.slice(2);
const [type, toolName, partName, out] = args.filter((a) => !a.startsWith('--'));
const extra = {};
for (const a of args.filter((x) => x.startsWith('--set='))) {
  const [k, v] = a.slice(6).split('=');
  extra[k] = Number.isNaN(+v) ? v : +v;
}
const part = loadPart(partName);
const tool = TOOLS[toolName];
const m = new Material(part.stock, 0.15);
let earlier;
if (!args.includes('--raw')) {
  const rough = generate('adaptive', TOOLS.flat, part);
  measure(rough.cl, TOOLS.flat, part.stock, m);
  earlier = [{ type: 'adaptive', tool: TOOLS.flat, params: defaultParamsFor('adaptive', { stock: part.stock, modelBounds: part.bounds, tool: TOOLS.flat }) }];
}
const { cl } = generate(type, tool, part, extra, earlier);
measure(cl, tool, part.stock, m);
const c = compare(m, part);
console.log(`gouge ${c.gouge.toFixed(3)}  left median ${c.left50.toFixed(3)}  95% ${c.left95.toFixed(3)}  max ${c.leftMax.toFixed(3)}`, c.leftAt?.map((v) => +v.toFixed(2)));

const { width: W, height: H } = m;
const img = new Uint8Array(W * H * 3);
const bands = [[-0.02, [220, 0, 220]], [0.02, [70, 170, 90]], [0.05, [235, 220, 70]], [0.15, [240, 150, 40]], [0.5, [210, 40, 40]], [Infinity, [60, 90, 210]]];
const count = bands.map(() => 0);
for (let j = 0; j < H; j++) {
  for (let i = 0; i < W; i++) {
    const k = j * W + i;
    const o = ((H - 1 - j) * W + i) * 3;
    let colour = [60, 60, 60];
    if (!Number.isNaN(c.distance[k])) {
      const n = bands.findIndex(([limit]) => c.distance[k] <= limit);
      count[n]++;
      colour = bands[n][1];
    }
    img.set(colour, o);
  }
}
const all = count.reduce((a, b) => a + b, 0);
console.log(['gouged', '<0.02', '<0.05', '<0.15', '<0.5', 'more'].map((name, n) => `${name} ${((100 * count[n]) / all).toFixed(1)}%`).join('  '));
if (out) writePng(out, W, H, img);

// The vertical-tool simulation is frozen: these hashes were taken before the
// tilted sweep existed. See sim-golden.js.

import { test, assert } from './runner.js';
import { goldenRuns, hashSim } from './sim-golden.js';

const GOLDEN = {
  // Re-frozen once, from '586a54b0': a clearing pass now links to the next a gap
  // over the floor of the level above, inside what that level emptied, instead of
  // climbing to the clearance height between every pair (clear2d.js `flyAt`). 34
  // links, 466mm less rapid, nine seconds sooner. The simulated final surface is
  // the same to the last cell (0 of 60516 differ, checked against the previous
  // engine), and nothing is found and no rapid cuts into metal either way.
  // And once more, from 'b4a82819': the levels between two whole ones cut only
  // what the lower of them leaves, and the passes of a level are joined at depth
  // (strategies/clear-plan.js, clear-chain.js). 204 seconds against 315, with the
  // final surface again the same to the last cell.
  // And from '6456bed9': the tool slides from ring to ring instead of stepping over
  // square (clear-chain.js). The same surface, to the last cell.
  'mushroom roughing, flat': '45b08caf',
  // Re-frozen once, from 'f8ed20fb': the clock moved into engine/motion.js, which
  // times a move whole where this used to add up its pieces, and one total came
  // out different in its last digit (20.095488871114977 against ...11498). Every
  // other field of every run, `times` among them, is the same to the byte.
  // Re-frozen again, from 'e9294e45': another program. The raster asks the triangles
  // and not a raster of them, stops where the cutter would only be rolling off an
  // edge or down a wall, and runs along the foot of the wall instead: 17.5 seconds
  // against 20.1 over the same part.
  'mushroom raster finish, ball': '49d9cefd',
  // Re-frozen once, from '18d52fbc': the slot now comes in through the top of the
  // billet (toolpath.js ENTERS_AT_STOCK_TOP), so its entry ramp starts 2mm higher.
  // The simulated final surface is the same to the last cell before and after
  // (checked against the previous engine), and no rapid cuts into metal either way.
  // And again, from '5e2de907': a slot goes down a ring without coming up between
  // depths (slot.js spiralDown), and a zigzag face turns round on the edge of the
  // billet. 289 seconds against 352; 20 cells of 60516 differ, by 0.001mm.
  'stepped part, facing then slot': 'f53599f5',
  // Re-frozen once, from '7ba80d49': a pocket cuts its levels the way Z-level
  // clearing does (strategies/clear-levels.js). 152 cells of 60516 differ, by
  // 0.001mm, and no rapid cuts into metal either way.
  // And from '54e6611a': what a pass is taken to have cleared beside it stops where the
  // cutter is no longer flat (clear-levels.js `sweptBeside`), and a rapid over such
  // ground goes as much higher. 160 cells differ, by 0.001mm; no rapid cuts into metal.
  'pocket block, bull nose pocket': '18bbc24c',
  'hand-written ramps and a rapid crash': '2af49d0b',
};

test('the simulation of every 3-axis program is byte-identical to before 5-axis', () => {
  for (const { name, sim } of goldenRuns()) {
    assert.eq(hashSim(sim), GOLDEN[name], name);
  }
});

// Speeds the machine in front of you actually has.
//
// A cutter's speed is worked out from its diameter and what it is cutting, and
// the small ones come out fast: a 6mm ball nose in aluminium wants 12200 rpm. A
// knee mill has 8000. The program said S12200, the spindle turned at 8000, and
// the feed that was right for 12200 went on regardless.
//
// Cutters made or pulled from the library here arrive inside the limits of the
// machine that is chosen (tool-library.js fitToMachine). This is for the rest:
// the machine was changed, a project came from another shop, somebody typed a
// number. It says what would have to change, and the setup panel offers it.

import { effectiveCutting } from '../engine/cutting.js';
import { fitToMachine } from './tool-library.js';

const isSet = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 1;

/**
 * The edits that bring every operation of a setup inside a machine's spindle and
 * feed limits, at the chip each was already taking.
 *
 * An operation with numbers of its own has those changed and its cutter left
 * alone; one that runs at its cutter's numbers has the cutter's changed, once,
 * for every operation that uses it.
 *
 * @returns [{ item, patch, label }] — `item` is the tool, or the operation's
 *   params; `label` says what it does, for a tooltip
 */
export function speedFixes(setup, tools, machine) {
  const fixes = [];
  if (!setup || !machine) return fixes;
  const done = new Set();
  for (const op of setup.operations) {
    const tool = tools.find((t) => t.id === op.toolId);
    if (!op.enabled || op.type === 'command' || !tool) continue;
    const p = op.params ?? {};
    const own = isSet(p.spindleRpm) || isSet(p.feedCut) || isSet(p.feedPlunge);
    const item = own ? op.params : tool;
    if (done.has(item)) continue;
    done.add(item);
    const now = effectiveCutting(own ? op : null, tool);
    const patch = fitToMachine({ ...now, type: tool.type, pitch: tool.pitch }, machine);
    if (!patch) continue;
    fixes.push({
      item,
      patch,
      label: `${own ? op.name : `T${tool.number} ${tool.name}`}: `
        + `${Math.round(now.spindleRpm)} → ${patch.spindleRpm} rpm, `
        + `${Math.round(now.feedCut)} → ${patch.feedCut} mm/min`,
    });
  }
  return fixes;
}

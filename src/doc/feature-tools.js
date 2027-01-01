// The cutter for a proposed operation: one from the rack when the rack has it,
// a new one, built the way the wizard would build it, when it does not.
//
// A proposal says what it needs (`toolSpec`) and not which tool, because which
// tool depends on what the user already owns. A 6mm drill in the rack is the
// 6mm drill; a missing one is made, with speeds for the stock it will cut,
// numbered after the highest number in use so it clashes with nothing.

import { createTool } from './schema.js';
import {
  defaultsForType, suggestCutting, suggestName, machineCanHold, neckOf,
} from './tool-library.js';
import { MILL_SIZES } from '../engine/features.js';
import { BORING_BARS, BAR_OVERHANG, boringBarFor } from '../engine/turned-features.js';
import { suitsStrategy } from '../engine/tool-match.js';
import { tipAngleOf, reachCheck, shankRubs } from '../engine/tool-geometry.js';
import { maxWidthFor } from '../engine/strategies/chamfer.js';

const DIAMETER_MATCH = 0.05;

/** The largest standard end mill size not over `limit`, or the smallest there is. */
export function millSizeFor(limit) {
  const fits = MILL_SIZES.filter((d) => d <= limit + 1e-9);
  return fits.length ? fits[fits.length - 1] : MILL_SIZES[0];
}

/**
 * Whether the tools in the project are the user's own drawer.
 *
 * Somebody who has pulled, built or imported a cutter owns those and no others,
 * and nothing is invented for them. A cutter this app made to go with an operation
 * says nothing of the kind: with only those in it the rack is still one nobody has
 * chosen, and the next operation gets a cutter the same way the first one did.
 *
 * @param mode 'mill' or 'turn': a drawer of inserts says nothing about end mills
 */
export function ownsRack(tools, mode = 'mill') {
  return tools.some((t) => !t.suggested && machineCanHold(t.type, mode));
}

/**
 * @param spec a proposal's toolSpec
 * @param tools the project's tools
 * @param options.material the setup's material id, for the new tool's speeds
 * @param options.machine the machine it goes in, whose spindle those speeds have
 *   to be inside of
 * @param options.rackOnly use only what is in `tools`. Defaults to whether the
 *   rack is the user's own (ownsRack): then a proposal is never allowed to invent
 *   a cutter — it says what it is missing. An empty rack is one that has not been
 *   chosen yet, and gets cutters built the way the wizard would build them.
 * @returns { tool, created, note, missing } — `tool` is the one to use; when
 *   `created` it is new and has to be added to the project; when it is null
 *   nothing in the rack does the job and `missing` says what would
 */
export function toolForSpec(spec, tools, { material, machine, rackOnly = ownsRack(tools) } = {}) {
  const milling = tools.filter((t) => ['flat', 'bull', 'face', 'ball', 'drill', 'spot', 'tap', 'chamfer', 'threadmill'].includes(t.type));
  const pick = (list, by) => list.sort(by)[0] ?? null;
  const found = (tool) => ({ tool, created: false, note: 'in the rack' });
  const made = (type, over) => ({
    tool: build(type, over, tools, {
      material, machine, workDiameter: spec.workDiameter, reach: spec.reach, along: spec.along, deepOnlyIfInTheWay: spec.soft,
    }), created: true, note: 'new',
  });
  const none = (what) => ({ tool: null, created: false, note: 'not in your tools', missing: what });

  if (LATHE_FAMILIES.has(spec.family)) return latheToolFor(spec, tools, { rackOnly, found, made, none });
  if (spec.family === 'drill') {
    const drills = milling.filter((t) => t.type === 'drill' && !(t.tipAngle > 0 && t.tipAngle <= 100));
    const have = drills.find((t) => Math.abs(t.diameter - spec.diameter) <= DIAMETER_MATCH)
      // opening a hole that is bored after: any drill that leaves the bar room
      ?? (spec.orUnder ? pick(drills.filter((t) => t.diameter < spec.diameter && t.diameter >= spec.atLeast), (a, b) => b.diameter - a.diameter) : null);
    if (have) return found(have);
    return rackOnly ? none(`a ⌀${spec.diameter} drill`) : made('drill', { diameter: spec.diameter });
  }
  if (spec.family === 'tap') {
    const have = milling.find((t) => t.type === 'tap' && Math.abs(t.diameter - spec.nominal) <= 0.1
      && Math.abs((t.pitch ?? 0) - spec.pitch) <= 0.01);
    if (have) return found(have);
    return rackOnly ? none(`an M${spec.nominal}×${spec.pitch} tap`) : made('tap', { diameter: spec.nominal, pitch: spec.pitch });
  }
  if (spec.family === 'spot') {
    // no wider than the way down to the holes allows, when that is limited — a
    // hole at the bottom of a narrow pocket is not spotted by a cutter that will
    // not go into the pocket
    const limit = spec.maxDiameter ?? Infinity;
    const have = pick(milling.filter((t) => t.type === 'spot' && t.diameter <= limit + 1e-9), (a, b) => b.diameter - a.diameter);
    if (have) return found(have);
    if (rackOnly) return none(limit === Infinity ? 'a spot drill' : `a spot drill of ⌀${Math.round(limit * 10) / 10} or under`);
    return made('spot', { diameter: limit === Infinity ? 6 : Math.min(6, millSizeFor(limit)), tipAngle: 90 });
  }
  if (spec.family === 'face') {
    const mill = pick(milling.filter((t) => t.type === 'face'), (a, b) => b.diameter - a.diameter)
      ?? pick(milling.filter((t) => t.type === 'flat' || t.type === 'bull'), (a, b) => b.diameter - a.diameter);
    if (mill) return found(mill);
    return rackOnly ? none('a face mill or an end mill') : made('flat', { diameter: 12 });
  }
  // A ball nose: the largest that is no bigger than the size asked for, because a
  // slope is not narrower than any cutter, and the smallest there is when the
  // rack has only larger ones — a ball cuts a slope at any size, only slower.
  if (spec.family === 'ball') {
    const limit = spec.maxDiameter > 0 ? spec.maxDiameter : Infinity;
    const balls = milling.filter((t) => t.type === 'ball');
    const have = pick(balls.filter((t) => t.diameter <= limit + 1e-9), (a, b) => b.diameter - a.diameter)
      ?? pick(balls, (a, b) => a.diameter - b.diameter);
    if (have) return found(have);
    return rackOnly ? none('a ball nose end mill') : made('ball', { diameter: millSizeFor(limit === Infinity ? 6 : limit) });
  }
  // A chamfer that is drawn on the part wants the angle it is drawn at, and cone enough
  // for its width. A spot drill with that point makes the same cut, for whoever has one
  // and not the other.
  if (spec.family === 'chamfer') {
    const reaches = (t) => Math.abs(tipAngleOf(t) - spec.tipAngle) <= 1 && maxWidthFor(t, CHAMFER_CLEARANCE) >= spec.width - 1e-6;
    const narrowest = (type) => pick(milling.filter((t) => t.type === type && reaches(t)), (a, b) => a.diameter - b.diameter);
    const have = narrowest('chamfer') ?? (rackOnly ? narrowest('spot') : null);
    if (have) return found(have);
    if (rackOnly) return none(`a ${spec.tipAngle}° chamfer mill that cuts ${trim(spec.width)} mm wide`);
    const sizes = CHAMFER_SIZES.filter((diameter) => reaches({ ...createTool('chamfer'), diameter, tipAngle: spec.tipAngle, tipDiameter: 0.2 }));
    return made('chamfer', { diameter: sizes[0] ?? CHAMFER_SIZES[CHAMFER_SIZES.length - 1], tipAngle: spec.tipAngle });
  }
  // an end mill, no wider than the feature allows. `soft` is a size preferred
  // and not a size required (the outline and the roughing are not narrower than
  // anything): a rack with only wider ones gets the narrowest of them. `square` is
  // for the ones that finish a floor against a wall, where a bull nose leaves its corner.
  const limit = spec.maxDiameter > 0 ? spec.maxDiameter : Infinity;
  const mills = milling.filter((t) => t.type === 'flat' || t.type === 'bull');
  const goesIn = mills.filter((t) => t.diameter <= limit + 1e-9);
  const largest = (list) => pick([...list], (a, b) => b.diameter - a.diameter || (a.type === 'flat' ? -1 : 1));
  const square = (list) => (spec.square ? largest(list.filter((t) => t.type === 'flat')) : null) ?? largest(list);
  // One whose shank stays clear of any wall there can be beside it, and failing that, of
  // the walls of the place itself.
  const long = (mm, list = goesIn) => square(list.filter((t) => !(mm > 0) || reachCheck(t, mm).ok));
  // The size that was asked for, and one that does not rub where it goes round in a hole.
  const size = millSizeFor(limit === Infinity ? 12 : limit);
  const asked = goesIn.filter((t) => [size, limit].some((d) => Math.abs(t.diameter - d) <= DIAMETER_MATCH)
    && (!spec.square || t.type === 'flat') && !(spec.along > 0 && shankRubs(t, spec.along)));
  const have = long(spec.reach, asked) ?? (rackOnly
    ? long(spec.reach) ?? long(spec.depth) ?? (spec.soft ? square(goesIn) ?? pick([...mills], (a, b) => a.diameter - b.diameter) : null)
    // one of another size was made for something else, and is not what this was reckoned with
    : null);
  if (have) return found(have);
  if (rackOnly) {
    return none((limit === Infinity ? 'an end mill' : `an end mill of ⌀${Math.round(limit * 10) / 10} or under`)
      + (goesIn.length ? ` that goes ${Math.ceil(spec.depth ?? spec.reach)} mm deep` : ''));
  }
  return made('flat', { diameter: size });
}

/** The sizes a chamfer mill comes in, mm, and how far past the chamfer its tip goes (op-defaults.js chamfer). */
const CHAMFER_SIZES = [6, 8, 10, 12, 16, 20];
const CHAMFER_CLEARANCE = 0.3;

const LATHE_FAMILIES = new Set(['turning', 'boring', 'parting', 'threading']);

/** Which insert shapes turn a profile and which take a roughing cut, best first. */
const FINISHING_SHAPES = 'DVTCWSR';
const ROUGHING_SHAPES = 'CWSTDRV';

/**
 * The lathe's half of toolForSpec. What a lathe tool is chosen by is not a diameter:
 * an insert by its shape and nose, a bar by the hole it goes down and how far, a
 * blade by its width and how far it stands out.
 */
function latheToolFor(spec, tools, { rackOnly, found, made, none }) {
  const have = tools.filter((t) => t.type === spec.family);
  const best = (list, cost) => list.map((t) => [cost(t), t]).sort((a, b) => a[0] - b[0])[0]?.[1] ?? null;
  const reachOf = (t) => (t.maxDepth > 0 ? t.maxDepth : Infinity);

  if (spec.family === 'turning') {
    const finishing = spec.role === 'finish';
    const shapes = finishing ? FINISHING_SHAPES : ROUGHING_SHAPES;
    const rank = (t) => {
      const i = shapes.indexOf(t.insert ?? 'C');
      return i < 0 ? shapes.length : i;
    };
    // A made-up rougher is a rougher: the finishing pass gets an insert of its own
    // while nobody has chosen any, and is held to what there is once somebody has.
    const usable = have.filter((t) => t.hand !== 'L' && (rackOnly || !finishing || (t.noseRadius ?? 0) <= 0.5));
    const tool = best(usable, (t) => rank(t) + Math.abs((t.noseRadius ?? 0) - (finishing ? 0.4 : 0.8)) * 4);
    if (tool) return found(tool);
    if (rackOnly) return none('a right-hand turning insert');
    return finishing
      ? made('turning', { insert: 'D', insertCode: 'DCMT11T304', insertIc: 9.525, diameter: 9.525, noseRadius: 0.4, leadAngle: 93 })
      : made('turning', { insert: 'C', insertCode: 'CNMG120408', insertIc: 12.7, diameter: 12.7, noseRadius: 0.8, leadAngle: 95 });
  }

  if (spec.family === 'boring') {
    const fits = have.filter((t) => (t.minBore > 0 ? t.minBore : t.diameter * 1.3) <= spec.maxBore + 0.01);
    const tool = best(fits.filter((t) => reachOf(t) >= spec.reach - 1e-6), (t) => -t.diameter);
    if (tool) return found(tool);
    if (rackOnly) {
      return none(`a boring bar for a ⌀${trim(spec.maxBore)} hole that reaches ${trim(spec.reach)} mm`);
    }
    const [diameter, minBore] = boringBarFor(spec.maxBore) ?? BORING_BARS[0];
    return made('boring', {
      insert: 'C', insertCode: diameter < 12 ? 'CCMT040204' : 'CCMT060204', insertIc: diameter < 12 ? 4.76 : 6.35,
      diameter, minBore, noseRadius: 0.4, maxDepth: Math.max(diameter * BAR_OVERHANG, Math.ceil(spec.reach)),
    });
  }

  if (spec.family === 'parting') {
    // The widest that goes in, which is the stiffest; `reach` is how far it has to.
    // One for the inside of a hole is a tool of its own, and goes down that hole.
    const inside = !!spec.internal;
    const tool = best(have.filter((t) => (t.bladeWidth || t.diameter) <= spec.maxWidth + 0.005
      && (inside ? t.minBore > 0 && t.minBore <= spec.hole + 0.01 : !(t.minBore > 0))
      && reachOf(t) >= spec.reach - 1e-6), (t) => -(t.bladeWidth || t.diameter));
    if (tool) return found(tool);
    if (rackOnly) {
      return none(`${inside ? `an internal grooving blade for a ⌀${trim(spec.hole)} hole,` : 'a blade'} `
        + `${trim(spec.maxWidth)} mm wide or under, that reaches ${trim(spec.reach)} mm`);
    }
    return made('parting', {
      bladeWidth: spec.width, diameter: spec.width,
      ...(inside
        ? { minBore: Math.max(1, Math.floor(spec.hole)), maxDepth: Math.max(3, Math.ceil(spec.makeReach + 1)) }
        : { maxDepth: Math.max(6, Math.ceil(spec.makeReach + 1)) }),
    });
  }

  const tool = best(have.filter((t) => !(t.minBore > 0)), () => 0);
  if (tool) return found(tool);
  return rackOnly ? none('a threading insert') : made('threading', { bladeWidth: 1.5 });
}

const trim = (v) => `${Math.round(v * 10) / 10}`;

/**
 * A tool of this family and size with speeds for the material and the machine,
 * numbered clear of the rack.
 *
 * @param options.workDiameter on a lathe, what is spinning: the speed is the bar's
 * @param options.reach how deep it has to go, mm
 * @param options.along …and how much of that with its shank along a wall, where one as wide
 *   as the cutter rubs
 * @param options.deepOnlyIfInTheWay leave it as it comes unless its shank is wider than it is
 */
function build(type, over, tools, {
  material, machine, workDiameter, reach = 0, along = 0, deepOnlyIfInTheWay = false,
} = {}) {
  const tool = createTool(type);
  Object.assign(tool, defaultsForType(type, over), over);
  const cut = suggestCutting({
    type, diameter: tool.diameter, tipAngle: tool.tipAngle, pitch: tool.pitch, material, machine,
    noseRadius: tool.noseRadius, ...(workDiameter > 0 ? { workDiameter } : {}),
  });
  Object.assign(tool, cut);
  tool.number = tools.reduce((n, t) => Math.max(n, t.number ?? 0), 0) + 1;
  tool.name = suggestName(tool);
  const deep = Math.max(deepOnlyIfInTheWay && reachCheck(tool, reach).ok ? 0 : reach, along);
  if (deep > tool.fluteLength) lengthen(tool, deep);
  tool.suggested = true;
  return tool;
}

/** How far past the cut the neck of a long cutter goes, mm. */
const NECK_PAST = 1;
/** As long as the flutes of a drill come, in diameters. */
const LONGEST_DRILL = 12;

/**
 * Make a cutter that goes deeper than the flutes of its size are long: a drill has longer
 * flutes, and an end mill is ground away behind them, so that nothing above them touches.
 *
 * As it came, a ⌀5 cutter had a ⌀6 shank from 15mm up, and a plan that sent it 23mm down
 * a gap of its own width put the shank in the wall.
 */
function lengthen(tool, reach) {
  if (tool.type === 'drill') {
    tool.fluteLength = Math.min(Math.ceil(reach + tool.diameter), LONGEST_DRILL * tool.diameter);
    return;
  }
  const deep = Math.ceil(reach + NECK_PAST);
  tool.shank = [...neckOf(tool.diameter, deep - tool.fluteLength), ...tool.shank];
  tool.name += `, ${deep}mm reach`;
}

/**
 * The cutter each strategy is usually started with, for the ones nothing on the
 * part decides: the family it wants (engine/tool-match.js) at a size there is one
 * of in every shop.
 */
const USUAL = {
  face: ['flat', { diameter: 12 }],
  contour2d: ['flat', { diameter: 12 }],
  clear2d: ['flat', { diameter: 12 }],
  adaptive: ['flat', { diameter: 12 }],
  pocket: ['flat', { diameter: 6 }],
  slot: ['flat', { diameter: 6 }],
  bore: ['flat', { diameter: 6 }],
  drill: ['drill', { diameter: 5 }],
  spot: ['spot', { diameter: 6, tipAngle: 90 }],
  tap: ['tap', { diameter: 6 }],
  threadMill: ['threadmill', { diameter: 6 }],
  chamfer: ['chamfer', { diameter: 6, tipAngle: 90 }],
  engrave: ['chamfer', { diameter: 6, tipAngle: 60 }],
  vcarve: ['chamfer', { diameter: 6, tipAngle: 60 }],
  parallel3d: ['ball', { diameter: 6 }],
  scallop: ['ball', { diameter: 6 }],
  waterline: ['ball', { diameter: 6 }],
  finish5: ['ball', { diameter: 6 }],
  pencil: ['ball', { diameter: 3 }],
  turnFace: ['turning', {}],
  turnRough: ['turning', {}],
  turnFinish: ['turning', { noseRadius: 0.4 }],
  turnGroove: ['parting', {}],
  turnPart: ['parting', {}],
  turnThread: ['threading', {}],
  turnDrill: ['drill', { diameter: 8 }],
  turnBore: ['boring', {}],
};

/**
 * The cutter for an operation added by hand to a project whose rack nobody has
 * filled yet: one already made for another operation when it suits, a new one when
 * none does.
 *
 * An operation used to arrive with no cutter and an instruction to go and find
 * one, which put choosing from three hundred end mills between a newcomer and the
 * first toolpath. The part usually says what is wanted — a drill the size of the
 * hole, an end mill that goes into the pocket — and where it does not, the usual
 * size will show a path to argue with.
 *
 * @param options.proposals what the part asks for (engine/features.js), so the
 *   cutter fits it; [] when it has not been read
 * @returns { tool, created }, or null for a strategy that holds no cutter
 */
export function cutterFor(type, tools, { material, machine, proposals = [] } = {}) {
  // (a centre drill is a drilling operation too, and not the one somebody means)
  const wanted = proposals.find((p) => p.opType === type && !p.helper);
  if (wanted) {
    const { tool, created } = toolForSpec(wanted.toolSpec, tools, { material, machine, rackOnly: false });
    return { tool, created };
  }
  if (!USUAL[type]) return null;
  const mode = type.startsWith('turn') ? 'turn' : 'mill';
  const have = tools.find((t) => machineCanHold(t.type, mode) && suitsStrategy(type, t));
  if (have) return { tool: have, created: false };
  const [family, over] = USUAL[type];
  return { tool: build(family, over, tools, { material, machine }), created: true };
}

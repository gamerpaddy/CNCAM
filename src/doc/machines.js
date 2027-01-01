// Machines: the thing the program is actually going to run on.
//
// This used to be one dropdown holding a G-code dialect, which is the smallest
// part of what a machine is. A post says how to *spell* a move; it says nothing
// about how far the table goes, how fast a rapid really is, how fast the
// spindle will turn, or how long a tool change takes — and every one of those
// is a number the user needs before the program is worth trusting:
//
//   * Travel is the difference between a program and a program that stops
//     halfway through with a soft limit alarm.
//   * The rapid rate is most of the cycle time on a job with a lot of
//     retracts, and assuming 3000 mm/min on a machine that does 15000 makes a
//     ten minute estimate out of a four minute job.
//   * The acceleration is what decides whether it ever *reaches* a feed. On a
//     fine finishing pass over a small part a gentle machine spends a quarter of
//     the time getting up to speed (engine/motion.js).
//   * The spindle range decides whether "18000 rpm" is a speed or a wish.
//
// So a machine is a record you can edit and keep, and the posts become presets
// for making one. The dialect is still in there — it is a property of the
// machine, which is where it belonged all along.

import { uid } from './schema.js';
import { CHUCK_MODES } from '../engine/fixtures.js';
import { DEFAULT_PATH_TOLERANCE } from '../engine/motion.js';

export const MACHINE_KINDS = ['mill', 'turn'];

/**
 * The machines the app knows about out of the box, one per post plus the sizes
 * that go with the class of machine each post is usually found on.
 *
 * Presets, not truth: every one of these numbers is a starting point to
 * correct against the machine in front of you, which is exactly why they are
 * editable and why a project keeps its own copies.
 */
export const MACHINE_PRESETS = [
  {
    name: 'LinuxCNC 3-axis mill',
    kind: 'mill',
    post: 'linuxcnc',
    travel: [400, 250, 180],
    rapidFeed: 6000,
    rapidFeedZ: 4000,
    acceleration: 500,
    accelerationZ: 400,
    maxFeed: 5000,
    spindleMin: 100,
    spindleMax: 8000,
    spindlePower: 2.2,
    toolChanger: 'auto',
    toolChangeSeconds: 8,
    coolant: true,
    notes: 'A knee or bed mill under LinuxCNC: canned drill cycles, G43 tool '
      + 'length compensation, arcs.',
  },
  {
    name: 'GRBL router',
    kind: 'mill',
    post: 'grbl',
    travel: [750, 750, 100],
    rapidFeed: 4000,
    rapidFeedZ: 2000,
    acceleration: 400,
    accelerationZ: 250,
    maxFeed: 3000,
    spindleMin: 6000,
    spindleMax: 24000,
    spindlePower: 1.5,
    toolChanger: 'manual',
    toolChangeSeconds: 60,
    coolant: false,
    notes: 'A hobby router on GRBL: no tool changer, no canned cycles, and a '
      + 'trim-router spindle that will not run slowly.',
  },
  {
    name: 'Benchtop CNC mill',
    kind: 'mill',
    post: 'linuxcnc',
    travel: [230, 130, 250],
    rapidFeed: 2500,
    rapidFeedZ: 1800,
    acceleration: 250,
    accelerationZ: 200,
    maxFeed: 1500,
    spindleMin: 200,
    spindleMax: 5000,
    spindlePower: 0.75,
    toolChanger: 'manual',
    toolChangeSeconds: 45,
    coolant: false,
    notes: 'A converted benchtop mill: small envelope, modest rapids, and a '
      + 'tool change that means walking over to it.',
  },
  {
    // A 4th axis bolted to a 3-axis mill: one rotary, so 3+1 indexing. It can
    // tilt a face up about X but cannot turn one sideways — see engine/indexing.js.
    name: '4-axis mill (A rotary)',
    kind: 'mill',
    post: 'linuxcnc',
    travel: [400, 250, 180],
    rapidFeed: 6000,
    rapidFeedZ: 4000,
    acceleration: 500,
    accelerationZ: 400,
    maxFeed: 5000,
    spindleMin: 100,
    spindleMax: 10000,
    spindlePower: 2.2,
    toolChanger: 'auto',
    toolChangeSeconds: 8,
    coolant: true,
    // The list runs base → part: the A cradle carries the work directly here.
    rotary: [{ letter: 'A', axis: [1, 0, 0], min: -120, max: 120 }],
    notes: 'A 3-axis mill with a 4th-axis rotary table on X: 3+1 indexed work, '
      + 'and simple wrap-round engraving on the A axis.',
  },
  {
    // A trunnion cradle: A tilts, C turns the plate on it. Two rotaries, so any
    // face is reachable — 3+2 indexed machining.
    name: '5-axis trunnion mill (A/C)',
    kind: 'mill',
    post: 'linuxcnc',
    travel: [500, 400, 400],
    rapidFeed: 12000,
    rapidFeedZ: 10000,
    acceleration: 2000,
    accelerationZ: 2000,
    maxFeed: 8000,
    spindleMin: 60,
    spindleMax: 18000,
    spindlePower: 3.7,
    toolChanger: 'auto',
    toolChangeSeconds: 6,
    coolant: true,
    // base → part: the A cradle carries the C turntable, which carries the work.
    rotary: [
      { letter: 'A', axis: [1, 0, 0], min: -120, max: 120 },
      { letter: 'C', axis: [0, 0, 1], min: -360, max: 360 },
    ],
    notes: 'A trunnion-table mill: A tilts the cradle, C turns the plate on it. '
      + '3+2 indexed machining reaches every face without re-fixturing.',
  },
  {
    name: 'LinuxCNC lathe',
    kind: 'turn',
    post: 'lathe',
    // X is a *radius* here, as everywhere else inside the app; the post doubles
    // it. So "swing" is 2 × the X travel.
    travel: [110, 0, 500],
    rapidFeed: 5000,
    rapidFeedZ: 5000,
    acceleration: 800,
    accelerationZ: 800,
    maxFeed: 2000,
    spindleMin: 50,
    spindleMax: 2500,
    spindlePower: 2.2,
    toolChanger: 'auto',
    toolChangeSeconds: 4,
    coolant: true,
    chuck: {
      name: '3-jaw chuck', jaws: 3, chuckMode: 'outside',
      bodyDiameter: 125, bodyLength: 60, jawWidth: 18, jawLength: 25,
    },
    notes: 'A CNC lathe with a turret: X is programmed as a diameter, Z runs '
      + 'along the bar.',
  },
  {
    name: 'Small toolroom lathe',
    kind: 'turn',
    post: 'lathe',
    travel: [60, 0, 250],
    rapidFeed: 2000,
    rapidFeedZ: 2000,
    acceleration: 250,
    accelerationZ: 250,
    maxFeed: 600,
    spindleMin: 60,
    spindleMax: 2000,
    spindlePower: 1.1,
    toolChanger: 'manual',
    toolChangeSeconds: 30,
    coolant: false,
    chuck: {
      name: '80 mm 3-jaw chuck', jaws: 3, chuckMode: 'outside',
      bodyDiameter: 80, bodyLength: 40, jawWidth: 12, jawLength: 15,
    },
    notes: 'A converted toolroom lathe: one tool at a time, gently.',
  },
];

/** A full machine record from a preset or a partial one. */
export function createMachine(preset = {}) {
  const base = MACHINE_PRESETS.find((m) => m.kind === (preset.kind ?? 'mill'))
    ?? MACHINE_PRESETS[0];
  const merged = { ...base, ...preset };
  return {
    id: uid('machine'),
    name: merged.name ?? 'New machine',
    kind: MACHINE_KINDS.includes(merged.kind) ? merged.kind : 'mill',
    post: merged.post ?? base.post,
    travel: [...(merged.travel ?? base.travel)],
    rapidFeed: num(merged.rapidFeed, base.rapidFeed),
    rapidFeedZ: num(merged.rapidFeedZ, merged.rapidFeed ?? base.rapidFeedZ),
    // How hard the axes can push, mm/s²: what the estimate and the simulation's
    // clock plan the motion with (engine/motion.js). 0 is "not stated", and the
    // clock goes back to distance over feed.
    acceleration: num(merged.acceleration, base.acceleration),
    accelerationZ: num(merged.accelerationZ, merged.acceleration ?? base.accelerationZ),
    // How far off a corner the control may pass to keep moving, mm. A LinuxCNC
    // program says it (G64 P); on GRBL it is a setting of the board, $11. 0 leaves
    // the word out and the control at whatever it starts up in.
    pathTolerance: num(merged.pathTolerance, DEFAULT_PATH_TOLERANCE),
    maxFeed: num(merged.maxFeed, base.maxFeed),
    spindleMin: num(merged.spindleMin, base.spindleMin),
    spindleMax: num(merged.spindleMax, base.spindleMax),
    // What the spindle can put into the cut, kW. Zero means "not stated": the
    // power check stays quiet rather than guess at a machine it knows nothing of.
    spindlePower: num(merged.spindlePower, base.spindlePower ?? 0),
    toolChanger: merged.toolChanger === 'manual' ? 'manual' : 'auto',
    toolChangeSeconds: num(merged.toolChangeSeconds, base.toolChangeSeconds),
    coolant: merged.coolant !== false,
    // Whether to post curves as G2/G3 rather than as the chords they were
    // planned from. This was a project-wide tick on the toolbar, which is the
    // wrong place for it twice over: it is a fact about the controller — some
    // take arcs, some take them badly, a lathe post here takes none — and a
    // project that runs its roughing on the router and its finishing on the
    // mill needs a different answer for each. On the machine it travels with
    // the machine, and switching machines no longer silently changes how the
    // last one's files would have been written. See post/core.js.
    arcs: merged.arcs !== false,
    // What this machine wants said before the job and after it.
    //
    // Every shop has a few lines that belong to the machine and to nothing
    // else: the WCS it homes into, an air blast, a probe macro, the M-code that
    // opens the guard, `G53 G0 Z0` to park the head where the operator can
    // reach the vice. None of that is CAM — the post cannot know it and no
    // strategy produces it — and until now the only way to get it into a file
    // was to open the .nc in an editor after every export, which is a step that
    // gets forgotten exactly once.
    //
    // It belongs to the machine rather than to the project because that is what
    // it describes: the same part run on the router and on the mill needs a
    // different pair, and neither should follow the job to the other machine.
    // Written verbatim — this is the one place in the post that does not check
    // what it is emitting, which is the point of it.
    startGcode: typeof merged.startGcode === 'string' ? merged.startGcode : '',
    endGcode: typeof merged.endGcode === 'string' ? merged.endGcode : '',
    // And before every tool change, the first one included: the park the changer
    // needs, in machine coordinates a post cannot know are homed. The program
    // already lifts to its own travel height after a change (post/core.js
    // `approach`); this is for the machine that wants more than that first.
    toolChangeGcode: typeof merged.toolChangeGcode === 'string' ? merged.toolChangeGcode : '',
    // Rotary axes for indexed 3+1 / 3+2 work, base → part. A plain 3-axis
    // machine has none; a machine that lists them can hold a tilted face under
    // the spindle without the operator re-fixturing. See engine/indexing.js.
    rotary: normalizeRotary(merged.rotary ?? base.rotary),
    // The chuck that is bolted to this machine's spindle, or null for a machine
    // that holds work some other way (a vice on a mill's table). A setup made on
    // the machine starts with this chuck, fitted to its stock — see
    // engine/fixtures.js chuckFixtureFor. Nothing else about the work holding
    // lives here: a vice is a fixture of the job, a chuck is a fact of the lathe.
    chuck: normalizeChuck(merged.chuck),
    // Who does the pivot arithmetic in a simultaneous 5-axis program: see
    // TCP_MODES. A fact about the control, so it lives on the machine.
    tcp: TCP_MODES[merged.tcp] ? merged.tcp : 'kins',
    // How a feed is written. A lathe's natural unit is mm per *revolution* —
    // that is what makes the chip the same thickness at every diameter, and it
    // is the figure quoted on an insert box. A mill has no such thing.
    feedMode: merged.feedMode === 'perMinute' || merged.kind === 'mill'
      ? 'perMinute'
      : (merged.feedMode ?? (merged.kind === 'turn' ? 'perRev' : 'perMinute')),
    notes: merged.notes ?? '',
  };
}

/**
 * A machine's chuck, cleaned up: a name, the number of jaws, how it grips, the
 * body it is drawn with and the most its jaws stand out. Anything that is not a
 * record is "no chuck", and a number that is not one becomes the lathe default,
 * so a hand-edited file cannot give the keep-out a body of NaN millimetres.
 */
export function normalizeChuck(chuck) {
  if (!chuck || typeof chuck !== 'object' || Array.isArray(chuck)) return null;
  const positive = (v, fallback) => (Number.isFinite(v) && v > 0 ? v : fallback);
  const jaws = Number.isFinite(chuck.jaws) ? Math.min(8, Math.max(2, Math.round(chuck.jaws))) : 3;
  return {
    name: typeof chuck.name === 'string' && chuck.name.trim() ? chuck.name.trim().slice(0, 60) : 'Chuck',
    jaws,
    chuckMode: CHUCK_MODES.includes(chuck.chuckMode) ? chuck.chuckMode : 'outside',
    bodyDiameter: positive(chuck.bodyDiameter, 125),
    bodyLength: positive(chuck.bodyLength, 60),
    jawWidth: positive(chuck.jawWidth, 18),
    jawLength: positive(chuck.jawLength, 25),
  };
}

/** The chuck a machine without one gets when somebody ticks "has a chuck". */
export function defaultChuck(kind = 'turn') {
  const preset = MACHINE_PRESETS.find((m) => m.kind === kind && m.chuck)
    ?? MACHINE_PRESETS.find((m) => m.chuck);
  return normalizeChuck(preset?.chuck);
}

function num(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * How a control keeps the tool tip where the program says while the table tilts
 * (tool-centre-point, "TCP"), and so what the post writes for simultaneous
 * 5-axis. In the first two the program is in part coordinates and the control
 * does the pivot sum; in the third the post does it and writes machine axes.
 */
export const TCP_MODES = {
  kins: 'Control does it — LinuxCNC trt kinematics (no extra words)',
  'g43.4': 'Control does it — G43.4 (Fanuc, Haas, Okuma style)',
  none: 'Post does it — pivot point, G93 inverse-time feed',
};

/**
 * A machine's rotary axis list, cleaned up: a unit axis vector, an uppercase
 * letter, and optional soft limits. Missing or malformed becomes an empty list
 * — a 3-axis machine, which is the safe reading of "no rotary stated".
 */
function normalizeRotary(rotary) {
  if (!Array.isArray(rotary)) return [];
  return rotary
    .filter((a) => a && Array.isArray(a.axis) && a.axis.length === 3)
    .map((a) => {
      const n = Math.hypot(a.axis[0], a.axis[1], a.axis[2]) || 1;
      return {
        letter: String(a.letter ?? 'A').toUpperCase().slice(0, 1),
        axis: [a.axis[0] / n, a.axis[1] / n, a.axis[2] / n],
        ...(Number.isFinite(a.min) ? { min: a.min } : {}),
        ...(Number.isFinite(a.max) ? { max: a.max } : {}),
        // Simultaneous 5-axis only: which way the machine counts. The solve is
        // right-handed about `axis`; a machine whose positive A runs the other
        // way carries -1, and the post writes the angle times it. Kept only
        // when it is the unusual -1 so a plain record stays plain.
        ...(a.sign === -1 ? { sign: -1 } : {}),
        // …and how fast it may swing, in degrees per minute — the figure that
        // makes a tilt-heavy path take longer than its tip travel suggests.
        ...(Number.isFinite(a.maxFeed) && a.maxFeed > 0 ? { maxFeed: a.maxFeed } : {}),
      };
    });
}

/**
 * Rotary configurations offered as a single choice, because "how many rotary
 * axes and which way do they point" is a fact about a machine, not five numbers
 * to type. Editing axis vectors by hand is how you configure a B axis that turns
 * about X by mistake; a named list is how you don't. See engine/indexing.js for
 * what each buys — 3+1 tilts about one axis, 3+2 adds a turntable and reaches
 * any face.
 */
export const ROTARY_KINDS = {
  none: { label: '3-axis — no rotary', rotary: [] },
  A: { label: '3+1 — A rotary (tilts about X)', rotary: [{ letter: 'A', axis: [1, 0, 0], min: -120, max: 120 }] },
  B: { label: '3+1 — B rotary (tilts about Y)', rotary: [{ letter: 'B', axis: [0, 1, 0], min: -120, max: 120 }] },
  AC: {
    label: '3+2 — A/C trunnion (tilt + turntable)',
    rotary: [{ letter: 'A', axis: [1, 0, 0], min: -120, max: 120 }, { letter: 'C', axis: [0, 0, 1], min: -360, max: 360 }],
  },
  BC: {
    label: '3+2 — B/C trunnion (tilt + turntable)',
    rotary: [{ letter: 'B', axis: [0, 1, 0], min: -120, max: 120 }, { letter: 'C', axis: [0, 0, 1], min: -360, max: 360 }],
  },
};

/** Which rotary configuration a machine's axes match, for the picker. */
export function rotaryKindOf(machine) {
  const letters = (machine?.rotary ?? []).map((a) => a.letter).join('');
  return { '': 'none', A: 'A', B: 'B', AC: 'AC', CA: 'AC', BC: 'BC', CB: 'BC' }[letters] ?? 'none';
}

/** A fresh, normalised copy of a rotary configuration by name. */
export function rotaryPreset(kind) {
  return (ROTARY_KINDS[kind] ?? ROTARY_KINDS.none).rotary.map((a) => ({ ...a, axis: [...a.axis] }));
}

/** The starting rack: one machine per preset, so there is always one to pick. */
export function defaultMachines() {
  return MACHINE_PRESETS.map((preset) => createMachine(preset));
}

/** Every machine of a kind, in list order. */
export function machinesFor(project, kind) {
  return (project.machines ?? []).filter((m) => m.kind === kind);
}

/**
 * The machine a program for this kind will be posted for.
 *
 * Falls back to the first of its kind rather than to nothing: a project with a
 * dangling machine id is a project that would otherwise silently lose its
 * travel limits and its rapid rate, and the point of those numbers is that they
 * are always applied.
 */
export function activeMachine(project, kind) {
  const pool = machinesFor(project, kind);
  if (pool.length === 0) return null;
  const chosen = pool.find((m) => m.id === project.machineIds?.[kind]);
  return chosen ?? pool[0];
}

/**
 * The travel envelope as a pair of corners, centred on the work zero.
 *
 * Travel is quoted as a size because that is how a machine is sold and how the
 * tape measure reads. Where the work zero sits inside it is a setup decision
 * nothing here can know, so the check below is deliberately about *span* rather
 * than about absolute position: a program 500mm wide will not fit a 400mm table
 * however it is placed, and that is the failure worth catching before the
 * spindle finds it.
 */
export function travelSpan(machine, axis) {
  const index = { x: 0, y: 1, z: 2 }[axis] ?? 0;
  const value = machine?.travel?.[index];
  return Number.isFinite(value) && value > 0 ? value : Infinity;
}

/**
 * Does a program fit this machine, and does it ask for speeds it cannot reach?
 *
 * @param extent { min: [x,y,z], max: [x,y,z] } of every move in the program
 * @param speeds { maxRpm, minRpm, maxFeed } the program asks for, each with the
 *   operation that asks for it in `speeds.at` — "an operation asks for 12000
 *   rpm" in a twelve-operation program means opening twelve Speeds tabs to find
 *   which one, and the app already knows
 * @returns [{ level, text }] — empty when everything fits
 */
export function machineWarnings(machine, extent, speeds = {}) {
  const who = (key) => (speeds.at?.[key] ? `${speeds.at[key]} asks` : 'an operation asks');
  const out = [];
  if (!machine) return out;
  const axes = machine.kind === 'turn' ? ['x', 'z'] : ['x', 'y', 'z'];
  const index = { x: 0, y: 1, z: 2 };

  if (extent) {
    for (const axis of axes) {
      const span = travelSpan(machine, axis);
      if (!Number.isFinite(span)) continue;
      const used = extent.max[index[axis]] - extent.min[index[axis]];
      if (!(used > span + 1e-6)) continue;
      // X on a lathe is a radius in here and a diameter on the machine, and
      // travel is quoted the same way the axis is programmed
      const shown = machine.kind === 'turn' && axis === 'x' ? used * 2 : used;
      const limit = machine.kind === 'turn' && axis === 'x' ? span * 2 : span;
      out.push({
        level: 'warn',
        text: `the program needs ${shown.toFixed(1)}mm of ${axis.toUpperCase()} and `
          + `${machine.name} has ${limit.toFixed(0)}mm`,
      });
    }
  }

  if (speeds.maxRpm > 0 && machine.spindleMax > 0 && speeds.maxRpm > machine.spindleMax) {
    out.push({
      level: 'warn',
      text: `${who('maxRpm')} for ${Math.round(speeds.maxRpm)} rpm and the spindle `
        + `tops out at ${machine.spindleMax}`,
    });
  }
  if (speeds.minRpm > 0 && machine.spindleMin > 0 && speeds.minRpm < machine.spindleMin) {
    out.push({
      level: 'warn',
      text: `${who('minRpm')} for ${Math.round(speeds.minRpm)} rpm and the spindle `
        + `will not turn below ${machine.spindleMin}`,
    });
  }
  if (speeds.maxFeed > 0 && machine.maxFeed > 0 && speeds.maxFeed > machine.maxFeed) {
    out.push({
      level: 'warn',
      text: `${speeds.at?.maxFeed ? `${speeds.at.maxFeed} feeds at` : 'a feed of'} `
        + `${Math.round(speeds.maxFeed)} mm/min, above the machine's ${machine.maxFeed}`,
    });
  }
  return out;
}

/** One line describing a machine, for a dropdown or a tooltip. */
export function describeMachine(machine) {
  if (!machine) return 'no machine';
  const travel = machine.kind === 'turn'
    ? `⌀${(machine.travel[0] * 2).toFixed(0)} × ${machine.travel[2].toFixed(0)}mm`
    : machine.travel.map((v) => v.toFixed(0)).join(' × ');
  // the rotary axes, when there are any, because "can this machine do the 3+2
  // job I set up" is answered here in the list before it is at the machine
  const rotary = (machine.rotary ?? []).length
    ? ` · ${machine.rotary.map((a) => a.letter).join('')} rotary`
    : '';
  return `${travel} · ${machine.spindleMin}–${machine.spindleMax} rpm · `
    + `G0 ${machine.rapidFeed} mm/min · ${machine.post}${rotary}`;
}

// The setup panel: the program as a sequence, how the part is held, and what
// it is being cut out of.
//
// These are the decisions that apply to every operation under the setup, which
// is why they live on the setup rather than being repeated on each of them.

import { el } from '../layout.js';
import { plural } from '../../engine/text.js';
import {
  STOCK_KINDS, STOCK_KIND_LABELS, STOCK_ALIGNMENTS, STOCK_ALIGN_LABELS,
  computeStock, isRoundStock, chuckingAllowanceFor,
} from '../../engine/stock.js';
import {
  ORIGIN_MODES, ORIGIN_LABELS, ORIENTATION_PRESETS, resolveSetup,
} from '../../engine/setup.js';
import { orientationFor, indexKind } from '../../engine/indexing.js';
import { wrapFor, linearExtent, WRAP_AXES, WRAP_AXIS_LABELS } from '../../engine/wrap.js';
import { setupModelIds } from '../actions/setup-space.js';
import { boreProfile, boreNarrowestSection } from '../../engine/lathe.js';
import { computeBounds, mergeMeshes } from '../../geom/mesh.js';
import { opStatus, formatTime, toolChangesIn } from '../op-status.js';
import { machineWarnings } from '../../doc/machines.js';
import { speedFixes } from '../../doc/machine-fit.js';
import { withKey } from '../shortcuts.js';
import { effectiveCutting, fastestFeedOf } from '../../engine/cutting.js';
import { MOVE_STRIDE, OP } from '../../engine/cl.js';
import { fieldRow, roundMicron, propRow } from './fields.js';
import { MATERIALS } from '../../doc/materials.js';
import { fiveAxisChecks } from '../../engine/five/assistant.js';
import { fiveAxisEnabled } from '../settings.js';
import { numberInput, parseNumber, formatNumber } from '../number-input.js';

const ORIENTATION_FIELDS = [
  {
    path: 'orientation.origin', label: 'Zero point', type: 'select',
    options: ORIGIN_MODES, labels: ORIGIN_LABELS,
    onChange: (app, setup, mode) => setZeroPoint(app, setup, mode),
  },
  // Beside the zero point, because it is the other half of the same fact: where
  // zero is on the part, and which of the control's registers holds it.
  {
    path: 'wcs', label: 'Work offset', type: 'select',
    options: ['G54', 'G55', 'G56', 'G57', 'G58', 'G59'],
    hint: 'Which of the control\'s work coordinate systems this setup\'s zero is '
      + 'set in. Two setups on the table at once need two different ones.',
  },
  // These rotate the *model* into setup space, so they survive on the lathe:
  // a shaft modelled with its axis along Y has to be stood up on the spindle
  // axis before anything else is true about it.
  { path: 'orientation.rotationDeg.0', label: 'Rotate X (°)', type: 'number' },
  { path: 'orientation.rotationDeg.1', label: 'Rotate Y (°)', type: 'number' },
  { path: 'orientation.rotationDeg.2', label: 'Rotate Z (°)', type: 'number' },
];

/** A lathe moves in X and Z. Nothing is ever positioned across the bar. */
function isTurning(setup) { return (setup.mode ?? 'mill') === 'turn'; }

/** Fields that only mean something on a machine with a table under the part. */
function milling(setup) { return !isTurning(setup); }

const STOCK_FIELDS = [
  {
    path: 'material', label: 'Material', type: 'select',
    options: MATERIALS.map((m) => m.id),
    labels: Object.fromEntries(MATERIALS.map((m) => [m.id, m.name])),
    hint: 'What the billet is made of. Sets the speeds and feeds the tool wizard '
      + 'suggests, what a cut is checked against, and the look of the stock in the simulation.',
  },
  {
    path: 'stock.kind', label: 'Stock', type: 'select',
    options: STOCK_KINDS, labels: STOCK_KIND_LABELS,
  },
  // A margin is metal round the part, so there is no such thing as a negative
  // one: the billet has to hold the part it is cut from. The fields took any
  // number, and -200 on a 90mm part turned the box inside out — every strategy
  // then planned against a billet whose far side was nearer than its near side,
  // and the plate came out as a 25-hour program 340mm across.
  { path: 'stock.margin.0', label: 'Margin X (mm)', type: 'number', min: 0, when: isMargin },
  { path: 'stock.margin.1', label: 'Margin Y (mm)', type: 'number', min: 0, when: isMargin },
  { path: 'stock.margin.2', label: 'Margin top (mm)', type: 'number', min: 0, when: isMargin },
  { path: 'stock.marginBottom', label: 'Margin under (mm)', type: 'number', min: 0, when: isMargin },

  // A billet is a size you can measure with a rule, not a pair of absolute
  // corners in whatever frame the CAD happened to author the part in.
  { path: 'stock.box.size.0', label: 'Width X (mm)', type: 'number', min: 0.1, when: isBox },
  { path: 'stock.box.size.1', label: 'Depth Y (mm)', type: 'number', min: 0.1, when: isBox },
  { path: 'stock.box.size.2', label: 'Height Z (mm)', type: 'number', min: 0.1, when: isBox },
  {
    path: 'stock.box.align', label: 'Part sits', type: 'select',
    options: STOCK_ALIGNMENTS, labels: STOCK_ALIGN_LABELS, when: isBox,
  },
  { path: 'stock.box.offset.0', label: 'Shift X (mm)', type: 'number', when: isBox },
  { path: 'stock.box.offset.1', label: 'Shift Y (mm)', type: 'number', when: isBox },
  { path: 'stock.box.offset.2', label: 'Shift Z (mm)', type: 'number', when: isBox },

  {
    path: 'stock.cylinder.diameter', label: 'Diameter (mm)', type: 'number', min: 0.1,
    when: isRound,
    hint: 'The bar you are putting in the chuck, measured across',
  },
  {
    path: 'stock.cylinder.innerDiameter', label: 'Bore ⌀ (mm)', type: 'number', min: 0,
    when: isTube,
    hint: 'The hole down the middle. Nothing inside it is material, so roughing '
      + 'stops there instead of cutting air.',
  },
  { path: 'stock.cylinder.height', label: 'Length Z (mm)', type: 'number', min: 0.1, when: isRound },
  // Bar goes in a chuck, and a chuck holds it on the spindle axis. Offering to
  // shift it sideways offers a bar that is not concentric with the thing turning
  // it, which is not a setup — it is a mistake with two fields to type it into.
  // "Part sits" is the same mistake in one field: the alignments are XY ones
  // ("Part at the X−Y− corner"), and taking either of them puts the part off
  // centre by half the difference in diameter. So it is a milling question too.
  {
    path: 'stock.cylinder.align', label: 'Part sits', type: 'select',
    options: STOCK_ALIGNMENTS, labels: STOCK_ALIGN_LABELS,
    when: (s) => isRound(s) && milling(s),
  },
  {
    path: 'stock.cylinder.offset.0', label: 'Shift X (mm)', type: 'number',
    when: (s) => isRound(s) && milling(s),
  },
  {
    path: 'stock.cylinder.offset.1', label: 'Shift Y (mm)', type: 'number',
    when: (s) => isRound(s) && milling(s),
  },
  { path: 'stock.cylinder.offset.2', label: 'Shift Z (mm)', type: 'number', when: isRound },
];

function isMargin(setup) { return setup.stock.kind === 'box-margin'; }

function isBox(setup) { return setup.stock.kind === 'box'; }

function isTube(setup) { return setup.stock.kind === 'tube'; }

function isRound(setup) { return isRoundStock(setup.stock); }

/**
 * The program, as the person running it would read it.
 *
 * Everything else in this app is one operation at a time. A job is a sequence:
 * which cutter goes in when, in what order, for how long. That is the view you
 * need to sanity-check a setup — three tool changes when two would do, a finish
 * pass before the roughing that feeds it — and there was nowhere to see it.
 */
function jobSummarySection(doc, setup, app) {
  const rows = [el('h2', {}, ['Program'])];
  const ops = setup.operations.filter((op) => op.enabled);
  if (setup.operations.length === 0) {
    // The step that follows setting the part up, where the setting up was done
    const readable = doc.project.models.length > 0;
    rows.push(el('div', { class: 'prop-note' }, [readable
      ? `No operations yet. The part can be read for the ones it needs: its ${milling(setup)
        ? 'top, pockets, holes, slopes and outline' : 'end, outside, hole and grooves'}.`
      : 'No operations yet.']));
    rows.push(el('div', { class: 'prop-actions' }, [
      ...(readable ? [el('button', {
        type: 'button',
        class: 'primary',
        title: 'Reads the part and offers the operations for it, with cutters — you choose which to add',
        onclick: () => app?.actions?.proposeOperations(setup),
      }, ['Propose operations…'])] : []),
      el('button', {
        type: 'button',
        title: withKey('Choose a machining strategy yourself', 'addOperation'),
        onclick: () => app?.actions?.addOperation(setup),
      }, ['Add by hand…']),
    ]));
    return rows;
  }
  if (ops.length === 0) {
    rows.push(el('div', { class: 'prop-note' }, ['No enabled operations in this setup.']));
    return rows;
  }

  let seconds = 0;
  let generated = 0;
  let stale = 0;
  const { changes: toolChanges } = toolChangesIn(doc, ops);
  const lines = [];

  for (const op of ops) {
    const tool = doc.project.tools.find((t) => t.id === op.toolId);
    const status = opStatus(doc, op);
    if (status) { seconds += status.seconds; generated++; if (status.stale) stale++; }
    lines.push(el('div', { class: 'job-row' }, [
      el('span', { class: 'job-tool' }, [tool && op.type !== 'command' ? `T${tool.number}` : '—']),
      el('span', { class: 'job-name' }, [op.name]),
      el('span', { class: 'job-time' }, [status ? status.timeText : '·']),
    ]));
  }

  rows.push(el('div', { class: 'job-list' }, lines));
  // Tool changes are part of the cycle time and a large part of it on a machine
  // without a changer: four seconds on a turret and a minute by hand is the
  // difference between two programs that look identical in every other way.
  const machine = doc.machineRecord();
  const changeSeconds = toolChanges * (machine?.toolChangeSeconds ?? 0);
  const summary = [
    `${plural(ops.length, 'operation')}`,
    `${plural(toolChanges, 'tool change')}`
      + (changeSeconds > 0 ? ` (${formatTime(changeSeconds)})` : ''),
  ];
  if (generated === ops.length && stale === 0) {
    summary.push(`≈ ${formatTime(seconds + changeSeconds)}`);
  }
  rows.push(el('div', { class: 'prop-note' }, [summary.join(' · ')]));

  if (generated < ops.length) {
    rows.push(el('div', { class: 'prop-note' }, [
      `${ops.length - generated} not generated yet, so the total is incomplete.`,
    ]));
  } else if (stale > 0) {
    rows.push(el('div', { class: 'prop-note warn' }, [
      `${plural(stale, 'operation')} ${stale === 1 ? 'has' : 'have'} changed since generation.`,
    ]));
  }
  rows.push(...machineFitRows(doc, setup, app));
  return rows;
}

/**
 * Whether the generated program fits the machine it is for.
 *
 * A soft-limit alarm halfway through a program is an hour of setup thrown away
 * for something that was knowable before the file was written, and a spindle
 * asked for 24000 rpm when it tops out at 8000 simply runs at 8000 and takes
 * the surface speed the cutter was chosen for away with it. Neither says
 * anything at the machine until it is too late to be useful.
 *
 * Shown here rather than only in the status bar, because a status line is gone
 * by the time you have finished reading the panel.
 */
function machineFitRows(doc, setup, app) {
  const machine = doc.machineRecord();
  if (!machine) return [];
  const programs = [];
  for (const op of setup.operations) {
    const cl = doc.toolpaths.get(op.id);
    if (op.enabled && cl) programs.push(cl);
  }
  if (programs.length === 0) return [];

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const cl of programs) {
    const d = cl.moves;
    for (let n = 0; n < cl.count; n++) {
      const o = n * MOVE_STRIDE;
      for (let k = 0; k < 3; k++) {
        if (d[o + 1 + k] < min[k]) min[k] = d[o + 1 + k];
        if (d[o + 1 + k] > max[k]) max[k] = d[o + 1 + k];
      }
      if (d[o] === OP.DRILL && d[o + 4] > max[2]) max[2] = d[o + 4];
    }
  }
  if (!Number.isFinite(min[0])) return [];

  let maxRpm = 0;
  let minRpm = Infinity;
  let maxFeed = 0;
  // which operation asks for each, so the note names it rather than sending you
  // through every Speeds tab in the setup to find out — see doc/machines.js
  const at = {};
  for (const op of setup.operations) {
    const tool = doc.project.tools.find((t) => t.id === op.toolId);
    // and only the ones that put something in the file, which is the same
    // program the extent above is measured from
    if (!op.enabled || !tool || !(doc.toolpaths.get(op.id)?.count > 0)) continue;
    const c = effectiveCutting(op, tool);
    if (c.spindleRpm > 0) {
      if (c.spindleRpm > maxRpm) { maxRpm = c.spindleRpm; at.maxRpm = op.name; }
      if (c.spindleRpm < minRpm) { minRpm = c.spindleRpm; at.minRpm = op.name; }
    }
    const fastest = fastestFeedOf(doc.toolpaths.get(op.id), c);
    if (fastest > maxFeed) { maxFeed = fastest; at.maxFeed = op.name; }
  }

  // A wrapped setup's developed axis is not travel: that direction is round the
  // bar, the file has no word for it, and the table does not move there. See
  // engine/wrap.js linearExtent.
  const travel = linearExtent(wrapFor(setup, machine), { min, max });
  const warnings = machineWarnings(machine, travel, {
    maxRpm, minRpm: Number.isFinite(minRpm) ? minRpm : 0, maxFeed, at,
  });
  const used = (k) => (Number.isFinite(travel.min[k])
    ? `${(travel.max[k] - travel.min[k]).toFixed(0)}` : '—');
  if (warnings.length === 0) {
    return [el('div', { class: 'prop-note' }, [
      `Fits ${machine.name}: ${used(0)} × ${used(1)} × ${used(2)} mm of travel used.`,
    ])];
  }
  const rows = warnings.map((w) => el('div', { class: 'prop-note warn' }, [`${machine.name}: ${w.text}.`]));
  const fixes = speedFixes(setup, doc.project.tools, machine);
  if (fixes.length) {
    rows.push(el('div', { class: 'prop-actions' }, [el('button', {
      type: 'button',
      title: fixes.map((f) => f.label).join('\n'),
      onclick: () => app?.actions?.fitSpeeds(setup),
    }, [`Fit the speeds to ${machine.name}`])]));
  }
  return rows;
}

export function setupSections(doc, setup, app) {
  // Which machine this setup is for is decided by the Mill/Lathe tab and shown
  // rather than edited: retyping it under an operation list would leave every
  // one of those operations belonging to a machine that cannot run it.
  const rows = [el('div', { class: 'prop-note' }, [
    (setup.mode ?? 'mill') === 'turn'
      ? 'Lathe setup. The part spins about Z, stock is a bar, and the profile is '
        + 'the largest radius at each point along it. X in the G-code is a diameter.'
      : 'Mill setup. The part is held still and the cutter moves in X, Y and Z.',
  ])];
  rows.push(...jobSummarySection(doc, setup, app));
  rows.push(...partRows(doc, setup));
  rows.push(el('h2', {}, ['Orientation']));
  rows.push(orientationPresetRow(doc, setup));
  for (const f of ORIENTATION_FIELDS) rows.push(fieldRow(doc, setup, f, null, null, app));
  if (milling(setup)) rows.push(...rotaryRows(doc, setup, app));
  if (milling(setup)) rows.push(...fiveAxisRows(doc, setup, app));

  rows.push(el('h2', {}, ['Raw stock']));
  const seed = () => ensureStockShape(doc, setup);
  for (const f of STOCK_FIELDS) {
    if (f.when && !f.when(setup)) continue;
    rows.push(f.path === 'material' ? fieldRow(doc, setup, f, null, null, app)
      : f.path === 'stock.kind'
      ? fieldRow(doc, setup, f, null, seed, app)
      : fieldRow(doc, setup, f, seed, null, app));
    if (f.path === 'stock.cylinder.diameter') rows.push(snapDiameterRow(doc, setup));
    if (f.path === 'stock.cylinder.innerDiameter') rows.push(snapBoreRow(doc, setup));
  }
  rows.push(stockSummaryRow(doc, setup));
  if (milling(setup)) rows.push(...arrayRows(doc, setup, app));
  return rows;
}

/**
 * The copies of the part on the table: how many there are, and the buttons that
 * make and remove them — see engine/instances.js.
 */
function arrayRows(doc, setup, app) {
  if (!doc.project.models.length) return [];
  const n = setup.instances?.length ?? 0;
  const rows = [el('h2', {}, ['Copies'])];
  rows.push(el('div', { class: 'prop-note' }, [n
    ? `${n + 1} parts on the table: the original and ${n} cop${n === 1 ? 'y' : 'ies'}, one work offset, one program. `
      + 'The stock is sized round all of them.'
    : 'One part. Make copies to cut several from one billet with one tool change per tool.']));
  rows.push(el('button', {
    title: 'A grid or a circle of the same part on this billet',
    onclick: () => app?.actions?.arrayParts(setup),
  }, [n ? 'Change the array…' : 'Array…']));
  return rows;
}

/**
 * Which of the project's models this setup machines.
 *
 * The document has always been able to say — `modelIds`, empty for "all of
 * them" — and nothing on screen could set it. So a project holding two parts,
 * a shaft for the lathe and a plate for the mill, machined both in every setup:
 * the lathe roughed a bar sized round the plate as well as the shaft, and the
 * travel check said the program needed 249mm of X on a 220mm lathe. Only shown
 * when there is a choice to make.
 *
 * Every model ticked is stored as the empty list, not as the list of all of
 * them, so a part imported later is machined too — which is what "all" meant.
 */
function partRows(doc, setup) {
  const models = doc.project.models;
  if (models.length < 2) return [];
  const chosen = new Set(setupModelIds(setup, doc.project));
  const rows = [el('h2', {}, ['Part'])];
  for (const model of models) {
    const box = el('input', { type: 'checkbox' });
    box.checked = chosen.has(model.id);
    box.addEventListener('change', () => {
      const next = models.map((m) => m.id)
        .filter((id) => (id === model.id ? box.checked : chosen.has(id)));
      if (next.length === 0) {
        box.checked = true;
        return;
      }
      const all = next.length === models.length;
      doc.updateItem(setup, { modelIds: all ? [] : next },
        box.checked ? `machine ${model.name}` : `leave out ${model.name}`);
    });
    rows.push(propRow(model.name, box));
  }
  rows.push(el('div', { class: 'prop-hint' }, [
    'The models this setup machines. Its stock is sized round them, and the '
    + 'viewport draws only them while you are in it.',
  ]));
  return rows;
}

/**
 * "Make the bar the size of the part" — the one number you should never have to
 * look up.
 *
 * The part's largest diameter is already known to the app: it is what the
 * turning profile is built from and what every roughing pass is measured
 * against. Asking the user to find it means reading it off a drawing, or off
 * the stock summary two rows down, or guessing and generating twice to see
 * whether the first pass cut air. Both offered sizes are honest about which
 * they are — the exact size, for a part already turned to diameter, and the
 * next bar up with something on for cleaning.
 */
function snapDiameterRow(doc, setup) {
  const { meshes } = placed(doc, setup);
  if (meshes.length === 0) return el('span', {});
  const exact = roundMicron(partDiameter(meshes));
  if (!(exact > 0)) return el('span', {});

  const current = setup.stock.cylinder?.diameter ?? 0;
  const options = [
    { label: `⌀${trim(exact)}`, value: exact, hint: 'Exactly the part\'s largest diameter — nothing to clean up' },
    {
      label: `⌀${trim(roundMicron(exact + 2))}`,
      value: roundMicron(exact + 2),
      hint: '1mm of material all round, which is a light skim',
    },
    {
      label: `⌀${nextBarSize(exact)}`,
      value: nextBarSize(exact),
      hint: 'The next standard bar size up — what you would actually buy',
    },
  ];
  // the same number twice is one button, not two that look like a mistake
  const unique = options.filter((o, i) => options.findIndex((x) => x.value === o.value) === i);

  return el('div', { class: 'prop-snaps' }, [
    el('span', { class: 'prop-snaps-label' }, ['fit to part']),
    ...unique.map((option) => el('button', {
      class: `prop-snap${Math.abs(current - option.value) < 0.0005 ? ' at' : ''}`,
      title: option.hint,
      // one gesture, one undo: the bar given a shape and the shape its size
      onclick: () => doc.group('snap stock diameter', () => {
        ensureStockShape(doc, setup);
        doc.updateItem(setup.stock.cylinder, { diameter: option.value }, 'snap stock diameter');
      }),
    }, [option.label])),
  ]);
}

/** The same for the bore: the hole the part already has down the middle. */
function snapBoreRow(doc, setup) {
  const { meshes } = placed(doc, setup);
  if (meshes.length === 0) return el('span', {});
  // the narrowest parallel section — not the tip of the drill point, which is
  // what the smallest sample is (see engine/lathe.js boreNarrowestSection)
  const smallest = boreNarrowestSection(boreProfile(mergeMeshes(meshes)));
  if (!(smallest > 0)) {
    return el('div', { class: 'prop-note' }, [
      'The part has no bore, so the tube\'s hole is whatever the material came with.',
    ]);
  }
  const value = roundMicron(smallest * 2);
  const current = setup.stock.cylinder?.innerDiameter ?? 0;
  return el('div', { class: 'prop-snaps' }, [
    el('span', { class: 'prop-snaps-label' }, ['fit to part']),
    el('button', {
      class: `prop-snap${Math.abs(current - value) < 0.0005 ? ' at' : ''}`,
      title: 'The smallest hole in the part — tube that size needs no boring at all',
      onclick: () => doc.group('snap stock bore', () => {
        ensureStockShape(doc, setup);
        doc.updateItem(setup.stock.cylinder, { innerDiameter: value }, 'snap stock bore');
      }),
    }, [`⌀${trim(value)}`]),
  ]);
}

/**
 * The largest diameter anywhere on the part, about the Z axis - or about the
 * middle of the part when it is going to sit in a vise rather than a chuck.
 */
function partDiameter(meshes, aboutTheMiddle = false) {
  let cx = 0;
  let cy = 0;
  if (aboutTheMiddle) {
    const lo = [Infinity, Infinity];
    const hi = [-Infinity, -Infinity];
    for (const mesh of meshes) {
      const b = computeBounds(mesh.positions);
      for (let k = 0; k < 2; k++) {
        lo[k] = Math.min(lo[k], b.min[k]);
        hi[k] = Math.max(hi[k], b.max[k]);
      }
    }
    cx = (lo[0] + hi[0]) / 2;
    cy = (lo[1] + hi[1]) / 2;
  }
  let max = 0;
  for (const mesh of meshes) {
    const p = mesh.positions;
    for (let i = 0; i < p.length; i += 3) {
      const r = Math.hypot(p[i] - cx, p[i + 1] - cy);
      if (r > max) max = r;
    }
  }
  return max * 2;
}

/** The next size up out of the bar sizes a stockist actually keeps. */
function nextBarSize(diameter) {
  const sizes = [6, 8, 10, 12, 16, 20, 25, 30, 32, 35, 40, 45, 50, 60, 70, 80, 90, 100,
    110, 120, 130, 140, 150, 160, 180, 200, 250, 300];
  for (const size of sizes) if (size >= diameter + 0.5) return size;
  return Math.ceil(diameter / 10) * 10 + 10;
}

/**
 * The part as it is fixtured, and the billet around it — the same resolve the
 * generator, the viewport and the G-code all go through.
 *
 * This panel used to measure the raw CAD geometry: the meshes as modelled, and
 * `computeStock` without the setup's rotation and without its mode. So every
 * number on the setup panel described a part that is not the one being cut. A
 * setup rotated 90° reported its billet as 88 × 90 × 31 while the billet drawn
 * beside it, machined, and posted was 88 × 39 × 82 — and "fit to part ⌀" swung
 * the part about the *model's* Z, which is the exact mistake the rotation
 * fields exist to correct ("a shaft modelled with its axis along Y has to be
 * stood up on the spindle axis before anything else is true about it").
 *
 * One resolve, and the panel and the picture are the same statement again.
 * See engine/setup.js and app/actions/setup-space.js.
 */
function placed(doc, setup) {
  const raw = setupModelIds(setup, doc.project)
    .map((id) => doc.meshes.get(id)).filter(Boolean);
  return resolveSetup(setup, raw, computeStock);
}

function trim(v) { return String(Math.round(v * 1000) / 1000); }

/**
 * The strategy, shown as what it is rather than as an entry in a dropdown.
 *
 * A name in a select box is the least informative way to present the single
 * decision the rest of the panel depends on. This says what the operation does,
 * and opens the same card picker the tree uses to change it.
 */

/**
 * Move the datum, and leave the clamps where they physically are.
 *
 * The zero point is the one control in the app that changes *nothing* about the
 * job: it says which corner of the billet the operator will touch off on, and
 * every coordinate in the setup shifts by the same amount as a consequence. The
 * part shifts, because it is derived (engine/setup.js resolves the models into
 * the datum's frame). A clamp does not, because its position is stored in that
 * frame and stored numbers do not move — so switching from "stock top, centre"
 * to "stock top, X−Y− corner" slid every clamp half a billet across the part.
 * Measured on a 88 × 90 billet with a jaw across one end: the contour it was
 * holding down went from 2411mm of cut to 3575mm, because the jaw had left the
 * part altogether and stopped masking anything. Nothing said a word.
 *
 * So the shift is applied to the clamps too, in the same undo entry as the
 * datum change — one gesture, one edit, and the clamp is still on the same
 * piece of metal afterwards.
 *
 * Rotation is deliberately not treated this way: `rotationDeg` is how the part
 * is *fixtured*, so it means the part really has been taken out and put back
 * another way round, and where the clamps go then is a decision only the person
 * holding them can make.
 */
function setZeroPoint(app, setup, mode) {
  const { doc } = app;
  const previous = setup.orientation?.origin;
  if (mode === previous) return;

  const before = placed(doc, setup).offset;
  setup.orientation.origin = mode;
  const after = placed(doc, setup).offset;
  setup.orientation.origin = previous;
  const shift = after.map((v, k) => v - before[k]);

  const fixtures = (setup.fixtures ?? []).filter(() => shift.some((v) => Math.abs(v) > 1e-9));
  const held = fixtures.map((f) => ({
    center: f.center, baseZ: f.baseZ, faceZ: f.faceZ,
  }));
  const move = () => fixtures.forEach((f) => {
    f.center = [roundMicron((f.center?.[0] ?? 0) + shift[0]),
      roundMicron((f.center?.[1] ?? 0) + shift[1])];
    f.baseZ = roundMicron((f.baseZ ?? 0) + shift[2]);
    f.faceZ = roundMicron((f.faceZ ?? 0) + shift[2]);
  });
  const restore = () => fixtures.forEach((f, i) => Object.assign(f, held[i]));

  doc.apply('set zero point',
    () => { setup.orientation.origin = mode; move(); },
    () => { setup.orientation.origin = previous; restore(); });
  if (fixtures.length) {
    app.ui?.setStatus?.(`Zero is now ${ORIGIN_LABELS[mode] ?? mode} — `
      + `${plural(fixtures.length, 'clamp')} moved with it, so they still hold the same place`);
  }
}

/**
 * Indexing and wrapping, or one line saying neither is on offer.
 *
 * On a three-axis machine — the default, and most of them — both used to be a
 * live checkbox with a paragraph under it explaining that ticking it would stop
 * the setup posting. Two controls whose only effect is breaking the job, in the
 * middle of the panel you check the billet and the zero on, is noise with a
 * trap in it. They come back, with their warnings, the moment either is on —
 * a project opened on a smaller machine has to be able to turn them off.
 */
function rotaryRows(doc, setup, app) {
  const machine = doc.machineRecord();
  if (indexKind(machine) === '3-axis' && !setup.index?.enabled && !setup.wrap?.enabled) {
    return [el('div', { class: 'prop-note' }, [
      `${machine?.name ?? 'This machine'} has no rotary axes, so this setup is held `
      + 'as the orientation above says. Add them in Machines → Rotary axes (or pick '
      + 'the 4-/5-axis preset) to index a tilted face or wrap a program round a bar.',
    ])];
  }
  return [...indexRows(doc, setup), ...wrapRows(doc, setup, app)];
}

/**
 * Indexed multi-axis: reach this orientation with the machine's rotary axes
 * instead of by hand.
 *
 * The orientation fields above already turn the part — the same rotation
 * whether the operator does it or the table does. What this adds is the promise
 * that the *machine* will: an indexed setup posts a tilted work plane and swings
 * the rotaries to it (3+1 or 3+2), and two indexed faces in a row cut without a
 * re-fixturing stop. So the toggle is only meaningful where there are rotary
 * axes to swing, and the note underneath says whether this machine can reach the
 * face the orientation asks for. See engine/indexing.js.
 */
function indexRows(doc, setup) {
  const machine = doc.machineRecord();
  const kind = indexKind(machine);
  const enabled = !!setup.index?.enabled;

  const box = el('input', { type: 'checkbox' });
  box.checked = enabled;
  box.addEventListener('change', () => {
    doc.updateItem(setup, { index: box.checked ? { enabled: true } : null }, 'indexed setup');
  });
  const rows = [propRow('Indexed (rotary)', box)];

  if (kind === '3-axis') {
    rows.push(el('div', { class: `prop-note${enabled ? ' warn' : ''}` }, [
      enabled
        ? `${machine?.name ?? 'This machine'} has no rotary axes, so it cannot index — `
          + 'this setup will not post. Give the machine rotary axes in Machines → '
          + 'Rotary axes, or turn indexing off.'
        : 'This machine has no rotary axes. Add them in Machines → Rotary axes '
          + '(or pick the 4-/5-axis preset) to index a tilted face.',
    ]));
    return rows;
  }

  if (!enabled) {
    rows.push(el('div', { class: 'prop-note' }, [
      `${machine.name} can index (${kind}). Turn this on to reach the orientation above `
      + 'by swinging the rotary axes rather than re-fixturing.',
    ]));
    return rows;
  }

  const o = orientationFor(setup, machine);
  if (o.identity) {
    rows.push(el('div', { class: 'prop-note' }, [
      'This is the face that already points up — no swing needed, and it posts '
      + 'exactly as a plain setup does.',
    ]));
    return rows;
  }
  const swing = Object.entries(o.angles).map(([letter, deg]) => `${letter}${round3(deg)}°`).join(' ');
  rows.push(el('div', { class: `prop-note${o.reachable ? '' : ' warn'}` }, [
    o.reachable
      ? `${kind}: swing ${swing} to tilt ${round3(o.tilt)}° onto the face. Posts as a `
        + 'G68.2 tilted work plane.'
      : `${machine.name} cannot reach this: ${o.reason ?? 'the orientation is out of range'}.`,
  ]));
  return rows;
}

/**
 * Simultaneous 5-axis (beta): the switch, the one number it needs from you, and
 * the checklist.
 *
 * Only offered with the Experimental switch on (Options). Turning it on for a
 * setup lets operations lean the cutter as they cut and makes the post write the
 * rotary axes; what it cannot do is know the machine — where the table's axes
 * cross, which way A counts, what holder is in the spindle — and each of those
 * is a way to cut the wrong part with a program that looks right. So the checklist
 * under the switch (engine/five/assistant.js) says, in the order a person would
 * check them, which are right and which are not, with the action that fixes the
 * ones that have one.
 */
function fiveAxisRows(doc, setup, app) {
  if (!fiveAxisEnabled()) return [];
  const machine = doc.machineRecord();
  const enabled = !!setup.five?.enabled;
  const rows = [el('h2', {}, ['5-axis (beta)'])];

  const box = el('input', { type: 'checkbox' });
  box.checked = enabled;
  box.addEventListener('change', () => {
    doc.updateItem(setup, {
      five: box.checked
        ? { enabled: true, pivot: setup.five?.pivot ?? null, signChecked: setup.five?.signChecked ?? false }
        : null,
    }, 'simultaneous 5-axis');
  });
  rows.push(propRow('Simultaneous 5-axis', box));
  if (!enabled) {
    rows.push(el('div', { class: 'prop-note' }, [
      'Lets the 5-axis finishing operation lean the cutter as it cuts, and posts the rotary '
      + 'axes with it. Turn it on for the checklist of what has to be true of the machine, '
      + 'the part and the cutter before the program is worth running.',
    ]));
    return rows;
  }

  rows.push(pivotRow(doc, setup));

  const { meshes } = placed(doc, setup);
  const ops = setup.operations.filter((o) => o.enabled).map((op) => ({
    op, tool: doc.project.tools.find((t) => t.id === op.toolId), cl: doc.toolpaths.get(op.id),
  }));
  const { items } = fiveAxisChecks({
    setup, machine, ops, mesh: meshes.length ? mergeMeshes(meshes) : null,
  });
  const fixes = {
    sign: () => doc.updateItem(setup, { five: { ...setup.five, signChecked: true } }, 'confirm rotary directions'),
    indexOff: () => doc.updateItem(setup, { index: null }, 'indexed setup'),
    wrapOff: () => doc.updateItem(setup, { wrap: null }, 'wrapped setup'),
    machines: () => app?.actions?.openMachines?.(),
  };
  for (const item of items) {
    const glyph = { ok: '\u2713', info: 'i', warn: '!', error: '\u2717' }[item.level];
    const note = el('div', { class: `prop-note five-check ${item.level}${item.level === 'warn' || item.level === 'error' ? ' warn' : ''}` }, [
      el('span', { class: 'five-glyph' }, [glyph]),
      el('strong', {}, [` ${item.title}. `]),
      item.detail,
    ]);
    if (item.fix && fixes[item.fix.id]) {
      note.append(' ', el('button', {
        class: 'five-fix', type: 'button', onclick: fixes[item.fix.id],
      }, [item.fix.label]));
    }
    rows.push(note);
  }
  return rows;
}

/** Where the table's two axes cross, from the work datum — three numbers. */
function pivotRow(doc, setup) {
  const known = Array.isArray(setup.five?.pivot);
  const p = known ? setup.five.pivot : [0, 0, 0];
  const fields = ['X', 'Y', 'Z'].map((axis, i) => {
    const input = numberInput({ step: 0.5 }, {
      value: known ? formatNumber(p[i]) : '',
      placeholder: '0',
      'aria-label': `Rotary centre ${axis}`,
    });
    input.addEventListener('change', () => {
      const typed = input.value.trim() === '' ? 0 : parseNumber(input.value);
      if (!Number.isFinite(typed)) { input.value = known ? formatNumber(p[i]) : ''; return; }
      const next = [...p];
      next[i] = roundMicron(typed);
      doc.updateItem(setup, { five: { ...setup.five, pivot: next } }, 'rotary centre');
    });
    return el('label', { class: 'five-pivot-axis' }, [axis, input]);
  });
  return el('div', {}, [
    propRow('Rotary centre (mm)', el('div', { class: 'five-pivot' }, fields)),
    el('div', { class: 'prop-hint' }, [
      'Where the table\'s tilt and turn axes cross, measured from this setup\'s work datum. '
      + 'Needed by the post when the control has no tool-centre-point, and by the travel and '
      + 'collision checks either way.',
    ]),
  ]);
}

/**
 * Rotary wrap: bend this setup's flat program round a bar.
 *
 * The other thing a 4th axis does, and the opposite of indexing: indexing
 * swings a face under the spindle and *locks* it, then cuts three-axis; a wrap
 * turns the rotary while the tool is cutting, so a pattern can run all the way
 * round a shaft. Neither can do the other's job — there is no angle at which a
 * spline lies flat.
 *
 * What is programmed is the cylinder's surface *unrolled*: a flat rectangle
 * π·D wide. So everything above this — the stock, the orientation, the
 * operations, the simulation — stays exactly what it is, and the only thing
 * that changes is how a coordinate is spelled on the way out. See
 * engine/wrap.js, which is a page long for that reason.
 */
function wrapRows(doc, setup, app) {
  const machine = doc.machineRecord();
  const axes = Array.isArray(machine?.rotary) ? machine.rotary : [];
  const enabled = !!setup.wrap?.enabled;

  const box = el('input', { type: 'checkbox' });
  box.checked = enabled;
  box.addEventListener('change', () => {
    doc.updateItem(setup, {
      wrap: box.checked
        ? { enabled: true, axis: setup.wrap?.axis ?? 'A', diameter: setup.wrap?.diameter ?? 0 }
        : null,
    }, 'wrapped setup');
  });
  const rows = [propRow('Wrapped (rotary)', box)];

  if (axes.length === 0) {
    rows.push(el('div', { class: `prop-note${enabled ? ' warn' : ''}` }, [
      enabled
        ? `${machine?.name ?? 'This machine'} has no rotary axis to wrap around, so `
          + 'this setup will not post. Add one in Machines → Rotary axes, or turn '
          + 'the wrap off.'
        : 'This machine has no rotary axes. Add one in Machines → Rotary axes to '
          + 'wrap a flat program round a bar.',
    ]));
    return rows;
  }
  if (!enabled) {
    rows.push(el('div', { class: 'prop-note' }, [
      'Program the bar\'s surface unrolled — a flat sheet π×⌀ wide — and the post '
      + 'bends it round the rotary axis. For anything that goes all the way round: '
      + 'a spline, a scale, a name down a tube.',
    ]));
    return rows;
  }

  for (const f of WRAP_FIELDS) rows.push(fieldRow(doc, setup, f, null, null, app));

  const wrap = wrapFor(setup, machine);
  if (!wrap) {
    rows.push(el('div', { class: 'prop-note warn' }, [
      'Give the bar a diameter: it is what one turn is worth, and without it there '
      + 'is nothing to wrap around.',
    ]));
    return rows;
  }
  rows.push(el('div', { class: `prop-note${wrap.reachable ? '' : ' warn'}` }, [
    wrap.reachable
      ? `One turn is ${wrap.circumference.toFixed(1)}mm of ${wrap.developed.toUpperCase()}, `
        + `so 1mm is ${wrap.degPerMm.toFixed(3)}° of ${wrap.axis}. Set the datum on the `
        + 'top of the bar, not on the centreline. Posted as lines with inverse-time '
        + 'feed (G93) — an arc on the unrolled sheet is not an arc round the bar.'
      : `${wrap.reason} — this setup will not post.`,
  ]));
  return rows;
}

/** The two things a wrap needs told: which axis turns, and how big the bar is. */
const WRAP_FIELDS = [
  {
    path: 'wrap.axis',
    label: 'Rotary axis',
    type: 'select',
    options: WRAP_AXES,
    labels: WRAP_AXIS_LABELS,
    hint: 'An A axis turns about X, so it is Y that becomes the angle; a B axis '
      + 'turns about Y and eats X.',
  },
  {
    path: 'wrap.diameter',
    label: 'Bar ⌀ (mm)',
    type: 'number',
    min: 0,
    step: 0.1,
    hint: 'What one turn is worth. The flat program is the surface of this '
      + 'cylinder unrolled, so π×⌀ of the developed axis is 360°.',
  },
];

function round3(v) { return Math.round(v * 1000) / 1000; }

function orientationPresetRow(doc, setup) {
  const current = (setup.orientation?.rotationDeg ?? [0, 0, 0]).join(',');
  const select = el('select', {}, [
    el('option', { value: '' }, ['— custom —']),
    ...ORIENTATION_PRESETS.map((p) =>
      el('option', { value: p.rotationDeg.join(',') }, [p.name])),
  ]);
  select.value = ORIENTATION_PRESETS.some((p) => p.rotationDeg.join(',') === current)
    ? current : '';
  select.addEventListener('change', () => {
    if (!select.value) return;
    const rotationDeg = select.value.split(',').map(Number);
    doc.updateItem(setup.orientation, { rotationDeg }, 'set orientation');
  });
  return propRow('Fixturing', select);
}

/**
 * Fill in a stock shape the first time it is chosen, sized to the part.
 *
 * Switching to "explicit box" should hand you the billet you would have cut
 * this part from, not a set of zeroes to work out for yourself.
 */
function ensureStockShape(doc, setup) {
  const { stock } = setup;
  if (stock.kind === 'box' && stock.box) return;
  if (isRoundStock(stock) && stock.cylinder) return;

  // rotated into the fixturing first: the size of the billet you would cut this
  // from is a size of the part *as held*, not as authored
  const { meshes } = placed(doc, setup);
  const auto = computeStock(meshes, { kind: 'box-margin', margin: [1, 1, 1] });
  if (!auto) return;
  const size = [0, 1, 2].map((k) => round2(auto.max[k] - auto.min[k]));

  if (stock.kind === 'box') {
    doc.updateItem(stock, {
      box: { size, align: 'center', offset: [0, 0, 0] },
    }, 'init stock box');
  } else if (isRoundStock(stock)) {
    // Round stock is registered about the spindle axis, not about a bounding
    // box: a shaft modelled on the axis is a ⌀30 bar, and the box around it is
    // 30 × 30 only by coincidence. Reading the true swung diameter means the
    // first bar you are offered is the bar you would buy — and it is longer
    // than the part at both ends, so there is something to face and something
    // to hold. See engine/stock.js.
    //
    // On a mill the bar is held in a vise, centred on the part: its swing is
    // about the middle of the part and there is nothing behind it to chuck.
    const milling = (setup.mode ?? 'mill') !== 'turn';
    const swung = round2(partDiameter(meshes, milling));
    const diameter = Math.max(swung || 0, size[0], size[1]);
    const chucking = milling ? 0 : chuckingAllowanceFor(diameter);
    doc.updateItem(stock, {
      cylinder: {
        diameter,
        // a tube arrives solid; you say how big the hole is, and until then it
        // is a bar, which is the safe assumption
        innerDiameter: 0,
        height: round2(size[2] + chucking),
        align: 'center',
        // the millimetre over the top of the part that `size` carries stands
        // proud of it, as a box billet's top margin does, rather than hanging
        // out of the bottom of a bar registered flush with the top
        offset: [0, 0, milling ? 1 : 0],
      },
    }, `init stock ${stock.kind}`);
  }
}

function round2(v) { return Math.round(v * 100) / 100; }

/**
 * What the billet actually works out to, and whether the part fits in it.
 *
 * The size fields say what you asked for; this says what you got, including the
 * case that matters — a part sticking out of its own stock, which generates
 * toolpaths that cut air on one side and crash into the vice on the other.
 */
function stockSummaryRow(doc, setup) {
  const { meshes, stock } = placed(doc, setup);
  if (!stock) return el('div', { class: 'prop-note' }, ['No models to size stock from.']);

  const round = isRoundStock(stock);
  const size = [0, 1, 2].map((k) => fmt(stock.max[k] - stock.min[k]));
  const rows = [el('div', { class: 'prop-note' }, [round
    ? `Bar ⌀${fmt(stock.cylinder.diameter)}`
      + (stock.cylinder.innerDiameter > 0 ? ` × ⌀${fmt(stock.cylinder.innerDiameter)} bore` : '')
      + ` × ${fmt(stock.cylinder.height)} long`
    : `Billet ${size.join(' × ')} mm`])];

  // A tube whose wall is thinner than the part needs is not a warning you want
  // to meet at the machine.
  if (round && stock.cylinder.innerDiameter > 0) {
    const wall = (stock.cylinder.diameter - stock.cylinder.innerDiameter) / 2;
    rows.push(el('div', { class: 'prop-note' }, [`Wall ${fmt(wall)} mm thick`]));
    const partR = partDiameter(meshes) / 2;
    if (partR > 0 && stock.cylinder.innerDiameter / 2 > partR - 0.005) {
      rows.push(el('div', { class: 'prop-note warn' }, [
        `The bore is ⌀${fmt(stock.cylinder.innerDiameter)} and the part only reaches `
        + `⌀${fmt(partR * 2)} — there is no material where the part is.`,
      ]));
    }
  }

  const b = modelBoundsOf(meshes);
  if (b) {
    const axes = ['X', 'Y', 'Z'];
    const outside = [];
    for (let k = 0; k < 3; k++) {
      const over = Math.max(stock.min[k] - b.min[k], b.max[k] - stock.max[k]);
      if (over > 0.005) outside.push(`${axes[k]} by ${fmt(over)}mm`);
    }
    rows.push(outside.length
      ? el('div', { class: 'prop-note warn' }, [
        `The part sticks out of the stock in ${outside.join(', ')} — `
        + 'anything outside the billet cannot be machined.',
      ])
      : el('div', { class: 'prop-note' }, [
        `Material around the part: ${[0, 1, 2].map((k) => `${axes[k]} ${fmt(
          Math.min(b.min[k] - stock.min[k], stock.max[k] - b.max[k]),
        )}`).join(', ')} mm`,
      ]));
  }
  return el('div', {}, rows);
}

function modelBoundsOf(meshes) {
  if (meshes.length === 0) return null;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const mesh of meshes) {
    const b = computeBounds(mesh.positions);
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], b.min[k]);
      max[k] = Math.max(max[k], b.max[k]);
    }
  }
  return { min, max };
}

function fmt(v) { return (Math.round(v * 100) / 100).toString(); }

/**
 * Project-wide simulation settings.
 *
 * Shown when nothing is selected — that panel would otherwise sit empty, and
 * this is a small enough box of knobs that hiding it behind a modal would be
 * worse than parking it here.
 */

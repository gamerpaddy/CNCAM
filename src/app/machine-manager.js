// The machine manager: pick a machine, edit it, or build a new one.
//
// A list on the left and the chosen machine's fields on the right, which is the
// shape this kind of dialog has everywhere because it is the shape the task
// has: you are comparing a few similar things and then changing one of them.
//
// The built-in machines are presets in the same sense the tool library's are —
// a starting point that lands in your project as a copy you own. There is no
// read-only rack here: the numbers on a machine are the numbers *of your
// machine*, and a preset you cannot correct is a preset that is wrong.

import { el, dialogCloseButton } from './layout.js';
import {
  MACHINE_PRESETS, createMachine, describeMachine, machinesFor, activeMachine,
  ROTARY_KINDS, rotaryKindOf, rotaryPreset, TCP_MODES, defaultChuck, normalizeChuck,
} from '../doc/machines.js';
import { CHUCK_MODES, CHUCK_MODE_LABELS } from '../engine/fixtures.js';
import { fiveAxisEnabled } from './settings.js';
import { POSTS, postsFor } from '../post/index.js';
import { numberInput, parseNumber, formatNumber } from './number-input.js';
import { propRow } from './props/fields.js';
import { whenSettled, rebuildKeepingFocus } from './keep-focus.js';

const KIND_LABELS = { mill: 'Mill', turn: 'Lathe' };

/**
 * Fields of a machine, in the order somebody setting one up would fill them in:
 * what it is, how big it is, how fast it moves, what it will spin at, and what
 * happens at a tool change.
 *
 * `axis` marks the ones that only exist on a machine with that axis — a lathe
 * has no Y travel to type in, because it has no Y.
 */
const FIELDS = [
  { key: 'name', label: 'Name', type: 'text' },
  {
    key: 'post', label: 'G-code dialect', type: 'select',
    hint: 'How a move is spelled: canned cycles, tool changes, arcs.',
  },
  {
    key: 'travel.0', label: 'X travel (mm)', type: 'number', min: 0,
    labelFor: (m) => (m.kind === 'turn' ? 'X travel, radius (mm)' : null),
    hintFor: (m) => (m.kind === 'turn'
      ? 'Held as a radius, like every X inside the app — so the swing over the '
        + 'bed is twice this. The post doubles it on the way out.'
      : null),
  },
  { key: 'travel.1', label: 'Y travel (mm)', type: 'number', min: 0, axis: 'y' },
  { key: 'travel.2', label: 'Z travel (mm)', type: 'number', min: 0 },
  {
    key: 'rapidFeed', label: 'Rapid G0 (mm/min)', type: 'number', min: 1,
    hint: 'How fast the machine really traverses. This is most of the cycle '
      + 'time on a job with a lot of retracts, and it is what the timeline and '
      + 'every estimate are measured with.',
  },
  {
    key: 'rapidFeedZ', label: 'Rapid G0 in Z (mm/min)', type: 'number', min: 1,
    hint: 'Usually slower than the other two — Z is lifting the head against '
      + 'gravity, or a heavy quill.',
  },
  {
    key: 'acceleration', label: 'Acceleration (mm/s²)', type: 'number', min: 0,
    hint: 'How quickly the axes get up to speed — it decides how long a path full of '
      + 'corners really takes. LinuxCNC: MAX_ACCELERATION in the INI file. GRBL: $120 and '
      + '$121. If you do not know it, 200–300 is a gentle hobby machine and 500 a solid '
      + 'one. 0 leaves it out of the estimate.',
  },
  {
    key: 'accelerationZ', label: 'Acceleration in Z (mm/s²)', type: 'number', min: 0,
    hint: 'Usually a little lower than the table. GRBL: $122.',
  },
  {
    key: 'pathTolerance', label: 'Corner tolerance (mm)', type: 'number', min: 0, step: 0.005,
    hint: 'How far off a sharp corner the control may pass to keep moving. LinuxCNC gets it '
      + 'in the program as G64 P — left out, it rounds corners by as much as the feed asks '
      + 'for. On GRBL it is $11, set on the board. Larger is faster, smaller is truer; 0 '
      + 'leaves the word out.',
  },
  {
    key: 'maxFeed', label: 'Fastest cutting feed (mm/min)', type: 'number', min: 1,
    hint: 'An operation asking for more than this is flagged before you post it.',
  },
  {
    key: 'feedMode', label: 'Feed written as', type: 'select',
    options: ['perRev', 'perMinute'],
    labels: { perRev: 'mm per revolution (G95)', perMinute: 'mm per minute (G94)' },
    kind: 'turn',
    hint: 'A lathe feeds per revolution — that is what keeps the chip the same '
      + 'thickness at every diameter, and it is the figure on the insert box. '
      + 'CNCAM holds mm/min either way and the post divides by the spindle speed.',
  },
  { key: 'spindleMin', label: 'Slowest spindle (rpm)', type: 'number', min: 0 },
  {
    key: 'spindleMax', label: 'Fastest spindle (rpm)', type: 'number', min: 1,
    hint: 'A cutter that wants 24000 rpm in a 8000 rpm spindle is a cutter '
      + 'running at a third of the surface speed it was chosen for.',
  },
  {
    key: 'spindlePower', label: 'Spindle power (kW)', type: 'number', min: 0, step: 0.05,
    hint: 'What the spindle can put into the cut — used to tell you when a '
      + 'roughing pass would ask for more than it has. 0 leaves the check off.',
  },
  {
    // Milling only: how many rotary axes the machine has for indexed 3+1 / 3+2
    // work. A lathe's turning axis is not this.
    key: 'rotary', kind: 'mill', type: 'rotaryKind', label: 'Rotary axes',
    hint: 'Indexed multi-axis. A rotary table swings a tilted face under the '
      + 'spindle and locks, so you machine it without re-fixturing — 3+1 tilts '
      + 'about one axis, 3+2 adds a turntable and reaches any face. Then set a '
      + 'setup to "Indexed" and rotate it to the face. LinuxCNC drives this with '
      + 'a G68.2 tilted work plane.',
  },
  {
    // The 5-axis beta's two machine facts. Only where the beta is on and there is
    // a trunnion to be driven: a tick on a machine that cannot use it is a setting
    // that reads as being ignored.
    key: 'tcp', kind: 'mill', type: 'select', label: 'Tool centre point (5-axis)',
    options: Object.keys(TCP_MODES), labels: TCP_MODES,
    when: (m) => fiveAxisEnabled() && (m.rotary?.length ?? 0) >= 2,
    hint: 'Who does the sums when the table tilts. Most controls that can do simultaneous '
      + '5-axis can keep the tool tip where the program says (G43.4, or LinuxCNC\'s trt '
      + 'kinematics) and then the program is in part coordinates. If yours cannot, the '
      + 'post does it — and then it needs the rotary centre exactly (Setup → 5-axis).',
  },
  {
    key: 'rotarySigns', kind: 'mill', type: 'rotarySigns', label: 'Rotary directions (5-axis)',
    when: (m) => fiveAxisEnabled() && (m.rotary?.length ?? 0) >= 2,
    hint: 'Jog A a few degrees on the machine and look. The program assumes the right-hand '
      + 'turn about each axis is positive; tick the ones that go the other way here, and '
      + 'the post negates them. Getting this wrong does not alarm — it cuts the mirror '
      + 'image of the part.',
  },
  { key: 'chuck', type: 'chuck', label: 'Chuck' },
  {
    key: 'toolChanger', label: 'Tool change', type: 'select',
    options: ['auto', 'manual'],
    labels: { auto: 'Automatic (turret or carousel)', manual: 'By hand, at the machine' },
  },
  {
    key: 'toolChangeSeconds', label: 'Takes (seconds)', type: 'number', min: 0,
    hint: 'Counted into the cycle time. Four seconds on a turret and a minute '
      + 'by hand is the difference between two programs that look identical.',
  },
  {
    key: 'coolant', label: 'Has coolant', type: 'checkbox',
  },
  {
    // Shown only where the dialect can write an arc at all: the lathe post
    // fits none (post/lathe.js), and a tick that does nothing is worse than no
    // tick — it reads as a setting that is being ignored.
    key: 'arcs', label: 'Post G2/G3 arcs', type: 'checkbox',
    when: (m) => !!POSTS[m.post]?.arcs,
    hint: 'Curves go out as arcs — a smaller file and smoother motion — rather '
      + 'than as the chords they were planned from. Turn it off for a control '
      + 'with shaky arc support, or when you want every point in the file.',
  },
  { key: 'notes', label: 'Notes', type: 'text' },
  {
    key: 'startGcode', label: 'Start G-code', type: 'multiline',
    hint: 'Written straight after the post\u2019s safety header, before the first '
      + 'operation. The lines this machine wants first and no CAM can know: the '
      + 'work offset it homes into, an air blast, a probe macro. Nothing here is '
      + 'checked \u2014 it goes to the control exactly as typed.',
  },
  {
    key: 'toolChangeGcode', label: 'Before each tool change', type: 'multiline',
    hint: 'Written before every tool change, the first one too \u2014 where '
      + '"G53 G0 Z0" goes on a machine that needs the head parked before the '
      + 'changer swings. Machine coordinates are only right on a machine that '
      + 'has been homed, which is why nothing is written unless you say so.',
  },
  {
    key: 'endGcode', label: 'End G-code', type: 'multiline',
    hint: 'Written after the tool has retracted and the spindle has stopped, '
      + 'before the end-of-program word. Where "G53 G0 Z0" to park the head '
      + 'goes, so the vice is reachable when the program finishes.',
  },
];

function read(machine, key) {
  const [head, index] = key.split('.');
  return index === undefined ? machine[head] : machine[head]?.[Number(index)];
}

function write(machine, key, value) {
  const [head, index] = key.split('.');
  if (index === undefined) return { [head]: value };
  const next = [...(machine[head] ?? [])];
  next[Number(index)] = value;
  return { [head]: next };
}

/**
 * @param doc the document — machines live in the project, so they are undoable
 *   and they travel with the file
 * @param onDone called after the dialog closes, so the caller can refresh
 */
export function openMachineManager(doc, { onDone } = {}) {
  const dialog = el('dialog', { class: 'lib-dialog machine-dialog' });
  const listHost = el('div', { class: 'machine-list' });
  const editorHost = el('div', { class: 'machine-editor' });
  let kind = doc.machine;
  let selectedId = doc.project.machineIds?.[kind] ?? null;

  function machines() { return machinesFor(doc.project, kind); }

  function selected() {
    const pool = machines();
    return pool.find((m) => m.id === selectedId) ?? pool[0] ?? null;
  }

  /**
   * Rebuild after an edit — once the gesture that committed it has finished,
   * and with the caret put back. Every field here commits on `change`, and
   * rebuilding synchronously replaced the next field before the click on it
   * landed; see app/keep-focus.js.
   */
  function rebuild() {
    whenSettled('machines', [dialog], () => rebuildKeepingFocus(dialog, build));
  }

  function build() {
    const pool = machines();
    if (!pool.some((m) => m.id === selectedId)) selectedId = pool[0]?.id ?? null;
    // the one the project posts for, which is the first of its kind when none
    // was chosen or the chosen one was removed — not only an id that was set
    const inUse = activeMachine(doc.project, kind)?.id;

    listHost.replaceChildren(...(pool.length === 0
      ? [el('div', { class: 'tree-empty' }, ['No machines of this kind yet.'])]
      : pool.map((machine) => {
        const active = machine.id === selectedId;
        return el('button', {
          class: `machine-row${active ? ' active' : ''}`,
          onclick: () => { selectedId = machine.id; build(); },
        }, [
          el('span', { class: 'machine-row-name' }, [machine.name]),
          ...(machine.id === inUse
            ? [el('span', { class: 'machine-row-badge' }, ['in use'])] : []),
          el('span', { class: 'machine-row-meta' }, [describeMachine(machine)]),
        ]);
      })));

    editorHost.replaceChildren(...editorFor(selected()));
  }

  function editorFor(machine) {
    if (!machine) {
      return [el('div', { class: 'tree-empty' }, [
        'Nothing selected. Add a machine from one of the presets below.',
      ])];
    }
    const rows = [
      el('h3', {}, [machine.name]),
      el('div', { class: 'prop-note' }, [describeMachine(machine)]),
    ];

    for (const field of FIELDS) {
      // a lathe has no Y travel, because it has no Y — and only a lathe has a
      // feed-per-revolution question to answer
      if (field.axis === 'y' && machine.kind === 'turn') continue;
      if (field.kind && field.kind !== machine.kind) continue;
      // …and some only exist for the dialect this machine speaks
      if (field.when && !field.when(machine)) continue;
      if (field.type === 'chuck') { rows.push(...chuckRows(machine)); continue; }
      rows.push(machineField(machine, field));
      const hint = field.hintFor?.(machine) ?? field.hint;
      if (hint) rows.push(el('div', { class: 'prop-hint' }, [hint]));
    }

    rows.push(el('div', { class: 'machine-actions' }, [
      el('button', {
        class: 'primary',
        title: 'Post and simulate for this machine from now on',
        onclick: () => { doc.setMachineRecord(machine.id); build(); },
      }, ['Use this machine']),
      el('button', {
        title: 'A copy to change without losing the original',
        onclick: () => {
          const copy = createMachine({ ...machine, name: `${machine.name} copy` });
          doc.addMachine(copy);
          selectedId = copy.id;
          build();
        },
      }, ['Duplicate']),
      el('button', {
        class: 'danger',
        disabled: machines().length <= 1 ? 'disabled' : undefined,
        title: machines().length <= 1
          ? 'The last machine of its kind cannot be removed'
          : `Remove ${machine.name} from this project`,
        onclick: () => {
          // The one in use is not just a record: the project posts for it, and
          // removing it hands the program to the next machine of its kind — a
          // different dialect, envelope and spindle — which is worth saying.
          const next = machines().find((m) => m.id !== machine.id);
          const inUse = machine.id === activeMachine(doc.project, kind)?.id;
          if (!confirm(inUse && next
            ? `Remove ${machine.name}?\n\nThis project posts for it. The program will be `
              + `posted for ${next.name} instead — its dialect, travels and spindle range.`
            : `Remove ${machine.name}?`)) return;
          doc.removeMachine(machine.id);
          build();
        },
      }, ['Remove']),
    ]));
    return rows;
  }

  /**
   * The machine's chuck: a tick for whether it has one and, when it does, the
   * handful of numbers that make it that chuck. Every setup made on the machine
   * starts with it, sized to the bar, and the ones already made from it follow
   * an edit here (see Document.syncMachineChucks).
   */
  const CHUCK_FIELDS = [
    { key: 'name', label: 'Chuck name', type: 'text' },
    { key: 'jaws', label: 'Jaws', type: 'number', min: 2, max: 8, integer: true },
    { key: 'chuckMode', label: 'Grips', type: 'select', options: CHUCK_MODES, labels: CHUCK_MODE_LABELS },
    { key: 'bodyDiameter', label: 'Chuck body ⌀ (mm)', type: 'number', min: 1 },
    { key: 'bodyLength', label: 'Body length (mm)', type: 'number', min: 1 },
    { key: 'jawWidth', label: 'Jaw width (mm)', type: 'number', min: 0.1 },
    {
      key: 'jawLength', label: 'Jaws stand out, at most (mm)', type: 'number', min: 0,
      hint: 'How far the jaws reach out of the chuck face. A setup uses as much of '
        + 'this as the bar has to spare behind the part, and no more.',
    },
  ];

  function chuckRows(machine) {
    const label = kindWord(machine) === 'lathe' ? 'Chuck' : 'Chuck (rotary table)';
    const has = el('input', { type: 'checkbox' });
    has.checked = !!machine.chuck;
    has.addEventListener('change', () => {
      doc.setMachineChuck(machine, has.checked ? defaultChuck(machine.kind) : null);
      rebuild();
    });
    const rows = [
      propRow(label, el('label', { class: 'machine-sign' }, [has, ' This machine has a chuck'])),
      el('div', { class: 'prop-hint' }, [machine.chuck
        ? 'Setups made on this machine start with this chuck, fitted to the bar, and the '
          + 'ones already made from it follow what is changed here.'
        : 'No chuck: setups start with nothing holding the bar. Work is held by a vice or '
          + 'clamps you add to the setup.']),
    ];
    if (!machine.chuck) return rows;
    for (const field of CHUCK_FIELDS) {
      const value = machine.chuck[field.key];
      let input;
      if (field.type === 'select') {
        input = el('select', {}, field.options.map((id) => el('option', { value: id }, [field.labels[id] ?? id])));
        input.value = value;
        input.addEventListener('change', () => {
          doc.setMachineChuck(machine, normalizeChuck({ ...machine.chuck, [field.key]: input.value }));
          rebuild();
        });
      } else if (field.type === 'text') {
        input = el('input', { type: 'text', value: value ?? '' });
        input.addEventListener('change', () => {
          doc.setMachineChuck(machine, normalizeChuck({ ...machine.chuck, [field.key]: input.value }));
          rebuild();
        });
      } else {
        input = numberInput(field);
        input.value = formatNumber(value);
        input.addEventListener('change', () => {
          const typed = parseNumber(input.value);
          // an unreadable entry puts the old value back, as every number box does
          if (!Number.isFinite(typed)) { input.value = formatNumber(value); return; }
          const next = Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, typed));
          doc.setMachineChuck(machine, normalizeChuck({ ...machine.chuck, [field.key]: next }));
          rebuild();
        });
      }
      rows.push(propRow(field.label, input));
      if (field.hint) rows.push(el('div', { class: 'prop-hint' }, [field.hint]));
    }
    return rows;
  }

  function kindWord(machine) { return machine.kind === 'turn' ? 'lathe' : 'mill'; }

  function machineField(machine, field) {
    const label = field.labelFor?.(machine) ?? field.label;
    const value = read(machine, field.key);
    let input;

    if (field.type === 'rotaryKind') {
      const kinds = Object.keys(ROTARY_KINDS);
      input = el('select', {}, kinds.map((k) => el('option', { value: k }, [ROTARY_KINDS[k].label])));
      input.value = rotaryKindOf(machine);
      input.addEventListener('change', () => {
        doc.updateItem(machine, { rotary: rotaryPreset(input.value) }, 'machine rotary');
        rebuild();
      });
      return propRow(label, input);
    }
    if (field.type === 'rotarySigns') {
      const boxes = (machine.rotary ?? []).map((axis) => {
        const box = el('input', { type: 'checkbox' });
        box.checked = axis.sign === -1;
        box.addEventListener('change', () => {
          const rotary = machine.rotary.map((a) => {
            if (a.letter !== axis.letter) return a;
            const { sign, ...rest } = a;
            return box.checked ? { ...rest, sign: -1 } : rest;
          });
          doc.updateItem(machine, { rotary }, 'machine rotary direction');
          rebuild();
        });
        return el('label', { class: 'machine-sign' }, [box, ` ${axis.letter} counts the other way`]);
      });
      return propRow(label, el('div', { class: 'machine-signs' }, boxes));
    }
    if (field.type === 'select') {
      const options = field.key === 'post' ? postsFor(machine.kind) : field.options;
      const labels = field.key === 'post'
        ? Object.fromEntries(options.map((id) => [id, POSTS[id]?.name ?? id]))
        : field.labels;
      input = el('select', {}, options.map((id) => el('option', { value: id }, [labels?.[id] ?? id])));
      input.value = value ?? options[0];
      input.addEventListener('change', () => {
        doc.updateItem(machine, write(machine, field.key, input.value), `machine ${field.key}`);
        rebuild();
      });
    } else if (field.type === 'multiline') {
      // A box rather than a field: these are programs, several lines long, and
      // an <input> shows one line of them at a time with no way to see the rest.
      input = el('textarea', { class: 'machine-gcode', rows: '4', spellcheck: 'false' });
      input.value = value ?? '';
      input.addEventListener('change', () => {
        doc.updateItem(machine, write(machine, field.key, input.value), `machine ${field.key}`);
        rebuild();
      });
      // Full width, under its label rather than beside it: a four-line box in
      // the right-hand column of a two-column row is forty characters wide.
      return el('div', { class: 'machine-gcode-row' }, [el('label', {}, [label]), input]);
    } else if (field.type === 'checkbox') {
      input = el('input', { type: 'checkbox' });
      input.checked = !!value;
      input.addEventListener('change', () => {
        doc.updateItem(machine, write(machine, field.key, input.checked), `machine ${field.key}`);
        rebuild();
      });
    } else {
      const numeric = field.type === 'number';
      input = numeric ? numberInput(field) : el('input', { type: 'text' });
      input.value = numeric ? formatNumber(value) : (value ?? '');
      input.addEventListener('change', () => {
        const typed = numeric ? parseNumber(input.value) : input.value;
        // An entry that is not a number puts the old one back, as every other
        // number box in the app does. It used to become 0, raised to the
        // field's minimum — a cleared Rapid box was a machine that traverses at
        // 1 mm/min, and every estimate went with it.
        if (numeric && !Number.isFinite(typed)) {
          input.value = formatNumber(value);
          return;
        }
        const next = numeric ? Math.max(field.min ?? -Infinity, typed) : typed;
        doc.updateItem(machine, write(machine, field.key, next), `machine ${field.key}`);
        rebuild();
      });
    }
    return propRow(label, input);
  }

  const kindTabs = el('div', { class: 'machine-tabs' },
    ['mill', 'turn'].map((id) => el('button', {
      class: `machine-tab${id === kind ? ' active' : ''}`,
      onclick: () => {
        kind = id;
        selectedId = doc.project.machineIds?.[kind] ?? null;
        kindTabs.querySelectorAll('.machine-tab').forEach((b, i) => {
          b.classList.toggle('active', ['mill', 'turn'][i] === kind);
        });
        build();
      },
    }, [KIND_LABELS[id]])));

  // The presets, as a way to *make* a machine rather than as a rack you are
  // stuck with. Adding one copies it into the project, where it can be
  // corrected against the machine actually standing in the shop.
  const presetSelect = el('select', {
    class: 'machine-preset',
    // the only control in the dialog with no label beside it — it sits in the
    // action bar, where what it is has to be carried by the control itself
    title: 'A machine to start from — adding one copies it into the project',
    'aria-label': 'Machine preset to add',
  },
    MACHINE_PRESETS.map((p, i) => el('option', { value: String(i) },
      [`${KIND_LABELS[p.kind]} — ${p.name}`])));

  build();
  dialog.append(
    dialogCloseButton(dialog),
    el('div', { class: 'lib-head' }, [
      el('h2', {}, ['Machines']),
      kindTabs,
      el('span', { class: 'spacer' }),
      el('span', { class: 'lib-hint' }, [
        'The dialect, the envelope, the rapids and the spindle range of the machine '
        + 'this program will run on',
      ]),
    ]),
    el('div', { class: 'machine-body' }, [listHost, editorHost]),
    el('div', { class: 'lib-actions' }, [
      presetSelect,
      el('button', {
        class: 'primary-outline',
        title: 'Copy this preset into the project, then correct it',
        onclick: () => {
          const preset = MACHINE_PRESETS[Number(presetSelect.value)] ?? MACHINE_PRESETS[0];
          const machine = createMachine(preset);
          doc.addMachine(machine);
          kind = machine.kind;
          selectedId = machine.id;
          kindTabs.querySelectorAll('.machine-tab').forEach((b, i) => {
            b.classList.toggle('active', ['mill', 'turn'][i] === kind);
          });
          build();
        },
      }, ['+ Add from preset']),
      el('span', { class: 'spacer' }),
      el('button', { class: 'primary', onclick: () => dialog.close() }, ['Done']),
    ]),
  );

  dialog.addEventListener('close', () => { dialog.remove(); onDone?.(); });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

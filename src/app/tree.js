// Project tree panel: models, tools, setups/operations. Rebuilt on doc change
// (fine at this scale; virtualize later if needed).
//
// Operations sit under their setup with a "+ Add" affordance next to it, which
// is the natural place to think "what should happen in this setup?". Every row
// gets a right-click menu to delete it — a delete button per row would be
// louder than useful.

import { el } from './layout.js';
import { plural } from '../engine/text.js';
import { openContextMenu } from './context-menu.js';
import {
  opStatus, opBlockedReason, opPreflight, opCollisionRisk,
} from './op-status.js';
import { OP_LABELS } from '../engine/toolpath.js';
import { toolIcon, describeTool } from './tool-shape.js';
import { isPhoto } from './tool-photo.js';
import { opIcon, OP_CATALOG } from './op-catalog.js';
import { openStrategyPicker } from './strategy-picker.js';
import { machineCanHold } from '../doc/tool-library.js';
import { removalOf } from './item-labels.js';
import { withKey, keyFor } from './shortcuts.js';
import { icon } from './icons.js';

// Which sections and setups are folded, by key: 'models', 'tools', 'setups',
// or 'setup:<id>'. Module state for the same reason as the rename below — the
// tree is rebuilt on every change — and kept in the browser, because how you
// like your tree laid out is yours and not the job's.
const FOLD_KEY = 'cncam.treeFolded';
const folded = (() => {
  try { return new Set(JSON.parse(localStorage.getItem(FOLD_KEY) ?? '[]')); } catch { return new Set(); }
})();

function isFolded(key) { return folded.has(key); }

function toggleFold(doc, key) {
  if (folded.has(key)) folded.delete(key); else folded.add(key);
  try { localStorage.setItem(FOLD_KEY, JSON.stringify([...folded])); } catch { /* private mode */ }
  doc.emitChange('fold');
}

// Which row is being renamed, if any.
//
// Module state rather than state on the row, because the tree is rebuilt
// wholesale on every document change and a text box living on a node would be
// destroyed by the first keystroke committed into it. Held by id, so the
// rebuild puts the box back where it was.
let renamingId = null;
let renameFresh = false;
// What has been typed but not committed, and where the caret is. Both have to
// outlive the box: see below, the box does not survive a document change.
let renameDraft = null;
let renameCaret = null;

/** Start renaming an item. The tree redraws with a text box in that row. */
export function beginRename(doc, id) {
  renamingId = id;
  renameFresh = true;
  renameDraft = null;
  renameCaret = null;
  doc.emitChange('rename');
}

function endRename(doc) {
  if (renamingId === null) return;
  renamingId = null;
  renameFresh = false;
  renameDraft = null;
  renameCaret = null;
  doc.emitChange('rename');
}

/**
 * The name cell of a row: text, or a text box while it is being renamed.
 *
 * Double-click is the gesture everything else in the world uses for this — a
 * file in a file manager, a layer in a drawing program, a tab in a browser —
 * and having to select a row and then find its Name field in a side panel to
 * change "Contour 2" to "profile the outside" is the kind of friction that
 * leaves every operation in a program called after its strategy.
 */
function nameCell(doc, item, { className = 'tree-op-name', prefix = '' } = {}) {
  if (item.id !== renamingId) {
    // No handler of its own: the click lands on the row, which is where the
    // gesture is counted — see renameOnDoubleClick. A second copy here would be
    // a `dblclick` listener that can never fire, which is what was here before.
    // The name first, because the row is narrow and long names are clipped to
    // an ellipsis: a tooltip that says only how to rename a thing is no help at
    // all when what you wanted was to read what it is called.
    return el('span', {
      class: className,
      title: `${prefix}${item.name}
Double-click to rename`,
    }, [`${prefix}${item.name}`]);
  }

  const input = el('input', {
    class: `${className} tree-rename`,
    type: 'text',
  });
  input.value = renameDraft ?? item.name;
  // the row underneath is a select-and-open target; a click in the box is not
  for (const type of ['click', 'dblclick', 'pointerdown']) {
    input.addEventListener(type, (e) => e.stopPropagation());
  }
  // Every keystroke and every caret move is parked in module state, because the
  // box itself is thrown away and rebuilt by the next document change — see the
  // blur handler.
  const remember = () => {
    renameDraft = input.value;
    renameCaret = [input.selectionStart, input.selectionEnd];
  };
  for (const type of ['input', 'keyup', 'select', 'mouseup']) {
    input.addEventListener(type, remember);
  }
  const commit = () => {
    const next = input.value.trim();
    if (next && next !== item.name) doc.updateItem(item, { name: next }, 'rename');
    endRename(doc);
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();          // Delete and the single-key shortcuts are not for us
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { e.preventDefault(); endRename(doc); }
  });
  /**
   * Clicking away commits. **Being torn down does not.**
   *
   * The tree is rebuilt wholesale on every document change, and a document
   * change is not a rare event — an autosave, a status refresh, a hint, a
   * finished generate. Each one replaces the focused box with an identical
   * unfocused one, and the removal fires `blur`. Read as "the user clicked
   * away", that closed the rename half a second after it opened and threw away
   * whatever had been typed, which is exactly what "double-click doesn't rename
   * anything" looks like from the outside. Measured: after one unrelated
   * `emitChange`, `document.activeElement` was BODY and the box was gone.
   *
   * A box that is no longer in the document was not left by the user.
   */
  input.addEventListener('blur', () => {
    if (input.isConnected) commit();
  });
  // Focus on *every* render while this row is being renamed, not only the
  // first, so a rebuild mid-rename puts the caret back where it was.
  const fresh = renameFresh;
  renameFresh = false;
  // after the tree is in the document, or there is nothing to focus
  queueMicrotask(() => {
    if (renamingId !== item.id || !input.isConnected) return;
    input.focus();
    if (fresh || !renameCaret) input.select();
    else input.setSelectionRange(renameCaret[0], renameCaret[1]);
  });
  return input;
}

export function renderTree(container, doc, app = {}) {
  const { project, selection } = doc;
  const nodes = [];

  // The same shape as the two headers below it: the section, how many are in
  // it, and the way to put something in it. Once the checklist has folded away
  // the only other way to a second model was the toolbar.
  nodes.push(sectionHeader(doc, 'Models', {
    key: 'models',
    count: project.models.length,
    action: {
      label: 'Import', icon: 'import',
      title: withKey('Import STEP, IGES, STL, OBJ or DXF', 'import'),
      onclick: () => app.actions?.openModel(),
    },
  }));
  if (!isFolded('models')) {
    if (project.models.length === 0) nodes.push(empty('No models yet'));
    for (const model of project.models) {
      nodes.push(row(doc, 'model', model, () => doc.select('model', model.id),
        () => menuForModel(doc, model, app), '', 'cube'));
    }
  }

  // Drawings only appear once there is one. A section reading "no drawings" on
  // every milling job is a permanent answer to a question nobody asked.
  const drawings = project.drawings ?? [];
  if (drawings.length > 0) {
    nodes.push(sectionHeader(doc, 'Drawings', { key: 'drawings', count: drawings.length }));
    if (!isFolded('drawings')) {
      for (const drawing of drawings) {
        nodes.push(row(doc, 'drawing', drawing, () => doc.select('drawing', drawing.id),
          () => menuForDrawing(doc, drawing, app), 'tree-drawing', 'drawing'));
      }
    }
  }

  // Only the cutters this machine can hold. A 40mm face mill listed in a lathe
  // turret is a tool you can select, assign to a roughing pass and generate
  // nothing with — the rack is shared between the two machines, but the drawer
  // you reach into is not. Drills are in both, because a lathe drills on its
  // centreline from the tailstock.
  const tools = project.tools.filter((t) => machineCanHold(t.type, doc.machine));
  const otherTools = project.tools.length - tools.length;

  // Two ways in, because they are two different intentions: reach for a cutter
  // you already have, or make one you do not.
  nodes.push(sectionHeader(doc, 'Tools', {
    key: 'tools',
    count: tools.length,
    actions: [
      {
        label: 'Library', title: 'Pick cutters from the library',
        onclick: () => app.actions?.addToolsFromLibrary(),
      },
      {
        label: 'New', icon: 'plus', class: 'tree-add-primary',
        title: 'Build a cutter: pick the shape, then only the sizes it has',
        onclick: () => app.actions?.newTool(),
      },
    ],
  }));
  if (!isFolded('tools')) {
    if (tools.length === 0) nodes.push(empty('No tools yet'));
    const widest = Math.max(8, ...tools.map((t) => t.diameter || 0));
    for (const tool of tools) {
      nodes.push(toolRow(doc, tool, app, widest));
    }
    if (otherTools > 0) {
      nodes.push(empty(`${otherTools} more for the ${doc.machine === 'turn' ? 'mill' : 'lathe'}`));
    }
  }

  // Only this machine's setups. The others are still in the project — a shaft
  // that is turned and then has a flat milled on it is one part and two jobs —
  // but a lathe setup listed under a mill is a program you cannot run.
  const setups = doc.setups();
  const elsewhere = project.setups.length - setups.length;
  nodes.push(sectionHeader(doc, doc.machine === 'turn' ? 'Lathe setups' : 'Mill setups', {
    key: 'setups',
    count: setups.length,
    action: {
      label: 'Setup', icon: 'plus',
      title: 'Another fixturing of the part — its own stock, clamps and zero',
      onclick: () => app.actions?.addSetup(),
    },
  }));
  if (!isFolded('setups')) {
    if (setups.length === 0) nodes.push(empty('No setups yet'));
    if (elsewhere > 0) {
      nodes.push(empty(`${plural(elsewhere, 'setup')} on the ${doc.machine === 'turn' ? 'mill' : 'lathe'}`));
    }

    for (const setup of setups) {
      nodes.push(setupRow(doc, setup, app));
      if (isFolded(`setup:${setup.id}`)) continue;

      // clamps first: they constrain everything below them, and reading the
      // setup top to bottom should say "held like this, then cut like this"
      for (const fixture of setup.fixtures ?? []) {
        nodes.push(fixtureRow(doc, setup, fixture, app));
      }

      for (const op of setup.operations) {
        nodes.push(operationRow(doc, setup, op, app));
      }

      nodes.push(addRow(doc, setup, app));
    }
  }

  container.replaceChildren(...nodes);
}

/**
 * What can be added to a setup, right where it goes.
 *
 * + Operation asks which strategy rather than always making a contour and
 * leaving the user to retype it — the strategy is the first thing you know
 * about an operation, and picking it afterwards used to mean re-doing the
 * parameters as well. Buttons, not clickable text: a row you cannot Tab to is
 * an action the keyboard cannot take, and these two are the commonest in the
 * tree. Side by side, so a setup ends in one line of affordances rather than
 * two more rows that look like items in it.
 */
function addRow(doc, setup, app) {
  const turning = (setup.mode ?? 'mill') === 'turn';
  // Offered in the open while the setup is empty, which is when it saves the most;
  // after that it is on the setup's menu.
  const propose = setup.operations.length === 0 && doc.project.models.length > 0;
  return el('div', { class: 'tree-add-row' }, [
    ...(propose ? [el('button', {
      type: 'button',
      class: 'tree-add-op primary',
      title: `Reads ${partIsReadFor(turning)}, and offers the operations for them`,
      onclick: () => app.actions?.proposeOperations(setup),
    }, [icon('wand', 13), 'Propose…'])] : []),
    el('button', {
      type: 'button',
      class: 'tree-add-op',
      title: withKey('Add an operation to this setup — choose a machining strategy', 'addOperation'),
      onclick: () => app.actions?.addOperation(setup),
    }, [icon('plus', 13), 'Operation…']),
    // A lathe setup is made with its machine's chuck on it, and a bar goes in
    // one chuck: the button comes back when the chuck has been deleted, and
    // puts the machine's back
    ...(turning && (setup.fixtures ?? []).some((f) => f.kind === 'chuck') ? [] : [el('button', {
      type: 'button',
      class: 'tree-add-op',
      title: turning
        ? 'The chuck this lathe is fitted with, set on the bar — turning passes stop at its jaws'
        : 'Clamps and jaws the tool must keep out of',
      // a lathe has one way to hold the bar, so it is one press; a mill chooses
      onclick: turning
        ? () => app.actions?.addFixture(setup, 'chuck')
        : (e) => openContextMenu(e, holdingMenu(setup, app, turning)),
    }, [icon('plus', 13), turning ? 'Chuck' : 'Clamp…'])]),
    ...(turning ? [el('button', {
      type: 'button',
      class: 'tree-add-op',
      title: 'The real chuck, from an STL or STEP file. Every toolpath is checked against it.',
      onclick: () => app.actions?.addFixtureModel(setup),
    }, [icon('plus', 13), 'From file…'])] : []),
  ]);
}

/**
 * A setup's own row: the fold for what is under it, its name, and the work
 * offset it posts in — the one thing about a setup the machine is told.
 */
function setupRow(doc, setup, app) {
  const key = `setup:${setup.id}`;
  const node = row(doc, 'setup', setup, () => doc.select('setup', setup.id),
    () => menuForSetup(doc, setup, app), 'tree-setup', 'setup');
  const hidden = isFolded(key);
  const caret = el('button', {
    type: 'button',
    class: `tree-caret${hidden ? ' folded' : ''}`,
    title: hidden ? 'Show what is in this setup' : 'Fold this setup away',
    'aria-expanded': hidden ? 'false' : 'true',
    onclick: (e) => { e.stopPropagation(); toggleFold(doc, key); },
  }, [icon('chevron', 14)]);
  node.prepend(caret);
  const count = setup.operations.length;
  node.append(el('span', {
    class: 'tree-pill',
    title: `Posts in ${setup.wcs ?? 'G54'}${hidden ? ` — ${plural(count, 'operation')} folded away` : ''}`,
  }, [hidden && count ? `${count} · ${setup.wcs ?? 'G54'}` : (setup.wcs ?? 'G54')]));
  return node;
}

/**
 * What holds the work, offered in the order that machine actually uses.
 *
 * A lathe holds bar in a chuck. Offering it "rectangular jaw" first — and
 * having no chuck at all — meant the commonest piece of workholding in the shop
 * had to be faked as a round clamp that took away the wrong thing: a patch of
 * the XY plane, when what a chuck takes away is everything past a Z.
 */
function holdingMenu(setup, app, turning) {
  const chuck = {
    label: 'Chuck',
    hint: 'Grips the bar at one end. Turning passes stop at the jaws.',
    onclick: () => app.actions?.addFixture(setup, 'chuck'),
  };
  const jaw = {
    label: 'Rectangular jaw',
    hint: 'A keep-out every operation in this setup respects',
    onclick: () => app.actions?.addFixture(setup, 'box'),
  };
  const clamp = {
    label: 'Round clamp',
    onclick: () => app.actions?.addFixture(setup, 'cylinder'),
  };
  // A lathe holds work in the spindle. A toe clamp or a vice jaw is a milling
  // idea — there is no table to bolt one to and nothing that would hold still
  // if there were — and offering them here was offering a fixture that could
  // only produce a keep-out in a place the tool never goes.
  // The real thing, from the file it was drawn in. Last, because it is the one
  // that needs a file to hand; the three above need nothing.
  const model = {
    label: turning ? 'Chuck from a model file…' : 'Vice or fixture from a model file…',
    hint: 'An STL or STEP of the workholding. Every toolpath is checked against it.',
    onclick: () => app.actions?.addFixtureModel(setup),
  };
  return turning ? [chuck, model] : [jaw, clamp, chuck, model];
}

function sectionHeader(doc, title, options = {}) {
  const key = options.key;
  const hidden = key ? isFolded(key) : false;
  const parts = [el('button', {
    type: 'button',
    class: `tree-fold${hidden ? ' folded' : ''}`,
    title: hidden ? `Show the ${title.toLowerCase()}` : `Fold the ${title.toLowerCase()} away`,
    'aria-expanded': hidden ? 'false' : 'true',
    onclick: () => key && toggleFold(doc, key),
  }, [
    icon('chevron', 13),
    el('span', {}, [title]),
    ...(options.count != null ? [el('span', { class: 'tree-count' }, [String(options.count)])] : []),
  ])];
  for (const action of options.actions ?? (options.action ? [options.action] : [])) {
    parts.push(el('button', {
      type: 'button',
      class: `tree-add${action.class ? ` ${action.class}` : ''}`,
      title: action.title ?? action.label,
      onclick: (e) => { e.stopPropagation(); action.onclick(); },
    }, [...(action.icon ? [icon(action.icon, 12)] : []), action.label]));
  }
  return el('h2', { class: 'tree-h2' }, parts);
}

function empty(text) {
  return el('div', { class: 'tree-empty' }, [text]);
}

/**
 * A tool row: its shape, its number and its name — recognisable at a glance.
 *
 * The cutter is drawn lying down with its tip to the left, because a row is
 * wide and short and a cutter stood on end in one is a two-pixel sliver. Laid
 * sideways it gets the whole width of the row, which is enough to tell a ball
 * nose from a V bit without reading anything.
 */
function toolRow(doc, tool, app, widest) {
  const selected = doc.selection?.kind === 'tool' && doc.selection.id === tool.id;
  const node = el('div', {
    class: `tree-item tree-tool${selected ? ' selected' : ''}`,
    title: describeTool(tool),
    onclick: () => doc.select('tool', tool.id),
  }, [
    el('span', { class: 'tree-tool-number' }, [`T${tool.number}`]),
    // Big enough to tell a ball nose from a V bit from a CNMG without reading
    // anything. At the 54×18 it used to be, every cutter in the list was a
    // smudge and the drawing may as well not have been there.
    toolIcon(tool, {
      width: 68, height: 30, scaleTo: widest, orientation: 'horizontal',
    }),
    nameCell(doc, tool),
    el('span', { class: 'tree-tool-size' }, [`⌀${tool.diameter}`]),
    // Removing a tool was previously only in the right-click menu, which is
    // not somewhere anybody looks for a delete button.
    el('button', {
      class: 'tree-row-remove',
      title: `Remove ${tool.name} from this project`,
      onclick: (e) => { e.stopPropagation(); app.actions?.deleteItem('tool', tool.id); },
    }, ['✕']),
  ]);
  node.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    doc.select('tool', tool.id);
    openContextMenu(e, menuForTool(doc, tool, app));
  });
  return node;
}

/** How long after a click on a row a second one still counts as a double. */
const DOUBLE_CLICK_MS = 450;

// The last row clicked, by *item id* rather than by node. See below.
let lastClick = { id: null, at: -Infinity };

/**
 * Double-click anywhere on a row to rename it.
 *
 * The gesture was already on the name *span*, which is as wide as the text —
 * so double-clicking a row named "Face" meant hitting a 30-pixel target, and
 * double-clicking the 200 pixels of empty row beside it did nothing. A row is
 * what you point at; the text is just where its name happens to be drawn.
 *
 * **Counted from the clicks, not taken from `dblclick`.** A click on a row
 * selects it, selecting emits a change, and a change rebuilds the whole tree —
 * so the row the *first* click landed on has been discarded and replaced by the
 * time the second one arrives, and the browser will not raise `dblclick` across
 * two different nodes. That is the whole of this bug: the handler was correct,
 * was attached, and could never fire, and every test that dispatched a
 * `dblclick` directly passed while the real gesture did nothing. Measured:
 * after one `.click()` on a tree row, `document.contains(row)` is false.
 *
 * The thing that survives a rebuild is the item's id, so the gesture is tracked
 * against that.
 *
 * Controls on the row keep their own behaviour: a double-click on the enable
 * box is two clicks on the enable box, and turning it into a rename would be
 * the row second-guessing a control the user hit deliberately.
 */
function renameOnDoubleClick(node, doc, item) {
  node.addEventListener('click', (e) => {
    if (e.target.closest('input, button, select, .tree-eye')) return;
    const now = e.timeStamp;
    if (lastClick.id === item.id && now - lastClick.at < DOUBLE_CLICK_MS) {
      lastClick = { id: null, at: -Infinity };   // a triple-click is not a third rename
      beginRename(doc, item.id);
      return;
    }
    lastClick = { id: item.id, at: now };
  });
  return node;
}

function row(doc, kind, item, onSelect, menuBuilder, extraClass = '', iconName = null) {
  const selected = doc.selection?.kind === kind && doc.selection.id === item.id;
  const node = el('div', {
    class: `tree-item${selected ? ' selected' : ''}${extraClass ? ` ${extraClass}` : ''}`,
    title: `${kind === 'tool' ? `T${item.number} ` : ''}${item.name}
Double-click to rename`,
    onclick: onSelect,
  }, [
    ...(iconName ? [kindIcon(iconName)] : []),
    nameCell(doc, item, { prefix: kind === 'tool' ? `T${item.number} ` : '' }),
  ]);
  node.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    onSelect();
    openContextMenu(e, menuBuilder());
  });
  return renameOnDoubleClick(node, doc, item);
}

/** The drawing at the front of a row that says what kind of thing it is. */
function kindIcon(name) {
  const svg = icon(name, 15);
  svg.classList.add('tree-kind-icon');
  return svg;
}

/**
 * A clamp row. Shown with the same enable toggle operations get, because
 * "generate this program as if the clamps were off" is a real question when you
 * are working out where they can go.
 */
function fixtureRow(doc, setup, fixture, app) {
  const selected = doc.selection?.kind === 'fixture' && doc.selection.id === fixture.id;
  const toggle = el('input', {
    type: 'checkbox',
    class: 'tree-toggle',
    title: 'Keep the tool out of this clamp',
    onclick: (e) => e.stopPropagation(),
  });
  toggle.checked = fixture.enabled !== false;
  toggle.addEventListener('change', () => {
    doc.updateItem(fixture, { enabled: toggle.checked }, 'toggle clamp');
  });
  const chuck = fixture.kind === 'chuck';
  const node = el('div', {
    class: `tree-item tree-op tree-fixture${selected ? ' selected' : ''}`
      + `${fixture.enabled === false ? ' disabled' : ''}`,
    // a chuck's whole meaning is where it grips and how far it reaches, so the
    // row says both rather than making you select it to find out
    title: chuck
      ? `Grips ⌀${fixture.clampDiameter} at Z${fixture.faceZ}; `
        + `the tool cannot pass Z${(fixture.faceZ ?? 0) + (fixture.jawLength ?? 0)}`
      : fixture.kind === 'model'
        ? (doc.fixtureMeshes.has(fixture.id)
          ? `${fixture.sourceName || 'An imported fixture'} — every toolpath in this setup is checked against it`
          : 'Its geometry was not saved with the project — remove it and import the file again')
        : 'A keep-out every operation in this setup respects',
    onclick: () => doc.select('fixture', fixture.id),
  }, [
    toggle,
    kindIcon(chuck ? 'chuck' : 'clamp'),
    nameCell(doc, fixture),
    ...(chuck ? [el('span', { class: 'tree-tool-size' }, [`⌀${fixture.clampDiameter}`])] : []),
  ]);
  node.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    doc.select('fixture', fixture.id);
    openContextMenu(e, menuForFixture(doc, fixture, app));
  });
  // a clamp is renamed the way everything else in the tree is
  return renameOnDoubleClick(node, doc, fixture);
}

function menuForFixture(doc, fixture, app) {
  return [
    renameItem(doc, fixture),
    {
      label: fixture.enabled === false ? 'Enable' : 'Disable',
      hint: 'A disabled clamp is not kept out of — for working out where one can go',
      onclick: () => doc.updateItem(fixture, { enabled: fixture.enabled === false }, 'toggle clamp'),
    },
    { separator: true },
    {
      label: removalOf('fixture', fixture).label, danger: true, keys: keyFor('delete'),
      onclick: () => app?.actions?.deleteItem('fixture', fixture.id),
    },
  ];
}

function operationRow(doc, setup, op, app) {
  const selected = doc.selection?.kind === 'op' && doc.selection.id === op.id;
  const catalog = OP_CATALOG[op.type];
  const toggle = el('input', {
    type: 'checkbox',
    class: 'tree-toggle',
    title: 'Include this operation in the program',
    onclick: (e) => e.stopPropagation(),
  });
  toggle.checked = !!op.enabled;
  toggle.addEventListener('change', () => {
    doc.updateItem(op, { enabled: toggle.checked }, op.enabled ? 'disable op' : 'enable op');
  });

  // The strategy is what the operation *is*, and until now it appeared nowhere
  // in the tree — an operation called "Finish 2" told you its author's mood and
  // nothing else. The icon puts it back without spending a line on it.
  const strategyIcon = opIcon(op.type, 18);
  strategyIcon.setAttribute('class', `${strategyIcon.getAttribute('class')} tree-op-icon`);

  const visible = doc.isPathVisible(op.id);
  const eye = el('button', {
    type: 'button',
    class: `tree-eye${visible ? '' : ' off'}`,
    title: visible
      ? 'Hide this path in the viewport (it is still machined) — Alt-click to show only this one'
      : 'Show this path again',
    'aria-label': visible ? 'Hide path' : 'Show path',
    'aria-pressed': visible ? 'true' : 'false',
    onclick: (e) => {
      e.stopPropagation();
      if (e.altKey) doc.soloPath(op.id); else doc.setPathVisible(op.id, !visible);
    },
  }, [icon(visible ? 'eye' : 'eye-off', 14)]);

  const node = el('div', {
    class: `tree-item tree-op${selected ? ' selected' : ''}${op.enabled ? '' : ' disabled'}`
      + `${visible ? '' : ' path-hidden'}`,
    title: catalog ? `${OP_LABELS[op.type]} — ${catalog.summary}` : OP_LABELS[op.type] ?? op.type,
    onclick: () => doc.select('op', op.id),
  }, [
    toggle,
    strategyIcon,
    nameCell(doc, op),
    ...statusBadges(doc, op),
    ...(doc.toolpaths.has(op.id) ? [eye] : []),
  ]);
  node.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    doc.select('op', op.id);
    openContextMenu(e, menuForOperation(doc, setup, op, app));
  });
  renameOnDoubleClick(node, doc, op);
  makeReorderable(node, doc, setup, op, app);
  return node;
}

/**
 * Drag an operation row to move it in the program.
 *
 * Machining order is program order, so reordering is a real edit — and doing it
 * through a context menu two clicks at a time is the kind of thing that makes
 * people leave the order wrong. HTML5 drag and drop, so the cursor, the drag
 * image and the drop target all come from the platform.
 */
function makeReorderable(node, doc, setup, op, app) {
  // Which setup the dragged row came from, carried as a data *type*: a drop
  // target cannot read the data until the drop, but it can read the types while
  // the row is over it. A row from another setup was shown a drop line and then
  // silently ignored on release — moving between setups is not supported, so
  // it is not offered.
  const fromHere = `text/cncam-setup-${String(setup.id).toLowerCase()}`;
  node.setAttribute('draggable', 'true');
  node.addEventListener('dragstart', (e) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/cncam-op', op.id);
    e.dataTransfer.setData(fromHere, '');
    node.classList.add('dragging');
  });
  node.addEventListener('dragend', () => node.classList.remove('dragging'));

  node.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('text/cncam-op')) return;
    if (!e.dataTransfer.types.includes(fromHere)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    // which half of the row the pointer is over decides above or below, so a
    // drop lands where the line is drawn
    const r = node.getBoundingClientRect();
    node.classList.toggle('drop-above', e.clientY < r.top + r.height / 2);
    node.classList.toggle('drop-below', e.clientY >= r.top + r.height / 2);
  });
  const clear = () => node.classList.remove('drop-above', 'drop-below');
  node.addEventListener('dragleave', clear);

  node.addEventListener('drop', (e) => {
    const movedId = e.dataTransfer.getData('text/cncam-op');
    clear();
    if (!movedId || movedId === op.id) return;
    e.preventDefault();
    const from = setup.operations.findIndex((o) => o.id === movedId);
    if (from < 0) return;    // dragged in from another setup; not supported yet
    const r = node.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    let to = setup.operations.indexOf(op) + (before ? 0 : 1);
    if (from < to) to -= 1;  // removing the dragged row first shifts everything after it
    if (to !== from) app?.actions?.reorderOperation?.(setup, from, to);
  });
}

/**
 * The badge on the right of an operation row.
 *
 * An operation that generated nothing looks exactly like one that has not been
 * generated yet — both show an empty viewport. A "!" that says so, on the row
 * itself, is what turns "some toolpaths don't do anything" from a mystery into
 * a message.
 */
function statusBadges(doc, op) {
  // being computed now: whatever it said before is about to be replaced
  if (doc.pending?.has(op.id)) {
    return [el('span', { class: 'tree-badge pending', title: 'Generating…' }, [])];
  }
  const blocked = opBlockedReason(doc, op);
  if (blocked && blocked !== 'disabled') {
    return [el('span', { class: 'tree-badge warn', title: `Cannot generate: ${blocked}` }, ['!'])];
  }
  const status = opStatus(doc, op);
  if (!status) {
    const failure = doc.failures?.get(op.id);
    if (failure) {
      return [el('span', { class: 'tree-badge warn', title: `Generating this failed: ${failure}` }, ['!'])];
    }
    // never generated: say whether it *would* work, so a problem is found
    // while the settings are on screen rather than after a wait
    // a cut the tool is too short for is not a warning: the badge says so in red
    const risk = opCollisionRisk(doc, op);
    if (risk) {
      return [el('span', {
        class: 'tree-badge danger',
        title: `The ${risk.kind} will hit the part: ${risk.text}`,
      }, ['\u26a0'])];
    }
    const problems = opPreflight(doc, op);
    return problems.length
      ? [el('span', { class: 'tree-badge warn', title: problems.join('\n') }, ['!'])]
      : [];
  }
  if (status.level === 'warn') {
    const why = status.warnings[0]?.text ?? 'this operation produced no cutting moves';
    return [el('span', { class: 'tree-badge warn', title: why }, ['!'])];
  }
  if (status.stale) {
    // the drawn path is not the path these settings describe any more
    return [el('span', {
      class: 'tree-badge stale',
      title: 'Settings changed since this was generated — the path on screen is the old one',
    }, ['↻'])];
  }
  return [el('span', {
    class: 'tree-badge',
    title: `${status.cuts} cutting moves · ${status.lengthText} of cut`,
  }, [status.timeText])];
}

// --- context menus per kind ---

/**
 * Everything that can be done to one item, as the menu its row opens — for the
 * properties panel, which offers the same menu from its header. One list, so
 * the two cannot offer different things under the same name.
 */
export function menuForItem(doc, kind, item, app) {
  if (!item) return [];
  if (kind === 'model') return menuForModel(doc, item, app);
  if (kind === 'drawing') return menuForDrawing(doc, item, app);
  if (kind === 'tool') return menuForTool(doc, item, app);
  if (kind === 'setup') return menuForSetup(doc, item, app);
  if (kind === 'fixture') return menuForFixture(doc, item, app);
  if (kind === 'op') {
    const setup = doc.findSetupOf(item.id);
    return setup ? menuForOperation(doc, setup, item, app) : [];
  }
  return [];
}

/** The menu entry that does what a double-click on the row does. */
function renameItem(doc, item) {
  return {
    label: 'Rename',
    keys: keyFor('rename'),
    hint: 'Or double-click the row',
    onclick: () => beginRename(doc, item.id),
  };
}

function menuForModel(doc, model, app) {
  return [
    renameItem(doc, model),
    {
      label: removalOf('model', model).label, danger: true, keys: keyFor('delete'),
      onclick: () => app?.actions?.deleteItem('model', model.id),
    },
  ];
}

function menuForDrawing(doc, drawing, app) {
  const { operations } = doc.usageOf('drawing', drawing.id);
  return [
    renameItem(doc, drawing),
    {
      label: 'Engrave this drawing',
      hint: 'Adds an engraving pass already pointed at it',
      onclick: () => app?.actions?.engraveDrawing?.(drawing),
    },
    { separator: true },
    {
      label: removalOf('drawing', drawing).label,
      danger: true,
      keys: keyFor('delete'),
      hint: operations ? `${plural(operations, 'operation')} ${operations === 1 ? 'follows' : 'follow'} it` : undefined,
      onclick: () => app?.actions?.deleteItem('drawing', drawing.id),
    },
  ];
}

/**
 * Everything you can do to a cutter, on the row it is on.
 *
 * This used to be rename and delete, which is a strange pair to offer on its
 * own: renaming a tool is the one thing about it that changes nothing, and the
 * thing you actually right-click a tool for — open it and change it — was
 * reachable only by selecting the row and finding a button at the bottom of the
 * properties panel. Editing goes first, because it is the answer to the
 * question that made you right-click.
 */
function menuForTool(doc, tool, app) {
  const { operations } = doc.usageOf('tool', tool.id);
  const actions = app?.actions;
  const hasPhoto = isPhoto(tool.image);
  return [
    {
      label: 'Edit in the builder…',
      hint: 'The dialog it was made in — every size, with the drawing and the checks',
      onclick: () => actions?.editTool(tool),
    },
    renameItem(doc, tool),
    { separator: true },
    {
      label: 'Duplicate tool',
      hint: 'The same cutter on the next free T number — for one size held twice',
      onclick: () => actions?.duplicateTool(tool),
    },
    {
      label: 'Save to my library',
      hint: 'Keep this cutter for other projects — it joins "My tools" in the library',
      onclick: () => actions?.saveToolToLibrary(tool),
    },
    { separator: true },
    // A photo is a label you add to a tool you already have, usually while
    // holding it — so it is offered where the tool is, not eight clicks into
    // the builder. See app/tool-photo.js.
    {
      label: hasPhoto ? 'Replace the photo…' : 'Add a photo…',
      hint: 'An image file — the picture stands in for the drawing wherever this tool is listed',
      onclick: () => actions?.setToolPhoto(tool, 'file'),
    },
    {
      label: 'Photograph it…',
      hint: 'Hold the cutter up to the webcam',
      onclick: () => actions?.setToolPhoto(tool, 'camera'),
    },
    ...(hasPhoto ? [{
      label: 'Remove the photo',
      hint: 'Go back to the drawing generated from its numbers',
      onclick: () => actions?.setToolPhoto(tool, null),
    }] : []),
    { separator: true },
    {
      label: removalOf('tool', tool).label, danger: true, keys: keyFor('delete'),
      hint: operations ? `${plural(operations, 'operation')} ${operations === 1 ? 'uses' : 'use'} this tool` : undefined,
      onclick: () => actions?.deleteItem('tool', tool.id),
    },
  ];
}

/** What proposing looks for, for the machine the part is on. */
const partIsReadFor = (turning) => (turning
  ? 'the end, the outside, the hole and the grooves'
  : 'the holes, pockets, slopes, top and outline');

function menuForSetup(doc, setup, app) {
  const turning = (setup.mode ?? 'mill') === 'turn';
  return [
    renameItem(doc, setup),
    { label: 'Add operation…', keys: keyFor('addOperation'), onclick: () => app?.actions?.addOperation(setup) },
    ...holdingMenu(setup, app, turning).map((item) => (item.separator ? item : {
      ...item, label: `Add ${item.label.toLowerCase()}`,
    })),
    { separator: true },
    {
      label: 'Copies of the part (array)…',
      hint: 'A grid or a circle of the same part on one billet, cut by one program with one tool change per tool',
      onclick: () => app?.actions?.arrayParts(setup),
    },
    {
      label: 'Propose operations from the part…',
      hint: `Reads ${partIsReadFor(turning)}, and offers the operations for them`,
      onclick: () => app?.actions?.proposeOperations(setup),
    },
    {
      label: 'Optimise the running order…',
      hint: 'Fewer tool changes and less travel, without moving anything that depends on what came before',
      onclick: () => app?.actions?.optimiseOrder(setup),
    },
    {
      label: 'Duplicate setup',
      hint: 'Stock, fixturing, clamps and every operation — the start of a second op',
      onclick: () => app?.actions?.duplicateSetup(setup),
    },
    { separator: true },
    {
      label: removalOf('setup', setup).label, danger: true, keys: keyFor('delete'),
      onclick: () => app?.actions?.deleteItem('setup', setup.id),
    },
  ];
}

function menuForOperation(doc, setup, op, app) {
  const index = setup.operations.indexOf(op);
  const actions = app?.actions;
  const visible = doc.isPathVisible(op.id);
  return [
    renameItem(doc, op),
    {
      label: 'Change strategy…',
      hint: OP_CATALOG[op.type]?.summary,
      onclick: () => openStrategyPicker({
        current: op.type,
        title: `Strategy for ${op.name}`,
        confirm: 'Use',
        mode: setup.mode ?? 'mill',
        onPick: (type) => type !== op.type && actions?.retypeOperation(op, type),
      }),
    },
    {
      label: op.enabled ? 'Disable' : 'Enable',
      hint: 'A disabled operation is skipped when generating, posting and simulating',
      onclick: () => doc.updateItem(op, { enabled: !op.enabled }, 'toggle op'),
    },
    ...(doc.toolpaths.has(op.id) ? [
      {
        label: visible ? 'Hide this path' : 'Show this path',
        keys: keyFor('hidePath'),
        hint: 'Only changes what is drawn — the operation is still machined',
        onclick: () => doc.setPathVisible(op.id, !visible),
      },
      { label: 'Show only this path', onclick: () => doc.soloPath(op.id) },
      { label: 'Show every path', keys: keyFor('showAllPaths'), onclick: () => doc.showAllPaths() },
    ] : []),
    { label: 'Duplicate operation', keys: keyFor('duplicate'), onclick: () => actions?.duplicateOperation(op) },
    {
      label: 'Export this operation…',
      hint: 'A complete program of this operation alone — to prove it out on '
        + 'the machine before the rest. Generates it first if it is out of date.',
      onclick: () => actions?.exportOneOperation(op),
    },
    { separator: true },
    // machining order is program order, so moving an operation is a real edit
    ...(index > 0
      ? [{ label: 'Move up', onclick: () => actions?.moveOperation(op, -1) }] : []),
    ...(index < setup.operations.length - 1
      ? [{ label: 'Move down', onclick: () => actions?.moveOperation(op, 1) }] : []),
    { separator: true },
    {
      label: removalOf('op', op).label, danger: true, keys: keyFor('delete'),
      onclick: () => actions?.deleteItem('op', op.id),
    },
  ];
}

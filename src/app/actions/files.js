// Getting work in and out: models, projects and tool libraries.
//
// Import is the only place that knows about file formats; everything after it
// works on meshes. Clearing and opening both throw the current document away,
// so both ask first when there is something to lose.

import { createModel, createDrawing, UNTITLED, uid } from '../../doc/schema.js';
import { plural } from '../../engine/text.js';
import { describeRepairs } from '../../doc/repair.js';
import { openFile, saveFile, ACCEPT } from '../../io/files.js';
import { parseSTL } from '../../io/stl.js';
import { parseOBJ } from '../../io/obj.js';
import { parseDXF, totalLength } from '../../io/dxf.js';
import { importCad, kindFromName } from '../../io/step.js';
import {
  meshFromSoup, computeNormals, dropDegenerate, mergeMeshes,
} from '../../geom/mesh.js';
import { createFixture, placeFixtureMesh } from '../../engine/fixtures.js';
import { barDiameter } from '../../engine/stock.js';
import { clearSaved } from '../../doc/autosave.js';
import { invalidateFaces } from '../regions-ui.js';
import { openToolPicker } from '../tool-picker.js';
import {
  toolFromPreset, fitToMachine, serializeLibrary, deserializeLibrary, saveUserTool,
} from '../../doc/tool-library.js';
import { openToolWizard } from '../tool-wizard.js';
import { openProjectBrowser } from '../project-browser.js';
import { pickPhotoFile, capturePhoto } from '../tool-photo.js';
import { describeTool } from '../tool-shape.js';
import { toolNumberClashes } from '../op-status.js';
import { getSetting } from '../settings.js';
import { placeImport } from '../../engine/placement.js';

export function makeFileActions(ctx, program, space = null) {
  const { doc } = ctx;

  /**
   * Whether replacing the project would lose anything — asked once, for Clear
   * and for opening a stored version alike. The two had their own lists, and
   * neither counted a drawing: a job that was an imported DXF and nothing else
   * was cleared, with no question and no undo.
   */
  function hasWork() {
    const { models, tools, setups, drawings } = doc.project;
    return models.length > 0 || tools.length > 0 || setups.length > 0
      || (drawings ?? []).length > 0;
  }

  /**
   * @param file an already-read { name, buffer } — how the harness and any
   *   future drop target get in. The toolbar passes nothing and gets the dialog.
   */
  async function openModel(file = null) {
    // eslint-disable-next-line no-param-reassign
    file ??= await openFile(ACCEPT.model);
    if (!file) return;
    ctx.ui.setStatus(`Importing ${file.name}…`);
    try {
      // A DXF is not a solid and never becomes one. It is curves, and it comes
      // in as a drawing to be placed on the stock and engraved — which is the
      // one thing a solid cannot give you, because a logo or a part number is
      // not a feature of the part.
      if (file.name.toLowerCase().endsWith('.dxf')) return await importDrawing(file);
      // A model with no triangles is not a model: it has no bounds, so the stock
      // sized round it is NaN, and every operation after that is built on
      // nothing — while the status line said "Imported". Refused, or, from a
      // multi-body file, left out.
      const parts = (await importModelFile(file)).filter((p) => p.mesh?.indices?.length > 0);
      if (parts.length === 0) throw new Error(`${file.name} has no triangles in it`);
      // Measured before the new part lands, and asked about after it has: the
      // counts have to be of the job being replaced, but a parse that throws
      // must not have cost anybody their setups on the way to failing.
      const stranded = doc.strandedJob();
      const moved = getSetting('importAtOrigin')
        ? placeImport(parts.map((p) => p.mesh), [...doc.meshes.values()])
        : null;
      const models = parts.map(({ name, mesh }) => ({ model: createModel(name, file.name), mesh }));
      // one gesture, one undo: the part, and the setup it starts with
      let setup = null;
      doc.group(`import ${file.name}`, () => {
        nameAfter(file);
        for (const { model, mesh } of models) doc.addModel(model, mesh);
        setup = startSetup();
      });
      const cleared = clearStrandedJob(stranded, models.map(({ model }) => model.id));
      ctx.viewport.frameAll();
      ctx.ui.setStatus(`Imported ${file.name}${moved ? ` - placed at ${moved}` : ''}${cleared
        || (setup ? ` — ${setup.name} has a billet round it and a zero: check both in the panel` : '')}`);
    } catch (err) {
      console.error(err);
      ctx.ui.setStatus(`Import failed: ${err.message}`, true);
    }
    return undefined;
  }

  /**
   * One of the parts that come with the app, for a look round without a file.
   *
   * The same import as any other file, so what is learned on it is true of the
   * next one. A shaft goes to the lathe, which is where somebody would take it.
   */
  async function openSample({ file, machine = 'mill' }) {
    try {
      const url = new URL(`../../../samples/${file}`, import.meta.url);
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      const buffer = await response.arrayBuffer();
      if (doc.machine !== machine) ctx.actions.setMachine(machine);
      return await openModel({ name: file, buffer });
    } catch (err) {
      return ctx.ui.setStatus(`The sample could not be fetched: ${err.message}`, true);
    }
  }

  /** A project nobody has named is called after the first part put in it. */
  function nameAfter(file) {
    if (doc.project.name !== UNTITLED || doc.project.models.length > 0) return;
    doc.updateItem(doc.project, { name: file.name.replace(/\.[^.]+$/, '') }, 'name the project');
  }

  /**
   * The setup an imported part starts with, when this machine has none.
   *
   * The two things a program depends on before it has an operation in it are what
   * the part is cut out of and where zero is, and neither could be seen until a
   * setup had been made by hand — so the first operation was added over a billet
   * nobody had looked at. Made here they are on screen from the first moment, and
   * the panel that changes them is the one that is open.
   *
   * @param modelIds the parts it machines, when that is not all of them
   */
  function startSetup(modelIds = []) {
    if (doc.setups().length > 0) return null;
    const setup = space.newSetup({ modelIds });
    doc.select('setup', setup.id);
    return setup;
  }

  /**
   * Offer to start the job again, now that the part it was written for has been
   * replaced.
   *
   * Loading a model into a project that already has one is nearly always the
   * next part rather than the second half of an assembly, and the setups do not
   * come with it: the stock is measured off geometry that has gone, the datum
   * is a corner of that stock, and every operation's heights and picked faces
   * were chosen on a part that is no longer in front of you. None of that
   * announces itself — it generates, it posts, and it is wrong. So it is asked
   * about at the one moment the answer is obvious, rather than found later.
   *
   * Asked, not done: an assembly is a real thing, and Cancel leaves the project
   * exactly as it was.
   *
   * @param imported the ids of the parts that just arrived
   * @returns the tail of the import's status line — '' when nothing was cleared
   */
  function clearStrandedJob(stranded, imported) {
    if (!stranded) return '';
    const ok = confirm(
      `This project already holds ${jobSize(stranded)}, built on the model that was in it.\n\n`
      + 'Clear them and start the job again for the part just imported?\n\n'
      + 'Their stock, datum and picked faces still belong to the old geometry. '
      + 'Cancel keeps them; clearing is undoable.');
    if (!ok) return '';

    if (ctx.simulation) program.closeSimulation();
    let cleared = null;
    let setup = null;
    // The old models are still here, and a setup that names no part machines
    // *every* model in the project — so the new one names the part it is for, or
    // its stock would be sized across the one that has just been replaced as well.
    // See actions/setup-space.js setupModelIds. Taking the old geometry out is not
    // done: that is a bigger answer than was asked for.
    doc.group('start the job again', () => {
      cleared = doc.clearSetups();
      // whatever the tree had selected may have been one of the rows that went
      if (['setup', 'op', 'fixture'].includes(doc.selection?.kind)) doc.select(null, null);
      setup = startSetup(imported);
    });
    program.refreshGcodePreview(false);
    return ` — cleared ${jobSize(cleared)}, Ctrl+Z brings them back.`
      + ` ${setup ? `${setup.name} is for the new part alone. ` : ''}`
      + `The ${plural(stranded.models, 'model')} the old job was built on `
      + `${stranded.models === 1 ? 'is' : 'are'} still in the project`;
  }

  /**
   * How much job that is, said once — the question and the report of what it
   * did have to describe the same thing, and a setup with nothing in it yet is
   * not "and 0 operation(s)".
   */
  function jobSize({ setups, operations }) {
    return `${plural(setups, 'setup')}${operations ? ` and ${plural(operations, 'operation')}` : ''}`;
  }

  /**
   * Bring a DXF in as a drawing on the stock.
   *
   * Reported with its size and how much line is in it, because "imported 412
   * paths" tells you nothing about whether the drawing is the size you thought
   * — and a drawing exported in inches from a package that did not write
   * $INSUNITS is 25 times too big, which is a thing you want to hear about now
   * rather than at the machine.
   */
  async function importDrawing(file = null) {
    try {
    file ??= await openFile({ description: 'DXF drawing', mime: { 'application/dxf': ['.dxf'] }, extensions: ['.dxf'] });
    if (!file) return;
    const text = new TextDecoder().decode(file.buffer);
    const { paths, bounds, skipped } = parseDXF(text);
    if (paths.length === 0) {
      return ctx.ui.setStatus(
        `${file.name} has no 2D geometry this can read`
        + (Object.keys(skipped).length ? ` (skipped ${describeSkipped(skipped)})` : ''), true);
    }
    const name = file.name.replace(/\.[^.]+$/, '');
    const drawing = createDrawing(name, file.name, paths, bounds);
    doc.addDrawing(drawing);
    doc.select('drawing', drawing.id);

    const size = bounds
      ? `${(bounds.max[0] - bounds.min[0]).toFixed(1)} × ${(bounds.max[1] - bounds.min[1]).toFixed(1)}mm`
      : 'no extent';
    const length = (totalLength(paths) / 1000).toFixed(2);
    const note = Object.keys(skipped).length ? ` — skipped ${describeSkipped(skipped)}` : '';
    ctx.ui.setStatus(
      `${name}: ${plural(paths.length, 'path')}, ${size}, ${length}m of line${note}`,
      Object.keys(skipped).length > 0);
    return undefined;
    } catch (err) {
      ctx.ui.setStatus(`Drawing import failed: ${err.message}`, true);
      return undefined;
    }
  }

  function describeSkipped(skipped) {
    return Object.entries(skipped).map(([type, n]) => `${n}× ${type}`).join(', ');
  }

  async function importModelFile(file) {
    const ext = file.name.toLowerCase().split('.').pop();
    const baseName = file.name.replace(/\.[^.]+$/, '');

    if (ext === 'stl') {
      return [{ name: baseName, mesh: meshFromSoup(parseSTL(file.buffer)) }];
    }
    if (ext === 'obj') {
      const text = new TextDecoder().decode(file.buffer);
      return [{ name: baseName, mesh: meshFromSoup(parseOBJ(text)) }];
    }
    const kind = kindFromName(file.name);
    if (kind) {
      const meshes = await importCad(file.buffer, kind);
      return meshes.map((m, i) => ({
        name: meshes.length > 1 ? `${baseName} (${m.name || i + 1})` : baseName,
        mesh: m.normals
          ? { positions: m.positions, indices: m.indices, normals: m.normals, faceRanges: m.faceRanges }
          : computeNormals(dropDegenerate({ positions: m.positions, indices: m.indices })),
      }));
    }
    throw new Error(`unsupported format: .${ext}`);
  }

  /**
   * Bring a vice, a chuck or a fixture plate in from a file, as something the
   * tool must keep out of and every toolpath in the setup is checked against.
   *
   * It is not a model of the part and does not go where those go: nothing is
   * machined from it, no stock is sized round it, and it belongs to the setup
   * it was added to. A file of several bodies — a vice is a body, two jaws and
   * a screw — is one fixture.
   *
   * It lands under the stock with its top at the stock's bottom: somewhere it
   * can be seen, touching nothing, in the one place that is right for a plate
   * and a known distance from right for a vice. Where the jaws really are is
   * typed or dragged from there — the app cannot know how far into them the
   * part was pushed.
   *
   * @param file an already-read { name, buffer }; nothing, and the dialog asks
   */
  async function addFixtureModel(setup, file = null) {
    if (!setup) return undefined;
    try {
      // eslint-disable-next-line no-param-reassign
      file ??= await openFile(ACCEPT.fixture);
      if (!file) return undefined;
      if (file.name.toLowerCase().endsWith('.dxf')) {
        throw new Error('a drawing has no height — a fixture needs a solid (STL, OBJ, STEP or IGES)');
      }
      const parts = (await importModelFile(file)).filter((p) => p.mesh?.indices?.length > 0);
      if (parts.length === 0) throw new Error(`${file.name} has no triangles in it`);
      const merged = mergeMeshes(parts.map((p) => p.mesh));
      // only the shape is kept: it is never picked from, so the faces a STEP
      // file knows about and the normals are weight in every save
      const mesh = { positions: merged.positions, indices: merged.indices };

      const fixture = createFixture('model');
      fixture.sourceName = file.name;
      const base = file.name.replace(/\.[^.]+$/, '') || 'Fixture';
      const taken = new Set((setup.fixtures ?? []).map((f) => f.name));
      fixture.name = base;
      for (let n = 2; taken.has(fixture.name); n++) fixture.name = `${base} ${n}`;

      const stock = space?.resolveSetupSpace(setup)?.stock ?? null;
      const size = placeFixtureMesh(mesh, fixture).bounds;
      const height = size.max[2] - size.min[2];
      if (stock) {
        fixture.center = [
          round3(stock.cylinder?.center?.[0] ?? (stock.min[0] + stock.max[0]) / 2),
          round3(stock.cylinder?.center?.[1] ?? (stock.min[1] + stock.max[1]) / 2),
        ];
        fixture.baseZ = round3(stock.min[2] - height);
      }
      doc.addFixture(setup, fixture, mesh);
      doc.select('fixture', fixture.id);
      const span = `${(size.max[0] - size.min[0]).toFixed(0)} × ${(size.max[1] - size.min[1]).toFixed(0)}`
        + ` × ${height.toFixed(0)}mm`;
      ctx.ui.setStatus(`Added ${fixture.name} (${span}) under the stock — set where it really `
        + 'stands; every toolpath in this setup is checked against it');
    } catch (err) {
      console.error(err);
      ctx.ui.setStatus(`Fixture import failed: ${err.message}`, true);
    }
    return undefined;
  }

  function round3(v) { return Math.round(v * 1000) / 1000; }

  async function saveProject() {
    const saved = await saveFile(`${doc.project.name}.cncam`, doc.toJSON(), ACCEPT.project);
    if (!saved) return ctx.ui.setStatus('Save cancelled — nothing was written');
    // no save dialog was shown, so the file is wherever downloads go: say so
    return ctx.ui.setStatus(saved === 'downloads'
      ? 'Project saved to your downloads folder' : 'Project saved');
  }

  /**
   * Throw away the project and start clean. Destructive and easy to hit by
   * accident next to the other toolbar buttons, so it asks first — unless
   * there is nothing to lose.
   */

  /**
   * @param file an already-read { name, buffer } — a file dropped on the
   *   window. The toolbar passes nothing and gets the dialog.
   */
  async function openProject(file = null) {
    // eslint-disable-next-line no-param-reassign
    file ??= await openFile(ACCEPT.project);
    if (!file) return;
    try {
      const { models, restored, repairs } = doc.loadJSON(new TextDecoder().decode(file.buffer));
      // A file opened from disk is not (yet) one of the projects this browser
      // keeps, so the next save into the store starts its own history rather
      // than adding a version to whatever was open before.
      ctx.storeProjectId = null;
      ctx.viewport.frameAll();
      const missing = models - restored;
      ctx.ui.setStatus((missing
        ? `Project loaded — ${missing} of ${plural(models, 'model')} saved without geometry, re-import them`
        : 'Project loaded') + describeRepairs(repairs), missing > 0 || repairs.length > 0);
    } catch (err) {
      ctx.ui.setStatus(`Open failed: ${err.message}`, true);
    }
  }

  /**
   * The drawer of projects kept in this browser (see doc/project-store.js).
   *
   * Separate from Save and Open, which write a file to disk and are how a job
   * leaves this machine. This is the other half — the twelve saves a day you
   * make for yourself — and it keeps every one of them as a version rather than
   * overwriting the last.
   */
  function browseProjects() {
    openProjectBrowser({
      currentName: doc.project.name,
      currentId: ctx.storeProjectId ?? null,
      currentJSON: () => doc.toJSON(),
      hasWork: hasWork(),
      files: {
        open: () => openFile(ACCEPT.project),
        save: (name, text) => saveFile(name, text, ACCEPT.project),
      },
      onSaved: (id, name) => {
        ctx.storeProjectId = id;
        // The name in the dialog is the name of the project, not a filename for
        // this one save: type a new one there and the project is called that
        // from now on, in the title, in an export and in the next save.
        if (name !== doc.project.name) doc.updateItem(doc.project, { name }, 'rename project');
      },
      onOpen: (json, meta) => {
        if (ctx.simulation) program.closeSimulation();
        try {
          const { models, restored, repairs } = doc.loadJSON(json);
          ctx.storeProjectId = meta.id;
          invalidateFaces();
          program.refreshGcodePreview(false);
          ctx.viewport.frameAll();
          const missing = models - restored;
          ctx.ui.setStatus(`${meta.name} v${meta.version} opened`
            + (missing ? ` — ${missing} of ${plural(models, 'model')} saved without geometry, re-import them` : '')
            + describeRepairs(repairs),
          missing > 0 || repairs.length > 0);
        } catch (err) {
          ctx.ui.setStatus(`Could not open it: ${err.message}`, true);
        }
      },
      onStatus: (message, isError = false) => ctx.ui.setStatus(message, isError),
    });
  }

  /**
   * Throw away the project and start clean. Destructive and easy to hit by
   * accident next to the other toolbar buttons, so it asks first — unless
   * there is nothing to lose.
   */
  function clearProject() {
    if (hasWork() && !confirm('Clear the project? Models, drawings, tools, setups and '
      + 'operations will be discarded.')) {
      return;
    }
    if (ctx.simulation) program.closeSimulation();
    doc.clear();
    // The next "Save a version" starts a new project rather than adding one to
    // whichever job was open before it was cleared away.
    ctx.storeProjectId = null;
    clearSaved();
    invalidateFaces();
    ctx.viewport.setToolpaths(null);
    ctx.viewport.setMarker(null);
    program.refreshGcodePreview(false);
    ctx.ui.setStatus('Project cleared');
  }

  /** Next free tool number, so library adds do not collide with existing tools. */
  function nextToolNumber() {
    const used = new Set(doc.project.tools.map((t) => t.number));
    let n = 1;
    while (used.has(n)) n++;
    return n;
  }

  function addToolsFromLibrary() {
    openToolPicker({
      machine: doc.machine,
      onAdd: (presets) => {
        // One gesture, one undo: five cutters ticked and added together took
        // five presses of Ctrl+Z to take back, one cutter at a time.
        const slowed = [];
        const machine = doc.machineRecord();
        doc.group(`add ${plural(presets.length, 'tool')}`, () => {
          for (const preset of presets) {
            const tool = toolFromPreset(preset, nextToolNumber());
            // a catalogue quotes what the cutter can do, and the program is run
            // by a spindle: past its top speed only the feed would be obeyed
            const fits = fitToMachine(tool, machine);
            if (fits) {
              slowed.push(`T${tool.number} from ${tool.spindleRpm} to ${fits.spindleRpm} rpm`);
              Object.assign(tool, fits);
            }
            doc.addTool(tool);
          }
        });
        ctx.ui.setStatus(`Added ${plural(presets.length, 'tool')} from the library`
          + (slowed.length ? ` — slowed to suit ${machine.name}: ${slowed.join(', ')}` : ''));
      },
      onNew: newTool,
      onImport: importTools,
      onExport: exportTools,
      // The catalogue buttons read and write their own files: what goes in one
      // is a catalogue, and only the dialog knows which drawer is open.
      files: {
        open: () => openFile(ACCEPT.toolLibrary),
        save: (name, text) => saveFile(name, text, ACCEPT.toolLibrary),
      },
      onStatus: (message, isError = false) => ctx.ui.setStatus(message, isError),
    });
  }

  /**
   * Build a cutter from scratch.
   *
   * The old affordance was "+ Blank tool", which added a Ø6 flat end mill and
   * left you to correct eighteen fields — including the ones that do not apply
   * to the cutter you wanted. The wizard asks for the shape first, because the
   * shape is what decides which of the other questions exist.
   */
  function newTool() {
    openToolWizard({
      machine: doc.machine,
      material: doc.activeSetup()?.material,
      limits: doc.machineRecord(),
      bar: barDiameter(doc.activeSetup()?.stock),
      number: nextToolNumber(),
      onCreate: (tool) => {
        doc.addTool(tool);
        doc.select('tool', tool.id);
        ctx.ui.setStatus(`Added T${tool.number} ${tool.name} — ${describeTool(tool)}`);
      },
      onSaveToLibrary: (tool, catalogId) => saveUserTool(tool, catalogId),
    });
  }

  /**
   * The same dialog, on a tool that already exists.
   *
   * The properties panel can edit every field, and that is the flat form of
   * eighteen boxes the wizard was built to replace — no drawing, no warnings,
   * and no sense of which of them this family even has. The difference between
   * creating and editing is one seeded draft, so there is no reason for the
   * good version to be reachable only once per tool.
   */
  function editTool(tool) {
    if (!tool) return;
    openToolWizard({
      machine: doc.machine,
      material: doc.activeSetup()?.material,
      limits: doc.machineRecord(),
      bar: barDiameter(doc.activeSetup()?.stock),
      number: tool.number,
      tool,
      onCreate: (next) => {
        // the identity stays with the tool: the operations point at its id, and
        // the program calls it by its number
        const { id, number, ...geometry } = next;
        doc.updateItem(tool, geometry, `edit ${tool.name}`);
        ctx.ui.setStatus(`T${tool.number} is now ${next.name} — ${describeTool(next)}`);
      },
    });
  }

  /**
   * The same cutter again, on the next free T number.
   *
   * The case this is for is one physical size held twice — a 6mm rougher and a
   * 6mm finisher, or the same insert in two holders — where everything but the
   * feeds and the number is identical. Building the second one from the wizard
   * means retyping eighteen fields to get back to where you already are.
   *
   * A copy, not a reference: the new tool gets its own id, so operations point
   * at one or the other and editing either leaves the other alone.
   */
  function duplicateTool(tool) {
    if (!tool) return;
    const copy = structuredClone({ ...tool, id: uid('tool') });
    copy.number = nextToolNumber();
    copy.name = uniqueToolName(`${tool.name} copy`);
    doc.addTool(copy);
    doc.select('tool', copy.id);
    ctx.ui.setStatus(`T${copy.number} ${copy.name} — a copy of T${tool.number}, `
      + 'change its feeds or its number');
  }

  function uniqueToolName(base) {
    const taken = new Set(doc.project.tools.map((t) => t.name));
    if (!taken.has(base)) return base;
    const stem = base.replace(/ \d+$/, '');
    for (let n = 2; ; n++) if (!taken.has(`${stem} ${n}`)) return `${stem} ${n}`;
  }

  /**
   * Put a photograph on a cutter, or take one off, without opening the builder.
   *
   * The builder is where a tool is *described*, and a photo is not a
   * description — it is a label you want to add to a tool you already have,
   * usually while standing at the machine holding the thing. Two clicks from
   * the row it is on beats eight through a modal.
   *
   * @param source 'file' | 'camera' | null, where null removes it
   */
  async function setToolPhoto(tool, source) {
    if (!tool) return;
    const onError = (message) => ctx.ui.setStatus(message, true);
    if (source === null) {
      doc.updateItem(tool, { image: null }, `photo off ${tool.name}`);
      ctx.ui.setStatus(`${tool.name} is drawn from its numbers again`);
      return;
    }
    const image = source === 'camera'
      ? await capturePhoto({ onError })
      : await pickPhotoFile({ onError });
    if (!image) return;                 // cancelled, or already reported
    doc.updateItem(tool, { image }, `photograph ${tool.name}`);
    ctx.ui.setStatus(`${tool.name} now shows its photo wherever it is listed`);
  }

  /** Keep a project's tool for other projects: it joins "My tools" in the picker. */
  function saveToolToLibrary(tool) {
    if (!tool) return;
    const saved = saveUserTool(tool);
    ctx.ui.setStatus(saved
      ? `${tool.name} saved to My tools — it is in the Tool Library dialog now`
      // The library is localStorage, which is a few megabytes for the whole
      // origin, and a photographed cutter carries about twenty kilobytes of
      // image with it. So "full" is a real answer here and not just "private
      // mode", and it is worth saying which lever the user has.
      : 'Could not save to the library — browser storage is full or unavailable. '
        + 'Removing photos from tools you no longer need frees the most.', !saved);
  }

  async function importTools() {
    const file = await openFile(ACCEPT.toolLibrary);
    if (!file) return;
    try {
      const tools = deserializeLibrary(new TextDecoder().decode(file.buffer));
      // a whole library is one import, and one undo — not one per cutter in it
      doc.group(`import ${plural(tools.length, 'tool')}`, () => {
        for (const tool of tools) doc.addTool(tool);
      });
      // A library carries the numbers the shop gave it, and those are worth
      // keeping — but the project already had some, and two cutters on one T
      // number is a wrong-tool crash the file cannot express. Renumbering
      // behind the user's back would be a third answer nobody asked for, so
      // the clash is named at the moment it is made. See op-status.js.
      const clashes = [...toolNumberClashes(doc.project).keys()];
      ctx.ui.setStatus(clashes.length
        ? `Imported ${plural(tools.length, 'tool')} from ${file.name} — but T${clashes.join(', T')} `
          + 'now name more than one cutter each. Renumber them before generating.'
        : `Imported ${plural(tools.length, 'tool')} from ${file.name}`, clashes.length > 0);
    } catch (err) {
      ctx.ui.setStatus(`Tool import failed: ${err.message}`, true);
    }
  }

  async function exportTools() {
    if (doc.project.tools.length === 0) {
      return ctx.ui.setStatus('No tools to export', true);
    }
    const saved = await saveFile(`${doc.project.name}-tools.json`,
      // named after the project, so importing it back as a catalogue gives a
      // drawer that says where those cutters came from
      serializeLibrary(doc.project.tools, doc.project.name), ACCEPT.toolLibrary);
    if (!saved) return ctx.ui.setStatus('Export cancelled — nothing was written');
    ctx.ui.setStatus(`Exported ${plural(doc.project.tools.length, 'tool')}`
      + `${saved === 'downloads' ? ' to your downloads folder' : ''}`);
  }

  /**
   * For the tree's per-setup "+ Add operation" affordance.
   *
   * The new operation arrives pointed at the material: heights taken from the
   * stock and the model, and stepping taken from what the strategy is for and
   * how big the cutter is. A default that has to be corrected before the first
   * generate is not a default, it is homework.
   */

  return {
    openModel,
    openSample,
    addFixtureModel,
    importDrawing,
    saveProject,
    openProject,
    browseProjects,
    clearProject,
    addToolsFromLibrary,
    newTool,
    editTool,
    duplicateTool,
    setToolPhoto,
    saveToolToLibrary,
    importTools,
    exportTools,
    nextToolNumber,
  };
}

// Turning the document into a program: generate, simulate, post, export.
//
// Everything here is "what would the machine do", as opposed to editing (what
// the job is) and files (where it lives). Generation runs in the worker pool,
// so all of it is async and all of it reports through the status bar — a
// clearing pass takes seconds during which nothing else on screen moves.

import { mergeMeshes } from '../../geom/mesh.js';
import { plural, verb, allOf } from '../../engine/text.js';
import {
  rapidCutFinding, bodyCutFinding, tapCutFinding, threadCutFinding, fixtureCutFinding,
  engagementFinding,
} from '../../engine/backplot.js';

/**
 * How big a program may be and still be re-read for the preview panel, and for
 * a file that is being exported.
 *
 * The read-back costs about a seventh of a second a megabyte, in a worker. It
 * used to stop at two megabytes — forty thousand blocks, which is a mid-sized
 * 3D finishing job — and a check that is silently missing from exactly the
 * programs with the most moves in them is the wrong way round. The preview
 * still has a ceiling, because somebody is waiting on it; an export has a far
 * higher one, because somebody is about to take the file to a machine.
 */
const MAX_CHECKED_PROGRAM = 32_000_000;
const MAX_CHECKED_EXPORT = 256_000_000;

/** An operation that took longer than this, in ms, is not recomputed behind an edit. */
const LIVE_LIMIT = 10_000;
/** How long a job has been running, in ms, before stopping it is worth its worker. */
const WORTH_STOPPING = 1_000;
/** Why a job was given up, for the ones the user did not stop. */
const OUTDATED = 'its settings changed again';

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
import { transformMesh } from '../../engine/setup.js';
import { copyPlacements } from '../../engine/instances.js';
import { turningProfile, barFromStock } from '../../engine/lathe.js';
import { estimateSeconds, generateToolpath, READS_EARLIER } from '../../engine/toolpath.js';
import { programsBefore } from '../../engine/rest.js';
import { orientationFor, indexingWarnings } from '../../engine/indexing.js';
import { wrapFor, wrapWarnings, linearExtent } from '../../engine/wrap.js';
import { fiveFor } from '../../engine/five/post-data.js';
import { fiveChecks } from '../../engine/five/checks.js';
import { trunnionOf, pivotOf } from '../../engine/five/kinematics.js';
import {
  postsFor, defaultPostFor, PackedLineMap,
} from '../../post/index.js';
import { renderGcodePanel } from '../gcode-panel.js';
import {
  opStatus, formatTime, opFingerprint, toolNumberClashes, toolChangesIn, opBlockedReason,
  stalePicks, opCollisionRisk, toolClashesInUse,
} from '../op-status.js';
import { resolveRegions, facedByEarlier } from '../regions-ui.js';
import {
  SimulationPlayback, positionAtStep, positionAtTime, turnPositionAt, opSpindleRpm,
} from '../../engine/simulate.js';
import { describeMachine, machineWarnings } from '../../doc/machines.js';
import { fixtureTop, resolveFixtures, withoutGeometry } from '../../engine/fixtures.js';
import { modelPrisms, fixtureCrashes } from '../../engine/five/fixture-hits.js';
import { MOVE_STRIDE, OP } from '../../engine/cl.js';
import { effectiveCutting, fastestFeedOf } from '../../engine/cutting.js';
import { placedPaths } from '../../engine/drawing.js';
import { openMachineManager } from '../machine-manager.js';
import { optimiseFeeds as optimiseToolpathFeeds } from '../../engine/feed-opt.js';
import { cutWidths } from '../../engine/cut-check.js';
import { getSetting, SIM_CELLS } from '../settings.js';
import { saveFile, saveFiles, safeFileName, ACCEPT } from '../../io/files.js';

/** What a cutter that is too short for its cut says, in the setup panel and before an export. */
function collisionText(op, risk) {
  return `${op.name}: the ${risk.kind} will hit the part — the cut is ${risk.depth.toFixed(1)}mm deep and `
    + `the tool reaches ${risk.maxDepth.toFixed(1)}mm. Limit the depth or fit a longer cutter`;
}

/**
 * What reading the file back found, as findings — the mismatch first.
 *
 * `postCheck` is checkPost's answer, or null when nothing was checked. Said in
 * one place because two screens say it: the setup panel after Generate, and the
 * question an export asks before it writes the file.
 */
function readbackFindings(post) {
  const out = [];
  if (post && post.over > 0) {
    out.push({
      text: `the posted file does not match the path it came from — `
        + `${post.ops[post.op]?.name ?? 'an operation'} is out by `
        + `${post.worst.toFixed(3)}mm when the file is read back. That is a bug `
        + `in the post, not in the toolpath; do not run this`,
    });
  }
  if (post && post.axisOver > 0) {
    out.push({
      text: `the posted file leans the tool differently from the toolpath — `
        + `${post.ops[post.axisOp]?.name ?? 'an operation'} is out by `
        + `${post.axisWorst.toFixed(1)}° when the file is read back. That is a bug in `
        + 'the post or in the rotary axis directions set for this machine; do not run this',
    });
  }
  return out;
}

export function makeProgramActions(ctx, space) {
  const { doc } = ctx;
  const { resolveSetupSpace } = space;

  // what the last run had to say that was wrong, so a quiet one says it once
  let lastWrong = null;

  /**
   * The enabled operations ahead of `op` in its setup, each with its cutter and
   * its settings — what a strategy needs to know about the work that will
   * already have been done when it runs. The same walk rest machining and the
   * fingerprint make (see op-status.js earlierFingerprints), so the three cannot
   * disagree about which passes count.
   *
   * @param held (op, tool) => where it was told to go, or to keep out of, as regions-ui.js
   *   resolveRegions has it
   */
  function operationsBefore(setup, op, held) {
    const out = [];
    for (const previous of setup.operations) {
      if (previous.id === op.id) break;
      if (!previous.enabled || previous.type === 'command') continue;
      const tool = doc.project.tools.find((t) => t.id === previous.toolId);
      if (!tool) continue;
      // A rough that was held to one region has not been round the rest of the part, and
      // one that had a clamp to keep off has left the billet standing round that
      const { include = [], avoid = [] } = held(previous, tool) ?? {};
      out.push({
        type: previous.type, tool: structuredClone(tool), params: structuredClone(previous.params),
        regions: { include, avoid },
      });
    }
    return out;
  }

  /** The drawing an operation follows, already placed on the billet. */
  function drawingFor(op, stock) {
    const id = op.params?.drawingId;
    if (!id) return null;
    const drawing = (doc.project.drawings ?? []).find((d) => d.id === id);
    return drawing ? placedPaths(drawing, stock) : null;
  }

  // The run in progress, `{ quiet, done }`, or null. One at a time: two at once
  // computed the same operation twice, and whichever finished last was believed.
  let current = null;
  // opId -> what is being computed for it, so that it can be given up
  const inFlight = new Map();
  // opId -> the fingerprint a quiet run is not to try again: it failed, or it was
  // stopped, and doing it over after every edit elsewhere would only repeat that
  const leftAlone = new Map();
  // how often somebody has pressed Stop, so that what was waiting its turn stops as well
  let stops = 0;

  /** Whether toolpaths are being computed right now. */
  function generating() { return current !== null; }

  /**
   * Compute the toolpaths that are missing or out of date.
   *
   * @param force recompute every operation, not only the ones that changed —
   *   the Generate button does this on Shift+click
   * @param quiet nobody asked: the paths are following an edit
   *   (app/live-update.js). Nothing is opened, closed or greyed out for it, it
   *   speaks only when something is wrong, and it leaves the operations that take
   *   long (LIVE_LIMIT) for a Generate that somebody waits for.
   */
  function generate({ force = false, quiet = false } = {}) {
    const before = current;
    const run = (async () => {
      if (before) {
        if (!quiet) ctx.ui.setBusy(true);
        // Most of what a quiet run is computing is what this one would: waited
        // for, and then found up to date. What has been overtaken is given up.
        let waiting = true;
        while (waiting) {
          if (before.quiet) giveUpOutdated();
          // eslint-disable-next-line no-await-in-loop
          waiting = await Promise.race([before.done.then(() => false), pause(200).then(() => true)]);
        }
      }
      return generateNow({ force, quiet });
    })();
    const mine = { quiet, done: run.then(() => {}, () => {}) };
    current = mine;
    mine.done.then(() => { if (current === mine) current = null; });
    return run;
  }

  /**
   * Give up every path that is being computed for settings that have moved on.
   *
   * A worker in the middle of one has to be thrown away and another compiled
   * (workers/pool.js), which is dearer than letting a quick pass finish into an
   * answer nobody wants — so a job is only stopped once it has shown itself slow.
   */
  function giveUpOutdated() {
    for (const [id, job] of inFlight) {
      const setup = doc.findSetupOf(id);
      if (doc.project === job.project && setup && job.op.enabled
        && opFingerprint(doc, job.op, setup) === job.fingerprint) continue;
      if (job.started && performance.now() - job.started < WORTH_STOPPING) continue;
      job.controller.abort(OUTDATED);
    }
  }

  /** Whether a quiet run leaves this operation for the user to ask for. */
  function waitsForGenerate(op, setup, fingerprint, skipped) {
    return doc.took.get(op.id) > LIVE_LIMIT
      || leftAlone.get(op.id) === fingerprint
      // what it is made from is out of date and is staying so: computed now, it would be
      // stamped as made from settings that were never cut
      || programsBefore(op, setup.operations).some((o) => skipped.has(o.id));
  }

  async function generateNow({ force, quiet }) {
    if (quiet && (ctx.simulation || ctx.lastProgram?.imported)) return;
    // A simulation is a picture of a program that no longer exists once this
    // finishes. Leaving it up meant the viewport went on showing cut material
    // from the old toolpaths while the new ones were drawn over it, and the
    // scrub bar went on offering steps that no longer meant anything — so the
    // first thing anyone did after generating was close it by hand.
    if (ctx.simulation) closeSimulation({ quiet: true });

    const projectAtStart = doc.project;
    const pathsAtStart = doc.toolpaths.epoch;
    const skipped = new Set();
    const jobs = [];
    let disabled = 0;
    let unusable = 0;
    let orphaned = 0;
    // Operations whose toolpath is already the answer. See below.
    let reused = 0;
    const stopsAtStart = stops;
    // opId -> its job, for the ones after it that are made from what it cut
    const running = new Map();
    /**
     * Describe one operation to the worker pool, once the ones it is made from are cut.
     *
     * Rest machining reads what the operations above this one actually cut, and
     * everything that is milled after a facing pass starts from where that left the
     * billet (engine/rest.js programsBefore) — so it waits for those and for no others.
     * The whole run used to wait instead, and with it every operation further down that
     * could have been computed in the meantime, on a pool that exists to run them at once.
     *
     * @returns the toolpath, or null where nobody wants it any more
     */
    const compute = async (job, {
      setup, meshOf, intoSetup, stock, lean,
    }) => {
      const { op } = job;
      const first = programsBefore(op, setup.operations).map((o) => running.get(o.id)).filter(Boolean);
      if (first.length) {
        await Promise.all(first);
        if (stops !== stopsAtStart) throw Object.assign(new Error('stopped by you'), { cancelled: true });
        // Another project was opened while they ran, or this operation or something it is
        // made from was changed: the next run has it.
        if (doc.project !== projectAtStart || job.controller.signal.aborted || !op.enabled
          || doc.findItem('op', op.id) !== op || opFingerprint(doc, op, setup) !== job.fingerprint) return null;
      }
      const tool = doc.project.tools.find((t) => t.id === op.toolId);
      const mesh = meshOf();
      return ctx.pool.run('toolpath', {
        // No name: what an operation is called is the *program's* business,
        // and the post writes it. A strategy that also wrote it into its own
        // CL made every block in the file name itself twice.
        //
        // The settings are copied as they are now, because a job the pool
        // has to queue is posted to a worker later — and a live object read
        // then carries whatever was typed in the meantime, which is not what
        // the job's fingerprint describes.
        type: op.type, params: structuredClone(op.params), tool: structuredClone(tool),
        stock, mesh,
        // the tool goes through because a picked wall only becomes a region
        // once it has the width the cutter machines it at — see regions-ui.js
        // the mesh goes through as well as the tool: rest machining has to
        // know which depths this operation will cut at before it can say
        // what is already gone at each of them — see regions-ui.js
        regions: resolveRegions(doc, op, intoSetup, setup, tool, mesh, stock),
        faced: facedByEarlier(doc, op, setup),
        // An imported DXF the pass follows instead of the part's own
        // outline. Placed here rather than in the worker because where a
        // drawing sits depends on the stock, which is a document question.
        drawing: drawingFor(op, stock),
        // Milling reads the clamps as regions above; turning cannot, because
        // a chuck does not take away a patch of the table, it takes away
        // everything past a Z. The strategies need the fixtures themselves
        // to work that out. See engine/fixtures.js chuckLimit.
        fixtures: structuredClone(lean),
        // The rotary axes, for the one strategy that has to know where the turntable is
        // going to be as it cuts: see engine/strategies/finish5.js
        five: five5For(doc.machineRecord()),
        // What the operations ahead of this one are, for the strategies whose
        // path depends on them: a turning pass that opens a hole starts from
        // the hole the drill made rather than the one the drawing ends up
        // with (engine/strategies/turning.js drilledHole), and a finishing
        // pass enters clear of the steps the roughing leaves
        // (engine/heights.js clearOfRoughing). See toolpath.js READS_EARLIER.
        earlier: (setup.mode ?? 'mill') === 'turn' || READS_EARLIER.has(op.type)
          ? operationsBefore(setup, op, (previous, cutter) => (
            resolveRegions(doc, previous, intoSetup, setup, cutter, mesh, stock))) : undefined,
      }, {
        signal: job.controller.signal,
        onStart: () => { job.started = performance.now(); },
        onTook: (ms) => doc.took.set(op.id, ms),
      });
    };
    // Each path is drawn as it arrives rather than all of them at the end. A
    // job is a few quick passes and one slow one, and holding the quick ones
    // back until the slow one finished made the whole of it feel as long as
    // its longest part. One redraw a frame, however many land in it.
    let drawQueued = false;
    let finished = false;
    const drawArrived = () => {
      if (drawQueued || finished) return;
      drawQueued = true;
      requestAnimationFrame(() => {
        drawQueued = false;
        if (finished) return;
        ctx.viewport.setToolpaths(doc.visibleToolpaths());
        ctx.renderTree?.();
      });
    };
    // Operations whose strategy threw. One of them used to reject the whole
    // Promise.all: the status said "Generation failed: <a message>" without
    // naming the operation, and the ones that had finished were never drawn or
    // posted. Each failure is now the failing operation's own.
    const failed = [];
    for (const setup of doc.setups()) {
      const { meshes, stock, matrix, offset, pivot } = resolveSetupSpace(setup);
      let mesh;
      const meshOf = () => {
        mesh ??= meshes.length ? mergeMeshes(meshes) : null;
        return mesh;
      };
      // picked faces are stored in model space; move them into setup space so
      // they line up with the toolpaths — and onto every copy of the part, which
      // is machined as one with the original (engine/instances.js)
      const copies = (setup.mode ?? 'mill') === 'turn' ? [] : (setup.instances ?? []);
      const intoSetup = (m) => {
        const original = transformMesh(m, matrix, offset);
        if (!copies.length) return original;
        const moved = [pivot[0] + offset[0], pivot[1] + offset[1]];
        return [original, ...copyPlacements(copies, moved).map((c) => transformMesh(original, c.matrix, c.offset))];
      };
      // The clamps as the strategies read them: where they stand and how high.
      // An imported vice's geometry stays here — every operation is asked
      // against it the moment its path comes back (see fixtureCrashes below),
      // and a lathe's chuck is a Z limit the strategy already stops at.
      const held = resolveFixtures(setup.fixtures, doc.fixtureMeshes);
      const lean = withoutGeometry(held);
      const vices = (setup.mode ?? 'mill') === 'turn' ? [] : modelPrisms(held);
      for (const op of setup.operations) {
        const tool = doc.project.tools.find((t) => t.id === op.toolId);
        if (!op.enabled) { disabled++; continue; }
        // A command has no geometry to work from, so it does not go to the
        // worker pool: there is nothing to compute and nothing to transfer. It
        // still becomes a toolpath, because being one is what puts it in the
        // program, the tree and the running order. See strategies/command.js.
        if (op.type === 'command') {
          const fingerprint = opFingerprint(doc, op, setup);
          if (!force && doc.toolpaths.has(op.id) && doc.fingerprints.get(op.id) === fingerprint) {
            reused++;
            continue;
          }
          doc.toolpaths.set(op.id, generateToolpath({ type: 'command', params: op.params }));
          doc.fingerprints.set(op.id, fingerprint);
          jobs.push(Promise.resolve());
          continue;
        }
        if (!tool || !stock) {
          // an op that can no longer be generated must not keep showing the
          // path it produced back when it could
          doc.toolpaths.delete(op.id);
          doc.fingerprints.delete(op.id);
          unusable++;
          continue;
        }
        // An operation that follows a drawing and can no longer find it must
        // not quietly follow the part instead. `drawingFor` answers null both
        // for "no drawing asked for" and for "the drawing asked for is gone",
        // and every strategy reads null as "use the model" — so deleting a DXF
        // turned an engraving of fifteen drawn paths into an engraving of the
        // part's own silhouette, and a slot along a centreline into a slot down
        // a channel in the model, with nothing said either time. The delete
        // dialog promises those operations "will stop cutting"; this is what
        // makes that true.
        if (op.params?.drawingId
          && !(doc.project.drawings ?? []).some((d) => d.id === op.params.drawingId)) {
          doc.toolpaths.delete(op.id);
          doc.fingerprints.delete(op.id);
          orphaned++;
          continue;
        }
        // Picks on a model that has gone would be skipped — and an include list
        // with nothing in it is no restriction, so the pass would machine the
        // whole part. Refused, the way a drawing that has gone is refused.
        if (stalePicks(doc, op)) {
          doc.toolpaths.delete(op.id);
          doc.fingerprints.delete(op.id);
          failed.push({ op, message: opBlockedReason(doc, op) });
          doc.failures.set(op.id, opBlockedReason(doc, op));
          continue;
        }
        // Nothing this operation is made from has changed since it was last
        // generated, so the toolpath it has is the one it would get again.
        //
        // The fingerprint is the same one the tree's "out of date" badge and
        // Simulate's regenerate-first check already trust, and it is built to
        // err the safe way — anything it cannot rule out counts as a change.
        // Recomputing all of them anyway made every Generate cost the whole
        // job: change one stepover in a ten-operation program and wait for the
        // waterline and the adaptive pass that nobody touched.
        const wanted = opFingerprint(doc, op, setup);
        if (!force && doc.toolpaths.has(op.id) && doc.fingerprints.get(op.id) === wanted) {
          reused++;
          continue;
        }
        if (quiet && waitsForGenerate(op, setup, wanted, skipped)) {
          skipped.add(op.id);
          continue;
        }
        // What the path is *of* is said as the job is sent, and not when it comes back:
        // a stepdown changed from 12 to 6 while a clearing pass was still in the worker
        // stamped the 12mm path as up to date with the 6mm settings, so Simulate and
        // Export trusted it and the file cut the stepdown that had been replaced.
        const job = {
          op, fingerprint: wanted, project: doc.project, controller: new AbortController(), started: 0,
        };
        inFlight.set(op.id, job);
        doc.pending.add(op.id);
        const run = compute(job, { setup, meshOf, intoSetup, stock, lean })
          .then((cl) => {
            // The operation may have been deleted, or the whole project cleared
            // or replaced, while the worker ran. Its path then belongs to
            // nothing: it sat in the store for the rest of the session, and
            // bumped the epoch that tells the viewport and the post to redraw.
            if (!cl || doc.project !== projectAtStart || doc.findItem('op', op.id) !== op) return;
            // Into the vice? Asked of the finished path with the whole tool,
            // here, so the operation that has the crash is the one that says
            // so — and says it without a simulation having to be run first.
            const crash = vices.length ? fixtureCrashes(cl, tool, vices) : null;
            if (crash) {
              // eslint-disable-next-line no-param-reassign
              cl.fixtureCrash = crash;
              // eslint-disable-next-line no-param-reassign
              (cl.notes ??= []).push({ level: 'warn', text: crashText(crash) });
            }
            doc.toolpaths.set(op.id, cl);
            doc.fingerprints.set(op.id, wanted);
            doc.failures.delete(op.id);
            leftAlone.delete(op.id);
          }, (err) => {
            if (doc.project !== projectAtStart || doc.findItem('op', op.id) !== op) return;
            // given up because the settings had moved on: the next run has it
            if (err?.cancelled && job.controller.signal.aborted) return;
            leftAlone.set(op.id, wanted);
            // Stop is not a failure of the operation. What it had stays, and the
            // fingerprint it was made under stays too, so it still reads as out
            // of date and is regenerated before any export or simulation.
            if (err?.cancelled) {
              failed.push({ op, message: err.message });
              return;
            }
            console.error(err);
            doc.toolpaths.delete(op.id);
            doc.fingerprints.delete(op.id);
            failed.push({ op, message: err?.message ?? String(err) });
            doc.failures.set(op.id, err?.message ?? String(err));
          }).finally(() => {
            if (inFlight.get(op.id) === job) inFlight.delete(op.id);
            if (doc.project === projectAtStart) {
              doc.pending.delete(op.id);
              drawArrived();
            }
          });
        running.set(op.id, run);
        jobs.push(run);
      }
    }
    // nothing to compute, and nothing taken away either
    if (quiet && jobs.length === 0 && doc.toolpaths.epoch === pathsAtStart) return;
    if (!quiet && jobs.length === 0 && reused === 0) {
      if (failed.length) {
        return ctx.ui.setStatus(`Nothing to generate — ${failed
          .map(({ op, message }) => `${op.name}: ${message}`).join('; ')}`, true);
      }
      if (unusable) {
        return ctx.ui.setStatus('Nothing to generate — operations need a tool, a model and a setup', true);
      }
      if (orphaned) {
        return ctx.ui.setStatus(`Nothing to generate — ${plural(orphaned, 'operation')} `
          + `${verb(orphaned, 'follows a drawing', 'follow drawings')} `
          + 'that is no longer in the project', true);
      }
      if (disabled) {
        return ctx.ui.setStatus(
          `Nothing to generate — ${allOf(disabled, 'operation')} `
          + `${verb(disabled, 'is', 'are')} disabled`, true);
      }
      // the commonest way to see this is to be looking at the other machine
      const elsewhere = doc.project.setups
        .filter((s) => (s.mode ?? 'mill') !== doc.machine)
        .reduce((n, s) => n + s.operations.length, 0);
      return ctx.ui.setStatus(elsewhere
        ? `No operations on the ${doc.machine === 'turn' ? 'lathe' : 'mill'} — `
          + `${elsewhere} are on the other machine`
        : 'No operations to generate', true);
    }
    if (jobs.length > 0) {
      if (!quiet) {
        ctx.ui.setStatus(`Generating ${plural(jobs.length, 'toolpath')}`
          + `${reused ? ` — ${reused} unchanged` : ''}…`);
      }
      ctx.ui.setBusy(true, { quiet });
      ctx.renderTree?.();
      ctx.syncProgramState?.();
    }
    try {
      await Promise.all(jobs);
      finished = true;
      if (doc.project !== projectAtStart) return;
      const cls = doc.enabledToolpaths();
      ctx.viewport.setToolpaths(doc.visibleToolpaths());
      const posted = refreshGcodePreview(!quiet);
      // the tree draws each operation's result badge, so it has to be told that
      // results exist — generation writes toolpaths straight onto the document
      // and would otherwise leave every row showing what it knew before
      doc.emitChange('toolpaths');
      // The paths are on screen; the file is being posted and read back in a
      // worker. What that says about the file is part of what is said below.
      await posted;
      // the machine's own rapid rate, not a guess: on a job with a lot of
      // retracts the rapids are most of the cycle time
      const rapidFeed = doc.rapidFeed();
      const machine = doc.machineRecord();
      // plus the tool changes, which on a machine without a changer are a
      // minute each and a real part of how long the job takes
      const seconds = cls.reduce((sum, cl) => sum + estimateSeconds(cl, rapidFeed), 0)
        + toolChangeCount() * (machine?.toolChangeSeconds ?? 0);
      const notes = [];
      if (disabled) notes.push(`${disabled} disabled`);
      if (unusable) notes.push(`${unusable} missing a tool`);
      if (orphaned) {
        notes.push(`${orphaned} following ${verb(orphaned, 'a drawing', 'drawings')} `
          + `${verb(orphaned, 'that is', 'that are')} no longer in the project`);
      }
      // An operation that generated nothing is the failure most worth saying
      // out loud: it looks identical to one that was never generated.
      //
      // Which is not the same question as whether it had anything to say. A
      // status is `warn` for any note the strategy raised — "3 of these holes
      // are wider than the cutter", "4 are too small to orbit in" — and reading
      // that as "cut nothing" reported a spot drill that spotted seven holes
      // and a thread mill that cut three threads as having done nothing at all.
      // The two are counted apart and said apart.
      //
      // And a command is not in this question at all. It is lines of G-code,
      // so cutting nothing is not a failure to explain — it is the whole
      // description of the operation, and reporting it as one made every
      // program with a hand tool change in it announce a problem that was not
      // there. See engine/strategies/command.js.
      const generated = [...doc.allOperations()]
        .filter(({ op }) => op.enabled && doc.toolpaths.has(op.id) && op.type !== 'command')
        .map(({ op }) => ({ op, status: opStatus(doc, op) }));
      const barren = generated.filter(({ status }) => status?.empty).map(({ op }) => op.name);
      const flagged = generated
        .filter(({ status }) => !status?.empty && status?.warnings?.length)
        .map(({ op }) => op.name);
      // Does the program fit the machine it is for? Travel and spindle range
      // are checked here rather than at the machine, which is where they were
      // being found: a soft-limit alarm halfway through a program is an hour of
      // setup wasted for something the app already knew.
      const limits = machineWarnings(doc.machineRecord(), travelExtent(cls),
        programSpeeds());
      // A clamp taller than the plane the job traverses at is a crash the
      // backplot draws as a straight orange line over the part. The operation
      // panel says so too, but this is the moment the whole program is in front
      // of you — and the clamp belongs to the setup, so one operation being
      // wrong about it means all of them are.
      limits.unshift(...clearanceWarnings());
      // An indexed setup on a machine without the rotary axes to reach it, or a
      // face past an axis's travel, alarms the moment it swings. The whole
      // program is in front of you here, so it is the moment to say so.
      limits.unshift(...indexingWarnings(doc.machineRecord(), doc.setups()));
      // A wrapped setup on a machine with no such rotary axis, or a pattern
      // wider than the bar is round — the second is invisible on the flat
      // program, where it is simply a long one.
      for (const setup of doc.setups()) {
        const wrap = wrapFor(setup, doc.machineRecord());
        if (!wrap) continue;
        const flat = cls.filter((cl) => setup.operations
          .some((o) => doc.toolpaths.get(o.id) === cl));
        limits.unshift(...wrapWarnings(wrap, programExtent(flat)));
      }
      // A simultaneous 5-axis operation asks things of the machine a toolpath
      // cannot show: axes past their limits, a half turn of the turntable
      // between neighbours, a tip carried round a centre further than the table
      // goes. Said per operation, with the machine's own travel checked on
      // where the linear axes really go.
      limits.unshift(...fiveWarnings());
      // a cut deeper than its tool reaches is a crash, and first among the things to say
      for (const { op } of [...doc.allOperations()]) {
        if (!op.enabled || !doc.toolpaths.has(op.id)) continue;
        // and so is a path that goes into the vice it was generated round
        const crash = doc.toolpaths.get(op.id).fixtureCrash;
        if (crash) limits.unshift({ level: 'error', text: `${op.name}: ${crashText(crash)}` });
        const risk = opCollisionRisk(doc, op);
        if (risk) {
          limits.unshift({
            level: 'error',
            text: collisionText(op, risk),
          });
        }
      }
      // Two cutters on one T number is a wrong-tool crash and it is invisible
      // in the file — the second change is dropped as a restatement of the
      // first. The operation panel says so too, but this is the moment the
      // whole program is in front of you. See op-status.js toolNumberClashes.
      for (const [number, sharing] of toolNumberClashes(doc.project)) {
        limits.unshift({
          level: 'error',
          text: `T${number} is ${sharing.length} different cutters `
            + `(${sharing.map((t) => t.name).join(', ')}) — renumber before running this`,
        });
      }
      // And the file against the path it was printed from. The post is the one
      // stage nothing else checks; `refreshGcodePreview` reads its own output
      // back and this is where the answer is worth saying out loud.
      limits.unshift(...readbackFindings(ctx.lastProgram?.postCheck));

      // machineWarnings writes lowercase clauses meant to hang off a dash, so a
      // full stop in front of one reads as a sentence that forgot its capital.
      // And saying only the first of them means a job that is over on two axes
      // is a generate-fix-generate-fix cycle to find that out — the count says
      // there is more to come.
      const more = limits.length > 1 ? ` (+${limits.length - 1} more)` : '';
      const suffix = (notes.length ? `, ${notes.join(' and ')}` : '')
        + (limits.length ? ` — ${limits[0].text}${more}` : '');
      const said = [];
      if (barren.length) said.push(`${barren.length} cut nothing: ${barren.join(', ')}`);
      if (flagged.length) {
        said.push(`${plural(flagged.length, 'operation')} ${verb(flagged.length, 'has', 'have')} `
          + `a note to read: ${flagged.join(', ')}`);
      }
      if (failed.length) {
        said.unshift(`${failed.length} failed: ${failed
          .map(({ op, message }) => `${op.name} (${message})`).join(', ')}`);
      }
      const tail = said.length ? `. ${said.join('; ')} — see Result in the panel` : '';
      // what was computed, and what was already current and left alone
      const head = jobs.length === 0
        ? (reused === 1 ? 'The toolpath is up to date' : `All ${reused} toolpaths are up to date`)
        : `Generated ${plural(jobs.length - failed.length, 'toolpath')}`
          + `${reused ? `, ${reused} unchanged` : ''}`;
      // Red is for what failed and for what would break something. A pass that cut
      // and has a remark to make about it did what was asked.
      const wrong = failed.length > 0 || limits.some((l) => l.level === 'error');
      const text = `${head} — est. ${formatTime(seconds)}${suffix}${tail}`;
      // Behind an edit, the badges in the tree and the time at the end of the line
      // say what changed; the line itself is left to what the edit had to say,
      // unless it made a crash — and then once, not after every edit from here on.
      const news = JSON.stringify([failed.map(({ message }) => message),
        limits.filter((l) => l.level === 'error').map((l) => l.text)]);
      if (!quiet || (wrong && news !== lastWrong)) {
        ctx.ui.setStatus(text, wrong ? true : limits.length > 0 || said.length > 0 ? 'warn' : false);
      }
      lastWrong = wrong ? news : null;
    } catch (err) {
      console.error(err);
      ctx.ui.setStatus(`Generation failed: ${err.message}`, true);
    } finally {
      finished = true;
      doc.pending.clear();
      ctx.ui.setBusy(false);
    }
  }

  /**
   * Setups whose clamps stand above the plane their operations traverse at.
   *
   * One line per setup rather than per operation: the clamp is the setup's, and
   * a twelve-operation setup would otherwise say the same thing twelve times.
   */
  /** A path that goes into an imported fixture, said in one sentence. */
  function crashText(crash) {
    const [x, y, z] = crash.at.map((v) => v.toFixed(1));
    return `the tool goes ${crash.depth.toFixed(1)}mm into ${crash.name} `
      + `(${plural(crash.count, 'move')}, deepest near X${x} Y${y} Z${z}). `
      + 'Move the fixture, shorten the cut or keep the tool out with a region';
  }

  function clearanceWarnings() {
    const out = [];
    for (const setup of doc.setups()) {
      if ((setup.mode ?? 'mill') === 'turn') continue;
      const clamp = fixtureTop(resolveFixtures(setup.fixtures, doc.fixtureMeshes));
      if (!clamp) continue;
      const low = setup.operations
        .filter((op) => op.enabled && doc.toolpaths.has(op.id)
          && op.params?.clearanceHeight < clamp.z);
      if (low.length === 0) continue;
      out.push({
        level: 'warn',
        text: `${clamp.name} stands to Z${Math.round(clamp.z * 1000) / 1000} and `
          + `${low.length === setup.operations.length ? 'every operation in '
            : `${plural(low.length, 'operation')} in `}${setup.name} rapids below that — `
          + 'raise Clearance Z or the tool goes through the clamp',
      });
    }
    return out;
  }

  /**
   * How many times the operator or the turret has to change tool — in the
   * program as posted, so only what was generated. See op-status.js.
   */
  function toolChangeCount() {
    const ops = [...doc.allOperations()]
      .map(({ op }) => op).filter((op) => doc.toolpaths.has(op.id));
    return toolChangesIn(doc, ops).changes;
  }

  /** The box every move of the program stays inside, in setup coordinates. */
  /** The rotary axes as the strategies see them: plain data, or null for a machine without a trunnion. */
  function five5For(machine) {
    return trunnionOf(machine) ? { rotary: structuredClone(machine.rotary) } : null;
  }

  /**
   * What each 5-axis operation of the job asks of this machine, as warnings in
   * the shape `machineWarnings` makes — or why one cannot be posted at all.
   */
  function fiveWarnings() {
    const out = [];
    const machine = doc.machineRecord();
    for (const setup of doc.setups()) {
      for (const op of setup.operations) {
        const cl = doc.toolpaths.get(op.id);
        if (!op.enabled || !cl?.fiveAxis) continue;
        const five = fiveFor(setup, machine, cl);
        if (five?.refused) {
          out.push({ level: 'error', text: `${op.name} cannot be posted: ${five.refused}` });
          continue;
        }
        const { findings, extent } = fiveChecks(cl, five);
        for (const f of findings) out.push({ level: f.level, text: `${op.name}: ${f.text}` });
        // the linear axes go where the table carries the tip, not where the part is
        out.push(...machineWarnings(machine, extent, {}).map((w) => ({
          level: w.level, text: `${op.name} (tip carried round the rotary centre): ${w.text}`,
        })));
      }
    }
    // warnings first, then notes: the status line says the first one
    return out.sort((a, b) => rank(a.level) - rank(b.level));
  }
  const rank = (level) => (level === 'error' ? 0 : level === 'warn' ? 1 : 2);

  function programExtent(programs) {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const cl of programs) {
      const d = cl.moves;
      for (let n = 0; n < cl.count; n++) {
        const o = n * MOVE_STRIDE;
        for (let k = 0; k < 3; k++) {
          const v = d[o + 1 + k];
          if (v < min[k]) min[k] = v;
          if (v > max[k]) max[k] = v;
        }
        // a drill cycle's retract is a Z the tool really goes to
        if (d[o] === OP.DRILL && d[o + 4] > max[2]) max[2] = d[o + 4];
      }
    }
    return Number.isFinite(min[0]) ? { min, max } : null;
  }

  /**
   * The same, as the machine's *linear* axes will see it.
   *
   * A wrapped setup's developed axis is not a linear axis at all: that
   * direction is round the bar, the file has no word for it, and the table does
   * not move there. Measured flat, a pattern that goes right round a ⌀100 bar
   * asked for 314mm of Y — and every machine in the rack was told it had not
   * got it. See engine/wrap.js linearExtent.
   */
  function travelExtent(programs) {
    const machine = doc.machineRecord();
    const wrapped = doc.setups()
      .map((setup) => ({ setup, wrap: wrapFor(setup, machine) }))
      .filter(({ wrap }) => wrap);
    if (wrapped.length === 0) return programExtent(programs);

    const of = (setup) => programs.filter((cl) => setup.operations
      .some((o) => doc.toolpaths.get(o.id) === cl));
    const taken = new Set(wrapped.flatMap(({ setup }) => of(setup)));
    const parts = [programExtent(programs.filter((cl) => !taken.has(cl)))];
    for (const { setup, wrap } of wrapped) parts.push(linearExtent(wrap, programExtent(of(setup))));

    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const part of parts) {
      if (!part) continue;
      for (let k = 0; k < 3; k++) {
        if (part.min[k] < min[k]) min[k] = part.min[k];
        if (part.max[k] > max[k]) max[k] = part.max[k];
      }
    }
    return Number.isFinite(min[0]) || Number.isFinite(min[1]) || Number.isFinite(min[2])
      ? { min, max } : null;
  }

  /**
   * The fastest and slowest the program asks the spindle and the feeds to go,
   * and which operation asks.
   *
   * Only operations that put something in the file count. An operation that
   * generated nothing states no tool, no speed and no feed — the post drops the
   * whole preamble for it (see post/core.js `silent`) — so counting its settings
   * warned about a spindle speed the program does not contain: a drill that
   * found no holes had the machine flagged for the 30000 rpm it would have asked
   * for. `programExtent` has always read the toolpaths; this now reads the same
   * program it does.
   */
  function programSpeeds() {
    let maxRpm = 0;
    let minRpm = Infinity;
    let maxFeed = 0;
    const at = {};
    for (const { op } of doc.allOperations()) {
      if (!op.enabled || !(doc.toolpaths.get(op.id)?.count > 0)) continue;
      const tool = doc.project.tools.find((t) => t.id === op.toolId);
      if (!tool) continue;
      const { spindleRpm, feedCut, feedPlunge } = effectiveCutting(op, tool);
      if (spindleRpm > 0) {
        if (spindleRpm > maxRpm) { maxRpm = spindleRpm; at.maxRpm = op.name; }
        if (spindleRpm < minRpm) { minRpm = spindleRpm; at.minRpm = op.name; }
      }
      const fastest = fastestFeedOf(doc.toolpaths.get(op.id), { feedCut, feedPlunge });
      if (fastest > maxFeed) { maxFeed = fastest; at.maxFeed = op.name; }
    }
    return { maxRpm, minRpm: Number.isFinite(minRpm) ? minRpm : 0, maxFeed, at };
  }

  /** Generated operations in program order, each with the tool that cuts it. */
  function simulatableOps(setup) {
    const out = [];
    for (const op of setup.operations) {
      const cl = doc.toolpaths.get(op.id);
      const tool = doc.project.tools.find((t) => t.id === op.toolId);
      // The name travels with it because the timeline draws a band per
      // operation and has nothing else to label it with — it arrived as
      // `undefined — 16:33` on every band the first time this was wired up.
      if (op.enabled && cl && tool) out.push({ name: op.name, cl, tool });
    }
    return out;
  }

  /**
   * Every milling setup of the job, in program order, ready for the simulator.
   *
   * The setups of a job are one billet held several ways round, so the second
   * one does not start from a fresh block — it starts from whatever the first
   * left, seen from the other side. That is only knowable by running them in
   * order, which is what `simulateProgram` does with these; each carries the
   * transform that says which way up it was (engine/workpiece.js).
   */
  function jobSetups() {
    return doc.setups().map((setup) => {
      const { stock, matrix, offset } = resolveSetupSpace(setup);
      return {
        setup, stock, frame: { matrix, offset }, ops: simulatableOps(setup),
      };
    });
  }

  /**
   * Set the feed along each operation's path by how much of the cutter is in the
   * metal there — see engine/feed-opt.js.
   *
   * It needs the simulation, because that is what knows how wide and how deep
   * each move cut, and the simulation needs every setup before this one (they
   * leave the billet it starts from). So the job is run as the simulation runs
   * it, with the load recorded, and nothing is shown: this is a measurement, not
   * a playback. Each toolpath it improves is *replaced* — the moves are the very
   * same moves, only the feed events differ — and says so on itself, which the
   * tree and the sheet can show.
   *
   * @param opIds the operations to do; by default the selected one, and failing
   *   that every one in the active setup
   */
  async function optimiseFeeds(opIds = null) {
    const setup = opIds?.length
      ? doc.findSetupOf(opIds[0]) ?? doc.activeSetup()
      : doc.activeSetup();
    if (!setup) return ctx.ui.setStatus('Add a setup before optimising feeds', true);
    if ((setup.mode ?? 'mill') === 'turn') {
      return ctx.ui.setStatus('Feeds are optimised on a mill: a lathe feeds per revolution', true);
    }
    const chosen = opIds?.length ? opIds
      : doc.selection?.kind === 'op' ? [doc.selection.id]
        : setup.operations.map((o) => o.id);
    const job = jobSetups();
    const active = Math.max(0, job.findIndex((s) => s.setup === setup));
    const here = simulatableOps(setup);
    if (here.length === 0) return ctx.ui.setStatus('Generate toolpaths before optimising feeds', true);
    ctx.ui.setStatus('Measuring the cut…');
    ctx.ui.setBusy(true);
    try {
      const sim = await ctx.pool.run('simulate', {
        setups: job.map((s) => ({
          stock: s.stock,
          frame: s.frame,
          ops: s.ops.map(({ cl, tool }) => ({ cl, tool })),
          fixtures: resolveFixtures(s.setup.fixtures, doc.fixtureMeshes),
        })),
        active,
        maxCells: SIM_CELLS[getSetting('simQuality')] ?? SIM_CELLS.high,
        rapidFeed: doc.rapidFeed(),
        record: 1,
        moveLoad: true,
        verify: null,
      });
      const loads = sim.moveLoad ?? [];
      const machine = doc.machineRecord();
      const lines = [];
      let improved = 0;
      for (const id of chosen) {
        const op = setup.operations.find((o) => o.id === id);
        if (!op || !op.enabled) continue;
        // simulatableOps skips what has no toolpath or tool, so the load
        // records are indexed by position among the ones that remain
        const at = here.findIndex((h) => h.cl === doc.toolpaths.get(op.id));
        if (at < 0) continue;
        const tool = doc.project.tools.find((t) => t.id === op.toolId);
        const before = doc.toolpaths.get(op.id);
        const widths = cutWidths(op, tool);
        const r = optimiseToolpathFeeds(before, loads[at], {
          op, tool, material: setup.material, machine,
          nominalWidth: widths.ae ?? null, nominalDepth: widths.ap ?? null,
        });
        if (r.refused) { lines.push(`${op.name}: left alone — ${r.refused}`); continue; }
        if (!r.changed) { lines.push(`${op.name}: already the right feed everywhere`); continue; }
        doc.toolpaths.set(op.id, r.cl);
        const t0 = estimateSeconds(before, doc.rapidFeed());
        const t1 = estimateSeconds(r.cl, doc.rapidFeed());
        improved++;
        lines.push(`${op.name}: ${r.stats.levels} feed levels, ${r.stats.slowest}–${r.stats.fastest} mm/min `
          + `(programmed ${r.stats.programmed}), ${formatTime(t0)} → ${formatTime(t1)}`);
      }
      ctx.ui.setStatus(`${improved ? 'Feeds set from the cut. ' : ''}${lines.join(' · ')}`, false);
      return lines;
    } catch (err) {
      console.error(err);
      ctx.ui.setStatus(`Could not optimise feeds: ${err.message}`, true);
      return null;
    } finally {
      ctx.ui.setBusy(false);
    }
  }

  /**
   * Simulate the active setup's program and hand the record to the timeline.
   * Runs in a worker: the sweep touches every grid cell under every move, which
   * is far too much to do on the frame thread.
   */
  async function simulate() {
    // the setup being worked on, not always the first — see Document.activeSetup
    const setup = doc.activeSetup();
    if (!setup) return ctx.ui.setStatus('Add a setup before simulating', true);

    const { meshes, stock } = resolveSetupSpace(setup);
    const ops = simulatableOps(setup);
    if (!stock) return ctx.ui.setStatus('Simulation needs stock — import a model first', true);
    if (ops.length === 0) return ctx.ui.setStatus('Generate toolpaths before simulating', true);

    // Two machines, two material models. A milled part is a height for every
    // (x, y); a turned one is a radius for every z, because the work is
    // spinning and every angle sees the same tool. Running a turning program
    // through the milling grid would draw a confident picture of the wrong
    // thing — see engine/simulate.js.
    const turning = (setup.mode ?? 'mill') === 'turn';

    ctx.ui.setStatus('Simulating material removal…');
    ctx.ui.setBusy(true);
    try {
      // Detail is a preference (how good do you want this to look, how long
      // will you wait) and the rapid rate is a fact about the machine — so they
      // come from two different places on purpose. See app/settings.js.
      const rapidFeed = doc.rapidFeed();
      // How much the run may remember, which is a different question from how
      // finely it draws — see the note on the setting.
      const record = Number(getSetting('simRecord')) || 1;
      const job = turning ? null : jobSetups();
      // findIndex cannot miss — the active setup comes from the same list — but
      // a -1 here would silently simulate nothing, so it is pinned.
      const active = turning ? 0 : Math.max(0, job.findIndex((s) => s.setup === setup));
      const sim = turning
        ? await ctx.pool.run('simulateTurn', {
          bar: barFromStock(stock, turningProfile(mergeMeshes(meshes))),
          ops: ops.map(({ cl, tool }) => ({ cl, tool })),
          samples: Number(getSetting('turnSamples')) || 1600,
          rapidFeed,
          record,
        })
        : await ctx.pool.run('simulate', {
          setups: job.map((s) => ({
            stock: s.stock,
            frame: s.frame,
            ops: s.ops.map(({ cl, tool }) => ({ cl, tool })),
            // the clamps, so a leaning tool can be asked whether it is in one
            fixtures: resolveFixtures(s.setup.fixtures, doc.fixtureMeshes),
          })),
          active,
          maxCells: SIM_CELLS[getSetting('simQuality')] ?? SIM_CELLS.high,
          rapidFeed,
          record,
          // The model the program was made from, in this setup's frame, so the
          // finished surface can be measured against it — see engine/verify.js.
          // Without a model there is nothing to check, which is the DXF-only
          // case: an engraving job has a drawing and no part.
          verify: getSetting('verify') && meshes.length ? {
            mesh: mergeMeshes(meshes),
            tolerance: Number(getSetting('verifyTolerance')) || undefined,
          } : null,
        });
      ctx.simulation = { sim, ops, playback: new SimulationPlayback(sim) };
      ctx.viewport.simulation.setSimulation(sim);
      // which of the cutter and the part is drawn moving when the tool leans,
      // and the point the table's axes cross — see view/viewport.js machineView
      ctx.viewport.setTiltDisplay({
        mode: getSetting('tiltDisplay'),
        pivot: pivotOf(setup.five),
        tiltAxis: (doc.machineRecord()?.rotary?.[0]?.axis?.[1] ?? 0) !== 0 ? 'y' : 'x',
      });
      // The stock is coloured by its distance from the model rather than by
      // what has been cut — see SimulationView.setDeviation. Set before the
      // first seek, so the opening frame is already the right picture.
      ctx.viewport.simulation.setDeviation(sim.verify ?? null);
      // The opening frame is the raw billet, and under this shading the raw
      // billet is already an answer — every millimetre of stock over the model
      // is metal the program still has to take off. Painted here because the
      // playback path only ever recolours the cells a move has *changed*.
      ctx.viewport.simulation.repaint(ctx.simulation.playback);
      ctx.viewport.setSimulationMode(true);
      ctx.ui.timeline.show(sim, ops);
      // where the tool is in something it should not be: marked on the part, and said in
      // a band across the view that stays until it is dismissed
      ctx.viewport.simulation.setFindings(sim);
      showCollisionAlert(sim, ops);
      ctx.viewport.requestRender();
      // Truncation means the tail of the program is *not on screen*, which looks
      // exactly like a toolpath that cuts nothing — so it is an error, and it
      // says what to do about it.
      // A rapid that takes metal is a crash, and unlike everything else the
      // simulation reports it is not a matter of degree. Said before the count
      // of operations, because it is the only line in the message that could
      // stop somebody running the program.
      const crash = rapidCutFinding(sim, ops);
      // …and the next most serious: the tool's body, not its flutes, in the work
      const body = bodyCutFinding(sim, ops) ?? fixtureCutFinding(sim, ops);
      // …and a thread, or a tap, cut in metal that was to have been drilled or
      // taken away before it
      const thread = threadCutFinding(sim, ops) ?? tapCutFinding(sim, ops);
      if (crash || body || thread) {
        ctx.ui.setStatus(`${(crash ?? body ?? thread).text} Simulated ${plural(ops.length, 'operation')} `
          + `in ${setup.name} — scrub to the moment and look.`, true);
      } else if (engagementFinding(sim)?.level === 'warn') {
        // the cutter is rubbing rather than cutting: worth saying before anything
        // as quiet as "simulated three operations"
        ctx.ui.setStatus(`${engagementFinding(sim).text} Simulated ${plural(ops.length, 'operation')} `
          + `in ${setup.name} - scrub or press play.`, true);
      } else if (sim.truncated) {
        ctx.ui.setStatus('Simulated, but the program outran the record — the last '
          + `part of it is not shown. Raise "Recording limit" in Options (it is at ${record}×), `
          + 'lower the simulation detail, or simulate fewer operations at a time.', true);
      } else {
        // Which operations these were, when they are not all of them.
        //
        // One setup is watched at a time, because a scrub bar is a picture of
        // one fixturing and the part is in a different place in the next. The
        // earlier setups still *ran* — this billet is what they left — so the
        // sentence says which ones are on screen rather than implying the rest
        // were ignored.
        const before = doc.setups().slice(0, active)
          .reduce((n, s) => n + s.operations.filter((o) => o.enabled).length, 0);
        const after = doc.setups().slice(active + 1)
          .reduce((n, s) => n + s.operations.filter((o) => o.enabled).length, 0);
        const inherited = before
          ? ` The billet it starts from is what ${plural(before, 'operation')} `
            + `in the setups before it left.`
          : '';
        const rest = after
          ? ` ${plural(after, 'operation')} ${verb(after, 'follows', 'follow')} in a later `
            + `setup — select it to watch ${verb(after, 'it', 'those')}.`
          : '';
        ctx.ui.setStatus(before || after
          ? `Simulated ${plural(ops.length, 'operation')} in ${setup.name} — scrub or press play.`
            + inherited + rest
          : `Simulated ${plural(ops.length, 'operation')} — scrub or press play`);
      }
    } catch (err) {
      console.error(err);
      ctx.ui.setStatus(`Simulation failed: ${err.message}`, true);
    } finally {
      ctx.ui.setBusy(false);
    }
  }

  /**
   * Move the simulation playhead; called by the timeline on every scrub tick.
   *
   * Cutter position uses continuous seconds rather than the destination-step's
   * end position — so a rapid appears as a fast traverse instead of teleporting
   * to its arrival point.
   */
  function seekSimulation(step, seconds) {
    const state = ctx.simulation;
    if (!state) return null;
    const changed = state.playback.seek(step);
    ctx.viewport.simulation.update(state.playback, changed);
    // A turning simulation walks each move in pieces, so its steps are no
    // longer its program's moves and the tool cannot be found by indexing into
    // the CL. It records where the tool actually was instead — see
    // engine/simulate.js turnPositionAt.
    const turning = state.sim.kind === 'turn';
    const cutter = turning
      ? turnPositionAt(state.sim, state.ops, step, seconds)
      : seconds != null
        ? positionAtTime(state.sim, state.ops, seconds)
        : positionAtStep(state.sim, state.ops, step);
    ctx.viewport.simulation.setCutter(cutter);
    // …and a dot on the metal that just came off, from the event log rather
    // than from the tool, so the two can be compared against each other
    ctx.viewport.simulation.setCutMarker(cutter, changed, state.playback);
    // A spinning bar is what says "the work turns and the tool does not". Some
    // people find it distracting when they are reading a profile, so it is a
    // choice rather than a fact. The speed is the program's own, scaled — a
    // threading pass really is slower than a roughing pass, and the picture
    // should say so.
    if (turning && getSetting('spinWork')) {
      const track = state.sim.trackTool;
      const at = Math.max(0, Math.min(track.length - 1, Math.round(step)));
      ctx.viewport.spinWork(seconds ?? state.playback.seconds,
        opSpindleRpm(state.ops[track[at]]));
    }
    ctx.viewport.requestRender();
    return { seconds: state.playback.seconds };
  }

  /**
   * Hide the backplot, or show it again.
   *
   * A finished job is a dozen overlapping paths drawn over the part, and the
   * question they are in the way of — does the surface look right — gets asked
   * more often than the one they answer. Hiding is a view state and nothing to
   * do with the program: the paths are still there, still posted, still
   * simulated.
   */
  function toggleToolpaths(show = null) {
    const next = ctx.viewport.setToolpathsVisible(
      show === null ? !ctx.viewport.toolpathsVisible() : show);
    ctx.ui.setStatus(next
      ? 'Toolpaths shown'
      : 'Toolpaths hidden — the program is unchanged');
    return next;
  }

  /**
   * Throw the computed toolpaths away.
   *
   * Different from hiding: this is for when the paths are *stale* rather than
   * in the way — after changing stock, or a tool, or anything the fingerprint
   * does not catch — and you would rather see nothing than see a plan of a job
   * that no longer exists. The operations stay exactly as they are.
   */
  function clearToolpaths() {
    if (doc.toolpaths.size === 0) return ctx.ui.setStatus('There are no toolpaths to clear');
    const count = doc.toolpaths.size;
    doc.toolpaths.clear();
    doc.fingerprints.clear();
    doc.failures.clear();
    // cleared on purpose: they come back as they are edited or when they are asked
    // for, and not all together behind the next change to something else
    for (const { setup, op } of doc.allOperations()) leftAlone.set(op.id, opFingerprint(doc, op, setup));
    if (ctx.simulation) closeSimulation();
    ctx.viewport.setToolpaths(null);
    ctx.viewport.setMarker(null);
    refreshGcodePreview(false);
    doc.emitChange('toolpaths');
    return ctx.ui.setStatus(`Cleared ${plural(count, 'toolpath')} — Generate to compute them again`);
  }

  /**
   * The collisions of a simulation, in a band across the top of the view — or nothing.
   *
   * The holder or the shank in the part comes first; it is the one that ends with the
   * spindle nose in the work. A clamp is next, a rapid in metal after that.
   */
  function showCollisionAlert(sim, ops) {
    const found = sim.findings ?? [];
    const kinds = [
      ['holder', 'THE HOLDER HITS THE PART', 'The cutter is too short for this depth: the holder is wider than the slot and comes down on the wall.'],
      ['shank', 'THE SHANK HITS THE PART', 'The shank is wider than the slot the cutter cuts and comes down on the wall.'],
      ['fixture', 'THE TOOL HITS A CLAMP', 'The cutter, its shank or its holder reaches a clamp or the fixture.'],
      ['rapid', 'A RAPID MOVE CUTS METAL', 'A G0 move runs into stock at full traverse.'],
    ];
    const pick = kinds.find(([kind]) => found.some((f) => f.kind === kind));
    if (!pick) return ctx.ui.setAlert(null);
    const [kind, title, why] = pick;
    const mine = found.filter((f) => f.kind === kind);
    const worst = mine.reduce((m, f) => Math.max(m, f.depth), 0);
    const opIndex = sim.opEnds ? sim.opEnds.findIndex((end) => end > mine[0].step) : -1;
    const where = ops[opIndex]?.name;
    return ctx.ui.setAlert({
      kind,
      title,
      count: mine.length,
      detail: `${why} ${mine.length >= 200 ? '200 or more places' : plural(mine.length, 'place')}`
        + `${where ? `, first in ${where}` : ''}, up to ${worst.toFixed(1)}mm.`,
      onShow: (index) => {
        ctx.ui.timeline.seekToStep(mine[index].step, sim);
        ctx.viewport.simulation.focusFinding(mine[index]);
        ctx.viewport.requestRender();
      },
    });
  }

  function closeSimulation({ quiet = false } = {}) {
    ctx.simulation = null;
    ctx.ui.setAlert?.(null);
    ctx.viewport.simulation.clear();
    ctx.viewport.setSimulationMode(false);
    ctx.ui.timeline.hide();
    // an edit made while it was up has been waiting for it to go
    ctx.live?.nudge();
    // A checked file is shown in place of the project's program — its path in
    // the viewport and its text in the G-code panel. Closing the check left
    // both there, unlabelled, reading as this project's own program until
    // something happened to replace them. Closing it puts the project back.
    if (ctx.lastProgram?.imported) {
      ctx.viewport.setToolpaths(doc.visibleToolpaths());
      ctx.viewport.setMarker(null);
      refreshGcodePreview(false);
    }
    if (!quiet) ctx.ui.setStatus('Simulation closed');
  }

  /**
   * Every generated operation on this machine, in program order.
   *
   * Each one carries the setup it belongs to, because a setup is a fixturing
   * and the post has to say so where one ends and the next begins — the part
   * comes out of the vice there. See post/core.js.
   */
  function postableOps() {
    const machine = doc.machineRecord();
    return postableEntries().map(({ setup, op, cl }) => programEntry(setup, op, cl, machine));
  }

  /** The same operations as the document's own items, for what has to look at the cutter or the settings. */
  function postableEntries() {
    const entries = [];
    for (const setup of doc.setups()) {
      for (const op of setup.operations) {
        const cl = doc.toolpaths.get(op.id);
        if (op.enabled && cl) entries.push({ setup, op, cl });
      }
    }
    return entries;
  }

  /**
   * One operation as the post wants it — for the whole program, for a file
   * per operation, and for the single operation exported from the tree.
   *
   * That last one wrote its own copy of this and left out which setup the
   * operation belongs to, which is what the post keys a work-offset change and
   * a re-fixturing stop on. One entry, built in one place.
   */
  function programEntry(setup, op, cl, machine = doc.machineRecord()) {
    return {
      name: op.name, cl, wcs: setup.wcs, setup: setup.id, setupName: setup.name,
      // An indexed setup carries the rotary swing that reaches its face; the
      // post applies it before the setup's operations and cancels it after.
      // Plain setups get null and post exactly as they always have.
      orientation: orientationFor(setup, machine),
      // And a wrapped setup carries the cylinder its flat program bends round.
      wrap: wrapFor(setup, machine),
      // A program that leans the tool carries the machine's kinematics, so the
      // post can turn tip and axis into axis positions. Null for any program
      // that does not — which is nearly all of them.
      five: fiveFor(setup, machine, cl),
    };
  }

  // What the preview was built from, so a change to any of it can be noticed.
  let previewKey = null;

  /**
   * Everything the post reads, as one comparable string.
   *
   * The preview was rebuilt only when the set of toolpaths changed — so a new
   * machine, a machine's start block, the project's name, an operation's name
   * or a setup's work offset left it showing the program as it was, and undo
   * did the same the other way: undo the removal of a machine and the panel,
   * and its Copy button, went on holding the other machine's dialect.
   */
  function programKey() {
    return JSON.stringify([
      doc.toolpathSignature(false), doc.postId(), postSettings(),
      postableOps().map((o) => [o.name, o.wcs, o.setup, o.setupName, o.orientation, o.wrap, o.five]),
    ]);
  }

  /** Rebuild the preview when anything the post reads has changed since. */
  function syncGcodePreview() {
    // a file being checked is shown on purpose, until the check is closed
    if (ctx.lastProgram?.imported) return;
    if (programKey() !== previewKey) refreshGcodePreview(false);
  }

  // The build in flight, and a count of builds asked for, so one that lands
  // after a newer one was asked for is dropped rather than shown.
  let previewBuild = null;
  let previewSeq = 0;

  /**
   * Post the program into the G-code panel, and read the file back against
   * the paths it was printed from.
   *
   * Both happen in the worker pool. Together they are the most expensive thing
   * that follows a Generate — a third of a second on a thirty-thousand-line
   * program — and done here they froze the viewport for that long at the very
   * moment the new paths had been drawn and somebody was about to turn them
   * over to look. The panel shows the program when it arrives.
   *
   * @returns a promise that settles once `ctx.lastProgram` is this program
   */
  function refreshGcodePreview(show = true) {
    const key = programKey();
    // Several things ask for this in one gesture. The key covers every input
    // the post reads — the toolpaths themselves included, through the
    // document's toolpath count — so an unchanged key is an unchanged file.
    // A build of this very program already on its way counts as well: the
    // first Generate of a job has nothing in the panel yet, and asking again
    // while the post was still in the worker started a second one that
    // superseded the first — which was the one meant to open the panel.
    if (key === previewKey && (previewBuild || (ctx.lastProgram && !ctx.lastProgram.imported))) {
      const ready = previewBuild ?? Promise.resolve();
      return show ? ready.then(() => ctx.ui.showGcodePanel()) : ready;
    }
    previewKey = key;
    const seq = ++previewSeq;
    const ops = postableOps();
    if (ops.length === 0) {
      previewBuild = null;
      ctx.lastProgram = null;
      renderGcodePanel(ctx.ui.gcode, null, ctx);
      return Promise.resolve();
    }
    // What the panel held when this was asked for. A checked file put in its
    // place meanwhile is shown on purpose, and a program arriving late must
    // not cover it up.
    const shown = ctx.lastProgram;
    // The same settings the exports use, and not a second copy of them: the
    // preview is what the file is checked in, so a preview built from different
    // options than the file is worse than no preview.
    const settings = postSettings();
    const build = ctx.pool.run('post', {
      postId: doc.postId(),
      ops,
      settings,
      // Skipped on a program too big to re-read while somebody is waiting. The
      // check is a courtesy on top of a preview, never something it may hang on.
      check: { maxLength: MAX_CHECKED_PROGRAM, fitTolerance: settings.arcTolerance },
    }).then(({ text, lineMap, postCheck, checkStatus }) => {
      if (seq !== previewSeq || ctx.lastProgram !== shown) return;
      ctx.lastProgram = { text, lineMap: new PackedLineMap(lineMap), ops, postCheck, checkStatus };
      renderGcodePanel(ctx.ui.gcode, ctx.lastProgram, ctx);
      if (show) ctx.ui.showGcodePanel();
    }, (err) => {
      console.error(err);
      // asked again next time, rather than remembered as built
      if (seq === previewSeq) {
        previewKey = null;
        ctx.lastProgram = null;
        renderGcodePanel(ctx.ui.gcode, null, ctx);
        ctx.ui.setStatus(`Posting failed: ${err.message}`, true);
      }
    }).finally(() => {
      if (previewBuild === build) previewBuild = null;
    });
    previewBuild = build;
    return build;
  }

  function setPost(postId) {
    doc.updateItem(doc.project, { post: postId }, 'change post');
    refreshGcodePreview();
  }

  /**
   * Choose which machine the program is for.
   *
   * Not the same as choosing a dialect, which is what the toolbar used to do:
   * the machine brings its travel limits, its real rapid rate and its spindle
   * range with it, and all three change what the app tells you about a program
   * it has already generated. So the preview and the estimates are refreshed
   * rather than left saying what the last machine would have done.
   */
  function setMachineRecord(id) {
    if (!id || id === doc.project.machineIds?.[doc.machine]) return;
    doc.setMachineRecord(id);
    refreshGcodePreview(false);
    const machine = doc.machineRecord();
    if (machine) ctx.ui.setStatus(`${machine.name} — ${describeMachine(machine)}`);
  }

  function openMachines() {
    openMachineManager(doc, {
      onDone: () => {
        refreshGcodePreview(false);
        doc.emitChange('machines');
      },
    });
  }

  /**
   * Switch between the mill and the lathe.
   *
   * Nothing is thrown away: the other machine's setups stay in the project and
   * come back when you switch back. What changes is what the app is looking at
   * — which setups the tree lists, which strategies are on offer, which program
   * gets posted — and the post itself, because a lathe post cannot write a
   * milling program or the other way round.
   */
  function setMachine(machine) {
    if (machine === doc.machine) return;
    // The machine and the post it forces are one switch: undoing back to the
    // mill with the lathe's post still selected is a state the toolbar cannot
    // even show.
    doc.group('switch machine', () => {
      doc.setMachine(machine);
      if (!postsFor(machine).includes(doc.project.post)) {
        doc.updateItem(doc.project, { post: defaultPostFor(machine) }, 'change post');
      }
    });
    // a backplot of the machine you just left is not a backplot of this one
    if (ctx.simulation) closeSimulation();
    doc.select(null, null);
    const setups = doc.setups();
    const label = machine === 'turn' ? 'Lathe' : 'Mill';
    ctx.ui.setStatus(setups.length
      ? `${label}: ${plural(setups.length, 'setup')}, `
        + `${plural([...doc.allOperations()].length, 'operation')}`
      : `${label} — no setups yet on this machine. Add one to start.`);
  }

  /**
   * Give up on whatever the worker pool is doing.
   *
   * A strategy that never returns used to leave "Generating…" up for good, with
   * the Generate and Simulate buttons greyed out until the page was reloaded
   * and the work since the last autosave with it.
   */
  function stopJobs() {
    stops++;
    const stopped = ctx.pool.cancelAll();
    if (stopped) {
      // The workers were terminated and each costs a compile of the engine to
      // replace — start that now, in the background, rather than inside the
      // next Generate, where it is the longest wait of the job.
      ctx.pool.warm();
      ctx.ui.setStatus(`Stopped — ${plural(stopped, 'job')} abandoned. The project is unchanged and an `
        + 'operation that was being generated keeps the toolpath it had, marked out of date; '
        + 'change the settings that made it slow and generate again', true);
    }
  }

  /**
   * Bring the toolpaths a file is about to be printed from up to date.
   *
   * A toolpath is computed once and then kept until something replaces it, so
   * changing a stepdown leaves the *old* path on the document with only a badge
   * in the tree to say so. Simulate has regenerated in that state for a while —
   * "watch a faithful animation of the previous stepdown" is a quiet failure —
   * and an export is the same failure with the machine on the end of it: the
   * file goes to the control, cuts the settings you replaced, and nothing
   * anywhere says which ones it used. So every export goes through here first.
   *
   * @param only one operation to check, or null for the whole program
   */
  async function freshenForExport(only = null) {
    const stale = staleOperations().filter((op) => !only || op === only);
    if (stale.length === 0) return;
    ctx.ui.setStatus(`${plural(stale.length, 'operation')} `
      + `${verb(stale.length, 'has', 'have')} changed since `
      + `${verb(stale.length, 'it was', 'they were')} generated — regenerating before export…`);
    await generate();
  }

  /**
   * Post the operations of one file in the worker, and read the file back.
   *
   * Exports used to post on the page, which froze it for as long as the post
   * took (six seconds for a million-move program), and never read the result
   * back: the check ran on the *preview*, a separate build that nothing tied to
   * the file being written. So the check that exists to catch a flipped G2/G3
   * before it reaches a machine did not look at the file that goes to one. Here
   * the text that is saved is the text that was checked.
   *
   * Refuses a file the post cannot write correctly — see `sharedToolNumbers` —
   * and lets the post's own refusals (a 5-axis move out of reach) through as
   * errors, which every export reports as "Export blocked".
   *
   * @param entries [{ setup, op, cl }]
   * @returns { text, postCheck, checkStatus }
   */
  async function postFile(entries) {
    refuseSharedToolNumbers(entries);
    const machine = doc.machineRecord();
    const settings = postSettings();
    return ctx.pool.run('post', {
      postId: doc.postId(),
      ops: entries.map(({ setup, op, cl }) => programEntry(setup, op, cl, machine)),
      settings,
      check: { maxLength: MAX_CHECKED_EXPORT, fitTolerance: settings.arcTolerance },
    });
  }

  /**
   * Two different cutters on one T number cannot be written.
   *
   * The post states a tool change per operation and drops the ones for the
   * number already in the spindle, so the second cutter's operation runs with
   * the first cutter in it. The tool panel warns; this is the last place it can
   * be stopped, because the file itself says nothing. It is not a question to
   * answer yes to — there is no yes that makes the file right.
   */
  function refuseSharedToolNumbers(entries) {
    const clashes = toolClashesInUse(doc.project, new Set(entries.map(({ op }) => op.toolId)));
    if (clashes.length === 0) return;
    throw new Error(clashes.map(([number, tools]) => `T${number} is ${tools.length} different cutters `
      + `(${tools.map((t) => t.name).join(', ')})`).join('; ')
      + ' — the file cannot tell them apart, so the second would cut with the first. '
      + 'Give each cutter its own number');
  }

  /**
   * What the app knows is wrong with the files about to be written.
   *
   * The same findings the setup panel shows — a path into the vice, a cutter too
   * short for its cut, a file that does not match the paths it came from — plus
   * the two that only exist at this moment: operations that are not in the file
   * at all, and a file that could not be read back. Each is something the app
   * itself says not to run. Export used to write regardless.
   *
   * @param files [{ entries, post }]
   * @returns [string]
   */
  function exportFindings(files) {
    const out = [];
    for (const { entries, post } of files) {
      out.push(...readbackFindings(post.postCheck).map((f) => f.text));
      if (/could not run|Skipped/.test(post.checkStatus ?? '')) {
        out.push(`the file was not read back against the toolpaths (${post.checkStatus})`);
      }
      for (const { op, cl } of entries) {
        if (cl.fixtureCrash) out.push(`${op.name}: ${crashText(cl.fixtureCrash)}`);
        const risk = opCollisionRisk(doc, op);
        if (risk) out.push(collisionText(op, risk));
      }
    }
    return out;
  }

  /**
   * Ask before writing files the app has something to say about.
   *
   * @returns whether to go on
   */
  function confirmExport(findings, what) {
    if (findings.length === 0) return true;
    const unique = [...new Set(findings)];
    return confirm(`${what} ${unique.length === 1 ? 'has a problem' : 'has problems'} the app found:\n\n`
      + `${unique.map((f) => `\u2022 ${f}`).join('\n')}\n\nWrite it anyway?`);
  }

  /** ", read back and matched" — what the check said, for the end of the status line. */
  function readBackNote(posts) {
    return posts.length > 0 && posts.every((p) => p.checkStatus === 'Read-back check: passed')
      ? ', read back and matched' : '';
  }

  /** Where a file went, when it was not where the user chose. */
  const whereNote = (saved) => (saved === 'downloads' ? ' (to your downloads folder)' : '');

  async function exportGcode() {
    try {
    await freshenForExport();
    const entries = postableEntries();
    if (entries.length === 0) return ctx.ui.setStatus('Generate toolpaths before exporting', true);
    ctx.ui.setStatus('Posting and reading the file back…');
    // Posted here, for the file, rather than taken from the panel: the panel's
    // copy is built in the background and may be a moment behind the program.
    const post = await postFile(entries);
    refreshGcodePreview();
    const left = leftOut();
    const findings = exportFindings([{ entries, post }]);
    if (left.count > 0) findings.push(`not in the file: ${left.list.join(', ')}`);
    if (!confirmExport(findings, `${doc.project.name}.ngc`)) {
      return ctx.ui.setStatus('Export cancelled — nothing was written');
    }
    const saved = await saveFile(`${doc.project.name}.ngc`, post.text, ACCEPT.gcode);
    if (!saved) return ctx.ui.setStatus('Export cancelled — nothing was written');
    return ctx.ui.setStatus(`Exported ${plural(entries.length, 'operation')} — ${doc.postId()} post`
      + `${readBackNote([post])}${whereNote(saved)}${left.text}`,
    left.count > 0 || findings.length > 0);
    } catch (err) {
      ctx.ui.setStatus(`Export blocked: ${err.message}`, true);
    }
  }

  /**
   * Enabled operations that are not in the file, and why.
   *
   * The export regenerates first, and an operation that can no longer be
   * generated — its tool deleted, the drawing it followed gone — simply has no
   * toolpath and drops out of the program. The status line then said "Exported
   * 1 operation" for a job of two, and the file went to the machine a pass
   * short with nothing anywhere saying which.
   */
  function leftOut() {
    const missing = [...doc.allOperations()]
      .filter(({ op }) => op.enabled && !doc.toolpaths.has(op.id))
      .map(({ op }) => {
        const why = opBlockedReason(doc, op)
          ?? (op.params?.drawingId ? 'the drawing it follows is gone' : 'it could not be generated');
        return `${op.name} (${why})`;
      });
    if (missing.length === 0) return { count: 0, text: '', list: [] };
    return {
      count: missing.length,
      text: ` — NOT in the file: ${missing.join(', ')}`,
      list: missing,
    };
  }

  /** The post options every export uses, so one program cannot differ from another. */
  function postSettings() {
    const machine = doc.machineRecord();
    return {
      programName: doc.project.name,
      // the machine decides how a feed is written and whose name goes at the
      // top of the file — see post/lathe.js for why mm/rev is not a formatting
      // preference
      feedMode: machine?.feedMode ?? 'perMinute',
      machine: machine?.name ?? null,
      // a machine with no coolant gets a comment where the M8 would go, rather
      // than an M-word that switches a relay wired to something else
      coolant: machine?.coolant !== false,
      // and one with no changer gets a stop where the M6 would go, rather than
      // a comment the controller reads straight past — see post/grbl.js
      toolChanger: machine?.toolChanger ?? 'auto',
      // how far off a corner the control may pass to keep moving — written where
      // the dialect has a word for it, see post/linuxcnc.js blending
      pathTolerance: machine?.pathTolerance ?? 0,
      ...(doc.project.postOptions ?? {}),
      // After the project's options, not before: whether this controller gets
      // G2/G3 is the machine's answer, and an old file still carrying the
      // project-wide tick must not override the machine it was migrated onto.
      // The dialect has the final say either way — post/core.js will not write
      // an arc for a post that cannot read one. See doc/machines.js.
      arcs: machine?.arcs !== false,
      // What this machine wants said before the job and after it, written
      // verbatim. See doc/machines.js and post/format.js customBlock.
      startGcode: machine?.startGcode ?? '',
      endGcode: machine?.endGcode ?? '',
      toolChangeGcode: machine?.toolChangeGcode ?? '',
    };
  }

  /**
   * One file per operation.
   *
   * Not a formatting preference — a different way of working. Proving a program
   * out on the machine means running one operation, measuring the part, and
   * running the next; a shop with an operator loading each tool by hand wants
   * the same. Both are impossible with a single file unless you edit G-code by
   * hand, which is where mistakes come from.
   *
   * Each file is a complete, standalone program: its own header, its own tool
   * change, its own safe start and its own end. Posting the operations
   * separately rather than slicing the combined listing is what makes that
   * true — a slice of a longer program inherits modal state (the units, the
   * plane, the last feed, whether the spindle is already running) from lines
   * that are no longer there.
   */
  async function exportOperationsSeparately() {
    try {
    await freshenForExport();
    const entries = postableEntries();
    if (entries.length === 0) return ctx.ui.setStatus('Generate toolpaths before exporting', true);

    ctx.ui.setStatus(`Posting ${plural(entries.length, 'file')} and reading them back…`);
    // each file is its own program, so each is posted and read back on its own
    const posted = await Promise.all(entries.map(async (entry) => ({
      entries: [entry], post: await postFile([entry]),
    })));
    const left = leftOut();
    const findings = exportFindings(posted);
    if (left.count > 0) findings.push(`not in the files: ${left.list.join(', ')}`);
    if (!confirmExport(findings, `These ${entries.length} files`)) {
      return ctx.ui.setStatus('Export cancelled — nothing was written');
    }

    const used = new Map();
    const files = posted.map(({ entries: [{ op }], post }, i) => {
      const base = safeFileName(op.name, `op${i + 1}`);
      // Two operations may share a name — the tree allows it — and two files
      // may not. Numbering every file also keeps them in machining order in a
      // directory listing, which is the order they have to be run in.
      const n = (used.get(base) ?? 0) + 1;
      used.set(base, n);
      const suffix = n > 1 ? `-${n}` : '';
      return {
        name: `${String(i + 1).padStart(2, '0')} ${base}${suffix}.ngc`,
        content: post.text,
      };
    });

    const { written, folder } = await saveFiles(files);
    if (written === 0) return ctx.ui.setStatus('Export cancelled');
    return ctx.ui.setStatus((folder
      ? `Exported ${plural(written, 'operation')} into ${folder} — ${doc.postId()} post`
      : `Exported ${plural(written, 'operation')} to your downloads — ${doc.postId()} post`)
      + readBackNote(posted.map(({ post }) => post)) + left.text,
    left.count > 0 || findings.length > 0);
    } catch (err) {
      ctx.ui.setStatus(`Export blocked: ${err.message}`, true);
    }
  }

  /** One operation, on its own, from the operation's menu in the tree. */
  async function exportOneOperation(op) {
    try {
    await freshenForExport(op);
    const cl = doc.toolpaths.get(op?.id);
    const setup = cl ? doc.findSetupOf(op.id) : null;
    if (!cl || !setup) {
      const why = opBlockedReason(doc, op);
      return ctx.ui.setStatus(why
        ? `${op.name} cannot be exported: ${why}`
        : `${op.name} did not generate, so there is nothing to export`, true);
    }
    const entries = [{ setup, op, cl }];
    const post = await postFile(entries);
    const findings = exportFindings([{ entries, post }]);
    if (!confirmExport(findings, `${op.name}.ngc`)) {
      return ctx.ui.setStatus('Export cancelled — nothing was written');
    }
    const saved = await saveFile(`${safeFileName(op.name)}.ngc`, post.text, ACCEPT.gcode);
    if (!saved) return ctx.ui.setStatus('Export cancelled — nothing was written');
    return ctx.ui.setStatus(`Exported ${op.name} — ${doc.postId()} post${readBackNote([post])}${whereNote(saved)}`,
      findings.length > 0);
    } catch (err) {
      ctx.ui.setStatus(`Export blocked: ${err.message}`, true);
    }
  }

  /**
   * Operations whose toolpath no longer matches the operation that made it.
   *
   * The fingerprint is the same one the tree draws its "out of date" badge
   * from, so what Simulate regenerates is exactly what the panel is already
   * telling you is stale — one answer, in one place. An op with no toolpath at
   * all counts too: it is stale in the strongest sense.
   */
  function staleOperations() {
    const out = [];
    for (const { setup, op } of doc.allOperations()) {
      if (!op.enabled) continue;
      if (!doc.toolpaths.has(op.id)
        || doc.fingerprints.get(op.id) !== opFingerprint(doc, op, setup)) out.push(op);
    }
    return out;
  }

  /**
   * Simulate the current program, generating first when it would otherwise
   * simulate something that is no longer the job.
   *
   * Users think "let me watch it cut" as one action, not "generate then watch",
   * and the failure that made this worth widening is quiet: change a stepdown,
   * press Simulate, and watch a faithful animation of the *previous* stepdown.
   * Nothing on screen says the two disagree except a badge in the tree, and by
   * then you are looking at the part. Only checking for *no* toolpaths caught
   * the first press and never any of the ones after it.
   */
  async function simulateOrGenerate() {
    const stale = staleOperations();
    if (stale.length > 0) {
      ctx.ui.setStatus(doc.toolpaths.size === 0
        ? 'Generating before simulating…'
        : `${plural(stale.length, 'operation')} changed since ${stale.length === 1 ? 'it was' : 'they were'} generated — regenerating…`);
      await generate();
    }
    if (doc.toolpaths.size > 0) await simulate();
  }

  /**
   * Delete an item, asking first when the deletion reaches further than the row
   * the user clicked on.
   *
   * Deleting a setup takes its operations with it and deleting a tool leaves
   * every operation that used it unable to generate — both are one keystroke
   * away, both are undoable, and neither used to say a word. Undo is a safety
   * net, not a substitute for knowing what you are about to do.
   */

  return {
    generate,
    generating,
    giveUpOutdated,
    simulate,
    optimiseFeeds,
    simulateOrGenerate,
    seekSimulation,
    closeSimulation,
    toggleToolpaths,
    clearToolpaths,
    refreshGcodePreview,
    syncGcodePreview,
    setPost,
    setMachineRecord,
    openMachines,
    setMachine,
    exportGcode,
    exportOperationsSeparately,
    exportOneOperation,
    stopJobs,
  };
}

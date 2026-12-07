// Shared post engine. A dialect provides hooks; the core walks CL programs,
// tracks modality and feeds, expands drill cycles for controllers without
// them, and records a line map (G-code line → { op, move }) for the UI's
// backplot cross-highlighting.
//
// Dialect shape:
//   name
//   header(w, options)
//   toolChange(w, modal, { tool })            — T/M6/G43 or a comment
//   spindle(w, { rpm, dir })
//   drill: null | {
//     start(w, move, feeds)  — first hole: full cycle line (G98 G81/G83 …)
//     next(w, move)          — subsequent holes: short line (X Y …)
//     cancel(w)              — G80
//   }
//   arcs: whether the controller takes G2/G3 with I/J
//   stop(w)                                   — halt and wait for the operator
//   footer(w, { safeZ, spindleOn })
//
// Options: { programName, arcs (default: whatever the dialect supports),
//            arcTolerance (mm, default 0.01) }

import { MOVE_STRIDE, OP, feedRate, descentOf } from '../engine/cl.js';
import { orientationKey } from '../engine/indexing.js';
import { wrapPoint, inverseTime } from '../engine/wrap.js';
import { Modal, LineWriter, num, customBlock } from './format.js';
import { planArcs } from './arcs.js';
import { fiveAxisWriter } from './five.js';

/**
 * How far apart two holes' depths may be and still share a cycle line, in mm.
 *
 * The top of a hole is found by halving the step between two slices, which is
 * good to a few thousandths and no better: nine holes in one face were found at
 * -4.002, -4, -4.001 … and every one of them opened and cancelled a cycle of its
 * own, three lines to a hole where one would do. That is the scan's rounding and
 * not something anybody drew. A hole that is *really* deeper — the seven
 * millimetres in the history of `cycle` below — is a long way outside it.
 */
const DEPTH_NOISE = 0.005;

/**
 * Refuse a toolpath with a number in it that is not one.
 *
 * Strategies check their settings, but nothing checks what they produce, and
 * the CL arrays are float32: a NaN from one bad division is stored without
 * complaint, and a post that formats it writes `YNaN` — or `YInfinity`, which a
 * read-back parses as a Y word with no number and so reports as no difference.
 * Found here, the error names the operation and the move; found in `num`, it
 * could only say that something somewhere was wrong.
 */
function requireFiniteProgram(ops) {
  for (const op of ops) {
    const cl = op.cl;
    const d = cl.moves;
    const n = cl.count * MOVE_STRIDE;
    for (let i = 0; i < n; i++) {
      if (!(Math.abs(d[i]) < 1e15)) {      // false for NaN and ±Infinity too
        throw new Error(`${op.name}: move ${Math.floor(i / MOVE_STRIDE) + 1} has a value that is `
          + `not a usable number (${d[i]}) — the toolpath is wrong, so no file was written from it`);
      }
    }
    for (const e of cl.events) {
      for (const [key, value] of Object.entries(e)) {
        if (typeof value === 'number' && !Number.isFinite(value)) {
          throw new Error(`${op.name}: the ${e.type} setting ${key} is not a number (${value}) — `
            + 'the toolpath is wrong, so no file was written from it');
        }
      }
    }
  }
}

export function buildProgram(dialect, ops, options = {}) {
  requireFiniteProgram(ops);
  const w = new LineWriter();
  const modal = new Modal();
  const lineMap = new Map(); // 0-based G-code line index -> { op: i, move: n }
  let feeds = { cut: 600, plunge: 200 };
  let spindleOn = false;
  // What the pump was last told, for the same reason as `activeTool` and
  // `activeSpindle`: every operation states the coolant it wants and most of
  // them want the same thing, so an eleven-operation flood job wrote eleven M8s
  // — and the reader of a file cannot tell a restatement from a change. A
  // program starts dry, so 'off' is the state in force before the first word.
  let coolant = 'off';
  /**
   * Turn the pump off — but only one this post knows it started.
   *
   * `coolant` is null after a block of hand-written G-code, which is "this post
   * no longer knows" and is not the same as on. Asserting M9 for it puts a
   * stop-coolant word in a file where the pump was never asked for, and the
   * pump it does stop belongs to whoever wrote that block. The three places
   * that turn it off — the next operation's own request, a re-fixturing, and
   * the footer — all have to say that the same way, so they say it here.
   */
  const stopCoolant = () => {
    if (coolant != null && coolant !== 'off') {
      (dialect.coolant ?? defaultCoolant)(w, { mode: 'off' }, options);
    }
    coolant = 'off';
  };
  // The cycle in force, as the words that were written for it — not just
  // "there is one". A canned cycle's short form is `X.. Y..` and everything
  // else about the hole is modal, so a second hole that is deeper, or has a
  // different retract plane, or wants a peck, has to open a *new* cycle. It did
  // not: three holes at −5, −12 and −5-with-a-peck came out as one G81 to −5
  // followed by two bare XY lines, and the second hole was drilled seven
  // millimetres short with nothing in the file to say so.
  let cycle = null;
  // The depth that cycle was written to, which every hole that joins it is cut to
  let cycleZ = NaN;
  let activeWcs = null;
  // Which setup's operations are being written. A setup is a fixturing — its
  // own stock, its own clamps, its own datum — so crossing from one to the next
  // means the part has to come out and go back in a different way round, which
  // is not something a program can do on its own. See the boundary below.
  let activeSetup = null;
  // Whether the setup in force is reached by rotary indexing rather than by
  // hand. Crossing from one indexed setup to another is a rotary swing the
  // machine does on its own, so it must *not* stop for the operator the way a
  // re-fixturing does — see the boundary below.
  let activeIndexed = false;
  // The tilted work plane in force, as a key, and whether one is actually
  // declared on the controller. An indexed operation swings the part to its
  // orientation and locks; the next in the same orientation restates nothing,
  // and leaving it (or the program ending) cancels the plane. See
  // engine/indexing.js and the dialect's `tiltedPlane` hook.
  let activeOrientation = null;
  let planeActive = false;
  // Where to lift to before the rotaries swing. The highest Z any operation
  // reaches is clear of the part in every frame, which is what a reorientation
  // needs — the table is about to move the work under a stationary tool.
  const reorientZ = safeZ(ops);
  // Where the tool is, as [x, y, z] in the coordinates of the operation that
  // put it there — or null when the program cannot say. It cannot at the start,
  // after a tool change (a changer parks the head wherever it likes, and a
  // person touching the new cutter off leaves it wherever they jogged it),
  // after a block of hand-written G-code, and wherever the datum or the tilted
  // plane changes under it. See `approach`.
  let here = null;
  // How high each setup's operations travel, in that setup's own frame: an
  // approach lifts to this, not to the highest Z of a program whose other
  // setups may have their datum somewhere else entirely.
  const travelTops = setupTops(ops);
  // What is in the spindle. Every operation states the tool it wants, because
  // an operation cannot know what ran before it — but the *program* can, and a
  // second M6 for the tool already fitted is not a no-op: on a machine with a
  // changer it is a wasted carousel cycle, and on one without it is a prompt
  // telling the operator to fit the tool they are looking at. Six milling
  // operations sharing one end mill wrote five of them. Null until the first
  // tool is called, so the first change is always emitted.
  let activeTool = null;
  // What the spindle was last *told*, for the same reason as `activeTool`: an
  // operation cannot know what ran before it, so six operations sharing an end
  // mill all state S8000 and five of them are restating a speed already in
  // force. Null after every tool change, because the controller stops the
  // spindle to make one — so the first operation after a change always speaks.
  // Compared as a key rather than an rpm: the lathe's constant-surface-speed
  // mode writes G96 from `mode`, `surfaceSpeed` and `maxRpm`, and two passes
  // agreeing on rpm alone are not agreeing on the same spindle state.
  let activeSpindle = null;
  // The spindle speed in force, because a lathe writing feed per revolution has
  // to divide by it, and the number lives in an event rather than in the move
  // array. Zero means nothing has been asked for yet.
  let spindleRpm = 0;
  // And whether it is holding a *surface speed* rather than an rpm. Under G96
  // the control works the rpm out from the diameter, so a post writing feed per
  // revolution has to work it out the same way — see rpmAt in post/lathe.js.
  let spindleCss = null;
  // Pitch of the synchronised run in force, 0 when there is not one. A
  // threading pass is not a G1 at a cleverly chosen feed: the carriage is
  // locked to the spindle encoder, and only the control can do that.
  let threadPitch = 0;
  // And whether the holes going by are being tapped. A tapped hole is a DRILL
  // move like any other — down to depth and back to the retract — so the shape
  // of it stays where it was; what changes is that the axis is locked to the
  // spindle rather than fed. See CLBuilder.tapping.
  let tapPitch = 0;
  let tapHand = 'right';
  // Where the control's programmed point is from the point the CL names, as
  // [X, Z] to add — a lathe tool is touched off at its tip and planned about
  // its nose centre. Zero for everything that does not say otherwise, and for
  // every mill. See engine/tool-geometry.js latheControlPoint. `finalControlX`
  // is the X of it in force when the program ends, for the footer's retract.
  let controlPoint = [0, 0];
  let finalControlX = 0;

  const endCycle = () => {
    if (!cycle) return;
    dialect.drill.cancel(w);
    cycle = null;
    modal.reset(); // cycle lines bypass modal tracking
  };

  /**
   * Bring the tool to the start of an operation: up to the travel height,
   * across, and only then down — the way a person moves a cutter they cannot
   * see the end of.
   *
   * An operation's first move is written from the operation alone, as a single
   * rapid from the last thing it knows about, and a program cannot know where
   * the machine is when it starts, or after a tool change. The first move of
   * the file was `G0 X32 Y-35 Z1`: from wherever the head stood, straight to a
   * millimetre over the stock, all three axes at once. Left where it was
   * touched off — on the top of the stock, or a probe plate — the tool skated
   * across the surface at traverse with the spindle running, and left where a
   * changer parks it the diagonal came down on the far side of the vice. The
   * same move between two operations on one cutter is a descent across the
   * whole part, and only the height of the clamps at the start point stood
   * between it and a toe clamp on the way.
   *
   * So the tool is lifted to the height the operation itself travels at (its
   * clearance, floored above the clamps: it is the highest Z the operation
   * reaches), moved across at that height, and the operation's own first move
   * then comes straight down. Nothing is written when the operation already
   * starts over the tool, and a move that is level or rising anyway keeps to
   * one line.
   */
  const approach = (motion, x, y, top) => {
    if (here && Math.abs(here[0] - x) < 5e-4 && Math.abs(here[1] - y) < 5e-4) return;
    const travel = here ? Math.max(here[2], top) : top;
    if (!here || here[2] < travel - 1e-9) {
      motion(w, modal, { rapid: true, x: null, y: null, z: travel });
    }
    motion(w, modal, { rapid: true, x, y, z: travel });
  };

  /**
   * Everything a cycle line states that its short form does not restate, bar
   * the depth: as it is *written*. Holes whose retract planes are a float32 apart
   * say the same R, and a cycle that is the same on the page is one cycle.
   */
  const cycleKey = (m, feeds2) => `${num(m.retractZ)}|${num(m.peck)}|${num(m.dwell, 2)}|${num(feeds2.plunge, 1)}`;

  dialect.header(w, options);
  // The machine's own opening lines, after the dialect's header rather than
  // before it: the header is what puts the control into millimetres, absolute
  // and G17, and a hand-written block that runs before that is read in whatever
  // state the last program left behind. The modal tracker is cleared after it,
  // because those lines may have moved the machine and this post has no idea
  // where to. See doc/machines.js.
  if (customBlock(w, options.startGcode, 'machine start')) modal.reset();

  const useArcs = (options.arcs ?? true) && !!dialect.arcs;
  // How a straight move is written. A mill says X, Y and Z; a lathe says X and
  // Z, with X doubled into a diameter. Everything above this line is the same
  // for both, which is the point of letting the dialect answer it.
  const motion = dialect.motion ?? defaultMotion;

  ops.forEach((op, opIndex) => {
    const cl = op.cl;
    const d = cl.moves;
    const events = orderOpening([...cl.events]);
    // Said once per operation, not once per cycle — see the drill branch below.
    let dwellDropped = false;
    // Never tighter than the path was written at — see CLBuilder.setResolution.
    const arcTolerance = Math.max(options.arcTolerance ?? 0.01, cl.resolution ?? 0);
    // A wrapped operation is posted as lines, and that is not a limitation to be
    // lifted later: a circle on the unrolled sheet is not a circle round the
    // bar, so a G2 written in X and A cuts something else entirely. See
    // engine/wrap.js.
    const wrap = op.wrap?.diameter > 0 ? op.wrap : null;
    // A simultaneous 5-axis operation is posted as lines for the same reason: a
    // circle in the part's frame is not a circle in X and Y once the table is
    // turning under it. See post/five.js.
    const tilts = !!cl.fiveAxis && !silentOp(cl);
    if (tilts) {
      const why = !op.five ? 'nothing says how this machine tilts' : op.five.refused
        ?? (dialect.fiveAxis ? null : `${dialect.name ?? 'this post'} cannot write 5-axis moves`);
      if (why) {
        // Nothing is written in place of the moves. A program that looks finished
        // and is not is the worst thing this can hand to a machine.
        w.comment(`5-AXIS OPERATION NOT POSTED: ${op.name} - ${why}`);
        return;
      }
    }
    const five = tilts ? op.five : null;
    const arcs = useArcs && !wrap && !five ? planArcs(cl, arcTolerance) : null;
    // Every move of a wrapped operation goes through this instead of straight
    // to the dialect: the developed axis becomes a rotary word, and the feed
    // becomes a duration, because F is millimetres per minute on a linear move
    // and degrees per minute on a rotary one and no control can tell which this
    // block wanted.
    // Inverse time is switched on at the first move rather than here, because
    // a tool change stands between the two and M6 leaves the feed mode where it
    // pleases on a good half of the controls this posts for. It is switched off
    // again at the end of the operation: a program that inherits G93 from the
    // pass before reads every later feed as a duration.
    const fiveWrite = five ? fiveAxisWriter({ ...five, operation: op.name }, motion, {
      tool: () => activeTool,
      tcpOn: dialect.fiveAxis?.tcpOn,
      tcpOff: dialect.fiveAxis?.tcpOff,
    }) : null;
    const emit = wrap ? wrapped(wrap, motion) : fiveWrite ?? motion;

    // An operation that produced no motion must not touch the machine.
    //
    // Every operation states the tool and the speed it wants, and those are
    // written when they are flushed — but the move loop below is what decides
    // *whether* they are, and for a zero-move program it never runs, so the
    // trailing flush wrote the whole preamble on its own. A drill that found no
    // holes posted T7 M6, G43 H7 and M3 S2200 and then said, in the next line,
    // that it had nothing to do: a carousel cycle on a machine with a changer,
    // and a prompt to fit a drill that never touches the part on one without.
    // Worse, it left `activeTool` pointing at a tool that was never used, so
    // the next real operation spent a second change going back.
    //
    // The diagnostic still gets written — "nothing to do here" is exactly what
    // the reader of the file needs. What is dropped is the motion-side state:
    // nothing was cut, so nothing needed fitting, starting or turning on.
    const silent = cl.count === 0;
    // A command operation has no moves either, but it is not motionless in the
    // sense `silent` means: its lines run on the machine, in the fixturing and
    // under the work offset of the setup it belongs to. So it still crosses a
    // setup boundary. It used not to — the stop for the operator and the G55
    // were left for the next operation that moved, and a probe block written as
    // the first thing in setup 2 ran with the spindle still on, on setup 1's
    // part, in setup 1's coordinates.
    const command = silent && events.some((e) => e.type === 'raw' && String(e.text ?? '').trim());
    const inSetup = !silent || command;

    const flush = (e) => {
      endCycle();
      if (e.type === 'comment') w.comment(e.text);
      if (e.type === 'feeds') feeds = e;
      // A command operation: nothing but lines somebody typed, run in program
      // order between the passes either side of it. Handled before the `silent`
      // guard below, because a command operation has no moves at all and that
      // guard exists to stop a *motionless* operation writing tool changes and
      // spindle words — which is not this. See engine/strategies/command.js.
      if (e.type === 'raw') {
        if (customBlock(w, e.text, `command: ${op.name}`)) {
          // The post has just written lines it does not understand, so what it
          // believed about the machine is no longer evidence. Three of the four
          // beliefs are dropped:
          //
          //   * position, because the block may have moved the machine and the
          //     modal tracker would otherwise omit the words that bring it back;
          //   * the spindle, because a block that pauses almost always stops it,
          //     and restating S is one word and never wrong;
          //   * coolant, for the same reason and at the same price. Null rather
          //     than 'off' so the next operation states its mode whatever it is.
          //
          // The tool is deliberately *kept*. Forgetting it would make the next
          // operation write a tool change — which is precisely what a command
          // that performs a hand tool change exists to avoid, and on a machine
          // with a changer it would swing the carousel straight after the
          // operator fitted the cutter by hand.
          modal.reset();
          activeSpindle = null;
          coolant = null;   // unknown, which is not the same as off — see the footer
          here = null;
        }
      }
      if (silent) return;
      if (e.type === 'tool' && e.tool !== activeTool) {
        // A change made by hand is made with somebody's hands at the spindle,
        // and the stop that waits for them does not stop anything else: GRBL's
        // M0 is a feed hold, which leaves the spindle and the pump running. So
        // a GRBL job paused for its second cutter with the first still turning
        // at 8000rpm under flood — "fit tool T2 — press cycle start" — and the
        // next thing written was the new cutter's own M3. Stopped here, the
        // way a re-fixturing stops them, and restarted by the next operation's
        // spindle and coolant words, which a tool change always restates.
        if (changesByHand(dialect, options)) {
          stopCoolant();
          if (spindleOn) { w.line('M5'); spindleOn = false; }
        }
        // What this machine wants said before every change - a park in machine
        // coordinates, an air blast - is the one thing a post cannot know: whether
        // those coordinates are homed, and where the changer is. Written verbatim,
        // ahead of the change however it is made. See doc/machines.js.
        customBlock(w, options.toolChangeGcode, 'machine tool change');
        // the options go through because whether the machine can change its own
        // tool is a fact about the machine, not about the dialect
        dialect.toolChange(w, modal, e, options);
        activeTool = e.tool;
        // Wherever the head is now is not where the last block left it, and
        // every word the program holds about it is stale: a changer parks the
        // head, and a person fitting a cutter by hand jogs it to touch off.
        // Whether the dialect said so is its own business — GRBL's change by
        // hand was a comment and an M0 and forgot to, so an operation that
        // began where the last one ended wrote no X or Y at all, and the next
        // move came straight down wherever the cutter had been left.
        modal.reset();
        here = null;
        // A cutter fitted by hand is touched off wherever somebody jogged it,
        // often on the work itself, and the spindle is started right after
        // this: an M3 with the tip resting on the part marks it. Lifted first.
        if (changesByHand(dialect, options) && !dialect.lathe && !wrap) {
          const lift = travelTops.get(op.setup ?? null);
          if (Number.isFinite(lift)) {
            motion(w, modal, { rapid: true, x: null, y: null, z: lift });
            here = [NaN, NaN, lift];
          }
        }
        // The controller stops the spindle to change a tool, so whatever was
        // running is not running now — see `activeSpindle`.
        activeSpindle = null;
      }
      if (e.type === 'spindle' && spindleKey(e) !== activeSpindle) {
        dialect.spindle(w, e);
        activeSpindle = spindleKey(e);
        spindleOn = true;
        spindleRpm = e.rpm > 0 ? e.rpm : spindleRpm;
        spindleCss = e.mode === 'css' && e.surfaceSpeed > 0
          ? { surfaceSpeed: e.surfaceSpeed, maxRpm: e.maxRpm ?? 0 }
          : null;
      }
      if (e.type === 'coolant' && e.mode !== coolant) {
        if (e.mode === 'off') stopCoolant();
        else {
          (dialect.coolant ?? defaultCoolant)(w, e, options);
          coolant = e.mode;
        }
      }
      if (e.type === 'tapping') {
        // A post that cannot synchronise cannot tap, and the one thing it must
        // not do is write a G1 down the hole and let the file look finished.
        // The long-hand fallback below is the reversing-spindle idiom, which
        // works with a tension-compression holder and nothing else — so it says
        // so, once, where the operator will read it.
        if (e.pitch > 0 && !dialect.tap && !dialect.synchronised) {
          w.comment('WARNING: this control has no rigid tapping. These holes are '
            + 'fed at pitch × rpm with the spindle reversed to come out, which '
            + 'needs a tension-compression tapping holder — a solid holder will '
            + 'break the tap');
        }
        tapPitch = e.pitch > 0 ? e.pitch : 0;
        tapHand = e.hand ?? 'right';
        endCycle();
        modal.force('G');
        modal.force('F');
      }
      // a lathe's; a mill drives the tip of its cutter on the axis, which is
      // the point its CL already names
      if (e.type === 'controlPoint' && dialect.lathe) controlPoint = [e.x ?? 0, e.z ?? 0];
      if (e.type === 'thread') {
        // A post with no synchronised motion cannot cut a thread, and the one
        // thing it must not do is write G1 and let the file look finished.
        if (e.pitch > 0 && !dialect.synchronised) {
          w.comment('WARNING: this post cannot write spindle-synchronised motion, so '
            + 'these passes cut a helical groove and not a thread');
        }
        threadPitch = e.pitch > 0 ? e.pitch : 0;
        // G33 is its own motion mode; leaving F or G1 modally in force across
        // the boundary is how a synchronised pass ends up being read as a
        // linear one, or the other way round
        modal.force('G');
        modal.force('F');
      }
    };

    w.comment(`operation: ${op.name}`);
    if (wrap) {
      if (!wrap.reachable) w.comment(`WARNING: ${wrap.reason} — do not run this`);
      w.comment(`wrapped round ⌀${num(wrap.diameter, 2)} on ${wrap.axis}: `
        + `${num(wrap.circumference, 1)}mm is one turn`);
    }
    // A new fixturing cannot begin while the last one is still in the vice.
    //
    // Generate and Export both span every setup on the machine, and the file
    // used to run straight from the last operation of one into the first of the
    // next — through the moment where the part is supposed to come out, be
    // turned over and be picked up on a new datum. Nothing in the program said
    // so. So the transition is written as what it is: the spindle stopped, the
    // coolant off, and a program stop with the reason next to it.
    if (inSetup && op.setup != null) {
      const thisIndexed = !!op.orientation;
      // An indexed setup is reached by the machine swinging its rotary axes to a
      // fixed angle and locking, not by the operator turning the part over — so
      // crossing from one indexed setup to another reorients on its own and must
      // not stop. Every other crossing is a genuine re-fixturing. See the
      // reorientation just below, and engine/indexing.js.
      const reFixture = activeSetup != null && op.setup !== activeSetup
        && !(activeIndexed && thisIndexed);
      if (reFixture) {
        // A re-fixturing puts the part back on the table square, so a tilted
        // plane no longer describes anything — cancel it first, while the
        // controller is still ours, so the coordinate frame the operator sees at
        // the stop is the machine's own and not a tilted one.
        if (planeActive) { dialect.tiltedPlane?.cancel(w, modal); planeActive = false; }
        activeOrientation = null;
        stopCoolant();
        if (spindleOn) { w.line('M5'); spindleOn = false; activeSpindle = null; }
        w.comment(`re-fixture the part for ${op.setupName ?? 'the next setup'}, `
          + 'then cycle start');
        (dialect.stop ?? defaultStop)(w);
        // Nothing about where the tool is survives an operator standing at the
        // machine, and nothing about the controller's state survives M0 either.
        modal.reset();
        here = null;
      }
      activeSetup = op.setup;
      activeIndexed = thisIndexed;
    }
    // the work offset ties our coordinates to what the operator touched off,
    // so it is stated once and restated whenever a setup change moves it
    if (op.wcs && op.wcs !== activeWcs && inSetup) {
      (dialect.wcs ?? defaultWcs)(w, { code: op.wcs });
      activeWcs = op.wcs;
      // Modal words are numbers in *some* coordinate system, and this line just
      // changed which one. Two setups sharing a cutter — rough the top, flip,
      // rough the bottom — wrote `G55` and then a bare `X10`, because Y and Z
      // happened to match the last block of the previous offset. The machine
      // holds its Y and Z, which are now somewhere else entirely, and the next
      // block plunges there. Restating every word is the only safe reading of a
      // datum change; a tool change already does exactly this (see the dialects).
      modal.reset();
      here = null;
      // A tilted work plane is declared *relative to the active work offset* —
      // G68.2 X0 Y0 Z0 is the datum's own origin — so a plane set under G54 is
      // anchored to the wrong place once G55 is in force. Two indexed faces that
      // happen to share an angle but sit on different offsets would otherwise
      // keep the first plane and cut the second in the wrong spot. Invalidating
      // the orientation here makes the reorientation below re-establish it under
      // the new datum, retract and all.
      if (planeActive) activeOrientation = null;
    }
    // Swing the part to this operation's orientation, when it has one and it is
    // not the one already in force.
    //
    // Only when it changes: a 3+2 job cuts a whole face — several operations —
    // at one angle, and restating the plane before each would swing rotaries
    // that are already there. The tool is lifted clear first, because the table
    // is about to move the work under it; the previous plane is cancelled before
    // the new one is declared; and a post that cannot tilt says so rather than
    // writing the moves as though the part were flat. See engine/indexing.js.
    if (!silent) {
      const key = orientationKey(op.orientation ?? null);
      if (key !== activeOrientation) {
        activeOrientation = key;
        const wantsPlane = op.orientation && !op.orientation.identity;
        if (planeActive || wantsPlane) {
          const z = modal.word('Z', reorientZ, 3);
          if (z) w.line('G0', z);          // clear the part before the swing
          here = null;
        }
        if (planeActive) { dialect.tiltedPlane?.cancel(w, modal); planeActive = false; }
        if (wantsPlane) {
          if (dialect.tiltedPlane) {
            if (op.orientation.reachable === false) {
              w.comment(`WARNING: ${op.orientation.reason ?? 'this machine cannot reach '
                + 'this orientation'} — the swing will alarm or gouge`);
            }
            dialect.tiltedPlane.set(w, modal, op.orientation);
            planeActive = true;
          } else {
            // No tilted-plane support (a hobby controller): the moves would run
            // in the flat frame and cut the wrong thing, so say so loudly rather
            // than post a file that looks finished.
            w.comment('WARNING: this post cannot orient a tilted work plane, so '
              + `the ${op.orientation.kind} operations below are NOT indexed — do not run this`);
          }
        }
      }
    }
    // Where the tool is, for the one question a move cannot answer on its own:
    // how steeply it descends. Null at the start of an operation and after
    // anything that moves the machine without a move of ours (a cycle, a datum
    // change), which reads as "level" and so as the ordinary cutting feed.
    let at = null;
    const positionOf = (index) => {
      const p = index * MOVE_STRIDE;
      return [d[p + 1], d[p + 2], d[p + 3]];
    };
    for (let n = 0; n < cl.count; n++) {
      while (events.length && events[0].index <= n) flush(events.shift());
      const o = n * MOVE_STRIDE;
      const opcode = d[o];
      const before = w.lines.length;
      const arc = arcs?.get(n);
      // A lathe frames its own approach (engine/strategies/turning.js homeFor),
      // and a wrapped operation's Y is an angle.
      if (n === 0 && !silent && !arc && !dialect.lathe && !wrap) {
        approach(motion, d[o + 1], d[o + 2], travelTops.get(op.setup ?? null));
      }

      if (arc) {
        endCycle();
        const end = arc.end * MOVE_STRIDE;
        // measured along the arc, not across it: a full-circle helix ends where
        // it started, and read as a straight move that is a plunge
        const f = feedRate(d[end + 7], feeds,
          descentOf(at, positionOf(arc.end), arc.length));
        // A Z on a G2/G3 is helical interpolation: the circle in XY, the Z run
        // linearly alongside it. Asking modal for it means a flat arc still
        // emits none, because Z has not moved.
        w.line(
          modal.word('G', arc.ccw ? 3 : 2, 0),
          modal.word('X', d[end + 1]), modal.word('Y', d[end + 2]),
          modal.word('Z', d[end + 3]),
          `I${num(arc.i)}`, `J${num(arc.j)}`,
          modal.word('F', f, 1),
        );
        // the whole run answers to the move the arc ends on, so clicking the
        // block in the G-code panel still lands somewhere on the toolpath
        for (let li = before; li < w.lines.length; li++) lineMap.set(li, { op: opIndex, move: arc.end });
        at = positionOf(arc.end);
        n = arc.end;
        continue;
      }

      if (opcode === OP.DRILL) {
        const move = {
          x: d[o + 1], y: d[o + 2], z: d[o + 3],
          retractZ: d[o + 4], peck: d[o + 5], dwell: d[o + 6],
        };
        if (wrap) {
          // A canned cycle and inverse time do not sit together on any control
          // worth trusting, so a hole in a wrapped operation is written out in
          // full. It is a hole round a shaft either way.
          endCycle();
          expandDrill(w, modal, move, feeds, emit,
            { rpm: spindleRpm, css: spindleCss, feedMode: options.feedMode });
        } else if (tapPitch > 0) {
          // A tapped hole never joins a drilling cycle: the modal state a
          // canned cycle leaves behind is not what a tapping block expects, and
          // the two must not be interleaved.
          endCycle();
          const tap = { ...move, pitch: tapPitch, hand: tapHand };
          if (dialect.tap) dialect.tap(w, modal, tap, feeds);
          else expandTap(w, modal, tap, motion,
            { rpm: spindleRpm, css: spindleCss, feedMode: options.feedMode });
        } else if (dialect.drill) {
          // A setting that cannot be honoured has to say so.
          //
          // A canned cycle carries either a peck or a dwell on most controls,
          // never both, so the dialect drops one of them — and dropping it in
          // silence means an operation given `peck 3, dwell 0.5` posts a plain
          // G83 and nothing in the file, the panel or the notes mentions the
          // half-second that went missing.
          if (move.peck > 0 && move.dwell > 0 && !dialect.drill.dwellWithPeck && !dwellDropped) {
            w.comment(`the ${num(move.dwell, 2)}s dwell is not written: this control's `
              + 'peck cycle has no dwell word, and the peck retract clears the chips '
              + 'the dwell was asked for');
            dwellDropped = true;
          }
          const key = cycleKey(move, feeds);
          if (cycle === key && Math.abs(move.z - cycleZ) <= DEPTH_NOISE) {
            dialect.drill.next(w, move);
          } else {
            // a hole that differs in anything but X and Y is a new cycle, and
            // the old one has to be cancelled before the new one is stated
            endCycle();
            dialect.drill.start(w, move, feeds);
            cycle = key;
            cycleZ = move.z;
          }
        } else {
          // rpm and feedMode go with it for the same reason they go with an
          // ordinary move: on a lathe the F word is mm per *revolution*, and
          // the only way to write one is to divide by the speed. Long-hand
          // drilling was the one motion in the post that did not carry them, so
          // a centre drill under G95 posted its 120 mm/min plunge as F120 —
          // read by the control as 120mm per rev, which at 1200 rpm is the
          // drill going into the bar at a hundred metres a minute.
          expandDrill(w, modal, move, feeds, motion,
            { rpm: spindleRpm, css: spindleCss, feedMode: options.feedMode });
        }
      } else {
        endCycle();
        const rapid = opcode === OP.RAPID;
        emit(w, modal, {
          rapid,
          sourceMove: n,
          axis: five ? [d[o + 4], d[o + 5], d[o + 6]] : null,
          x: d[o + 1] + controlPoint[0], y: d[o + 2], z: d[o + 3] + controlPoint[1],
          feed: feedRate(d[o + 7], feeds, descentOf(at, positionOf(n))),
          // a rapid inside a threading run is the lead-in or the retract, and
          // neither of those is synchronised to anything
          threadPitch: rapid ? 0 : threadPitch,
          rpm: spindleRpm,
          css: spindleCss,
          feedMode: options.feedMode,
        });
      }
      for (let li = before; li < w.lines.length; li++) lineMap.set(li, { op: opIndex, move: n });
      // A canned cycle leaves the tool wherever its retract plane is, which is
      // not something this loop wrote — so the next move's descent is unknown
      // rather than wrong.
      at = opcode === OP.DRILL ? null : positionOf(n);
    }
    while (events.length) flush(events.shift());
    endCycle();
    if (!silent) {
      // A wrapped move's Y is an angle, and a lathe's positions are its own
      // (see `approach`); a hole leaves the tool at least at its retract plane
      const last = (cl.count - 1) * MOVE_STRIDE;
      here = wrap || dialect.lathe ? null
        : [d[last + 1], d[last + 2], d[last] === OP.DRILL ? d[last + 4] : d[last + 3]];
    }
    if (wrap && emit.started) { w.line('G94'); modal.force('F'); }
    if (fiveWrite?.started) fiveWrite.finish(w, modal);
    // neither a synchronised run nor a tapping mode survives the end of the
    // operation that opened it
    threadPitch = 0;
    tapPitch = 0;
    // nor does the point a tool is driven by, which belongs to that tool
    if (!silent) finalControlX = controlPoint[0];
    controlPoint = [0, 0];
    modal.force('F');
  });

  // A tilted work plane must not outlive the program: the closing retract and
  // every later job read their coordinates flat, so the plane is cancelled and
  // the rotaries are free to return before the footer lifts the tool.
  if (planeActive) { dialect.tiltedPlane?.cancel(w, modal); planeActive = false; }
  // Coolant off before the spindle stops and the tool retracts, always. A file
  // that ends with the pump still running leaves it running.
  //
  // Null is "this post no longer knows", which a command operation's lines
  // leave behind, and it is not the same as on: writing M9 for a state the post
  // never created put an M9 at the end of every program containing a hand tool
  // change, in files where the pump was never asked for. What the block turned
  // on, the block owns.
  stopCoolant();
  // `modal` goes with it so the closing retract can be dropped when the tool is
  // already standing there — every milling program ended `G0 Z10 / G0 Z10`,
  // because the last operation retracts to clearance and the footer then said so
  // again, bypassing the modal tracker that would have known.
  dialect.footer(w, {
    safeZ: safeZ(ops), safeX: safeX(ops) + finalControlX, spindleOn, modal,
    endGcode: options.endGcode,
  });
  return { text: w.toString(), lineMap };
}

/** An operation that produced no motion — see `silent` in `buildProgram`. */
function silentOp(cl) {
  return cl.count === 0;
}

/**
 * The order the machine wants an operation's opening state stated in.
 *
 * A CL program says what it wants — this tool, this speed, this coolant — in
 * whatever order the strategy wrote it, and for most of that the order does not
 * matter. For one of them it does: the pump has to be off *before* the carousel
 * swings and on *after* the spindle is up. Two drills, the first flood and the
 * second dry, posted `T2 M6 / G43 H2 / M3 S1400 / M9` — the change made with
 * coolant running, and the M9 arriving afterwards as though the dry operation
 * had asked for coolant it did not want.
 *
 * Only the events before the first move are moved, and only relative to each
 * other. Anything an operation says mid-cut is said where it said it.
 */
function orderOpening(events) {
  const rank = (e) => {
    if (e.type === 'coolant') return e.mode === 'off' ? 1 : 4;
    if (e.type === 'tool') return 2;
    if (e.type === 'spindle') return 3;
    // comments and feeds move nothing on the machine, so they stay in front;
    // a synchronised run is opened last, after everything it depends on
    return e.type === 'thread' ? 5 : 0;
  };
  let n = 0;
  while (n < events.length && events[n].index <= 0) n++;
  // sort is stable, so events of equal rank keep the order they were written in
  const head = events.slice(0, n).sort((a, b) => rank(a) - rank(b));
  events.splice(0, n, ...head);
  return events;
}

/**
 * M8 flood, M7 mist, M9 off — the same three words on every control there is.
 *
 * A machine with no coolant gets a comment rather than the M-word: on a
 * hobby router M8 is at best ignored and at worst switches a relay wired to
 * something else, and the operator reading the file still needs to know the
 * program wanted coolant here.
 */
function defaultCoolant(w, { mode }, options = {}) {
  if (options.coolant === false) {
    if (mode !== 'off') w.comment(`${mode} coolant wanted here — this machine has none`);
    return;
  }
  w.line({ flood: 'M8', mist: 'M7' }[mode] ?? 'M9');
}

/** Widest X seen — a lathe retracts the cross-slide, not the spindle. */
function safeX(ops) {
  let out = 0;
  for (const op of ops) {
    const d = op.cl.moves;
    for (let n = 0; n < op.cl.count; n++) out = Math.max(out, d[n * MOVE_STRIDE + 1]);
  }
  return out;
}

/**
 * Everything about a spindle event a dialect can write, as one comparable value.
 *
 * Not just the rpm: `post/lathe.js` reads `mode`, `surfaceSpeed` and `maxRpm`
 * to choose between G97 at a fixed speed and G96 at a constant surface speed,
 * and those two are different instructions at the same nominal rpm.
 */
function spindleKey(e) {
  return JSON.stringify([e.rpm, e.dir ?? null, e.mode ?? null,
    e.surfaceSpeed ?? null, e.maxRpm ?? null]);
}


/**
 * Whether a tool change in this program is made by a person rather than by a
 * changer — the machine's answer where it gave one, the dialect's otherwise.
 * GRBL has no changer unless the machine says it has; everything else is
 * assumed to, which is what its M6 is written for. One rule, read by the core
 * and by post/grbl.js alike, so the stop and the words around it cannot
 * disagree about which kind of change this is.
 */
export function changesByHand(dialect, options = {}) {
  return (options.toolChanger ?? dialect.toolChanger ?? 'auto') === 'manual';
}

/** G54…G59 is standard across dialects; a post only overrides it if it differs. */
function defaultWcs(w, { code }) {
  w.line(code);
}

/**
 * Stop and wait for the operator. M0 on every control there is — and unlike M1
 * it cannot be switched off at the panel, which matters when what it is waiting
 * for is the part being turned over.
 */
function defaultStop(w) {
  w.line('M0');
}

/** How a mill writes a straight move: the three axes it has. */
function defaultMotion(w, modal, {
  rapid, x, y, z, feed, rotary = null, rotaries = null, forceFeed = false,
}) {
  // A wrapped program has no coordinate on the developed axis — that direction
  // is round the bar now, not across the table — so the word is left out rather
  // than written as a stale zero. See engine/wrap.js.
  const wx = x == null ? null : modal.word('X', x);
  const wy = y == null ? null : modal.word('Y', y);
  const wz = modal.word('Z', z);
  // One rotary word for a wrapped program, two for a 5-axis one
  const wrs = (rotaries ?? (rotary ? [rotary] : [])).map((r) => modal.word(r.letter, r.value));
  const wr = wrs.filter(Boolean);
  if (!wx && !wy && !wz && wr.length === 0) return;
  if (rapid) { w.line(modal.word('G', 0, 0), wx, wy, wz, ...wr); return; }
  // Under inverse time every cutting block states its own F — it is the block's
  // duration rather than a rate, so there is nothing modal about it and a
  // control that finds one missing faults. And it is written to four places,
  // not one: a rate of 600 loses nothing at a tenth, but a duration is 1/minutes
  // and a long slow move is a small number — 300mm at 100mm/min is F0.3333,
  // and printed as F0.3 it ran eleven per cent slow; past ten minutes a block
  // printed as F0, which is no feed at all.
  const wf = forceFeed ? `F${num(feed, 4)}` : modal.word('F', feed, 1);
  w.line(modal.word('G', 1, 0), wx, wy, wz, ...wr, wf);
}

/**
 * Long-hand drill for controllers without canned cycles (rapid–plunge–retract).
 *
 * Every peck after the first goes back down the hole at rapid to just short of
 * where it left off, and only then feeds. That is what G83 does on a control
 * that has it, and it is not a nicety: without it the tool feeds from the
 * retract plane all the way down through the hole it has already made, at
 * plunge feed, on every peck. A 30mm hole pecked 1mm at a time spent about
 * fifteen times as long cutting air as cutting metal — a slow file, and one
 * that reads nothing like the cycle it stands in for.
 */
const PECK_GAP = 0.5;   // mm of feed above the last depth, so it never rapids into metal

function expandDrill(w, modal, move, feeds, motion, spindle = {}) {
  const go = (rapid, z, feed) => motion(w, modal, {
    rapid, x: move.x, y: move.y, z, feed, ...spindle,
  });
  go(true, move.retractZ);
  const peck = move.peck > 0 ? move.peck : Infinity;
  let z = move.retractZ;
  let cut = move.retractZ;    // how far down the hole already goes
  while (z > move.z + 1e-9) {
    if (cut < move.retractZ - 1e-9) {
      // back down the open hole at rapid, stopping short of the bottom of it
      go(true, Math.min(move.retractZ, cut + PECK_GAP));
      modal.force('Z');
    }
    z = Math.max(move.z, z - peck);
    go(false, z, feeds.plunge);
    cut = z;
    if (z > move.z + 1e-9) {
      go(true, move.retractZ);   // chip clear
      modal.force('Z');
    } else if (move.dwell > 0) {
      // the dwell belongs at the bottom of the hole, not at every peck step
      w.line(`G4 P${num(move.dwell, 2)}`);
    }
  }
  go(true, move.retractZ);
}

/**
 * A motion writer that bends its moves round the rotary axis.
 *
 * Two substitutions and nothing else. The developed coordinate becomes an angle
 * and stops being written; the feed becomes an inverse-time number, measured on
 * the unrolled sheet where the surface distance actually is — which is the flat
 * program's own move length, so there is no trigonometry anywhere in this.
 *
 * It keeps the previous *flat* point rather than reading the caller's, because
 * the caller's is in the wrapped frame by the time it gets there and the length
 * of a move from X to A is not a length.
 */
function wrapped(wrap, motion) {
  let last = null;
  const write = (w, modal, m) => {
    if (!write.started) {
      write.started = true;
      w.line('G93');
      modal.force('F');
    }
    const p = wrapPoint(wrap, m);
    const f = m.rapid ? 0 : inverseTime(last ?? m, m, m.feed);
    motion(w, modal, {
      ...m,
      x: p.x,
      y: p.y,
      rotary: { letter: wrap.axis, value: p.angle },
      feed: f,
      forceFeed: !m.rapid && f > 0,
    });
    last = { x: m.x, y: m.y, z: m.z };
  };
  write.started = false;
  return write;
}

/**
 * Tapping long-hand, for a control with no rigid tapping cycle.
 *
 * The reversing-spindle idiom: feed in at pitch × rpm, stop, reverse, feed out
 * at the same rate, and put the spindle back the way it was. It is not rigid
 * tapping and cannot be — nothing here is watching the encoder — so it works
 * with a tension-compression holder to take up the error and breaks taps in a
 * solid one. The warning is written once, when the mode starts.
 *
 * A left-hand tap is the same sequence with the two spindle directions swapped,
 * which is the whole of the difference and is why the hand travels with the
 * move rather than being assumed.
 */
function expandTap(w, modal, move, motion, spindle = {}) {
  const rpm = spindle.rpm > 0 ? spindle.rpm : 0;
  // The feed is arithmetic, not a preference: one turn, one pitch.
  const feed = rpm > 0 ? rpm * move.pitch : 0;
  const forward = move.hand === 'left' ? 'M4' : 'M3';
  const reverse = move.hand === 'left' ? 'M3' : 'M4';
  const go = (rapid, z, f) => motion(w, modal, {
    rapid, x: move.x, y: move.y, z, feed: f, ...spindle,
  });
  go(true, move.retractZ);
  go(false, move.z, feed);
  // stopped before reversing: a spindle told to turn the other way while it is
  // still running the first is a spindle that decides for itself how long the
  // tap spends at the bottom of the hole
  w.line('M5');
  w.line(rpm > 0 ? `${reverse} S${Math.round(rpm)}` : reverse);
  go(false, move.retractZ, feed);
  w.line('M5');
  w.line(rpm > 0 ? `${forward} S${Math.round(rpm)}` : forward);
  modal.force('F');
}

/**
 * The highest Z the operations of each setup reach, by setup, in that setup's
 * own coordinates — the height an approach travels at. Operations that name no
 * setup are one group.
 */
function setupTops(ops) {
  const tops = new Map();
  for (const op of ops) {
    const d = op.cl.moves;
    let top = -Infinity;
    for (let n = 0; n < op.cl.count; n++) {
      const o = n * MOVE_STRIDE;
      top = Math.max(top, d[o + 3], d[o] === OP.DRILL ? d[o + 4] : -Infinity);
    }
    const key = op.setup ?? null;
    tops.set(key, Math.max(tops.get(key) ?? -Infinity, top));
  }
  return tops;
}

/** Highest Z seen across all programs — used for the final retract. */
function safeZ(ops) {
  let top = 10;
  for (const op of ops) {
    const d = op.cl.moves;
    for (let n = 0; n < op.cl.count; n++) {
      const o = n * MOVE_STRIDE;
      top = Math.max(top, d[o + 3], d[o] === OP.DRILL ? d[o + 4] : -Infinity);
    }
  }
  return top;
}

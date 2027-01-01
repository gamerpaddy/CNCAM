// Toolpaths that follow the edit.
//
// A path used to be a photograph: change a stepover and the one on screen was of
// the old number until Generate was pressed, with a badge in the tree to say so.
// Judging a stepover is changing it and looking, so every look was two presses and
// the second of them was easy to forget.
//
// Here an edit is followed by the paths it makes, a moment after it and behind it.
// Only the operations it touches are computed — the fingerprint that says which
// those are is the one the badge, Simulate and Export already go by — and while
// they are, nothing is greyed out, opened or announced.
//
// What it does not do is hold a slow job over somebody's head. A path being
// computed for a number that has been changed again is given up, one that took more
// than ten seconds last time waits for Generate (actions/program.js), and all of it
// stands aside for a simulation or a checked file, which are pictures of a program
// as it was.

import { getSetting } from './settings.js';

/** How long after the last edit the paths follow, ms: long enough to hold an arrow key. */
const QUIET = 500;
/** How often to look again while something is in the way, ms. */
const AGAIN = 250;

/** Changes that are not edits of the job: what is looked at, folded or called. */
const NOT_AN_EDIT = new Set(['selection', 'visibility', 'toolpaths', 'fold', 'rename']);

/**
 * @returns { nudge } — ask for the paths to be brought up to date, after the same
 *   pause an edit gets
 */
export function installLiveUpdate(ctx) {
  let timer = 0;

  function nudge(delay = QUIET) {
    clearTimeout(timer);
    timer = getSetting('liveUpdate') ? setTimeout(follow, delay) : 0;
  }

  function follow() {
    timer = 0;
    // both are closed by somebody, and closing them nudges
    if (ctx.simulation || ctx.lastProgram?.imported) return;
    const { actions } = ctx;
    // a handle being dragged has not said where it is going yet
    if (ctx.viewport.heights.dragging || ctx.viewport.moveGizmo.dragging) { nudge(AGAIN); return; }
    if (actions.generating()) {
      // what is being computed may be of the settings as they were
      actions.giveUpOutdated();
      nudge(AGAIN);
      return;
    }
    actions.generate({ quiet: true }).catch((err) => {
      console.error(err);
      ctx.ui.setStatus(`The toolpaths could not be updated: ${err.message}`, true);
    });
  }

  ctx.doc.addEventListener('change', (e) => {
    if (!NOT_AN_EDIT.has(e.detail.kind)) nudge();
  });
  return { nudge };
}

// What the app does at the edges of a file leaving it, and of a session coming
// back: a toolpath with a number in it that is not one, a comment that a control
// would run, a name a filesystem refuses, two cutters on one T number, a Stop
// that must not look like a failure, and a saved session that cannot be read.

import { test, assert } from './runner.js';
import { CLBuilder } from '../engine/cl.js';
import { buildGcode } from '../post/index.js';
import { num, LineWriter } from '../post/format.js';
import { checkPost } from '../engine/backplot.js';
import { safeFileName } from '../io/files.js';
import { toolClashesInUse } from '../app/op-status.js';
import { createTool } from '../doc/schema.js';
import { parseDXF } from '../io/dxf.js';
import { loadSaved } from '../doc/autosave.js';
import { storeAvailable } from '../doc/project-store.js';

/** A short, valid toolpath with one coordinate swapped for `bad`. */
function pathWith(bad) {
  const b = new CLBuilder();
  b.toolChange(1);
  b.spindle(8000);
  b.rapid(0, 0, 5);
  b.cut(10, bad, -1);
  b.cut(20, 0, -1);
  b.rapid(20, 0, 5);
  return b.finish();
}

// --- numbers that are not numbers --------------------------------------------

test('a toolpath with NaN, Infinity or an absurd coordinate is refused, naming the operation and the move', () => {
  for (const bad of [NaN, Infinity, -Infinity, 1e22]) {
    for (const post of ['linuxcnc', 'grbl']) {
      let message = '';
      try { buildGcode(post, [{ name: 'probe', cl: pathWith(bad) }]); } catch (err) { message = err.message; }
      assert.ok(/^probe: move 2 /.test(message), `${post} ${bad}: ${message}`);
      assert.ok(/no file was written/.test(message), 'and says nothing was written');
    }
  }
});

test('an event with a number that is not one is refused as well', () => {
  const b = new CLBuilder();
  b.toolChange(1);
  b.spindle(NaN);
  b.rapid(0, 0, 5);
  b.cut(5, 0, -1);
  assert.throws(() => buildGcode('linuxcnc', [{ name: 'spin', cl: b.finish() }]));
});

test('a clean toolpath still posts', () => {
  const { text } = buildGcode('linuxcnc', [{ name: 'fine', cl: pathWith(5) }]);
  assert.ok(/G1 X10 Y5 Z-1/.test(text) && !/NaN|Infinity/.test(text), text);
});

test('num refuses what cannot be a G-code word, rather than printing it', () => {
  for (const bad of [NaN, Infinity, -Infinity, 1e21, -1e15]) {
    assert.throws(() => num(bad), `num(${bad})`);
  }
  assert.eq(num(1.5), '1.5');
  assert.eq(num(-0.0004), '0', 'a rounded negative zero is still zero');
  assert.eq(num(123456789.125, 3), '123456789.125');
});

test('the read-back does not take a path it could not measure for one that matched', () => {
  const ops = [{ name: 'probe', cl: pathWith(5) }];
  const { text, lineMap } = buildGcode('linuxcnc', ops);
  // the file says Y5 and the toolpath it is being compared with says NaN
  const against = [{ name: 'probe', cl: pathWith(NaN) }];
  const result = checkPost({ ops: against, text, lineMap });
  assert.ok(result.over > 0, `a path that cannot be measured is out, not fine: ${result.over}`);
  const clean = checkPost({ ops, text, lineMap });
  assert.ok(clean.over <= 0, `and the real one still matches: ${clean.over}`);
});

// --- comments a control would run --------------------------------------------

test('a comment that begins with a word LinuxCNC acts on is written so that it does not', () => {
  const w = new LineWriter();
  for (const text of ['MSG, stop here', 'Debug, the bracket', '  Print, #<_x>', 'LOGAPPEND, a.txt',
    'probeopen out.txt', 'AXIS,stop', 'abort , now', 'logclose']) w.comment(text);
  for (const line of w.lines) assert.ok(/^\(- /.test(line), `neutralised: ${line}`);
  assert.eq(w.lines[0], '(- MSG, stop here)');
});

test('and an ordinary comment is left exactly as it was', () => {
  const w = new LineWriter();
  for (const text of ['operation: Face', 'logging in', 'message board', 'axis 3 check', 'debug the bracket',
    'Rough 1/2']) w.comment(text);
  assert.eq(w.lines.join('|'),
    '(operation: Face)|(logging in)|(message board)|(axis 3 check)|(debug the bracket)|(Rough 1/2)');
});

test('what a person types never starts a comment in a posted program', () => {
  // the post writes `operation: <name>`, so the name is never first — and a
  // command block's label is `command: <name>`; both are checked here
  const { text } = buildGcode('linuxcnc', [{ name: 'Debug, #<_x>', cl: pathWith(5) }]);
  assert.ok(!/^\(\s*(msg|print|debug|log\w*|probe\w*|axis|abort)\s*[, ]/im.test(text), text);
});

// --- file names --------------------------------------------------------------

test('a file name survives Windows: device names, trailing dots, control characters, length', () => {
  assert.eq(safeFileName('con'), '_con');
  assert.eq(safeFileName('Aux'), '_Aux');
  assert.eq(safeFileName('nul.txt'), '_nul.txt', 'the extension does not rescue a device name');
  assert.eq(safeFileName('COM1'), '_COM1');
  assert.eq(safeFileName('lpt9'), '_lpt9');
  assert.eq(safeFileName('Rough 1.'), 'Rough 1');
  assert.eq(safeFileName('a\u0000b\nc'), 'a b c');
  assert.eq(safeFileName('x'.repeat(300)).length, 100);
  assert.eq(safeFileName('   ', 'fallback'), 'fallback');
});

test('an ordinary name, and one with a slash in it, are as they were', () => {
  assert.eq(safeFileName('Face ⌀12'), 'Face ⌀12');
  assert.eq(safeFileName('rough 1/2 depth'), 'rough 1-2 depth');
  assert.eq(safeFileName('console'), 'console', 'only the whole device name is reserved');
  assert.eq(safeFileName('.hidden'), 'hidden');
});

// --- two cutters, one number -------------------------------------------------

const toolNamed = (id, name, number, extra = {}) => ({
  ...createTool('flat'), id, name, number, ...extra,
});

test('two different cutters that both run on one T number are a clash', () => {
  const project = { tools: [toolNamed('a', '12 flat', 1, { diameter: 12 }), toolNamed('b', '6 flat', 1, { diameter: 6 })] };
  const clashes = toolClashesInUse(project, new Set(['a', 'b']));
  assert.eq(clashes.length, 1);
  assert.eq(clashes[0][0], 1);
  assert.eq(clashes[0][1].length, 2);
});

test('a spare on the same number that the program does not use is not', () => {
  const project = { tools: [toolNamed('a', '12 flat', 1, { diameter: 12 }), toolNamed('b', '6 flat', 1, { diameter: 6 })] };
  assert.eq(toolClashesInUse(project, new Set(['a'])).length, 0);
});

test('a duplicate of the same cutter is not, however it is named or run', () => {
  const project = {
    tools: [
      toolNamed('a', '6 flat', 1, { feedCut: 800, coating: 'auto' }),
      toolNamed('b', '6 flat (copy)', 1, { feedCut: 1200, coating: 'tialn', notes: 'spare' }),
    ],
  };
  assert.eq(toolClashesInUse(project, new Set(['a', 'b'])).length, 0);
});

// --- Stop --------------------------------------------------------------------

test('stopping the pool marks what it rejected as a stop, so it is not mistaken for a failure', async () => {
  const { WorkerPool } = await import('../workers/pool.js');
  const pool = new WorkerPool(0);
  const waiting = pool.run('a', {});
  const seen = waiting.then(() => null, (err) => err);
  pool.cancelAll();
  const err = await seen;
  assert.eq(err.cancelled, true);
  assert.eq(err.message, 'stopped by you');
});

test('a worker that cannot deliver a result releases the job that was waiting for it', async () => {
  const { WorkerPool } = await import('../workers/pool.js');
  const pool = new WorkerPool(1);
  const worker = { postMessage() {}, terminate() {} };
  pool.all.push(worker);
  pool.idle.push(worker);
  const job = pool.run('a', {}).then(() => 'resolved', (err) => err.message);
  pool.onWorkerError(worker, { message: 'a result came back that the page could not read' });
  assert.eq(await job, 'a result came back that the page could not read');
  assert.eq(pool.active.size, 0);
});

// --- a session that cannot be read -------------------------------------------

test('a session from a newer build is copied aside before anything can write over it', async () => {
  if (storeAvailable()) return;          // a browser with a file store files it there instead
  const stub = typeof localStorage === 'undefined';
  const store = new Map();
  if (stub) {
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
  }
  const kept = { project: localStorage.getItem('cncam.project'), copy: localStorage.getItem('cncam.project.kept') };
  try {
    const ahead = JSON.stringify({ version: 999, setups: [] });
    localStorage.setItem('cncam.project', ahead);
    const result = await loadSaved();
    assert.ok(/reads up to/.test(result?.unreadable), 'named as a newer build');
    assert.eq(result.kept, true, 'and the caller is told it is already safe');
    assert.eq(localStorage.getItem('cncam.project.kept'), ahead, 'a copy is beside it');

    const wreck = '{"version": 3, "setups": [';
    localStorage.setItem('cncam.project', wreck);
    const broken = await loadSaved();
    assert.ok(broken?.unreadable);
    assert.eq(localStorage.getItem('cncam.project'), null, 'a wreck is not offered again');
    assert.eq(localStorage.getItem('cncam.project.kept'), wreck, 'but it is not thrown away either');
  } finally {
    for (const [key, value] of [['cncam.project', kept.project], ['cncam.project.kept', kept.copy]]) {
      if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value);
    }
    if (stub) delete globalThis.localStorage;
  }
});

// --- arrays too big to spread ------------------------------------------------

/** A polyline of `n` vertices along X from x0, as DXF text. */
function polyline(n, x0) {
  const rows = ['0', 'LWPOLYLINE', '8', '0', '90', String(n), '70', '0'];
  for (let i = 0; i < n; i++) rows.push('10', String(x0 + i), '20', '0');
  return rows;
}

test('two long polylines that meet end to end are one path, however many points that is', () => {
  // each chain step used to be push(...points): past ~125,000 arguments that is a
  // RangeError, and a drawing of 62,000 vertices is only two numbers each
  const n = 70000;
  const text = ['0', 'SECTION', '2', 'ENTITIES', ...polyline(n, 0), ...polyline(n, n - 1), '0', 'ENDSEC', '0', 'EOF', ''].join('\n');
  const { paths } = parseDXF(text);
  assert.eq(paths.length, 1, 'joined into one stroke');
  assert.ok(paths[0].points.length >= 2 * (2 * n - 1) - 4, `with every point: ${paths[0].points.length}`);
});

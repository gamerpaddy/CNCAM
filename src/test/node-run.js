// Headless test run, for CI and for the command line:
//
//   node src/test/node-run.js                  every test
//   node src/test/node-run.js adaptive rest    only the files with these in their name
//   node src/test/node-run.js --jobs=2         two files at a time rather than one a core
//   node src/test/node-run.js --serial         one process, in the order test.html runs them
//   node src/test/node-run.js --verbose        a line per test rather than a line per file
//
// One process per test file, as many at once as there are cores. The suite is
// ten minutes of arithmetic and every file of it stands alone — none imports
// another, and what one leaves in a global is gone with its process — so the
// only thing running them in a row bought was the wait. The list of files is
// all.js, which is also what the browser loads: a file missing from it is run by
// neither.

import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = new URL('.', import.meta.url);

/**
 * The files that take longest, longest first. Started last, one of these runs
 * on alone after everything else has finished; started first, the short ones
 * fill in round it. Nothing depends on this being up to date but the wait.
 */
const SLOWEST = [
  'five-finish', 'collision', 'finishing', 'engagement', 'entries', 'vcarve', 'sanity',
  'indexing', 'features', 'clear-drill', 'adaptive', 'approach', 'finished-ground',
];

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const valueOf = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = args.filter((a) => !a.startsWith('--'));

const child = valueOf('file');
if (child) await runOne(child);
else if (flag('serial')) await runSerial();
else await runAll();

/** This process is one of runAll's: run one file, and say how it went. */
async function runOne(file) {
  const { run } = await import('./runner.js');
  await import(`./${file}`);
  const lines = [];
  const { passed, total, failures } = await run((line) => lines.push(line));
  lines.pop();   // its own count, which only the whole run's means anything beside
  const result = { passed, total, lines, failures: failures.map((f) => ({ name: f.name, stack: f.error?.stack ?? String(f.error) })) };
  // an answer still on its way out when the process ends is no answer
  process.send(result, () => process.exit(failures.length > 0 ? 1 : 0));
}

async function runSerial() {
  const { run } = await import('./all.js');
  const { failures } = await run();
  process.exit(failures.length > 0 ? 1 : 0);
}

async function runAll() {
  const started = Date.now();
  const files = testFiles().filter((f) => only.length === 0 || only.some((part) => f.includes(part)));
  if (files.length === 0) {
    console.error(`no test file has ${only.map((o) => `“${o}”`).join(' or ')} in its name`);
    process.exit(1);
  }
  const rank = (f) => {
    const at = SLOWEST.indexOf(f.replace('.test.js', ''));
    return at < 0 ? SLOWEST.length : at;
  };
  const queue = files.slice().sort((a, b) => rank(a) - rank(b));
  const jobs = Math.max(1, Math.min(queue.length, Number(valueOf('jobs')) || availableParallelism()));
  let passed = 0;
  let total = 0;
  const failed = [];

  const worker = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const t0 = Date.now();
      const { result, code, signal, output } = await runFile(file);
      const seconds = ((Date.now() - t0) / 1000).toFixed(1);
      if (!result) {
        // It never got to the end, so nobody knows how many tests it had: the
        // file itself is the failure.
        total++;
        failed.push({ file, name: `${file} did not finish (${signal ?? `exit code ${code}`})`, stack: output.trim() });
        console.log(`FAIL  ${file}  did not finish`);
        continue;
      }
      passed += result.passed;
      total += result.total;
      for (const f of result.failures) failed.push({ file, ...f });
      console.log(`${result.failures.length ? 'FAIL' : 'ok  '}  ${file}  ${result.passed}/${result.total}  ${seconds}s`);
      if (flag('verbose')) for (const line of result.lines) console.log(`        ${line}`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));

  for (const f of failed) console.log(`\nFAIL ${f.file}: ${f.name}\n${f.stack}`);
  console.log(`\n${passed}/${total} passed in ${((Date.now() - started) / 1000).toFixed(0)}s, ${jobs} at a time`);
  process.exit(failed.length > 0 ? 1 : 0);
}

/** One test file in a process of its own. Resolves; never rejects. */
function runFile(file) {
  return new Promise((resolve) => {
    let result = null;
    let output = '';
    const proc = fork(fileURLToPath(import.meta.url), [`--file=${file}`], { silent: true });
    // what a passing test prints on the way is the error it was testing for;
    // only a file that never finished needs it shown
    const keep = (chunk) => { output = (output + chunk).slice(-8000); };
    proc.stdout.on('data', keep);
    proc.stderr.on('data', keep);
    proc.on('message', (message) => { result = message; });
    proc.on('error', (err) => { output += String(err); });
    proc.on('close', (code, signal) => resolve({ result, code, signal, output }));
  });
}

/** The files all.js imports, in its order. */
function testFiles() {
  const source = readFileSync(new URL('all.js', here), 'utf8');
  return [...source.matchAll(/^import '\.\/([\w-]+\.test\.js)';/gm)].map((m) => m[1]);
}

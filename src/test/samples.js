// Loading real sample models in tests.
//
// Synthetic fixtures are clean in ways real exports never are: their walls are
// exactly vertical, their vertices meet exactly, and their unions collapse
// neatly. Some failures only appear on a mesh that came out of real CAD, so the
// suite keeps one and runs the heavy strategies against it.
//
// Works in both hosts — fetch in the browser, fs in Node — so `samples/` is
// reachable from test.html and node-run.js alike.

const isNode = typeof process !== 'undefined' && process.versions?.node;

export const loadSampleBuffer = (name) => loadRepoFile(`samples/${name}`);

/** Any file of the repository, by its path in it. */
export async function loadRepoFile(name) {
  const url = new URL(`../../${name}`, import.meta.url);
  if (isNode) {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const buf = readFileSync(fileURLToPath(url));
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`could not load ${name}: ${response.status}`);
  return response.arrayBuffer();
}

// The service worker, against a site that changes under it.
//
// It stands between the app and every file of it, so what it gets wrong nobody can
// reload away. The one thing it must never do is hand out old code after a reload; what
// it is for besides is that a page and its workers run one version, that each file is
// asked about once, and that the app opens without a network.

import { test, assert } from './runner.js';
import { loadRepoFile } from './samples.js';

const SITE = 'https://cam.example/app/';

/** The worker with a site, a network and a storage that are all pretend. */
async function install({ storage = true } = {}) {
  const code = new TextDecoder().decode(await loadRepoFile('sw.js'));
  const files = new Map();
  const handlers = {};
  const waits = [];
  const world = { files, online: true, requests: [], copies: new Map() };
  const self = {
    location: new URL(SITE), skipWaiting: () => {}, clients: { claim: async () => {} },
    addEventListener: (type, handler) => { handlers[type] = handler; },
  };
  const urlOf = (request) => (typeof request === 'string' ? request : request.url);
  const cache = {
    match: async (request) => world.copies.get(urlOf(request))?.clone(),
    put: async (request, response) => {
      const text = await response.text();
      world.copies.set(urlOf(request), new Response(text, { headers: response.headers }));
    },
    delete: async (request) => world.copies.delete(urlOf(request)),
    keys: async () => [...world.copies.keys()].map((url) => ({ url })),
  };
  const broken = async () => { throw new Error('no storage here'); };
  const caches = storage
    ? { open: async () => cache, match: cache.match, keys: async () => [], delete: async () => true }
    : { open: broken, match: broken, keys: broken, delete: broken };
  const network = async (request, options) => {
    const url = urlOf(request);
    world.requests.push(url.slice(SITE.length));
    assert.eq(options?.cache, 'no-cache', 'the network is asked, never the browser\'s own ten minutes');
    await null;
    if (!world.online) throw new TypeError('Failed to fetch');
    const body = files.get(url.slice(SITE.length));
    if (body === undefined) return new Response('not here', { status: 404 });
    return new Response(body, { headers: { etag: `"${body}"`, 'cache-control': 'max-age=600' } });
  };
  new Function('self', 'caches', 'fetch', code)(self, caches, network);

  const event = (extra) => ({ waitUntil: (p) => waits.push(p), ...extra });
  const settle = async () => { while (waits.length) await waits.pop(); };
  /** What somebody gets who asks for a file. */
  world.get = async (path, mode = 'cors') => {
    let answer = null;
    handlers.fetch(event({
      request: { url: SITE + path, method: 'GET', mode }, respondWith: (p) => { answer = p; },
    }));
    const response = await answer;
    return { status: response.status, text: await response.text(), headers: response.headers };
  };
  /** Open the page, which asks for the files it imports, and wait until everything is put away. */
  world.open = async (imports = [...files.keys()].filter((f) => f.endsWith('.js') && !f.includes('test/'))) => {
    const page = await world.get('', 'navigate');
    const code = [];
    for (const path of imports) code.push((await world.get(path)).text);
    await settle();
    return [page.text, ...code].join(' ');
  };
  world.tell = async (data) => { handlers.message(event({ data })); await settle(); };
  world.settle = settle;
  return world;
}

const put = (world, version) => {
  for (const path of ['', 'src/main.js', 'src/engine.js', 'src/test/all.js', 'vendor/occt.wasm', 'samples/part.stl']) world.files.set(path, `${path || 'page'}@${version}`);
};

test('a push is there on the very next reload, and until then the workers run what the page runs', async () => {
  const site = await install();
  put(site, 1);
  assert.eq(await site.open(), 'page@1 src/main.js@1 src/engine.js@1');
  put(site, 2);
  assert.eq((await site.get('src/engine.js')).text, 'src/engine.js@1', 'a worker started now gets the engine the page has');
  assert.eq(await site.open(), 'page@2 src/main.js@2 src/engine.js@2');
  assert.eq((await site.get('src/engine.js')).text, 'src/engine.js@2');
  // the browser holds the modules of a page in memory, for as long as they say they are good
  assert.eq((await site.get('src/main.js')).headers.get('cache-control'), 'no-cache');
});

test('each file is asked about once for each time the page is opened, and as it opens', async () => {
  const site = await install();
  put(site, 1);
  await site.open();
  site.requests.length = 0;
  for (let worker = 0; worker < 3; worker++) await site.get('src/engine.js');
  assert.eq(site.requests.join(), '', 'three workers, and the page had it already');
  // everything it imported the last time, without waiting to be asked: not the tests and
  // not what is opened by hand
  await site.get('samples/part.stl');
  await site.get('src/test/all.js');
  await site.settle();
  site.requests.length = 0;
  await site.get('', 'navigate');
  await site.settle();
  assert.eq([...site.requests].sort().join(), ',src/engine.js,src/main.js');
  await site.open();
  assert.eq(site.requests.filter((path) => path === 'src/main.js').length, 2, 'once for each of the two openings');
});

test('without a network there is the copy, and with one again the file', async () => {
  const site = await install();
  put(site, 1);
  await site.open();
  site.online = false;
  assert.eq(await site.open(['src/main.js', 'src/engine.js']), 'page@1 src/main.js@1 src/engine.js@1');
  let failed = null;
  await site.get('samples/part.stl').catch((error) => { failed = error; });
  assert.ok(failed, 'what was never opened cannot be had');
  put(site, 2);
  site.online = true;
  assert.eq((await site.get('samples/part.stl')).text, 'samples/part.stl@2', 'and is asked for again, not remembered as missing');
  assert.eq(await site.open(), 'page@2 src/main.js@2 src/engine.js@2');
});

test('the page that brings the worker in says what it is made of, and opens without a network from then on', async () => {
  const site = await install();
  put(site, 1);
  await site.tell({ keep: [SITE, `${SITE}src/main.js`, `${SITE}src/engine.js`, 'https://elsewhere.example/x.js'] });
  assert.ok(!site.requests.some((path) => /elsewhere/.test(path)));
  site.online = false;
  assert.eq(await site.open(['src/main.js', 'src/engine.js']), 'page@1 src/main.js@1 src/engine.js@1');
});

test('a file that is gone says so, and its copy goes as well', async () => {
  const site = await install();
  put(site, 1);
  await site.open();
  site.files.delete('src/engine.js');
  await site.open(['src/main.js']);
  assert.eq((await site.get('src/engine.js')).status, 404);
  assert.ok(!site.copies.has(`${SITE}src/engine.js`), 'not there to be found without a network either');
});

test('where nothing can be stored, and for WebAssembly, the network answers', async () => {
  const bare = await install({ storage: false });
  put(bare, 1);
  assert.eq(await bare.open(), 'page@1 src/main.js@1 src/engine.js@1');
  put(bare, 2);
  assert.eq(await bare.open(), 'page@2 src/main.js@2 src/engine.js@2');
  const site = await install();
  put(site, 1);
  const wasm = await site.get('vendor/occt.wasm');
  assert.eq(wasm.headers.get('cache-control'), 'max-age=600', 'the browser\'s own copy, which it keeps compiled');
});

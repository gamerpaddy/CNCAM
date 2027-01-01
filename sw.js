// Cache-buster service worker.
//
// The app is plain ES modules served static — no build step — so on GitHub
// Pages the browser holds every module in its HTTP cache for GitHub's ten-minute
// max-age. Push a change, reload, and you are looking at the old code until the
// cache expires or you Ctrl-F5. A query string on the entry script cannot fix
// that: each nested `import` is its own request with its own cache entry.
//
// So this sits in front of every same-origin GET and asks the network about it
// each time a page is opened or reloaded. What is handed out is the copy kept
// here, and only once the network has said that it is the current one; without a
// network it is what there is. Never stale-first — the one failure mode a service
// worker must not have is serving old code forever.
//
// *Asks*, not downloads. `no-cache` sends the copy the browser already holds
// back with its ETag, and an unchanged file comes back as an empty 304 — the
// same freshness guarantee as `no-store`, which is what this used to use, but
// `no-store` threw the browser's copy away and fetched every body again: about
// 3.5MB for the page and the engine once more for each of the six workers, on
// every load, whether anything had changed or not.
//
// *Once for each opening*. Every worker the page starts loads the whole engine
// again, a round trip for each step down the imports, and one started after a push
// would run the new engine under the page that was open before it. They get the
// copies that page got. And *all at once*: the files the page is going to import are
// known from the last time, so they are asked about as it opens, and not one step
// down the imports after another.
//
// The copies say `no-cache` for themselves. Chrome keeps the modules of a page in
// memory and, while their max-age lasts, gives them to the next one without asking
// anybody, this worker included: a reload inside ten minutes ran the old page with
// the new engine in its workers.
//
// It is registered from src/app/main.js with `updateViaCache: 'none'`, so the
// worker script itself is never served from cache either.

const CACHE = 'cncam-offline-v2';
/** Where a copy says which version it is: the ETag it came with, or what there was instead. */
const VERSION = 'x-kept-version';
/** The app's own page, and what it imports: asked about ahead. Not the tests, nor what is opened by hand. */
const IS_APP = /\/(index\.html)?$/;
const IMPORTED = /\.(js|mjs|css)$/;
const TESTS = /\/test\//;
/** The browser keeps compiled WebAssembly with its own copy, which is worth more than a round trip. */
const COMPILED = /\.wasm$/;

/**
 * For each file, what came of asking about it since a page was last opened:
 * `{ kept }` when the copy here is what the network has, or `{ fresh }`, an answer
 * that was not kept. Lost when the browser stops this worker, and then all are asked
 * again.
 */
let asked = new Map();

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // drop any cache from an older worker, so offline never resurrects old code
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

/** Put an answer away unless it is there already. @returns whether the copy is what was answered */
async function keep(request, fresh) {
  try {
    const version = fresh.headers.get('etag')
      ?? `${fresh.headers.get('last-modified')}|${fresh.headers.get('content-length')}`;
    const cache = await caches.open(CACHE);
    const have = await cache.match(request);
    if (have?.headers.get(VERSION) === version) return true;
    const answer = fresh.clone();
    const headers = new Headers(answer.headers);
    headers.set('cache-control', 'no-cache');
    headers.set(VERSION, version);
    await cache.put(request, new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers }));
    return true;
  } catch {
    return false;   // no storage to keep it in: a private window, or a full disk
  }
}

/** Ask the network about a file, once for everybody who wants it while this page is open. */
function ask(request) {
  const { url } = request;
  const since = asked;   // an answer to the page before counts for that one only
  const answer = (async () => {
    try {
      const fresh = await fetch(request, { cache: 'no-cache' });
      if (fresh.ok && await keep(request, fresh)) return { kept: true };
      since.delete(url);
      return { fresh };
    } catch (error) {
      since.delete(url);
      return { error };
    }
  })();
  since.set(url, answer);
  return answer;
}

/** Ask about everything the page imported the last time it was open. */
async function askAhead() {
  const cache = await caches.open(CACHE);
  await Promise.all((await cache.keys()).map(async (request) => {
    const { pathname } = new URL(request.url);
    if (!IMPORTED.test(pathname) || TESTS.test(pathname) || asked.has(request.url)) return;
    const { fresh } = await ask(new Request(request.url));
    // gone from the site, so there is no asking about it again
    if (fresh?.status === 404) await cache.delete(request);
  }));
}

/** A file: the copy here once it is known to be current, or what there is without a network. */
async function file(request) {
  const before = asked.get(request.url);
  let answer = await (before ?? ask(request));
  // one that was not kept went to whoever asked, and can be read once
  if (before && !answer.kept) answer = await ask(request);
  if (answer.fresh) return answer.fresh;
  const copy = await caches.match(request).catch(() => null);
  if (copy) return copy;
  if (answer.error) throw answer.error;
  return fetch(request, { cache: 'no-cache' });
}

/** The page itself, and what is not handed out from here: straight from the network, kept for when there is none. */
async function straight(event) {
  const { request } = event;
  try {
    const fresh = await fetch(request, { cache: 'no-cache' });
    if (fresh.ok) event.waitUntil(keep(request, fresh.clone()));
    return fresh;
  } catch (error) {
    const copy = await caches.match(request).catch(() => null);
    if (copy) return copy;
    throw error;
  }
}

// The page that registered this worker was loaded before it was there: see main.js.
self.addEventListener('message', (event) => {
  const ours = (event.data?.keep ?? []).filter((url) => url.startsWith(`${self.location.origin}/`));
  event.waitUntil(Promise.all(ours.map((url) => asked.get(url) ?? ask(new Request(url)))));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const { origin, pathname } = new URL(request.url);
  if (origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    asked = new Map();
    if (IS_APP.test(pathname)) event.waitUntil(askAhead().catch(() => {}));
  }
  event.respondWith(request.mode === 'navigate' || COMPILED.test(pathname) ? straight(event) : file(request));
});

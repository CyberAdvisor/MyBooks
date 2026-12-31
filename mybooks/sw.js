/**
 * sw.js
 * My Books' service worker: keeps the app's files on the device so it opens
 * without a connection, and keeps each cover image once it has been shown.
 *
 * - The app's files live in a cache named after the version
 *   (`mybooks-v2.5.0`); a new version fills its own cache, then waits until
 *   the app says "go" (Restart on the update bar). It never takes over by
 *   itself. Older version caches are deleted when it takes over.
 * - Covers (images from other https sites) live in `mybooks-covers`, which
 *   versions share.
 * - Everything else (Open Library searches) goes to the network as before.
 *
 * Bump VERSION with APP_VERSION and every ?v= in index.html (app.test.js
 * checks they match).
 *
 * A version is kept only as a complete set: the built sw.js lists the
 * SHA-256 of every file it keeps (FILE_HASHES, written by
 * scripts/stamp-sw.js), and a file that doesn't match is fetched again, up
 * to 3 times; then the install fails, the running version stays, and the
 * next update check tries again. Just after an upload the host can serve a
 * mix of old and new files for a minute or two. In the source FILE_HASHES
 * is empty, so a copy served without building skips the check. If this worker ever goes wrong, copy sw-off.js over
 * this file in a commit: it removes the worker and its caches everywhere.
 *
 * The rules below are plain functions, exported for the Node tests.
 */

const VERSION = 'v2.5.0';
const CACHE_PREFIX = 'mybooks-';
const COVERS_CACHE = CACHE_PREFIX + 'covers';
const SCRIPTS = ['logic', 'records', 'epubs', 'db', 'api', 'csv', 'rating', 'epubfile', 'sync', 'gist', 'syncrun', 'support', 'app', 'readertheme', 'reader', 'counting', 'goatcounter/count'];
// The pinned foliate-js files the reader imports (js/foliate/PINNED.md);
// they are asked for without ?v=, as the modules import each other.
const FOLIATE = ['view', 'epub', 'epubcfi', 'paginator', 'fixed-layout', 'progress', 'overlayer', 'text-walker', 'vendor/zip']
  .map((name) => `js/foliate/${name}.js`);
// The pages My Books opens: the Library and the reader (reader.html, asked
// for without .html as app.js opens it, so the host answers without a redirect).
const PAGES = ['./', 'reader'];
const ICONS = ['icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];
// Written by scripts/stamp-sw.js when the site is built; keep it on one line.
const FILE_HASHES = {};
const FETCH_TRIES = 3;
const RETRY_MS = 2000;

/** The cache that holds a version's app files. */
function appCacheName(version) {
  return CACHE_PREFIX + version;
}

/** The app's files for a version, as its pages ask for them (same ?v=). */
function appFiles(version) {
  const v = '?v=' + version.replace(/^v/, '');
  return PAGES.concat(['style.css' + v])
    .concat(SCRIPTS.map((name) => `js/${name}.js${v}`))
    .concat(FOLIATE, ['manifest.webmanifest', 'sample-import.csv'], ICONS);
}

/** The file in the app folder that answers `entry` of appFiles: './' is index.html, 'reader' is reader.html. */
function fileOf(entry) {
  if (entry === './') return 'index.html';
  if (entry === 'reader') return 'reader.html';
  return entry.replace(/\?v=.*$/, '');
}

/**
 * Whether a fetched file may be kept: its SHA-256 (hex) is the one listed
 * for its file (fileOf). With no list at all (an unbuilt copy) every file is
 * kept; with a list, a file missing from it is not.
 */
function hashMatches(hashes, entry, hex) {
  if (Object.keys(hashes).length === 0) return true;
  return hashes[fileOf(entry)] === hex;
}

/** The cached page that answers opening `url`: the reader (with or without .html), or else the Library. */
function pageFor(url) {
  return /\/reader(\.html)?$/.test(new URL(url).pathname) ? 'reader' : './';
}

/** Caches to delete once a version takes over: older versions' app files. */
function cachesToDelete(names, version) {
  return names.filter((n) => n.startsWith(CACHE_PREFIX) && n !== appCacheName(version) && n !== COVERS_CACHE);
}

/**
 * How a request is answered:
 *   'page'    - opening My Books or its reader: the cached page (pageFor)
 *   'app'     - one of the app's own files: cached, else the network
 *   'cover'   - an image from another https site: kept once shown (not
 *               GoatCounter's counting image, which is a visit, not a cover)
 *   'network' - anything else, left to the browser
 */
function routeFor(request, scope) {
  if (request.method !== 'GET') return 'network';
  const url = new URL(request.url);
  const inScope = url.href.startsWith(scope);
  if (request.mode === 'navigate') return inScope ? 'page' : 'network';
  if (inScope) return 'app';
  if (url.hostname.endsWith('.goatcounter.com')) return 'network';
  if (request.destination === 'image' && url.protocol === 'https:' && url.origin !== new URL(scope).origin) return 'cover';
  return 'network';
}

// A count limit keeps old linked covers from accumulating forever.
// Cache.keys() returns entries in insertion order.
function excessCovers(keys) {
  return keys.slice(0, Math.max(0, keys.length - 500));
}

const swExports = { excessCovers, VERSION, COVERS_CACHE, FILE_HASHES, appCacheName, appFiles, fileOf, hashMatches, pageFor, cachesToDelete, routeFor };

if (typeof module !== 'undefined' && module.exports) {
  module.exports = swExports;
} else {
  const APP_CACHE = appCacheName(VERSION);

  // Fill this version's cache, fetching past the browser's HTTP cache, and
  // only once every file has been fetched and checked.
  self.addEventListener('install', (event) => {
    event.waitUntil(fillCache());
  });

  async function fillCache() {
    const files = appFiles(VERSION);
    const responses = await Promise.all(files.map(fetchChecked));
    const cache = await caches.open(APP_CACHE);
    await Promise.all(files.map((file, i) => cache.put(file, responses[i])));
  }

  /** One app file, fetched until it matches its hash (FETCH_TRIES), else the install fails. */
  async function fetchChecked(file) {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(new Request(file, { cache: 'reload' }));
      if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
      const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer());
      const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
      if (hashMatches(FILE_HASHES, file, hex)) return response;
      if (attempt >= FETCH_TRIES) throw new Error(`${file} isn't this version's file yet`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }

  self.addEventListener('activate', (event) => {
    event.waitUntil(caches.keys()
      .then((names) => Promise.all(cachesToDelete(names, VERSION).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()));
  });

  // 'skip-waiting': Restart on the update bar. 'version': which version is waiting.
  self.addEventListener('message', (event) => {
    const type = event.data && event.data.type;
    if (type === 'skip-waiting') self.skipWaiting();
    if (type === 'version' && event.source) event.source.postMessage({ type: 'version', version: VERSION });
  });

  self.addEventListener('fetch', (event) => {
    const route = routeFor(event.request, self.registration.scope);
    if (route === 'page') event.respondWith(fromCache(event.request, pageFor(event.request.url)));
    else if (route === 'app') event.respondWith(fromCache(event.request, event.request));
    else if (route === 'cover') {
      const pending = cover(event.request);
      event.respondWith(pending.then(({ response }) => response));
      event.waitUntil(pending.then(({ saved }) => saved).catch(() => {}));
    }
  });

  /** This version's cached copy, else the network. */
  async function fromCache(request, key) {
    const cache = await caches.open(APP_CACHE);
    const hit = await cache.match(key, { ignoreSearch: PAGES.includes(key) });
    return hit || fetch(request);
  }

  /**
   * A cover: the kept copy, else fetched and kept. Fetched as a shareable
   * (CORS) image when the site allows it; otherwise as the browser's opaque
   * kind, which still shows and is still kept.
   */
  async function cover(request) {
    const cache = await caches.open(COVERS_CACHE);
    const hit = await cache.match(request.url);
    if (hit) return { response: hit };
    let response;
    try {
      response = await fetch(request.url, { mode: 'cors', credentials: 'omit' });
    } catch (e) {
      response = await fetch(request);
    }
    if (!response.ok && response.type !== 'opaque') return { response };
    const saved = cache.put(request.url, response.clone()).then(async () => {
      const stale = excessCovers(await cache.keys());
      await Promise.all(stale.map((key) => cache.delete(key)));
    });
    return { response, saved };
  }
}

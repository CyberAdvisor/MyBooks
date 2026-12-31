/**
 * app.test.js
 * Integration tests: loads the real index.html into jsdom, wires up an
 * isolated in-memory IndexedDB per test group (fake-indexeddb), stubs
 * network-dependent calls (api.findMatches/enrichMatchSynopsis,
 * resizeImageToDataUrl), and drives the UI the way a user would - clicks,
 * typed input, file/paste events - then asserts on rendered DOM state and
 * what actually landed in the database.
 *
 * Run with: node app.test.js
 * Requires: npm install jsdom fake-indexeddb
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM, VirtualConsole } = require('jsdom');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');

const APP_DIR = __dirname;
const WEBSITE_PAGES = ['guide', 'privacy', 'security', 'limitations'];
const HTML = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
const JS_FILES = ['js/logic.js', 'js/records.js', 'js/epubs.js', 'js/db.js', 'js/api.js', 'js/csv.js', 'js/rating.js', 'js/epubfile.js', 'js/sync.js', 'js/gist.js', 'js/syncrun.js', 'js/support.js', 'js/app.js'];

let pass = 0, fail = 0;
const failures = [];

/**
 * Builds a fresh app instance: its own jsdom window/document and its own
 * IndexedDB (a brand new IDBFactory per call, not the shared singleton -
 * this is what keeps tests from leaking data into each other). Runs the
 * app's real init() via a DOMContentLoaded dispatch, then waits for the
 * initial async render to settle before handing control back.
 * options.factory: an IDBFactory prepared beforehand (e.g. a version-1
 * library); options.before(window): runs before the app's scripts.
 */
async function createApp(options = {}) {
  // jsdom has no navigation or scrolling; the app's calls to them are fine to drop.
  const virtualConsole = new VirtualConsole();
  virtualConsole.forwardTo(console, { jsdomErrors: 'none' });
  virtualConsole.on('jsdomError', (e) => { if (!/Not implemented/.test(e.message)) console.error(e); });
  const dom = new JSDOM(HTML, { url: 'http://localhost/', runScripts: 'outside-only', virtualConsole });
  const { window } = dom;
  window.indexedDB = options.factory || new IDBFactory();
  window.IDBKeyRange = IDBKeyRange;
  window.fetch = options.fetch || (async (url) => { throw new Error('unexpected real fetch: ' + url); });
  // Node's Web Crypto and compression streams (sync encrypts and gzips its file).
  Object.defineProperty(window, 'crypto', { value: require('crypto').webcrypto, configurable: true });
  window.CompressionStream = CompressionStream;
  window.DecompressionStream = DecompressionStream;
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
  // Node's Blob and File, which fake-indexeddb can store (jsdom's can't be cloned).
  window.Blob = Blob;
  window.File = File;
  window.downloads = [];
  window.URL.createObjectURL = (blob) => { window.downloads.push(blob); return 'blob:test'; };
  window.URL.revokeObjectURL = () => {};
  if (options.before) await options.before(window);

  for (const file of JS_FILES) {
    window.eval(fs.readFileSync(path.join(APP_DIR, file), 'utf8'));
  }
  // jsdom has no crypto.subtle (the fingerprint) and no navigation (the reader).
  window.epubs.fingerprint = async (bytes) => require('crypto').createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  window.openReader = (id) => { window.openedReader = id; };
  // foliate-js reads a file's details in the browser tests (e2e); here each
  // file's details come from window.epubDetails, by file name.
  window.epubDetails = {};
  window.epubfile.readEpubDetails = async (blob, name) => Object.assign(
    { title: name.replace(/\.epub$/, ''), author: '', synopsis: '', cover: null }, window.epubDetails[name]);

  window.document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 30));
  return window;
}

/** A version-1 library (the original database) in a new IDBFactory, as v1.6 left it. */
async function v1Factory(books) {
  const factory = new IDBFactory();
  await new Promise((resolve, reject) => {
    const req = factory.open('book_library', 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore('books', { keyPath: 'id', autoIncrement: true });
      ['title', 'author', 'category', 'status'].forEach((name) => store.createIndex(name, name, { unique: false }));
      books.forEach((b) => store.add(b));
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
  return factory;
}

/** A book as v1.6 stored it. */
const v1Book = (over) => Object.assign({
  title: '', author: '', status: 'To Read', synopsis: '', source: 'Kindle', category: '',
  series: '', seriesNumber: null, rating: null, notes: '', coverUrl: '',
}, over);

/** Clicks the message sheet's button with this label. */
function clickSheetButton(window, label) {
  const btn = Array.from(window.document.querySelectorAll('#sheetButtons button')).find((b) => b.textContent === label);
  assert.ok(btn, `sheet button "${label}" not found`);
  btn.click();
}

const fakeFile = (text) => ({ text: async () => text });
const isActiveView = (window, id) => window.document.getElementById(id).classList.contains('active');

/** The Book page's big buttons, by label. */
const bookButtons = (d) => Array.from(d.querySelectorAll('#detailBookActions button')).map((b) => b.textContent);
const clickBookButton = (d, label) => {
  const btn = d.querySelector(`#detailBookActions button[data-action="${label}"]`);
  assert.ok(btn, `Book page button "${label}" not found`);
  btn.click();
};

/**
 * A tiny file that looks like an EPUB to epubs.looksLikeEpub (a zip whose
 * first entry is mimetype = application/epub+zip), with `extra` after it so
 * two files can differ. Node's File, so fake-indexeddb can keep it.
 */
function epubFile(name, extra) {
  const head = 'PK\u0003\u0004' + '\u0000'.repeat(26) + 'mimetypeapplication/epub+zip';
  return new File([head + (extra || '')], name, { type: 'application/epub+zip' });
}

/** Picks files in a file input (Add from EPUB…, Match EPUBs…) and waits for the app. */
async function pickFiles(window, inputId, files, ms) {
  const input = window.document.getElementById(inputId);
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(ms || 80);
}

/** A file's fingerprint, as the app computes it. */
const hashOf = async (window, file) => window.epubs.fingerprint(await file.arrayBuffer());

/** Picks a file in the Book page's EPUB picker (Find… / Add EPUB…). */
async function pickEpub(window, file) {
  const d = window.document;
  d.getElementById('epubPickBtn').click();
  Object.defineProperty(d.getElementById('epubFileInput'), 'files', { value: [file], configurable: true });
  d.getElementById('epubFileInput').dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(60);
}

async function test(label, fn) {
  try {
    await fn();
    pass++;
    console.log('PASS -', label);
  } catch (e) {
    fail++;
    failures.push(label);
    console.log('FAIL -', label);
    console.log('      ', e.message);
  }
}

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function main() {
// ---------- Startup and the page ----------

await test('a browser that won\'t let My Books store data gets a page saying so and what to do, not a blank screen or "opened from a file"', async () => {
  const refuse = (name, message) => ({ open() { throw Object.assign(new Error(message), { name }); } });
  let window = await createApp({ before: (w) => { w.indexedDB = refuse('InvalidStateError', 'A mutation operation was attempted on a database that did not allow mutations.'); } });
  let d = window.document;
  assert.strictEqual(d.querySelector('.start-failure-title').textContent, 'My Books can’t store your library in this browser');
  const text = d.querySelector('.start-failure').textContent;
  assert.match(text, /private windows.*website data is blocked/);
  assert.ok(!/file:\/\//.test(text), 'no talk of opening it from a file');
  assert.match(text, /Details: InvalidStateError: A mutation operation/);
  assert.ok(d.getElementById('startRetryBtn'));
  const help = Array.from(d.querySelectorAll('.start-failure a')).find((x) => x.textContent === 'Help in the Guide');
  assert.strictEqual(help.getAttribute('href'), '../guide/#storage');
  assert.ok(Array.from(d.querySelectorAll('.start-failure button')).some((x) => x.textContent === 'Report a Problem'));
  window = await createApp({ before: (w) => { w.indexedDB = refuse('QuotaExceededError', 'The quota has been exceeded.'); } });
  d = window.document;
  assert.match(d.querySelector('.start-failure').textContent, /This device is out of space/);
});

await test('the Library shows the My Books header, Find, the view bar and the version in the bottom bar', async () => {
  const window = await createApp();
  const d = window.document;
  assert.strictEqual(d.title, 'My Books');
  assert.strictEqual(d.querySelector('.brand-name').textContent, 'My Books');
  assert.strictEqual(d.querySelector('.brand-tagline').textContent, 'Find. Read. Organize.');
  const manifest = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'manifest.webmanifest'), 'utf8'));
  assert.strictEqual(manifest.description, 'Find. Read. Organize.', 'the Home Screen app\'s description matches the header');
  assert.deepStrictEqual(Array.from(d.querySelectorAll('#librarySegmented .segment')).map((b) => b.textContent), ['All', 'Author', 'Category', 'Series']);
  assert.match(d.getElementById('versionLink').textContent, /^v\d+\.\d+\.\d+$/);
  assert.match(d.getElementById('versionLink').getAttribute('href'), /CHANGELOG\.md$/);
  assert.ok(d.getElementById('listContent').textContent.includes('No books yet'));
  assert.strictEqual(d.getElementById('sheet').hidden, true, 'a new library asks nothing');
  assert.strictEqual(d.getElementById('updateBar').hidden, true, 'no service worker here: no update bar');
  assert.ok(!d.getElementById('listContent').textContent.includes('Have a library in Safari?'), 'a browser tab gets no Home Screen hint');
});

await test('from the Home Screen, the empty Library says how to bring a Safari library across', async () => {
  const window = await createApp({ before: (w) => { w.matchMedia = (q) => ({ matches: q === '(display-mode: standalone)' }); } });
  const text = window.document.getElementById('listContent').textContent;
  assert.ok(text.includes('No books yet'));
  assert.ok(text.includes('Have a library in Safari? The Home Screen app keeps its own.'));
});

/**
 * A stand-in for navigator.serviceWorker: `controller` says whether a
 * version already runs this page, `waiting` whether a new one waits.
 * Returns it with the messages sent to the waiting worker.
 */
function fakeServiceWorker({ controller, waiting }) {
  const listeners = {};
  const posted = [];
  const worker = { state: 'installed', postMessage: (m) => posted.push(m), addEventListener() {} };
  const registration = { waiting: waiting ? worker : null, installing: null, update: async () => {}, addEventListener() {} };
  const sw = {
    controller: controller ? {} : null,
    register: async () => registration,
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    emit: (type, event) => (listeners[type] || []).forEach((fn) => fn(event || {})),
  };
  return { sw, posted };
}
const withServiceWorker = (fake) => ({ before: (w) => Object.defineProperty(w.navigator, 'serviceWorker', { value: fake.sw }) });

await test('a waiting new version shows "Update available" with its version; Restart tells it to take over; an older one isn\'t offered', async () => {
  const older = fakeServiceWorker({ controller: true, waiting: true });
  const before = await createApp(withServiceWorker(older));
  assert.strictEqual(JSON.stringify(older.posted), '[{"type":"version"}]');
  older.sw.emit('message', { data: { type: 'version', version: 'v1.0.0' } });
  assert.strictEqual(before.document.getElementById('updateBar').hidden, true, 'the previous version, served again for a moment, is never offered');

  const fake = fakeServiceWorker({ controller: true, waiting: true });
  const window = await createApp(withServiceWorker(fake));
  const d = window.document;
  assert.strictEqual(d.getElementById('updateBar').hidden, true, 'shown once the waiting version says which it is');
  assert.strictEqual(JSON.stringify(fake.posted), '[{"type":"version"}]');
  fake.sw.emit('message', { data: { type: 'version', version: 'v9.9.9' } });
  assert.strictEqual(d.getElementById('updateBar').hidden, false);
  assert.strictEqual(d.getElementById('updateDetail').textContent, 'v9.9.9 is ready.');
  d.getElementById('updateRestartBtn').click();
  assert.strictEqual(JSON.stringify(fake.posted), '[{"type":"version"},{"type":"skip-waiting"}]', 'Restart, and nothing before it, lets the new version in');
});

await test('the first install offers no update; another tab restarting into a new version does', async () => {
  const first = fakeServiceWorker({ controller: false, waiting: true });
  const window = await createApp(withServiceWorker(first));
  assert.strictEqual(window.document.getElementById('updateBar').hidden, true);
  first.sw.emit('controllerchange');
  assert.strictEqual(window.document.getElementById('updateBar').hidden, true, 'taking over a page it didn\'t run is not an update');

  const running = fakeServiceWorker({ controller: true, waiting: false });
  const other = await createApp(withServiceWorker(running));
  assert.strictEqual(other.document.getElementById('updateBar').hidden, true);
  running.sw.emit('controllerchange');
  assert.strictEqual(other.document.getElementById('updateBar').hidden, false);
});

await test('announcement banner shows until dismissed, and stays dismissed in this browser', async () => {
  const window = await createApp();
  const d = window.document;
  const banner = d.getElementById('announcement');
  assert.strictEqual(banner.hidden, false);
  assert.strictEqual(d.getElementById('announcementLink').getAttribute('href'), '/guide/');
  assert.strictEqual(d.getElementById('announcementLink').getAttribute('rel'), 'noopener');
  d.getElementById('announcementDismiss').click();
  assert.strictEqual(banner.hidden, true);
  assert.strictEqual(window.localStorage.getItem('book_library_dismissed_announcement'), '2026-12-mybooks-2');
  window.renderAnnouncement();
  assert.strictEqual(banner.hidden, true);
});

await test('pages carry a Content Security Policy and load nothing inline or from other sites', async () => {
  const landing = fs.readFileSync(path.join(APP_DIR, '..', 'index.html'), 'utf8');
  const readerHtml = fs.readFileSync(path.join(APP_DIR, 'reader.html'), 'utf8');
  // The website's text pages: each a folder with its index.html, so hosts serve /guide/ without a redirect.
  const sitePages = WEBSITE_PAGES.map((folder) => [folder, fs.readFileSync(path.join(APP_DIR, '..', folder, 'index.html'), 'utf8')]);
  // The README's headings as GitHub anchors them ("How it's built" -> how-its-built), for links into the README.
  const readme = fs.readFileSync(path.join(APP_DIR, '..', 'README.md'), 'utf8');
  const readmeAnchors = Array.from(readme.matchAll(/^#{1,6} (.+)$/gm), (m) => m[1].trim().toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-'));
  for (const [name, html] of [['app', HTML], ['landing', landing], ['reader', readerHtml]].concat(sitePages)) {
    for (const [, anchor] of html.matchAll(/href="https:\/\/github\.com\/CyberAdvisor\/MyBooks#([^"]+)"/g)) {
      assert.ok(readmeAnchors.includes(anchor), `${name}: the link to the README's #${anchor} names no heading there`);
    }
    const csp = (html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/) || [])[1];
    assert.ok(csp, name + ': no CSP meta tag');
    assert.match(csp, /default-src 'self'/, name);
    assert.doesNotMatch(csp, /unsafe-eval/, name);
    const website = name === 'landing' || WEBSITE_PAGES.includes(name);
    assert.match(csp, /script-src 'self';/, name + ': scripts only from the site');
    if (name !== 'reader') assert.doesNotMatch(csp, /unsafe-inline/, name + ': inline styles only on the reader page');
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc="(\/mybooks\/)?js\/)[^>]*>/, name + ': inline or third-party <script>');
    // GoatCounter: the pinned copy, served from the site, after counting.js; counts go to one address only.
    const scripts = Array.from(html.matchAll(/<script\b[^>]*\ssrc="([^"]+)"/g), (m) => m[1].replace(/\?v=[\d.]+$/, ''));
    const prefix = website ? '/mybooks/js/' : 'js/';
    assert.deepStrictEqual(scripts.slice(-2), [prefix + 'counting.js', prefix + 'goatcounter/count.js'], name + ': counting.js, then the pinned count.js, last');
    assert.ok(html.includes('<script data-goatcounter="https://mybooksfyi.goatcounter.com/count" async src="' + prefix + 'goatcounter/count.js'), name + ': counts go to mybooksfyi.goatcounter.com');
    assert.match(csp, /connect-src [^;]*https:\/\/mybooksfyi\.goatcounter\.com;/, name + ': may send counts to GoatCounter');
    assert.deepStrictEqual((csp.match(/https:\/\/[^\s;]+/g) || []).filter((a) => !/openlibrary|github/.test(a)), Array(csp.match(/goatcounter/g).length).fill('https://mybooksfyi.goatcounter.com'), name + ': no other outside address');
    assert.doesNotMatch(html, /\sstyle="/, name + ': style="" attribute');
    assert.doesNotMatch(html, /<style[\s>]/, name + ': <style> block');
    assert.doesNotMatch(html, /\ssrc="https?:\/\/|<link\b[^>]*\shref="https?:\/\//, name + ': resource from another site');
    for (const [folder] of sitePages) {
      if (website) assert.ok(html.includes(`href="/${folder}/"`), `${name}: links to /${folder}/ in the shared frame`);
    }
    // The shared footer credits the author and links to his site, and to the landing page's What's new section.
    if (website) {
      assert.ok(html.includes('A free &ldquo;My&rdquo; utility from <a href="https://michaellines.fyi/tools">Michael Lines</a>'), name + ': footer credit to michaellines.fyi');
      assert.ok(html.includes('<a href="/#new">What\'s new</a>'), name + ': footer links to What\'s new');
      assert.doesNotMatch(html, /href="\/#whats-coming"/, name + ': links to the old What\'s coming section');
    }
  }
  // Settings › About links to each page; Set Up Sync to Risks and limitations.
  const about = HTML.slice(HTML.indexOf('id="changelogLink"'), HTML.indexOf('</div>', HTML.indexOf('id="changelogLink"')));
  WEBSITE_PAGES.forEach((folder) => assert.ok(about.includes(`href="../${folder}/" target="_blank" rel="noopener"`), `Settings › About links to ../${folder}/`));
  // Settings › Free eBooks: five https sites, each in a new tab with no referrer sent.
  const free = HTML.slice(HTML.indexOf('id="freeBooksLinks"'), HTML.indexOf('</div>', HTML.indexOf('id="freeBooksLinks"')));
  const freeLinks = free.match(/<a [^>]*>/g) || [];
  assert.strictEqual(freeLinks.length, 5, 'Free eBooks lists five sites');
  freeLinks.forEach((a) => assert.match(a, /href="https:\/\/[^"]+" target="_blank" rel="noopener noreferrer"/, 'Free eBooks link: https, new tab, no referrer'));
  const setup = HTML.slice(HTML.indexOf('id="syncSetupView"'), HTML.indexOf('id="syncView"'));
  assert.ok(setup.includes('href="../limitations/"'), 'Set Up Sync links to Risks and limitations');
  const appCsp = HTML.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  assert.match(appCsp, /connect-src 'self' https:\/\/openlibrary\.org https:\/\/api\.github\.com https:\/\/gist\.githubusercontent\.com https:\/\/mybooksfyi\.goatcounter\.com;/, 'connect-src: the site, Open Library, GitHub (sync) and GoatCounter only');
  assert.doesNotMatch(HTML, /maximum-scale/, 'pinch-zoom stays on');
  assert.doesNotMatch(HTML, /(fill|stroke)="#/, 'colours come from style.css, not the markup');
  const appJs = fs.readFileSync(path.join(APP_DIR, 'js', 'app.js'), 'utf8');
  assert.doesNotMatch(appJs, /style="/, 'app.js renders a style="" attribute');
  assert.doesNotMatch(appJs, /innerHTML/, 'app.js builds elements, never HTML strings');
  const readerCsp = readerHtml.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  assert.match(readerCsp, /frame-src blob:;/, 'reader: book pages from blob: only');
  assert.match(readerCsp, /connect-src 'self' https:\/\/api\.github\.com https:\/\/gist\.githubusercontent\.com https:\/\/mybooksfyi\.goatcounter\.com;/, 'reader: the site, GitHub (sync) and GoatCounter only');
  const pinned = fs.readFileSync(path.join(APP_DIR, 'js', 'goatcounter', 'count.js'), 'utf8');
  assert.match(pinned, /released under the ISC license/, 'count.js keeps its licence header');
  assert.doesNotMatch(pinned, /location\.search,/, 'count.js never sends the page\'s query (PINNED.md)');
  const readerHead = readerHtml.split('</head>')[0];
  assert.match(readerHead, /<script src="js\/readertheme\.js\?v=[\d.]+"><\/script>/, 'reader: the theme is applied in <head>, before the first paint');
  assert.strictEqual(readerHtml.indexOf('<script'), readerHtml.indexOf('<script src="js/readertheme.js'), 'reader: the theme script runs before any other');
  const versions = new Set(HTML.match(/\?v=[\d.]+/g).concat(readerHtml.match(/\?v=[\d.]+/g)));
  assert.strictEqual(versions.size, 1, 'every ?v= is the same version');
  assert.strictEqual(Array.from(versions)[0], '?v=' + appJs.match(/APP_VERSION = 'v([\d.]+)'/)[1], '?v= matches APP_VERSION');

  // Questions and ideas go to r/mybooksfyi, as My Shows' go to r/myshows: from Settings, every website footer and the README.
  const COMMUNITY = 'https://www.reddit.com/r/mybooksfyi/';
  const community = new JSDOM(HTML).window.document.querySelector(`a.settings-row[href="${COMMUNITY}"]`);
  assert.ok(community, 'Settings links to r/mybooksfyi');
  assert.strictEqual([community.querySelector('.settings-label').textContent, community.querySelector('.settings-value').textContent].join(' · '), 'Questions and ideas · r/mybooksfyi', 'Settings: the row reads Questions and ideas, r/mybooksfyi');
  assert.strictEqual(community.getAttribute('target'), '_blank', 'Settings: r/mybooksfyi opens in a new tab');
  assert.strictEqual(community.getAttribute('rel'), 'noopener', 'Settings: r/mybooksfyi opens with noopener');
  for (const [name, html] of [['landing', landing]].concat(sitePages)) {
    const help = (html.match(/<h2>Help<\/h2>([\s\S]*?)<\/div>/) || [])[1] || '';
    assert.ok(help.includes(`<a href="${COMMUNITY}">r/mybooksfyi on Reddit</a>`), name + ': the footer\'s Help links to r/mybooksfyi');
  }
  assert.ok(readme.includes(`[r/mybooksfyi](${COMMUNITY})`), 'README links to r/mybooksfyi');

  // The service worker keeps exactly what the page loads, under the same version.
  const sw = require('./sw.js');
  assert.strictEqual(sw.VERSION, appJs.match(/APP_VERSION = '([^']+)'/)[1], 'sw.js VERSION matches APP_VERSION');
  const intro = readme.split(/\r?\n/).slice(1).filter(line => line.trim());
  assert.strictEqual(intro[0],
    `**Current version ${sw.VERSION.slice(1)}**`, 'README version below the title matches the app');
  assert.strictEqual(intro[1], '[View changelog](CHANGELOG.md)', 'README changelog link below the version');
  assert.ok(fs.statSync(path.join(APP_DIR, '..', 'CHANGELOG.md')).isFile());
  // Every website page's footer shows the current version, as My Tasks' does.
  for (const [name, html] of [['landing', landing]].concat(sitePages)) {
    const shown = (html.match(/<a class="version" href="\/#new"[^>]*>v<span class="site-version-number">([\d.]+)<\/span><\/a>/) || [])[1];
    assert.strictEqual('v' + shown, appJs.match(/APP_VERSION = '([^']+)'/)[1], name + ': the footer shows the current APP_VERSION');
  }
  const pageFiles = Array.from((HTML + readerHtml).matchAll(/\s(?:src|href)="((?:js\/|style\.css|manifest|icons\/)[^"]*)"/g), (m) => m[1]);
  assert.ok(sw.appFiles(sw.VERSION).includes('reader'), 'sw.js keeps the reader page');
  const readerJs = fs.readFileSync(path.join(APP_DIR, 'js', 'reader.js'), 'utf8');
  Array.from(readerJs.matchAll(/from '\.\/([^']+)'/g), (m) => 'js/' + m[1]).forEach((f) => assert.ok(sw.appFiles(sw.VERSION).includes(f), `sw.js doesn't keep ${f}`));
  ['view', 'epub', 'paginator'].forEach((n) => {
    const text = fs.readFileSync(path.join(APP_DIR, 'js', 'foliate', n + '.js'), 'utf8');
    Array.from(text.matchAll(/(?:from |import\()'\.\/([^']+)'/g), (m) => m[1])
      .filter((f) => !/^(comic-book|fb2|pdf|mobi|search|tts|vendor\/fflate)\.js$/.test(f)) // other formats, search and speech: never used
      .forEach((f) => assert.ok(fs.existsSync(path.join(APP_DIR, 'js', 'foliate', f)), `foliate ${n}.js imports ${f}, which is missing`));
  });
  pageFiles.forEach((f) => assert.ok(sw.appFiles(sw.VERSION).includes(f), `sw.js doesn't keep ${f}`));
  // A page asked for without .html (the reader) is its .html file, as the hosts serve it.
  const fileOf = (f) => { const name = f.split('?')[0]; return path.extname(name) ? name : name + '.html'; };
  sw.appFiles(sw.VERSION).filter((f) => f !== './').forEach((f) => assert.ok(fs.existsSync(path.join(APP_DIR, fileOf(f))), `${f} is missing`));
  const manifest = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'manifest.webmanifest'), 'utf8'));
  manifest.icons.forEach((icon) => assert.ok(sw.appFiles(sw.VERSION).includes(icon.src), `sw.js doesn't keep ${icon.src}`));
});

// ---------- Database version 3: upgrades from versions 1 and 2 ----------

await test('upgrade from a version-1 library: backup offered once, statuses mapped, ids and change times added, nothing else changed', async () => {
  const factory = await v1Factory([
    v1Book({ title: 'Dune', author: 'Frank Herbert', status: 'To Read', rating: 5, notes: 'keep me' }),
    v1Book({ title: 'Emma', author: 'Jane Austen', status: 'Waiting' }),
    v1Book({ title: 'Sapiens', author: 'Yuval Noah Harari', status: 'Shelved', source: ['Library', 'Personal'] }),
    v1Book({ title: 'Foundation', author: 'Isaac Asimov', status: 'Read' }),
  ]);
  const window = await createApp({ factory });
  const d = window.document;
  assert.strictEqual(d.getElementById('sheet').hidden, false);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Back up your library first');

  clickSheetButton(window, 'Back Up Now');
  assert.strictEqual(window.document.getElementById('sheetTitle').textContent, 'Check your backup');
  assert.ok((await window.db.peekStoredLibrary()).version < 3, 'upgrade waits for confirmation');
  clickSheetButton(window, 'Continue Upgrade');
  await wait(30);
  assert.strictEqual(window.downloads.length, 1);
  const saved = JSON.parse(await window.downloads[0].text());
  assert.ok(Array.isArray(saved) && saved.length === 4 && saved[0].status === 'To Read', 'the backup is the library as it was, before the upgrade');

  const books = await window.db.getAllBooks();
  const byTitle = Object.fromEntries(books.map((b) => [b.title, b]));
  assert.deepStrictEqual(
    ['Dune', 'Emma', 'Sapiens', 'Foundation'].map((t) => byTitle[t].status),
    ['Next Up', 'Unread', 'Unread', 'Read']
  );
  assert.strictEqual(byTitle.Sapiens.source, 'Library', 'an old array source keeps its first value');
  assert.strictEqual(byTitle.Dune.rating, 5);
  assert.strictEqual(byTitle.Dune.notes, 'keep me');
  assert.strictEqual(byTitle.Foundation.finished, '', 'a book read before Finished existed has none');
  assert.strictEqual(new Set(books.map((b) => b.uid)).size, 4, 'every book gets its own uid');
  assert.ok(books.every((b) => !Number.isNaN(Date.parse(b.modifiedAt))));
  assert.ok(d.getElementById('listContent').textContent.includes('Dune'));

  const conn = await window.db.openDB();
  assert.strictEqual(conn.version, 3);
  assert.ok(conn.objectStoreNames.contains('epubs'));

  const again = await createApp({ factory });
  assert.strictEqual(again.document.getElementById('sheet').hidden, true, 'asked once: an upgraded library is not asked again');
});

await test('version 2 upgrade backs up positions, splits file storage and leaves position-only records intact', async () => {
  const factory = new IDBFactory();
  const stamp = '2026-01-01T00:00:00.000Z';
  const hash = 'a'.repeat(64);
  await new Promise((resolve, reject) => {
    const req = factory.open('book_library', 2);
    req.onupgradeneeded = () => {
      const books = req.result.createObjectStore('books', { keyPath: 'id', autoIncrement: true });
      const copies = req.result.createObjectStore('epubs', { keyPath: 'bookId' });
      for (const id of [1, 2]) {
        books.add(v1Book({ id, title: 'Volume ' + id, author: 'Test', uid: 'volume-' + id, status: 'Reading',
          modifiedAt: stamp, epubHash: hash, epubName: 'book.epub', epubSize: 3 }));
        copies.add({ bookId: id, bytes: id === 1 ? new Uint8Array([9, 8, 7]).buffer : null, hash, name: 'book.epub',
          size: 3, cfi: 'epubcfi(/6/2)', fraction: 0.3, chapter: 'Introduction', positionAt: stamp });
      }
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
  const window = await createApp({ factory });
  assert.strictEqual(window.document.getElementById('sheetTitle').textContent, 'Back up your library first');
  clickSheetButton(window, 'Back Up Now');
  assert.strictEqual(window.document.getElementById('sheetTitle').textContent, 'Check your backup');
  assert.ok((await window.db.peekStoredLibrary()).version < 3, 'upgrade waits for confirmation');
  clickSheetButton(window, 'Continue Upgrade');
  await wait(50);
  const backup = JSON.parse(await window.downloads[0].text());
  assert.strictEqual(backup.books.length, 2);
  assert.strictEqual(backup.positions.length, 2);
  assert.ok(!JSON.stringify(backup).includes('"bytes"'));
  const { allRecords, copies } = await window.db.snapshot();
  assert.strictEqual(allRecords.length, 2);
  assert.ok(copies.every((copy) => !('bytes' in copy) && !('blob' in copy) && copy.positionAt === stamp));
  assert.deepStrictEqual(Array.from(copies, (c) => c.hasFile), [true, false]);
  assert.strictEqual((await window.db.getEpub(2)).bytes, null);
  await window.db.saveReadingPosition(1, { cfi: 'epubcfi(/6/4)', fraction: 0.5, chapter: 'Middle' });
  assert.deepStrictEqual(Array.from(new Uint8Array((await window.db.getEpub(1)).bytes)), [9, 8, 7]);
  const again = await createApp({ factory });
  assert.strictEqual(again.document.getElementById('sheet').hidden, true);
  assert.strictEqual((await again.db.getEpubMetadata(1)).fraction, 0.5);
  await again.db.removeEpubCopy(1);
  assert.strictEqual((await again.db.getEpub(1)).bytes, null);
  assert.strictEqual((await again.db.getEpubMetadata(1)).fraction, 0.5);
});

await test('a different EPUB linked remotely leaves the local file intact until explicit unlink or deletion', async () => {
  const window = await createApp();
  const db = window.db;
  const info = { name: 'a.epub', size: 1, hash: 'a'.repeat(64) };
  const id = await db.addBookWithEpub({ ...db.emptyBook(), title: 'Original', author: 'Test' }, new Uint8Array([99]).buffer, info);
  const current = await db.getBook(id);
  await wait(5);
  const stamp = new Date().toISOString();
  const remote = window.records.applyChanges(current, { epubHash: 'b'.repeat(64), epubName: 'b.epub' }, stamp);
  const parsed = window.sync.parseContent(window.sync.buildContent([remote], stamp, [])).parsed;
  await db.mergeLibrary(parsed, false, false);
  assert.strictEqual((await db.getBook(id)).epubHash, remote.epubHash);
  const local = await db.getEpub(id);
  assert.strictEqual(local.hash, info.hash);
  assert.deepStrictEqual(Array.from(new Uint8Array(local.bytes)), [99]);
  await db.unlinkEpub(id);
  assert.strictEqual(await db.getEpub(id), null);
});

await test('a stale reader cannot overwrite a replacement file, and a failed position write rolls back replacement', async () => {
  const window = await createApp();
  const db = window.db;
  const info = { name: 'a.epub', size: 1, hash: 'a'.repeat(64) };
  const id = await db.addBookWithEpub({ ...db.emptyBook(), title: 'Original', author: 'Test' }, new Uint8Array([99]).buffer, info);
  const place = { cfi: 'epubcfi(/6/4)', fraction: 0.4, chapter: 'Middle' };
  await db.saveReadingPosition(id, place, info.hash);
  const stamp = (await db.getEpubMetadata(id)).positionAt;
  await wait(5);
  await db.saveReadingPosition(id, place, info.hash);
  assert.strictEqual((await db.getEpubMetadata(id)).positionAt, stamp, 'no redundant timestamp');
  const { allRecords, copies } = await db.snapshot();
  const parsed = window.sync.parseContent(window.sync.buildContent(allRecords, new Date().toISOString(), copies)).parsed;
  await db.attachEpub(id, new Uint8Array([77]).buffer, { ...info, hash: 'b'.repeat(64) });
  await assert.rejects(db.saveReadingPosition(id, { ...place, cfi: 'epubcfi(/6/8)' }, info.hash), /linked EPUB changed/);
  assert.strictEqual((await db.getEpubMetadata(id)).cfi, place.cfi, 'confirmed file replacement retains the old place');
  const conn = await db.openDB();
  // Abort the transaction after both old stores have been cleared and the new book inserted.
  const transaction = conn.transaction.bind(conn);
  conn.transaction = (...args) => {
    const tx = transaction(...args);
    const store = tx.objectStore('epubs');
    const put = store.put.bind(store);
    store.put = (row) => {
      const req = put(row);
      req.onsuccess = () => tx.abort();
      return req;
    };
    return tx;
  };
  try { await assert.rejects(db.mergeLibrary(parsed, true)); } finally { conn.transaction = transaction; }
  assert.strictEqual((await db.getBook(id)).epubHash, 'b'.repeat(64));
  assert.deepStrictEqual(Array.from(new Uint8Array((await db.getEpub(id)).bytes)), [77]);
  const result = await db.mergeLibrary(parsed, true);
  const restored = (await db.getAllBooks())[0];
  assert.deepStrictEqual(Array.from(result.moved), [restored.id]);
  const copy = await db.getEpub(restored.id);
  assert.strictEqual(copy.cfi, place.cfi);
  assert.strictEqual(copy.bytes, null);
});

await test('an aborted upgrade leaves the old library intact and the next attempt upgrades once', async () => {
  const factory = await v1Factory(Array.from({ length: 500 }, (_, i) => v1Book({ title: 'Story ' + i, author: 'Test' })));
  const open = factory.open.bind(factory);
  factory.open = (name, version) => {
    const req = open(name, version);
    if (name === 'book_library' && version === 3) {
      req.addEventListener('upgradeneeded', () => {
        const tx = req.transaction;
        tx.objectStore('books').get(1).onsuccess = () => tx.abort();
      });
    }
    return req;
  };
  const window = await createApp({ factory });
  clickSheetButton(window, 'Continue Without a Backup');
  await waitFor(() => window.document.getElementById('startRetryBtn'));
  const old = await window.db.peekStoredLibrary();
  assert.strictEqual(old.version, 1);
  assert.ok(old.books.every((b) => !b.uid && b.status === 'To Read'));
  factory.open = open;
  const upgraded = await window.db.getAllBooks();
  assert.strictEqual(upgraded.length, 500);
  assert.strictEqual(new Set(upgraded.map((book) => book.uid)).size, 500);
  assert.ok(upgraded.every((book) => book.status === 'Next Up'));
});

await test('upgrade: Continue Without a Backup upgrades without a download', async () => {
  const factory = await v1Factory([v1Book({ title: 'Dune', author: 'Frank Herbert' })]);
  const window = await createApp({ factory });
  clickSheetButton(window, 'Continue Without a Backup');
  await wait(30);
  assert.strictEqual(window.downloads.length, 0);
  assert.strictEqual((await window.db.getAllBooks())[0].status, 'Next Up');
});

await test('upgrade waits for another tab: "Close other My Books tabs", then carries on once it closes', async () => {
  const factory = await v1Factory([]);
  const oldTab = await new Promise((resolve) => { const r = factory.open('book_library', 1); r.onsuccess = () => resolve(r.result); });
  const window = await createApp({ factory });
  const d = window.document;
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Close other My Books tabs');
  assert.strictEqual(d.getElementById('sheet').hidden, false);
  oldTab.close();
  await wait(30);
  assert.strictEqual(d.getElementById('sheet').hidden, true);
  assert.ok(d.getElementById('listContent').textContent.includes('No books yet'));
});

await test('a newer version in another tab: this tab lets the database go and says "My Books was updated"', async () => {
  const factory = new IDBFactory();
  const window = await createApp({ factory });
  await new Promise((resolve) => { const r = factory.open('book_library', 4); r.onsuccess = () => { r.result.close(); resolve(); }; });
  const d = window.document;
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'My Books was updated');
  assert.deepStrictEqual(Array.from(d.querySelectorAll('#sheetButtons button')).map((b) => b.textContent), ['Reload']);
});

// ---------- Add Book: search -> preview -> add/cancel ----------

await test('search renders matches (with year) and a match opens a read-only preview; Add saves it as Unread', async () => {
  const window = await createApp();
  const d = window.document;
  window.api.findMatches = async () => ([
    { source: 'openlibrary', title: 'Orphans of the Sky', author: 'Robert A. Heinlein', synopsis: '', category: 'Science Fiction', year: 1963, coverUrl: 'https://covers.example/1.jpg', workKey: '/works/OL1W' },
    { source: 'openlibrary', title: 'Orphans of the Sky (Illustrated)', author: 'Robert A. Heinlein', synopsis: 'Illustrated edition.', category: 'Science Fiction', year: null, coverUrl: '', workKey: '/works/OL2W' },
  ]);
  window.api.enrichMatchSynopsis = async (m) => (m.synopsis ? m : Object.assign({}, m, { synopsis: 'Generation-ship classic.' }));

  d.getElementById('navAdd').click();
  assert.ok(d.getElementById('addView').classList.contains('active'));
  assert.ok(d.getElementById('navAdd').classList.contains('active'));
  d.getElementById('addSearchTitle').value = 'Orphans of the Sky';
  await window.searchAddMatches();
  await wait();

  const items = d.querySelectorAll('#addMatchResults .match-item');
  assert.strictEqual(items.length, 2);
  assert.strictEqual(items[0].querySelector('.cover').style.backgroundImage, 'url("https://covers.example/1.jpg")');
  assert.strictEqual(items[1].querySelector('.cover').style.backgroundImage, '');
  assert.strictEqual(items[0].querySelector('.match-source-tag').textContent, '1963 · via Open Library');
  assert.strictEqual(items[1].querySelector('.match-source-tag').textContent, 'via Open Library');

  items[0].click();
  await wait();
  assert.ok(d.getElementById('detailView').classList.contains('active'));
  assert.strictEqual(d.getElementById('previewNavRow').style.display, 'flex');
  assert.strictEqual(d.getElementById('viewNavRow').style.display, 'none');
  assert.strictEqual(d.getElementById('detailNotesGroup').style.display, 'none');
  assert.strictEqual(d.getElementById('detailActionsGroup').style.display, 'none');
  assert.strictEqual(d.getElementById('detailBookActions').style.display, 'none');
  assert.ok(d.getElementById('detailTitle').textContent.includes('Orphans of the Sky'));
  assert.ok(d.getElementById('detailSynopsis').textContent.includes('Generation-ship classic'));
  assert.strictEqual((await window.db.getAllBooks()).length, 0);

  d.getElementById('previewBackBtn').click();
  assert.ok(d.getElementById('addView').classList.contains('active'));
  assert.strictEqual(d.querySelectorAll('#addMatchResults .match-item').length, 2, 'match list survives cancel');

  d.querySelectorAll('#addMatchResults .match-item')[0].click();
  await wait();
  d.getElementById('previewAddBtn').click();
  await wait();

  const allBooks = await window.db.getAllBooks();
  assert.strictEqual(allBooks.length, 1);
  assert.strictEqual(allBooks[0].title, 'Orphans of the Sky');
  assert.strictEqual(allBooks[0].category, 'Science Fiction');
  assert.strictEqual(allBooks[0].status, 'Unread');
  assert.ok(allBooks[0].uid);
  assert.ok(d.getElementById('listView').classList.contains('active'));
  assert.strictEqual(d.getElementById('addSearchTitle').value, '');
});

await test('"Add Without a Match" goes straight into edit mode with the typed title/author', async () => {
  const window = await createApp();
  const d = window.document;
  d.getElementById('navAdd').click();
  d.getElementById('addSearchTitle').value = 'My Own Notes';
  d.getElementById('addSearchAuthor').value = 'Me';
  d.getElementById('addBlankBtn').click();
  await wait();

  assert.ok(d.getElementById('detailView').classList.contains('active'));
  assert.strictEqual(d.getElementById('editNavRow').style.display, 'flex');
  assert.strictEqual(d.getElementById('editTitle').value, 'My Own Notes');
  const books = await window.db.getAllBooks();
  assert.strictEqual(books.length, 1);
  assert.strictEqual(books[0].status, 'Unread');
});

// ---------- api.js: search failure handling (network/HTTP errors, distinct from zero results) ----------

await test('api.searchOpenLibrary throws (not resolves to []) on a non-ok HTTP response', async () => {
  const window = await createApp();
  window.fetch = async () => ({ ok: false, status: 503 });
  await assert.rejects(() => window.api.searchOpenLibrary('Dune', ''), /503/);
});

await test('api.searchOpenLibrary throws (not resolves to []) on a network/fetch failure', async () => {
  const window = await createApp();
  window.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(() => window.api.searchOpenLibrary('Dune', ''));
});

await test('Add Book search shows a distinct failure message on HTTP 503, not "No matches found"', async () => {
  const window = await createApp();
  const d = window.document;
  window.fetch = async () => ({ ok: false, status: 503 });
  d.getElementById('navAdd').click();
  d.getElementById('addSearchTitle').value = 'Dune';
  await window.searchAddMatches();
  await wait();
  const text = d.getElementById('addMatchResults').textContent;
  assert.ok(text.includes('503'), 'the HTTP status should surface in the message: ' + text);
  assert.ok(!text.includes('No matches found'));
});

await test('Refresh from Online Sources shows a distinct alert on search failure, not "No matches found"', async () => {
  const window = await createApp();
  const d = window.document;
  window.fetch = async () => { throw new TypeError('Failed to fetch'); };
  let alertMessage = null;
  window.alert = (msg) => { alertMessage = msg; };
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A' }));
  await window.openDetail(id);
  d.getElementById('refreshOnlineBtn').click();
  await wait();
  assert.ok(alertMessage && !alertMessage.includes('No matches found'));
  assert.strictEqual(d.getElementById('refreshMatchesNavRow').style.display, 'none');
});

// ---------- Book page and Edit ----------

await test('Book page: details in order, Finished only when set, the status button, notes placeholder', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert', status: 'Next Up', rating: 4 }));
  await window.openDetail(id);
  const labels = () => Array.from(d.querySelectorAll('#detailFields .field-label')).map((x) => x.textContent);
  assert.deepStrictEqual(labels(), ['Series', 'Category', 'Status', 'Rating', 'Source', 'EPUB']);
  assert.strictEqual(d.querySelector('#detailFields .stars').textContent, '★★★★☆');
  assert.strictEqual(d.getElementById('detailStatusBadge').textContent, 'Next Up');
  assert.deepStrictEqual(bookButtons(d), ['Read Now']);
  assert.ok(d.getElementById('detailNotes').classList.contains('empty'));

  clickBookButton(d, 'Read Now');
  await wait();
  assert.strictEqual((await window.db.getBook(id)).status, 'Reading');
  assert.strictEqual(window.openedReader, undefined, 'no EPUB here: Read Now doesn\'t open the reader');
  assert.deepStrictEqual(bookButtons(d), ['Mark Read']);

  clickBookButton(d, 'Mark Read');
  await wait();
  const read = await window.db.getBook(id);
  assert.strictEqual(read.status, 'Read');
  assert.strictEqual(read.finished, window.records.localDateString(), 'Mark Read sets Finished to today');
  assert.deepStrictEqual(bookButtons(d), ['Next Up'], 'Read gets Next Up');
  assert.deepStrictEqual(labels(), ['Series', 'Category', 'Status', 'Rating', 'Source', 'EPUB', 'Finished']);
});

await test('Unread: the Book page button moves the book to Next Up', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A' }));
  await window.openDetail(id);
  assert.deepStrictEqual(bookButtons(d), ['Next Up']);
  clickBookButton(d, 'Next Up');
  await wait();
  assert.strictEqual((await window.db.getBook(id)).status, 'Next Up');
});

await test('editing and saving persists every field, including a pasted cover image and a Finished date', async () => {
  const window = await createApp();
  const d = window.document;
  let resizeCalls = 0;
  window.resizeImageToDataUrl = async () => { resizeCalls++; return `data:image/jpeg;base64,FAKE${resizeCalls}`; };

  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Other', author: 'X', category: 'Fantasy', source: 'Kobo' }));
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Draft', author: 'Someone' }));
  await window.openDetail(id);
  await window.enterEditMode();
  assert.ok(d.getElementById('editCover').classList.contains('no-cover'));
  assert.ok(Array.from(d.getElementById('editCategory').options).some((o) => o.value === 'Fantasy'), 'categories other books use are offered');

  d.getElementById('editTitle').value = 'Final Title';
  d.getElementById('editAuthor').value = 'Final Author';
  d.getElementById('editSeries').value = 'A Series';
  d.getElementById('editSeriesNumber').value = '2';
  d.getElementById('editCategory').value = 'Fantasy';
  d.getElementById('editStatus').value = 'Read';
  d.getElementById('editFinished').value = '2026-11-30';
  d.getElementById('editRating').value = '4';
  d.getElementById('editSource').value = 'Kobo';
  d.getElementById('editSynopsis').value = '<p>A synopsis.</p>';
  d.getElementById('editNotes').value = 'Some notes.';

  const pasteEvent = new window.Event('paste', { bubbles: true, cancelable: true });
  pasteEvent.clipboardData = { items: [{ type: 'image/png', getAsFile: () => new window.File(['x'], 'p.png', { type: 'image/png' }) }] };
  d.getElementById('editCover').dispatchEvent(pasteEvent);
  await wait();
  assert.ok(!d.getElementById('editCover').classList.contains('no-cover'));

  d.getElementById('editDoneBtn').click();
  await wait();

  const saved = await window.db.getBook(id);
  assert.deepStrictEqual(
    [saved.title, saved.author, saved.series, saved.seriesNumber, saved.category, saved.status, saved.finished, saved.rating, saved.source, saved.synopsis, saved.notes, saved.coverUrl],
    ['Final Title', 'Final Author', 'A Series', 2, 'Fantasy', 'Read', '2026-11-30', 4, 'Kobo', 'A synopsis.', 'Some notes.', 'data:image/jpeg;base64,FAKE1']
  );
});

await test('Edit: Status set to Read with Finished untouched gets today; Finished stays when Status leaves Read', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A', status: 'Reading' }));
  await window.openDetail(id);
  await window.enterEditMode();
  d.getElementById('editStatus').value = 'Read';
  d.getElementById('editDoneBtn').click();
  await wait();
  const today = window.records.localDateString();
  assert.strictEqual((await window.db.getBook(id)).finished, today);

  await window.enterEditMode();
  assert.strictEqual(d.getElementById('editFinished').value, today);
  d.getElementById('editStatus').value = 'Reading';
  d.getElementById('editDoneBtn').click();
  await wait();
  const after = await window.db.getBook(id);
  assert.deepStrictEqual([after.status, after.finished], ['Reading', today]);
});

await test('uploading a cover photo via the file input also persists', async () => {
  const window = await createApp();
  const d = window.document;
  window.resizeImageToDataUrl = async () => 'data:image/jpeg;base64,UPLOADED';
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A' }));
  await window.openDetail(id);
  await window.enterEditMode();
  const file = new window.File(['bytes'], 'cover.jpg', { type: 'image/jpeg' });
  Object.defineProperty(d.getElementById('editCoverFileInput'), 'files', { value: [file], configurable: true });
  d.getElementById('editCoverFileInput').dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait();
  d.getElementById('editDoneBtn').click();
  await wait();
  assert.strictEqual((await window.db.getBook(id)).coverUrl, 'data:image/jpeg;base64,UPLOADED');
});

await test('pasting non-image clipboard content is a no-op', async () => {
  const window = await createApp();
  const d = window.document;
  let resizeCalls = 0;
  window.resizeImageToDataUrl = async () => { resizeCalls++; return 'data:x'; };
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A' }));
  await window.openDetail(id);
  await window.enterEditMode();
  const evt = new window.Event('paste', { bubbles: true, cancelable: true });
  evt.clipboardData = { items: [{ type: 'text/plain', getAsFile: () => null }] };
  d.getElementById('editCover').dispatchEvent(evt);
  await wait();
  assert.strictEqual(resizeCalls, 0);
  assert.ok(d.getElementById('editCover').classList.contains('no-cover'));
});

await test('a cover address with quotes in it is quoted safely in every place it is shown', async () => {
  const window = await createApp();
  const d = window.document;
  const tricky = 'https://covers.example/a"b\').jpg';
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A', coverUrl: tricky }));
  await window.renderListView();
  const expected = `url(${JSON.stringify(tricky)})`;
  assert.strictEqual(d.querySelector(`.row[data-book-id="${id}"] .cover`).style.backgroundImage, expected);
  await window.openDetail(id);
  await window.enterEditMode();
  assert.strictEqual(d.getElementById('editCover').style.backgroundImage, expected);
});

await test('Source select: the values books use (no built-ins), then "+ Add new source…", which adds and selects a value', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'P', author: 'B', source: 'Paper' }));
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A' }));
  await window.openDetail(id);
  await window.enterEditMode();
  const options = () => Array.from(d.getElementById('editSource').options).map((o) => o.textContent);
  assert.deepStrictEqual(options(), ['—', 'Paper', '+ Add new source…']);

  window.prompt = () => 'audible';
  d.getElementById('editSource').value = '__add_new_source__';
  d.getElementById('editSource').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.strictEqual(d.getElementById('editSource').value, 'audible');
  window.prompt = () => 'paper';
  d.getElementById('editSource').value = '__add_new_source__';
  d.getElementById('editSource').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.strictEqual(d.getElementById('editSource').value, 'Paper', 'an existing value is reused, whatever its letter case');
  d.getElementById('editDoneBtn').click();
  await wait();
  assert.strictEqual((await window.db.getBook(id)).source, 'Paper');
});

await test('Edit: "+ Add new category…" adds and selects it; cancelling it selects the blank option', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Draft', author: 'Someone' }));
  await window.openDetail(id);
  await window.enterEditMode();
  const select = d.getElementById('editCategory');

  window.prompt = () => null;
  select.value = '__add_new_category__';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.strictEqual(select.value, '');

  window.prompt = () => 'Poetry';
  select.value = '__add_new_category__';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.strictEqual(select.value, 'Poetry');
  d.getElementById('editDoneBtn').click();
  await wait();
  assert.strictEqual((await window.db.getBook(id)).category, 'Poetry');
});

await test('Cancel discards unsaved edits', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Original', author: 'A' }));
  await window.openDetail(id);
  await window.enterEditMode();
  d.getElementById('editTitle').value = 'Changed but not saved';
  d.getElementById('editCancelBtn').click();
  await wait();
  assert.strictEqual((await window.db.getBook(id)).title, 'Original');
  assert.strictEqual(d.getElementById('viewNavRow').style.display, 'flex');
});

await test('Delete Book leaves a tombstone, not the book, and returns to the Library', async () => {
  const window = await createApp();
  const d = window.document;
  window.confirm = () => true;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A' }));
  await window.openDetail(id);
  d.getElementById('deleteBookBtn').click();
  await wait();
  assert.strictEqual(await window.db.getBook(id), null);
  assert.strictEqual((await window.db.getAllBooks()).length, 0);
  const [tomb] = await window.db.getAllRecords();
  assert.deepStrictEqual(Object.keys(tomb).sort(), ['deleted', 'deletedAt', 'id', 'modifiedAt', 'uid']);
  assert.ok(d.getElementById('listView').classList.contains('active'));
});

// ---------- EPUBs on the Book page and the buttons that open the reader ----------

await test('Add EPUB… keeps the file on this device and links it; Read Now then opens the reader', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert', status: 'Next Up' }));
  await window.openDetail(id);
  const epubText = () => d.getElementById('epubRow').querySelector('.field-value').textContent;
  assert.strictEqual(epubText(), 'No EPUBAdd EPUB…');

  await pickEpub(window, epubFile('dune.epub', 'one'));
  const book = await window.db.getBook(id);
  assert.deepStrictEqual([book.epubName, book.epubSize], ['dune.epub', epubFile('dune.epub', 'one').size]);
  assert.match(book.epubHash, /^[0-9a-f]{64}$/);
  const copy = await window.db.getEpub(id);
  assert.strictEqual(copy.hash, book.epubHash);
  assert.ok(copy.bytes instanceof window.ArrayBuffer || copy.bytes instanceof ArrayBuffer, 'the file is kept as bytes, not a Blob');
  assert.strictEqual(Buffer.from(copy.bytes).toString(), await epubFile('dune.epub', 'one').text(), 'the file itself is kept');
  assert.strictEqual(copy.blob, undefined);
  assert.strictEqual(epubText(), 'On this device', 'no button once the file is here');

  clickBookButton(d, 'Read Now');
  await wait();
  assert.strictEqual((await window.db.getBook(id)).status, 'Reading');
  assert.strictEqual(window.openedReader, id, 'Next Up with its EPUB here: Read Now moves it to Reading and opens the reader');

  await window.openDetail(id);
  assert.deepStrictEqual(bookButtons(d), ['Read Now', 'Mark Read'], 'Reading with its EPUB here: both, side by side');
  window.openedReader = undefined;
  clickBookButton(d, 'Read Now');
  await wait();
  assert.strictEqual(window.openedReader, id);
  assert.strictEqual((await window.db.getBook(id)).status, 'Reading', 'Read Now on Reading changes nothing else');
});

await test('book pages lose their scripts, handlers and javascript: links before they are shown', async () => {
  const window = await createApp();
  const clean = (text, type) => window.epubs.cleanPage(text, type, window.DOMParser, new window.XMLSerializer());
  const xhtml = '<html xmlns="http://www.w3.org/1999/xhtml"><head><script>bad()</script><meta http-equiv="refresh" content="0;url=x"/></head>'
    + '<body onload="bad()"><p onclick="bad()">Text</p><a href=" javascript:bad()">link</a><a href="ch2.xhtml">next</a><img src="c.jpg" onerror="bad()"/></body></html>';
  const out = clean(xhtml, 'application/xhtml+xml');
  assert.doesNotMatch(out, /script|onload|onclick|onerror|javascript:|refresh/i);
  assert.match(out, /<p>Text<\/p>/);
  assert.match(out, /href="ch2.xhtml"/, 'ordinary links stay');
  assert.match(out, /src="c.jpg"/);
  const html = clean('<!DOCTYPE html><html><body><script>bad()</script><p>Hi</p></body></html>', 'text/html');
  assert.doesNotMatch(html, /script/);
  assert.match(html, /<p>Hi<\/p>/);
  const svg = clean('<svg xmlns="http://www.w3.org/2000/svg"><script>bad()</script><a href="javascript:bad()"><rect onmouseover="bad()"/></a></svg>', 'image/svg+xml');
  assert.doesNotMatch(svg, /script|onmouseover|javascript:/);
  const plain = '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Nothing to remove</p></body></html>';
  assert.strictEqual(clean(plain, 'application/xhtml+xml'), plain, 'a clean page comes back as it was');
  assert.strictEqual(clean('p { color: red }', 'text/css'), 'p { color: red }', 'other types are left alone');
  assert.strictEqual(clean('<p>broken', 'application/xhtml+xml'), '<p>broken', 'a page that doesn\'t parse is shown as an error, which runs nothing');
});

await test('Library rows: Reading with its EPUB here gets Read Now (opens the reader); without, Mark Read', async () => {
  const window = await createApp();
  const d = window.document;
  const withEpub = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Here', author: 'A', status: 'Reading' }));
  const without = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Elsewhere', author: 'B', status: 'Reading' }));
  await window.db.attachEpub(withEpub, await epubFile('here.epub').arrayBuffer(), { name: 'here.epub', size: 10, hash: 'a'.repeat(64) });
  await window.renderListView();
  const button = (id) => d.querySelector(`.row[data-book-id="${id}"] .row-action-btn`);
  assert.strictEqual(button(withEpub).textContent, 'Read Now');
  assert.strictEqual(button(without).textContent, 'Mark Read');
  button(withEpub).click();
  await wait();
  assert.strictEqual(window.openedReader, withEpub);
  assert.strictEqual((await window.db.getBook(withEpub)).status, 'Reading');
});

await test('rows: the EPUB tag is filled when the file is here, outlined when linked but not here, absent without an EPUB', async () => {
  const window = await createApp();
  const d = window.document;
  const file = epubFile('pride.epub', 'linked');
  const bytes = await file.arrayBuffer();
  const hash = await window.epubs.fingerprint(bytes);
  const linked = (title, source) => window.db.addBook(Object.assign(window.db.emptyBook(), {
    title, author: 'Jane Austen', status: 'Unread', source, epubName: 'pride.epub', epubSize: file.size, epubHash: hash,
  }));
  const away = await linked('Away', 'Kindle');
  const noSource = await linked('No source', '');
  const plain = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Plain', author: 'A', status: 'Unread', source: 'Kindle' }));
  await window.renderListView();
  const meta = (id) => d.querySelector(`.row[data-book-id="${id}"] .row-meta`);
  const tag = (id) => { const t = meta(id) && meta(id).querySelector('.epub-tag'); return t && `${t.className}|${t.textContent}`; };
  assert.strictEqual(tag(away), 'epub-tag away|EPUB');
  assert.strictEqual(meta(away).querySelector('.row-source').textContent, 'Kindle');
  assert.strictEqual(tag(noSource), 'epub-tag away|EPUB', 'a linked book without a source gets the tag on a line of its own');
  assert.strictEqual(meta(noSource).querySelector('.row-source'), null);
  assert.strictEqual(tag(plain), null);
  await window.db.attachEpub(away, bytes, { name: 'pride.epub', size: file.size, hash });
  await window.renderListView();
  assert.strictEqual(tag(away), 'epub-tag here|EPUB');
});

await test('rows: a Read book in the Read section shows its Finished date on a line of its own; nowhere else', async () => {
  const window = await createApp();
  const d = window.document;
  const add = (title, status, finished) => window.db.addBook(Object.assign(window.db.emptyBook(), { title, author: 'Jane Austen', status, finished }));
  const dated = await add('Emma', 'Read', '2026-11-20');
  const undated = await add('Persuasion', 'Read', '');
  const reading = await add('Sanditon', 'Reading', '2024-01-05');
  await window.renderListView();
  const date = (id) => { const x = d.querySelector(`#listContent .row[data-book-id="${id}"] .row-finished`); return x && x.textContent; };
  const shown = new Date(2026, 10, 20).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  assert.strictEqual(date(dated), shown);
  assert.strictEqual(d.querySelector(`.row[data-book-id="${dated}"] .row-finished`).classList.contains('row-meta'), true);
  assert.strictEqual(date(undated), null);
  assert.strictEqual(date(reading), null, 'a date left on a book no longer Read is not shown');
  d.querySelector('#librarySegmented .segment[data-mode="authors"]').click();
  await wait();
  d.querySelector('#listContent .row[data-index-value="Jane Austen"]').click();
  await wait();
  assert.strictEqual(d.querySelectorAll('#listContent .row').length, 3);
  assert.strictEqual(date(dated), null, 'an author\'s list mixes statuses, so no dates');
});

await test('linked but not on this device: Find… with the linked file brings it back; another file asks first', async () => {
  const window = await createApp();
  const d = window.document;
  const linked = epubFile('pride.epub', 'linked');
  const hash = await window.epubs.fingerprint(await linked.arrayBuffer());
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), {
    title: 'Pride and Prejudice', author: 'Jane Austen', status: 'Reading', epubName: 'pride.epub', epubSize: linked.size, epubHash: hash,
  }));
  await window.openDetail(id);
  assert.strictEqual(d.getElementById('epubRow').querySelector('.field-value').textContent, 'Not on this deviceFind…');
  assert.deepStrictEqual(bookButtons(d), ['Read Now', 'Mark Read'], 'linked but not here: Read Now too');

  await pickEpub(window, epubFile('pride-2.epub', 'other'));
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This isn’t the linked file');
  assert.ok(d.getElementById('sheetBody').textContent.includes('pride-2.epub is different from pride.epub'));
  clickSheetButton(window, 'Cancel');
  await wait(30);
  assert.strictEqual(await window.db.getEpub(id), null, 'Cancel keeps nothing');
  assert.strictEqual((await window.db.getBook(id)).epubHash, hash);

  await pickEpub(window, linked);
  assert.strictEqual(d.getElementById('sheet').hidden, true, 'the linked file needs no question');
  assert.strictEqual(d.getElementById('epubRow').querySelector('.field-value').textContent, 'On this device');

  await window.db.saveReadingPosition(id, { cfi: 'epubcfi(/6/4)', fraction: 0.42, chapter: 'Chapter 12' });
  await window.openDetail(id);
  assert.strictEqual(d.getElementById('detailProgress').textContent, '42% · Chapter 12');
  assert.strictEqual(d.getElementById('detailProgress').hidden, false);

  // Another file kept for the same book (Use It Anyway) keeps the position.
  await window.db.attachEpub(id, await epubFile('pride-2.epub', 'other').arrayBuffer(), { name: 'pride-2.epub', size: 5, hash: 'd'.repeat(64) });
  const copy = await window.db.getEpub(id);
  assert.deepStrictEqual([copy.name, copy.cfi, copy.fraction], ['pride-2.epub', 'epubcfi(/6/4)', 0.42]);
});

await test('Read Now on a linked EPUB not here opens the picker first, then the reader once the file is kept; a row on Next Up moves to Reading', async () => {
  const window = await createApp();
  const d = window.document;
  const linked = epubFile('pride.epub', 'linked');
  const hash = await window.epubs.fingerprint(await linked.arrayBuffer());
  const add = (status) => window.db.addBook(Object.assign(window.db.emptyBook(), {
    title: `Pride ${status}`, author: 'Jane Austen', status, epubName: 'pride.epub', epubSize: linked.size, epubHash: hash,
  }));
  const input = d.getElementById('epubFileInput');
  let picks = 0;
  input.click = () => { picks++; };
  const feed = async (file) => {
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
    await wait(60);
  };

  // Book page, Reading: the picker opens and nothing else until a file comes.
  const reading = await add('Reading');
  await window.openDetail(reading);
  clickBookButton(d, 'Read Now');
  await wait();
  assert.strictEqual(picks, 1, 'Read Now opens the picker');
  assert.strictEqual(window.openedReader, undefined, 'the reader waits for the file');
  await feed(linked);
  assert.strictEqual(window.openedReader, reading, 'the linked file is kept and the reader opens');
  assert.strictEqual(d.getElementById('epubRow').querySelector('.field-value').textContent, 'On this device');

  // Find… keeps the file without opening the reader.
  window.openedReader = undefined;
  const other = await add('Reading');
  await window.openDetail(other);
  d.getElementById('epubPickBtn').click();
  await feed(linked);
  assert.strictEqual(window.openedReader, undefined, 'Find… alone doesn\'t open the reader');

  // Library row, Next Up: Read Now moves it to Reading and opens the picker.
  const nextUp = await add('Next Up');
  await window.renderListView();
  const row = d.querySelector(`.row[data-book-id="${nextUp}"] .row-action-btn`);
  assert.strictEqual(row.textContent, 'Read Now');
  row.click();
  await wait(60);
  assert.strictEqual(picks, 3);
  assert.strictEqual((await window.db.getBook(nextUp)).status, 'Reading', 'moved to Reading even before a file is picked');
  assert.strictEqual(window.openedReader, undefined);
  await feed(linked);
  assert.strictEqual(window.openedReader, nextUp);
});

await test('Unlink EPUB… clears the link and this device\'s copy, keeps the book; shown only for a linked book', async () => {
  const window = await createApp();
  const d = window.document;
  const file = epubFile('pride.epub', 'linked');
  const bytes = await file.arrayBuffer();
  const hash = await window.epubs.fingerprint(bytes);
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Pride and Prejudice', author: 'Jane Austen', status: 'Reading', source: 'Free', notes: 'Kept' }));
  await window.openDetail(id);
  assert.strictEqual(d.getElementById('unlinkEpubBtn').style.display, 'none', 'no EPUB: no Unlink');
  await window.db.attachEpub(id, bytes, { name: 'pride.epub', size: file.size, hash });
  await window.db.saveReadingPosition(id, { cfi: 'epubcfi(/6/4)', fraction: 0.42, chapter: 'Chapter 12' });
  await window.openDetail(id);
  assert.notStrictEqual(d.getElementById('unlinkEpubBtn').style.display, 'none');
  d.getElementById('unlinkEpubBtn').click();
  await wait();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Unlink the EPUB?');
  clickSheetButton(window, 'Cancel');
  await wait();
  assert.strictEqual((await window.db.getBook(id)).epubHash, hash, 'Cancel changes nothing');
  d.getElementById('unlinkEpubBtn').click();
  await wait();
  clickSheetButton(window, 'Unlink');
  await wait(60);
  const book = await window.db.getBook(id);
  assert.deepStrictEqual([book.epubName, book.epubSize, book.epubHash, book.notes, book.status], ['', null, '', 'Kept', 'Reading']);
  assert.strictEqual(await window.db.getEpub(id), null, 'copy and position gone');
  assert.strictEqual(d.getElementById('epubRow').querySelector('.field-value').textContent, 'No EPUBAdd EPUB…');
  assert.strictEqual(d.getElementById('unlinkEpubBtn').style.display, 'none');
  assert.deepStrictEqual(bookButtons(d), ['Mark Read'], 'Reading without an EPUB: Mark Read only');
});

await test('a book unlinked on another device loses its copy here when the merged record arrives', async () => {
  const window = await createApp();
  const file = epubFile('pride.epub', 'linked');
  const bytes = await file.arrayBuffer();
  const hash = await window.epubs.fingerprint(bytes);
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'P', author: 'A' }));
  await window.db.attachEpub(id, bytes, { name: 'pride.epub', size: file.size, hash });
  const record = await window.db.getBook(id);
  await window.db.putRecords([Object.assign({}, record, { epubName: '', epubSize: null, epubHash: '' })]);
  assert.strictEqual(await window.db.getEpub(id), null);
});

await test('Find… with another file: Use It Anyway links that file instead', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), {
    title: 'Emma', author: 'Jane Austen', epubName: 'emma.epub', epubSize: 9, epubHash: 'e'.repeat(64),
  }));
  await window.openDetail(id);
  await pickEpub(window, epubFile('emma-new.epub', 'new'));
  clickSheetButton(window, 'Use It Anyway');
  await wait(60);
  const book = await window.db.getBook(id);
  assert.strictEqual(book.epubName, 'emma-new.epub');
  assert.strictEqual((await window.db.getEpub(id)).hash, book.epubHash);
  assert.strictEqual(d.getElementById('epubRow').querySelector('.field-value').textContent, 'On this device');
});

await test('a file that isn\'t an EPUB is refused; no room on the device says so; neither changes the book', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert' }));
  await window.openDetail(id);
  const before = JSON.stringify(await window.db.getBook(id));

  await pickEpub(window, new File(['just text'], 'notes.txt'));
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This file isn\'t an EPUB');
  clickSheetButton(window, 'OK');

  const quota = new Error('The quota has been exceeded.');
  quota.name = 'QuotaExceededError';
  window.db.attachEpub = async () => { throw quota; };
  await pickEpub(window, epubFile('dune.epub', 'x'.repeat(2000)));
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Not enough space');
  assert.ok(d.getElementById('sheetBody').textContent.includes('This device has no room for Dune’s EPUB (2 KB). The book is unchanged.'));
  assert.ok(d.getElementById('sheetBody').textContent.includes('Settings › EPUB books › On this device lists the copies you can remove.'));
  assert.strictEqual(JSON.stringify(await window.db.getBook(id)), before);
  assert.strictEqual(await window.db.getEpub(id), null);
});

await test('an EPUB kept the old way (a Blob) becomes bytes at start; one Safari lost becomes Not on this device with Find…, its position kept', async () => {
  // A library as v1.9.0 left it: two copies kept as Blobs.
  const factory = new IDBFactory();
  const first = await createApp({ factory });
  const add = (title) => first.db.addBook(Object.assign(first.db.emptyBook(), {
    title, epubName: `${title}.epub`, epubSize: 10, epubHash: title.charAt(0).toLowerCase().repeat(64),
  }));
  const keptId = await add('Kept');
  const lostId = await add('Lost');
  const kept = epubFile('Kept.epub', 'kept');
  const lost = epubFile('Lost.epub', 'gone!'); // a different size, so the stand-in below can tell it apart
  await new Promise((resolve, reject) => {
    const req = factory.open('book_library');
    req.onsuccess = () => {
      const tx = req.result.transaction('epubs', 'readwrite');
      const position = { cfi: '', fraction: null, chapter: '', positionAt: '' };
      tx.objectStore('epubs').put(Object.assign({ bookId: keptId, blob: kept, name: 'Kept.epub', size: 10, hash: 'k'.repeat(64) }, position));
      tx.objectStore('epubs').put(Object.assign({ bookId: lostId, blob: lost, name: 'Lost.epub', size: 10, hash: 'l'.repeat(64) }, position,
        { cfi: 'epubcfi(/6/4)', fraction: 0.3, chapter: 'Ch 2' }));
      tx.oncomplete = () => { req.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  });

  // Safari has lost the second Blob's file: reading it fails as it does on the iPhone.
  const realRead = Blob.prototype.arrayBuffer;
  Blob.prototype.arrayBuffer = function read() {
    return this.size === lost.size ? Promise.reject(new DOMException('The object can not be found here.', 'NotFoundError')) : realRead.call(this);
  };
  let window;
  try {
    window = await createApp({ factory });
    await wait(60);
  } finally {
    Blob.prototype.arrayBuffer = realRead;
  }

  const keptCopy = await window.db.getEpub(keptId);
  assert.strictEqual(Buffer.from(keptCopy.bytes).toString(), await kept.text(), 'a readable Blob is kept as its bytes');
  assert.strictEqual(keptCopy.blob, undefined);
  const lostCopy = await window.db.getEpub(lostId);
  assert.deepStrictEqual([lostCopy.bytes, lostCopy.blob, lostCopy.cfi, lostCopy.fraction], [null, undefined, 'epubcfi(/6/4)', 0.3], 'the lost file goes; the position stays');

  const d = window.document;
  const epubText = () => d.getElementById('epubRow').querySelector('.field-value').textContent;
  await window.openDetail(lostId);
  assert.strictEqual(epubText(), 'Not on this deviceFind…');
  assert.strictEqual(d.getElementById('detailProgress').textContent, '30% · Ch 2');
  await window.openDetail(keptId);
  assert.strictEqual(epubText(), 'On this device');
  assert.strictEqual(JSON.stringify(await window.db.convertBlobCopies()), '{"converted":0,"lost":0}', 'nothing left to convert on the next start');
});

await test('deleting a book deletes its EPUB copy on this device', async () => {
  const window = await createApp();
  window.confirm = () => true;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A' }));
  await window.db.attachEpub(id, await epubFile('t.epub').arrayBuffer(), { name: 't.epub', size: 10, hash: 'b'.repeat(64) });
  await window.openDetail(id);
  window.document.getElementById('deleteBookBtn').click();
  await wait();
  assert.strictEqual(await window.db.getEpub(id), null);
  assert.strictEqual((await window.db.getEpubIndex()).size, 0);
});

await test('the reader\'s ‹ My Books (./#book=<id>) opens that book\'s page, then the address is plain again', async () => {
  const factory = new IDBFactory();
  const first = await createApp({ factory });
  const id = await first.db.addBook(Object.assign(first.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert' }));
  const window = await createApp({ factory, before: (w) => { w.history.replaceState(null, '', `/#book=${id}`); } });
  await wait(30);
  assert.ok(window.document.getElementById('detailView').classList.contains('active'));
  assert.strictEqual(window.document.getElementById('detailTitle').textContent, 'Dune');
  assert.strictEqual(window.location.hash, '');
});

await test('backups carry the EPUB link (not the file); Restore brings the link to a device without the file', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert' }));
  await window.db.attachEpub(id, await epubFile('dune.epub').arrayBuffer(), { name: 'dune.epub', size: 10, hash: 'c'.repeat(64) });
  await window.db.saveReadingPosition(id, { cfi: 'epubcfi(/6/4)', fraction: 0.35, chapter: 'Two' });
  await window.handleBackupNow();
  const backup = JSON.parse(await window.downloads[0].text());
  assert.deepStrictEqual([backup.books[0].epubName, backup.books[0].epubSize, backup.books[0].epubHash], ['dune.epub', 10, 'c'.repeat(64)]);
  assert.ok(!JSON.stringify(backup).includes('mimetype'), 'no file in the backup');

  const other = await createApp();
  await other.handleRestoreFile({ target: { files: [fakeFile(JSON.stringify(backup))], value: 'x' } });
  assert.strictEqual(other.document.getElementById('sheetTitle').textContent, 'Restore from backup?');
  clickSheetButton(other, 'Restore');
  await wait(30);
  const restored = (await other.db.getAllBooks())[0];
  assert.strictEqual((await other.db.getEpub(restored.id)).fraction, 0.35);
  await other.openDetail(restored.id);
  assert.strictEqual(other.document.getElementById('epubRow').querySelector('.field-value').textContent, 'Not on this deviceFind…');
});

// ---------- Library: rows, Find, views ----------

await test('rows: series and source lines only when set, stars when rated, and each status\'s button', async () => {
  const window = await createApp();
  const d = window.document;
  const ids = {};
  for (const [status, extra] of [['Reading', { source: 'Kindle' }], ['Next Up', { series: 'Dune', seriesNumber: 1 }], ['Unread', {}], ['Read', { rating: 5, source: '' }], ['Wanted', { source: '' }]]) {
    ids[status] = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: status + ' book', author: 'A', status }, extra));
  }
  await window.renderListView();
  const row = (status) => d.querySelector(`.row[data-book-id="${ids[status]}"]`);
  const button = (status) => { const b = row(status).querySelector('.row-action-btn'); return b && b.textContent; };
  assert.deepStrictEqual(Object.keys(ids).map(button), ['Mark Read', 'Read Now', 'Next Up', 'Next Up', 'Next Up']);
  assert.strictEqual(row('Reading').querySelector('.row-source').textContent, 'Kindle');
  assert.strictEqual(row('Read').querySelector('.row-source'), null);
  assert.strictEqual(row('Next Up').querySelector('.row-series').textContent, 'Dune · #1');
  assert.strictEqual(row('Read').querySelector('.stars').textContent, '★★★★★');
  assert.deepStrictEqual(Array.from(d.querySelectorAll('.section-header .label')).map((x) => x.textContent), ['Reading', 'Next Up', 'Unread', 'Read', 'Wanted']);
  assert.strictEqual(row('Reading').querySelector('.epub-tag'), null, 'no EPUB: no tag');

  row('Unread').querySelector('.row-action-btn').click();
  await wait();
  assert.strictEqual((await window.db.getBook(ids.Unread)).status, 'Next Up');
  row('Reading').querySelector('.row-action-btn').click();
  await wait();
  const done = await window.db.getBook(ids.Reading);
  assert.deepStrictEqual([done.status, done.finished], ['Read', window.records.localDateString()]);
});

await test('Find waits for Return: typing alone changes nothing; clearing the box shows every book at once', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Emma', author: 'Jane Austen' }));
  await window.renderListView();
  const box = d.getElementById('searchInput');
  const list = () => d.getElementById('listContent').textContent;
  const type = (q) => { box.value = q; box.dispatchEvent(new window.Event('input', { bubbles: true })); };

  type('dune');
  await wait();
  assert.ok(list().includes('Dune') && list().includes('Emma'), 'typing alone leaves every book listed');

  box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await wait();
  assert.ok(list().includes('Dune') && !list().includes('Emma'), 'Return runs Find');

  // Safari and Chrome also send 'search' on Return; it runs Find too.
  type('emma');
  box.dispatchEvent(new window.Event('search', { bubbles: true }));
  await wait();
  assert.ok(list().includes('Emma') && !list().includes('Dune'), "a 'search' event runs Find");

  type('');
  await wait();
  assert.ok(list().includes('Dune') && list().includes('Emma'), 'deleting every character shows every book without Return');
});

await test('Find filters every view, series included, and says when nothing matches', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert', series: 'Arrakis' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Emma', author: 'Jane Austen' }));
  await window.renderListView();
  const find = (q) => {
    const box = d.getElementById('searchInput');
    box.value = q;
    box.dispatchEvent(new window.Event('input', { bubbles: true }));
    box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  };

  find('arrakis');
  await wait();
  assert.ok(d.getElementById('listContent').textContent.includes('Dune'));
  assert.ok(!d.getElementById('listContent').textContent.includes('Emma'));

  d.querySelector('#librarySegmented .segment[data-mode="authors"]').click();
  await wait();
  assert.notStrictEqual(d.getElementById('librarySearchBar').style.display, 'none', 'Find shows in every view');
  assert.ok(d.getElementById('listContent').textContent.includes('Frank Herbert'));
  assert.ok(!d.getElementById('listContent').textContent.includes('Jane Austen'));

  find('zzz');
  await wait();
  assert.ok(d.getElementById('listContent').textContent.includes('No books match “zzz”'));

  // Safari's clear button empties the box with a 'search' event only.
  d.getElementById('searchInput').value = '';
  d.getElementById('searchInput').dispatchEvent(new window.Event('search', { bubbles: true }));
  await wait();
  assert.ok(d.getElementById('listContent').textContent.includes('Frank Herbert') && d.getElementById('listContent').textContent.includes('Jane Austen'), 'clearing shows every book again');

  // Field filters through the Find box: epub: uses this device's copies.
  d.querySelector('#librarySegmented .segment[data-mode="status"]').click();
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Linked Book', author: 'A', source: 'Kindle', epubName: 'x.epub', epubSize: 1, epubHash: 'e'.repeat(64) }));
  const titles = () => Array.from(d.querySelectorAll('#listContent .row-title')).map((x) => x.textContent).sort();
  find('epub:none');
  await wait();
  assert.deepStrictEqual(titles(), ['Dune', 'Emma']);
  find('epub:away source:kindle');
  await wait();
  assert.deepStrictEqual(titles(), ['Linked Book']);
});

await test('Categories: built from the books, Uncategorized when some book has none, and drilling into it works', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Has Category', author: 'A', category: 'Fiction' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'No Category', author: 'B' }));
  d.querySelector('#librarySegmented .segment[data-mode="categories"]').click();
  await waitFor(() => d.querySelector('#listContent .row[data-index-value="Uncategorized"]'));
  assert.deepStrictEqual(Array.from(d.querySelectorAll('#listContent .row')).map((r) => r.dataset.indexValue), ['Fiction', 'Uncategorized']);
  d.querySelector('#listContent .row[data-index-value="Uncategorized"]').click();
  await waitFor(() => d.querySelector('#listContent .row[data-book-id] .row-title'));
  assert.ok(d.getElementById('listContent').textContent.includes('No Category'));
  assert.ok(!d.getElementById('listContent').textContent.includes('Has Category'));
  assert.strictEqual(d.getElementById('libraryDrilldownBackBtn').textContent, '‹ Category');
});

await test('Series index groups by first letter, drilling in orders by series number, and the back button returns to Series', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune Messiah', author: 'Frank Herbert', series: 'Dune', seriesNumber: 2 }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert', series: 'Dune', seriesNumber: 1 }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Standalone', author: 'Someone Else' }));
  d.querySelector('#librarySegmented .segment[data-mode="series"]').click();
  await wait();
  const seriesRow = d.querySelector('#listContent .row[data-index-value="Dune"]');
  assert.strictEqual(d.querySelectorAll('#listContent .row').length, 1);
  assert.strictEqual(seriesRow.querySelector('.row-author').textContent, 'Frank Herbert');
  seriesRow.click();
  await wait();
  assert.deepStrictEqual(Array.from(d.querySelectorAll('#listContent .row-title')).map((x) => x.textContent), ['Dune', 'Dune Messiah']);
  d.getElementById('libraryDrilldownBackBtn').click();
  await wait();
  assert.ok(d.querySelector('#librarySegmented .segment[data-mode="series"]').classList.contains('active'));
});

await test('section collapse is remembered, and a blocked localStorage write doesn\'t break the Library', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'A', status: 'Reading' }));
  await window.renderListView();
  d.querySelector('.section-header[data-status="Reading"]').click();
  await window.renderListView();
  assert.ok(d.querySelector('.section-header[data-status="Reading"]').classList.contains('collapsed'));
  window.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  assert.doesNotThrow(() => window.toggleSection('Reading'));
  await window.renderListView();
  assert.ok(d.getElementById('listContent').textContent.includes('Dune'));
});

// ---------- Settings: Import, Lists ----------

await test('Settings: Free eBooks opens its screen and ‹ Settings goes back', async () => {
  const window = await createApp();
  const d = window.document;
  d.getElementById('navSettings').click();
  await wait();
  d.getElementById('freeBooksBtn').click();
  assert.ok(d.getElementById('freeBooksView').classList.contains('active'));
  assert.deepStrictEqual([...d.querySelectorAll('#freeBooksLinks .settings-label')].map((s) => s.firstChild.textContent),
    ['Project Gutenberg', 'Standard Ebooks', 'Wikisource', 'ManyBooks', 'epubBooks']);
  d.getElementById('freeBooksBackBtn').click();
  await wait();
  assert.ok(d.getElementById('settingsView').classList.contains('active'));
});

await test('Settings: CSV import adds new books, skips ones already in the library, and says so', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert' }));
  d.getElementById('navSettings').click();
  await wait();
  assert.ok(d.getElementById('settingsView').classList.contains('active'));
  await window.handleCsvImport({ target: { files: [fakeFile('title,author,status,finished\nDune,Frank Herbert,Read,\nFoundation,Isaac Asimov,Read,2026-11-30')], value: 'x' } });
  await wait();
  const books = await window.db.getAllBooks();
  assert.strictEqual(books.length, 2);
  assert.strictEqual(books.find((b) => b.title === 'Foundation').finished, '2026-11-30');
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Import complete');
  assert.ok(d.getElementById('sheetBody').textContent.includes('1 book added'));
  assert.ok(d.getElementById('sheetBody').textContent.includes('Dune — Frank Herbert'));
});

await test('CSV import: another app\'s file is refused with what to do (no blank book); a failure on this device says so and adds nothing', async () => {
  const window = await createApp();
  const d = window.document;
  await window.handleCsvImport({ target: { files: [fakeFile('Book Name,Writer\nEmma,Jane Austen\nDune,Frank Herbert')], value: 'x' } });
  await wait();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This file can’t be imported');
  assert.match(d.getElementById('sheetBody').textContent, /isn’t in a format My Books can import.*Nothing was added/);
  assert.strictEqual((await window.db.getAllBooks()).length, 0, 'no blank book');
  clickSheetButton(window, 'CSV Format and Example');
  assert.ok(isActiveView(window, 'csvHelpView'));
  window.db.bulkAddBooks = async () => { throw Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' }); };
  await window.handleCsvImport({ target: { files: [fakeFile('title,author\nEmma,Jane Austen')], value: 'x' } });
  await wait();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This device is out of space');
  assert.match(d.getElementById('sheetBody').textContent, /Nothing was added.*On this device/);
  window.db.bulkAddBooks = async () => { throw new Error('Transaction aborted'); };
  await window.handleCsvImport({ target: { files: [fakeFile('title,author\nEmma,Jane Austen')], value: 'x' } });
  await wait();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'The books couldn’t be imported');
  assert.match(d.getElementById('sheetBody').textContent, /The file itself is fine.*Details: Transaction aborted/);
  const unreadable = { name: 'books.csv', text: async () => { throw Object.assign(new Error('The object can not be found here.'), { name: 'NotFoundError' }); } };
  await window.handleCsvImport({ target: { files: [unreadable], value: 'x' } });
  await wait();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This file couldn’t be read');
  assert.match(d.getElementById('sheetBody').textContent, /iCloud Drive/);
});

await test('a failure nothing else caught gets a message with what to do; the same one twice in a row is said once', async () => {
  const window = await createApp();
  const d = window.document;
  const fire = (reason) => { const ev = new window.Event('unhandledrejection'); ev.reason = reason; window.dispatchEvent(ev); };
  fire(Object.assign(new Error('The operation failed.'), { name: 'UnknownError' }));
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'That didn’t finish');
  assert.match(d.getElementById('sheetBody').textContent, /may not have changed.*Report a Problem.*Details: UnknownError: The operation failed\./);
  clickSheetButton(window, 'OK');
  fire(Object.assign(new Error('The operation failed.'), { name: 'UnknownError' }));
  assert.strictEqual(d.getElementById('sheet').hidden, true, 'not said twice');
  fire(Object.assign(new Error('quota'), { name: 'QuotaExceededError' }));
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This device is out of space');
  clickSheetButton(window, 'OK');
  fire(new Error('ResizeObserver loop completed with undelivered notifications.'));
  assert.strictEqual(d.getElementById('sheet').hidden, true);
});

await test('Restore and Replace Library: a failure saving on this device says so and that the library is as it was', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Only here', author: 'A' }));
  const backup = {
    format: 'mybooks-backup', version: 2, exportedAt: '2026-12-07T00:00:00.000Z', deleted: [],
    books: [Object.assign(window.db.emptyBook(), { uid: 'f1', title: 'From Backup', author: 'B', modifiedAt: '2026-12-01T00:00:00.000Z' })],
  };
  window.db.mergeLibrary = async () => { throw new Error('Transaction aborted'); };
  await window.handleRestoreFile({ target: { files: [fakeFile(JSON.stringify(backup))], value: 'x' } });
  assert.strictEqual(window.document.getElementById('sheetTitle').textContent, 'Restore from backup?');
  clickSheetButton(window, 'Restore');
  await wait(30);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'The backup couldn’t be restored');
  assert.match(d.getElementById('sheetBody').textContent, /Nothing in your library was changed/);
  assert.deepStrictEqual(Array.from(d.querySelectorAll('#sheetButtons button')).map((x) => x.textContent), ['OK', 'Report a Problem']);
  window.db.mergeLibrary = async () => { throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' }); };
  await window.handleReplaceFile({ target: { files: [Object.assign(fakeFile(JSON.stringify(backup)), { name: 'b.json' })], value: 'x' } });
  await wait(30);
  clickSheetButton(window, 'Replace Library');
  await wait(30);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This device is out of space');
  assert.match(d.getElementById('sheetBody').textContent, /library wasn’t replaced.*as it was/);
  assert.deepStrictEqual((await window.db.getAllBooks()).map((b) => b.title), ['Only here']);
});

await test('Settings › Sources: only the values books use, counts per value, a rename to an existing name joins the two, and Delete moves the books to None or another value', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'A', author: 'X', source: 'Paper' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'B', author: 'Y', source: 'Paper' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'C', author: 'Z', source: 'Kindle' }));
  await window.openSettings();
  assert.strictEqual(d.getElementById('sourcesCount').textContent, '2');
  assert.strictEqual(d.getElementById('categoriesCount').textContent, '0');
  d.getElementById('sourcesListBtn').click();
  await wait();
  const rows = () => Array.from(d.querySelectorAll('#listsContent .settings-row')).map((r) => r.textContent.replace('›', '').trim());
  assert.deepStrictEqual(rows(), ['Kindle1 book', 'Paper2 books']);

  d.querySelector('#listsContent .settings-row[data-value="Paper"]').click();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Rename “Paper”');
  assert.ok(d.getElementById('sheetBody').textContent.includes('Changes it on 2 books.'));
  d.querySelector('#sheetBody input').value = 'kindle';
  clickSheetButton(window, 'Rename');
  await wait(30);
  assert.deepStrictEqual((await window.db.getAllBooks()).map((b) => b.source), ['Kindle', 'Kindle', 'Kindle']);
  assert.deepStrictEqual(rows(), ['Kindle3 books'], 'Paper is gone: no book uses it');

  // Delete… moves the books to another value, or to None.
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'D', author: 'W', source: 'Kobo' }));
  await window.renderListsView();
  d.querySelector('#listsContent .settings-row[data-value="Kindle"]').click();
  clickSheetButton(window, 'Delete…');
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Delete “Kindle”?');
  const choices = () => Array.from(d.querySelectorAll('#sheetBody .choice-row')).map((r) => r.textContent.replace('✓', '').trim());
  assert.deepStrictEqual(choices(), ['None', 'Kobo']);
  d.querySelector('#sheetBody .choice-row[data-value="Kobo"]').click();
  clickSheetButton(window, 'Delete and Move 3 Books');
  await wait(30);
  assert.deepStrictEqual((await window.db.getAllBooks()).map((b) => b.source).sort(), ['Kobo', 'Kobo', 'Kobo', 'Kobo']);
  assert.deepStrictEqual(rows(), ['Kobo4 books']);
  d.querySelector('#listsContent .settings-row[data-value="Kobo"]').click();
  clickSheetButton(window, 'Delete…');
  assert.deepStrictEqual(choices(), ['None']);
  clickSheetButton(window, 'Delete and Move 4 Books');
  await wait(30);
  assert.deepStrictEqual((await window.db.getAllBooks()).map((b) => b.source), ['', '', '', '']);
  assert.strictEqual(d.querySelector('#listsContent .match-note').textContent, 'None yet. Choose one for a book on its Edit screen.');
});

await test('Settings › Categories: a category no book uses disappears; rename changes every book', async () => {
  const window = await createApp();
  const d = window.document;
  window.confirm = () => true;
  const keep = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'A', author: 'X', category: 'SF' }));
  const gone = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'B', author: 'Y', category: 'Poetry' }));
  await window.db.deleteBook(gone);
  await window.openListsView('category');
  assert.deepStrictEqual(Array.from(d.querySelectorAll('#listsContent .settings-row')).map((r) => r.dataset.value), ['SF']);
  d.querySelector('#listsContent .settings-row[data-value="SF"]').click();
  d.querySelector('#sheetBody input').value = 'Science Fiction';
  clickSheetButton(window, 'Rename');
  await wait(30);
  assert.strictEqual((await window.db.getBook(keep)).category, 'Science Fiction');
});

// ---------- Backup and Restore ----------

await test('Back Up Now downloads a version-3 backup with books and deletions', async () => {
  const window = await createApp();
  window.confirm = () => true;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Kept', author: 'A' }));
  const gone = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Gone', author: 'B' }));
  await window.db.deleteBook(gone);
  await window.handleBackupNow();
  const backup = JSON.parse(await window.downloads[0].text());
  assert.deepStrictEqual([backup.format, backup.version], ['mybooks-backup', 3]);
  assert.deepStrictEqual(backup.books.map((b) => b.title), ['Kept']);
  assert.strictEqual(backup.deleted.length, 1);
});

await test('Restore merges book by book and shows what changed; the library is not replaced', async () => {
  const window = await createApp();
  const d = window.document;
  const keepId = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Only here', author: 'A' }));
  const backup = {
    format: 'mybooks-backup', version: 2, exportedAt: '2026-12-07T00:00:00.000Z', deleted: [],
    books: [Object.assign(window.db.emptyBook(), { uid: 'f1', title: 'From Backup', author: 'B', status: 'Read', finished: '2026-11-30', modifiedAt: '2026-12-01T00:00:00.000Z' })],
  };
  await window.handleRestoreFile({ target: { files: [fakeFile(JSON.stringify(backup))], value: 'x' } });
  assert.strictEqual(window.document.getElementById('sheetTitle').textContent, 'Restore from backup?');
  clickSheetButton(window, 'Restore');
  await wait(30);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Restore complete');
  assert.deepStrictEqual(Array.from(d.querySelectorAll('.sheet-count-value')).map((x) => x.textContent), ['1', '0', '0', '0']);
  const books = await window.db.getAllBooks();
  assert.deepStrictEqual(books.map((b) => b.title).sort(), ['From Backup', 'Only here']);
  assert.ok(await window.db.getBook(keepId));
  assert.strictEqual(books.find((b) => b.uid === 'f1').finished, '2026-11-30');

  await window.handleRestoreFile({ target: { files: [fakeFile(JSON.stringify(backup))], value: 'x' } });
  assert.strictEqual(window.document.getElementById('sheetTitle').textContent, 'Restore from backup?');
  clickSheetButton(window, 'Restore');
  await wait(30);
  assert.deepStrictEqual(Array.from(d.querySelectorAll('.sheet-count-value')).map((x) => x.textContent), ['0', '0', '0', '1'], 'the same file again changes nothing');
});

await test('Replace Library with Backup: asks, then the library and EPUB copies are exactly the backup\'s', async () => {
  const source = await createApp();
  const keptAt = '2026-12-01T00:00:00.000Z';
  await source.db.addBook(Object.assign(source.db.emptyBook(), { title: 'Curated', author: 'A', source: 'PPLD', category: 'Fantasy' }));
  const backup = source.records.buildBackup(await source.db.getAllRecords(), keptAt);
  const curated = backup.books[0];

  const window = await createApp();
  const d = window.document;
  const oldId = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Curated', author: 'A', source: 'Kindle' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Deleted since', author: 'B' }));
  await window.db.attachEpub(oldId, new Uint8Array([1, 2]).buffer, { name: 'x.epub', size: 2, hash: 'e'.repeat(64) });
  const file = Object.assign(fakeFile(JSON.stringify(backup)), { name: 'mybooks-backup-2026-12-09.json' });

  await window.handleReplaceFile({ target: { files: [file], value: 'x' } });
  await wait(30);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Replace your library?');
  assert.ok(d.getElementById('sheetBody').textContent.includes('The 2 books on this device are removed and replaced by the 1 book in mybooks-backup-2026-12-09.json'));
  clickSheetButton(window, 'Cancel');
  await wait(30);
  assert.strictEqual((await window.db.getAllBooks()).length, 2, 'Cancel changes nothing');

  await window.handleReplaceFile({ target: { files: [file], value: 'x' } });
  await wait(30);
  clickSheetButton(window, 'Replace Library');
  await wait(60);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Library replaced');
  const books = await window.db.getAllBooks();
  assert.deepStrictEqual(books.map((b) => [b.title, b.uid, b.source, b.category]), [['Curated', curated.uid, 'PPLD', 'Fantasy']], 'the backup\'s book exactly, old fields gone');
  assert.strictEqual((await window.db.getEpubIndex()).size, 0, 'EPUB copies removed');

});

await test('Restore of a version-1 backup (a v1.6 file) adds what is missing and keeps what is here', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert', notes: 'mine' }));
  const v1 = [
    v1Book({ id: 1, title: 'Dune', author: 'Frank Herbert', status: 'Shelved', notes: 'old' }),
    v1Book({ id: 2, title: 'Emma', author: 'Jane Austen', status: 'Waiting', source: ['Library'] }),
  ];
  await window.handleRestoreFile({ target: { files: [fakeFile(JSON.stringify(v1))], value: 'x' } });
  assert.strictEqual(window.document.getElementById('sheetTitle').textContent, 'Restore from backup?');
  clickSheetButton(window, 'Restore');
  await wait(30);
  assert.deepStrictEqual(Array.from(d.querySelectorAll('.sheet-count-value')).map((x) => x.textContent), ['1', '0', '0', '1']);
  assert.strictEqual((await window.db.getBook(id)).notes, 'mine');
  const emma = (await window.db.getAllBooks()).find((b) => b.title === 'Emma');
  assert.deepStrictEqual([emma.status, emma.source], ['Unread', 'Library']);
});

await test('a backup with a bad field is refused, naming the book and field, and nothing changes', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Untouched', author: 'A' }));
  const before = JSON.stringify(await window.db.getAllRecords());
  const bad = {
    format: 'mybooks-backup', version: 2, exportedAt: '2026-12-07T00:00:00.000Z', deleted: [],
    books: [
      Object.assign(window.db.emptyBook(), { uid: 'ok', title: 'Fine', author: 'B', modifiedAt: '2026-12-01T00:00:00.000Z' }),
      Object.assign(window.db.emptyBook(), { uid: 'bad', title: 'Dune', author: 'C', status: 'Done', modifiedAt: '2026-12-01T00:00:00.000Z' }),
    ],
  };
  await window.handleRestoreFile({ target: { files: [fakeFile(JSON.stringify(bad))], value: 'x' } });
  await wait(30);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This file can\'t be restored');
  assert.ok(d.getElementById('sheetBody').textContent.includes('Book 2, “Dune”: Status “Done” isn\'t one of My Books\' statuses.'));
  assert.ok(d.getElementById('sheetBody').textContent.includes('Nothing in your library was changed.'));
  assert.strictEqual(JSON.stringify(await window.db.getAllRecords()), before);
});

// ---------- Refresh from Online Sources: match picker ----------

await test('Refresh shows a match picker (even for a single match) and Apply fills only empty fields', async () => {
  const window = await createApp();
  const d = window.document;
  window.api.findMatches = async () => ([
    { source: 'openlibrary', title: 'Dune', author: 'Frank Herbert', synopsis: 'A desert planet epic.', category: 'Science Fiction', coverUrl: 'https://covers.example/dune.jpg' },
  ]);
  window.api.enrichMatchSynopsis = async (m) => m;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert', category: 'Already Set' }));
  await window.openDetail(id);
  d.getElementById('refreshOnlineBtn').click();
  await wait();
  assert.strictEqual(d.getElementById('refreshMatchesNavRow').style.display, 'flex');
  const items = d.querySelectorAll('#refreshMatchesList .match-item');
  assert.strictEqual(items.length, 1);
  items[0].click();
  await wait();
  assert.strictEqual(d.getElementById('previewNavRow').style.display, 'flex');
  assert.strictEqual(d.getElementById('previewAddBtn').textContent, 'Apply');
  d.getElementById('previewAddBtn').click();
  await wait();
  const saved = await window.db.getBook(id);
  assert.strictEqual(saved.category, 'Already Set');
  assert.strictEqual(saved.synopsis, 'A desert planet epic.');
  assert.strictEqual(saved.coverUrl, 'https://covers.example/dune.jpg');
  assert.strictEqual(d.getElementById('viewNavRow').style.display, 'flex');
});

await test('Refresh with multiple matches lets you pick which one to apply', async () => {
  const window = await createApp();
  const d = window.document;
  window.api.findMatches = async () => ([
    { source: 'openlibrary', title: 'Foundation', author: 'Isaac Asimov', synopsis: '', category: 'Wrong Edition Category', coverUrl: '' },
    { source: 'openlibrary', title: 'Foundation (Anniversary Edition)', author: 'Isaac Asimov', synopsis: 'The right one.', category: 'Science Fiction', coverUrl: '' },
  ]);
  window.api.enrichMatchSynopsis = async (m) => m;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Foundation', author: 'Isaac Asimov' }));
  await window.openDetail(id);
  d.getElementById('refreshOnlineBtn').click();
  await wait();
  d.querySelectorAll('#refreshMatchesList .match-item')[1].click();
  await wait();
  assert.ok(d.getElementById('detailSynopsis').textContent.includes('The right one.'));
  d.getElementById('previewAddBtn').click();
  await wait();
  assert.strictEqual((await window.db.getBook(id)).category, 'Science Fiction');
});

await test('Refresh: "‹ Matches" returns to the picker; Cancel shows the unchanged book', async () => {
  const window = await createApp();
  const d = window.document;
  window.api.findMatches = async () => ([
    { source: 'openlibrary', title: 'A', author: 'B', synopsis: '', category: '', coverUrl: '' },
    { source: 'openlibrary', title: 'A2', author: 'B', synopsis: '', category: '', coverUrl: '' },
  ]);
  window.api.enrichMatchSynopsis = async (m) => m;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Original Title', author: 'B' }));
  await window.openDetail(id);
  d.getElementById('refreshOnlineBtn').click();
  await wait();
  d.querySelectorAll('#refreshMatchesList .match-item')[0].click();
  await wait();
  d.getElementById('previewBackBtn').click();
  await wait();
  assert.strictEqual(d.getElementById('refreshMatchesNavRow').style.display, 'flex');
  assert.strictEqual(d.querySelectorAll('#refreshMatchesList .match-item').length, 2);
  d.getElementById('refreshMatchesCancelBtn').click();
  await wait();
  assert.strictEqual(d.getElementById('viewNavRow').style.display, 'flex');
  assert.strictEqual(d.getElementById('detailTitle').textContent, 'Original Title');
});

await test('Refresh: zero matches alerts; a match with nothing new alerts "No new information"', async () => {
  const window = await createApp();
  const d = window.document;
  let alertMessage = null;
  window.alert = (msg) => { alertMessage = msg; };
  window.api.enrichMatchSynopsis = async (m) => m;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), {
    title: 'T', author: 'A', synopsis: 'Already have one', category: 'Already Set', coverUrl: 'https://already.example/c.jpg',
  }));
  await window.openDetail(id);

  window.api.findMatches = async () => [];
  d.getElementById('refreshOnlineBtn').click();
  await wait();
  assert.ok(alertMessage.includes('No matches found'));
  assert.strictEqual(d.getElementById('refreshMatchesNavRow').style.display, 'none');

  window.api.findMatches = async () => ([{ source: 'openlibrary', title: 'T', author: 'A', synopsis: '', category: '', coverUrl: '' }]);
  d.getElementById('refreshOnlineBtn').click();
  await wait();
  d.querySelector('#refreshMatchesList .match-item').click();
  await wait();
  d.getElementById('previewAddBtn').click();
  await wait();
  assert.ok(alertMessage.includes('No new information'));
  assert.strictEqual((await window.db.getBook(id)).synopsis, 'Already have one');
});

// ---------- Add from EPUB, Match EPUBs, On this device ----------

/** The rows of a Match EPUBs group: the field group after its label (Link All's controls may come between). */
function groupRows(d, key) {
  let node = d.querySelector(`#matchContent [data-group="${key}"]`).nextElementSibling;
  while (!node.classList.contains('field-group')) node = node.nextElementSibling;
  return node;
}

await test('Add from EPUB makes a new Unread book from the file (Source blank, cover resized), keeps the EPUB here and opens Edit', async () => {
  const window = await createApp();
  const d = window.document;
  window.epubDetails['emma.epub'] = { title: 'Emma', author: 'Jane Austen', synopsis: 'A comedy of manners.', cover: new Blob(['img'], { type: 'image/png' }) };
  window.resizeImageToDataUrl = async () => 'data:image/jpeg;base64,COVER';
  d.getElementById('navAdd').click();
  const file = epubFile('emma.epub', 'emma');
  await pickFiles(window, 'addEpubFileInput', [file]);

  const books = await window.db.getAllBooks();
  assert.strictEqual(books.length, 1);
  const book = books[0];
  assert.deepStrictEqual([book.title, book.author, book.synopsis, book.status, book.source, book.coverUrl],
    ['Emma', 'Jane Austen', 'A comedy of manners.', 'Unread', '', 'data:image/jpeg;base64,COVER']);
  assert.deepStrictEqual([book.epubName, book.epubSize, book.epubHash], ['emma.epub', file.size, await hashOf(window, file)]);
  assert.strictEqual(window.epubs.epubState(book, await window.db.getEpub(book.id)), 'here');
  assert.ok(d.getElementById('detailView').classList.contains('active'));
  assert.strictEqual(d.getElementById('editModeBlock').style.display, 'block', 'opens in Edit');
  assert.deepStrictEqual([d.getElementById('editTitle').value, d.getElementById('editSource').value], ['Emma', '']);
});

await test('Add from EPUB for a book already there (same title and author) attaches the EPUB and says so; nothing else changes', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert', status: 'Next Up', notes: 'mine' }));
  window.epubDetails['dune.epub'] = { title: 'Dune', author: 'frank herbert', synopsis: 'From the file.' };
  await pickFiles(window, 'addEpubFileInput', [epubFile('dune.epub')]);

  assert.strictEqual((await window.db.getAllBooks()).length, 1, 'no second Dune');
  const book = await window.db.getBook(id);
  assert.deepStrictEqual([book.epubName, book.status, book.notes, book.synopsis], ['dune.epub', 'Next Up', 'mine', '']);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'EPUB added to Dune');
  assert.strictEqual(d.getElementById('sheetBody').textContent, 'Dune by Frank Herbert is already in your library, so this EPUB was attached to it. Nothing else about the book changed.');
  clickSheetButton(window, 'Open Book');
  await wait();
  assert.strictEqual(d.getElementById('detailTitle').textContent, 'Dune');
  assert.strictEqual(d.getElementById('epubRow').querySelector('.field-value').textContent, 'On this device');
});

await test('Add from EPUB for a book linking a different file asks first; Use It Anyway attaches it', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), {
    title: 'Dune', author: 'Frank Herbert', epubName: 'dune-1965.epub', epubSize: 5, epubHash: 'a'.repeat(64),
  }));
  window.epubDetails['dune-2021.epub'] = { title: 'Dune', author: 'Frank Herbert' };
  await pickFiles(window, 'addEpubFileInput', [epubFile('dune-2021.epub', 'new')]);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This isn’t the linked file');
  assert.strictEqual((await window.db.getBook(id)).epubName, 'dune-1965.epub', 'nothing changes before the answer');
  clickSheetButton(window, 'Use It Anyway');
  await wait(60);
  assert.strictEqual((await window.db.getBook(id)).epubName, 'dune-2021.epub');
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'EPUB added to Dune');
});

await test('Add from EPUB with no room makes no book and points to On this device; a file that isn\'t an EPUB is refused', async () => {
  const window = await createApp();
  const d = window.document;
  await pickFiles(window, 'addEpubFileInput', [new File(['text'], 'notes.txt')]);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This file isn\'t an EPUB');
  clickSheetButton(window, 'OK');

  const quota = new Error('The quota has been exceeded.');
  quota.name = 'QuotaExceededError';
  const realAdd = window.db.addBookWithEpub;
  window.db.addBookWithEpub = async () => { throw quota; };
  await pickFiles(window, 'addEpubFileInput', [epubFile('big.epub', 'x'.repeat(3000))]);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Not enough space');
  assert.ok(d.getElementById('sheetBody').textContent.includes('Settings › EPUB books › On this device'));
  assert.strictEqual((await window.db.getAllBooks()).length, 0);
  window.db.addBookWithEpub = realAdd;
});

await test('db.addBookWithEpub saves the book, linked, and its copy together', async () => {
  const window = await createApp();
  const id = await window.db.addBookWithEpub(Object.assign(window.db.emptyBook(), { title: 'T' }), await epubFile('t.epub').arrayBuffer(), { name: 't.epub', size: 3, hash: 'f'.repeat(64) });
  const book = await window.db.getBook(id);
  assert.deepStrictEqual([book.epubName, book.epubSize, book.epubHash, Boolean(book.uid)], ['t.epub', 3, 'f'.repeat(64), true]);
  assert.strictEqual((await window.db.getEpub(id)).hash, 'f'.repeat(64));
});

await test('Match EPUBs keeps linked files this device lacks, and lists Matched, Changed, No book yet and Missing', async () => {
  const window = await createApp();
  const d = window.document;
  const duneFile = epubFile('dune.epub', 'dune');
  const cotNew = epubFile('cot.epub', 'cot-new');
  const add = (over) => window.db.addBook(Object.assign(window.db.emptyBook(), over));
  const duneId = await add({ title: 'Dune', author: 'Frank Herbert', epubName: 'dune-old-name.epub', epubSize: duneFile.size, epubHash: await hashOf(window, duneFile) });
  const cotId = await add({ title: 'Children of Time', author: 'Adrian Tchaikovsky', epubName: 'cot.epub', epubSize: 4, epubHash: 'c'.repeat(64) });
  await add({ title: 'Neuromancer', author: 'William Gibson', epubName: 'neuro.epub', epubSize: 4, epubHash: 'e'.repeat(64) });
  window.epubDetails['accelerando.epub'] = { title: 'Accelerando', author: 'Charles Stross' };

  await pickFiles(window, 'matchFileInput', [duneFile, cotNew, epubFile('accelerando.epub', 'acc'), new File(['x'], 'notes.txt')], 150);
  assert.ok(d.getElementById('matchView').classList.contains('active'));
  assert.strictEqual(d.getElementById('matchSummary').textContent, '4 files checked. One wasn’t an EPUB.');
  const groups = () => Array.from(d.querySelectorAll('#matchContent .group-label')).map((g) => g.textContent);
  assert.deepStrictEqual(groups(), ['Matched · 1', 'Changed · 1', 'No book yet · 1', 'Missing · 1']);
  const rowsOf = (key) => Array.from(groupRows(d, key).querySelectorAll('.list-row')).map((r) => r.textContent);
  assert.deepStrictEqual(rowsOf('matched'), ['Dunedune.epub · now on this device']);
  assert.strictEqual(window.epubs.epubState(await window.db.getBook(duneId), await window.db.getEpub(duneId)), 'here', 'the Matched file is kept here');
  assert.deepStrictEqual(rowsOf('noBook'), ['accelerando.epubCharles Stross · adds a new book']);
  assert.deepStrictEqual(rowsOf('missing'), ['Neuromancerlinked file wasn’t among those picked']);

  // Use New: Children of Time takes the new file
  groupRows(d, 'changed').querySelector('button').click();
  await wait(80);
  assert.strictEqual((await window.db.getBook(cotId)).epubHash, await hashOf(window, cotNew));
  assert.deepStrictEqual(groups(), ['Matched · 2', 'No book yet · 1', 'Missing · 1']);

  // Link All: the file with no book becomes a new Unread book, after the preview
  d.getElementById('linkAllBtn').click();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Add 1 book?');
  d.querySelector('#sheetButtons button').click();
  await wait(120);
  const added = (await window.db.getAllBooks()).find((b) => b.title === 'Accelerando');
  assert.ok(added && added.epubName === 'accelerando.epub' && added.status === 'Unread' && added.source === '');
  assert.deepStrictEqual(groups(), ['Matched · 3', 'Missing · 1'], 'the added book\'s file is now Matched');
  assert.ok(rowsOf('matched').includes('Accelerandoaccelerando.epub · now on this device'));
  assert.strictEqual(d.getElementById('linkAllBtn'), null, 'nothing left to link');
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'EPUBs linked');
});

await test('Link All previews every link and new book; Cancel changes nothing; confirming links and adds, leaving a book with another file under Changed', async () => {
  const window = await createApp();
  const d = window.document;
  const add = (over) => window.db.addBook(Object.assign(window.db.emptyBook(), over));
  const duneId = await add({ title: 'Dune', author: 'Frank Herbert' });
  const persId = await add({ title: 'Persuasion', author: 'Jane Austen', epubName: 'persuasion-old.epub', epubSize: 4, epubHash: 'p'.repeat(64) });
  const before = (await window.db.getAllBooks()).length;
  window.epubDetails['dune.epub'] = { title: 'Dune', author: 'Frank Herbert' };
  window.epubDetails['walden.epub'] = { title: 'Walden', author: 'Henry David Thoreau' };
  window.epubDetails['persuasion.epub'] = { title: 'Persuasion', author: 'Jane Austen' };
  const duneFile = epubFile('dune.epub', 'dune');
  await pickFiles(window, 'matchFileInput', [duneFile, epubFile('walden.epub', 'walden'), epubFile('persuasion.epub', 'pers')], 150);
  const groups = () => Array.from(d.querySelectorAll('#matchContent .group-label')).map((g) => g.textContent);
  const rowsOf = (key) => Array.from(groupRows(d, key).querySelectorAll('.list-row')).map((r) => r.textContent);
  assert.deepStrictEqual(groups(), ['Changed · 1', 'No book yet · 2'], 'Persuasion is Changed, not also Missing');
  assert.deepStrictEqual(rowsOf('noBook'), ['dune.epublinks to “Dune”', 'walden.epubHenry David Thoreau · adds a new book']);
  assert.deepStrictEqual(rowsOf('changed'), ['Persuasionpersuasion.epub differs from the one linkedUse New']);

  d.getElementById('linkAllBtn').click();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Link 1 EPUB and add 1 book?');
  const sheetText = d.getElementById('sheetBody').textContent;
  assert.ok(sheetText.includes('Will link · 1') && sheetText.includes('dune.epub → Dune · Frank Herbert'), 'the preview lists the link');
  assert.ok(sheetText.includes('Will add as new books · 1') && sheetText.includes('Walden · Henry David Thoreau · Unread'), 'and the new book');
  const buttons = () => Array.from(d.querySelectorAll('#sheetButtons button'));
  assert.deepStrictEqual(buttons().map((b) => b.textContent), ['Link 1 and Add 1', 'Cancel']);

  buttons()[1].click(); // Cancel
  await wait(60);
  assert.strictEqual((await window.db.getBook(duneId)).epubHash, '', 'Cancel links nothing');
  assert.strictEqual((await window.db.getAllBooks()).length, before, 'and adds nothing');

  d.getElementById('linkAllBtn').click();
  buttons()[0].click();
  await wait(150);
  assert.strictEqual((await window.db.getBook(duneId)).epubHash, await hashOf(window, duneFile));
  assert.strictEqual(window.epubs.epubState(await window.db.getBook(duneId), await window.db.getEpub(duneId)), 'here');
  assert.ok((await window.db.getAllBooks()).some((b) => b.title === 'Walden' && b.status === 'Unread'));
  assert.strictEqual((await window.db.getBook(persId)).epubHash, 'p'.repeat(64), 'a book with another file keeps it');
  assert.deepStrictEqual(groups(), ['Matched · 2', 'Changed · 1'], 'the linked and added files are Matched; Persuasion stays Changed');
  assert.deepStrictEqual(rowsOf('matched'), ['Dunedune.epub · now on this device', 'Waldenwalden.epub · now on this device']);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'EPUBs linked');
  assert.strictEqual(d.querySelector('.sheet-counts').textContent, '1Linked1Added');
});

await test('On this device lists each copy with its size and %; Remove asks, then frees the copy and keeps the position', async () => {
  const window = await createApp();
  const d = window.document;
  const add = async (title, size) => {
    const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title }));
    await window.db.attachEpub(id, await epubFile(`${title}.epub`).arrayBuffer(), { name: `${title}.epub`, size, hash: title.charAt(0).toLowerCase().repeat(64) });
    return id;
  };
  const duneId = await add('Dune', 2400000);
  await add('Austen', 700000);
  await window.db.saveReadingPosition(duneId, { cfi: 'epubcfi(/6/8)', fraction: 0.42, chapter: 'Ch 3' });

  await window.openSettings();
  assert.strictEqual(d.getElementById('deviceSummary').textContent, '2 · 3.1 MB');
  d.getElementById('deviceListBtn').click();
  await wait();
  assert.ok(d.getElementById('deviceView').classList.contains('active'));
  assert.strictEqual(d.getElementById('deviceTotal').textContent, '2 EPUBs · 3.1 MB on this device');
  assert.deepStrictEqual(Array.from(d.querySelectorAll('#deviceContent .list-row')).map((r) => r.textContent),
    ['Austen700 KBRemove', 'Dune2.4 MB · 42%Remove']);

  d.querySelector(`#deviceContent button[data-book-id="${duneId}"]`).click();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Remove this copy?');
  assert.strictEqual(d.getElementById('sheetBody').textContent, 'The EPUB of Dune leaves this device. The book and its reading position stay.');
  clickSheetButton(window, 'Remove');
  await wait(60);
  const copy = await window.db.getEpub(duneId);
  assert.deepStrictEqual([copy.bytes, copy.cfi, copy.fraction], [null, 'epubcfi(/6/8)', 0.42]);
  const book = await window.db.getBook(duneId);
  assert.strictEqual(book.epubName, 'Dune.epub', 'the link stays');
  assert.strictEqual(window.epubs.epubState(book, copy), 'away');
  assert.strictEqual(d.getElementById('deviceTotal').textContent, '1 EPUB · 700 KB on this device');

  // Find… brings it back at the same place
  await window.openDetail(duneId);
  assert.strictEqual(d.getElementById('epubRow').querySelector('.field-value').textContent, 'Not on this deviceFind…');
  assert.strictEqual(d.getElementById('detailProgress').textContent, '42% · Ch 3');
});

await test('On this device: an empty device says so; a long list shows 3 rows and "+ N more", which shows the rest', async () => {
  const window = await createApp();
  const d = window.document;
  await window.openSettings();
  assert.strictEqual(d.getElementById('deviceSummary').textContent, 'None');
  d.getElementById('deviceListBtn').click();
  await wait();
  assert.strictEqual(d.getElementById('deviceContent').textContent, 'No EPUBs are kept on this device.');
  for (const t of ['A', 'B', 'C', 'D', 'E']) {
    const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: t }));
    await window.db.attachEpub(id, await epubFile(`${t}.epub`).arrayBuffer(), { name: `${t}.epub`, size: 1000, hash: t.toLowerCase().repeat(64) });
  }
  await window.openDeviceView();
  const rows = () => Array.from(d.querySelectorAll('#deviceContent .list-row')).map((r) => r.querySelector('.list-row-title').textContent);
  assert.deepStrictEqual(rows(), ['A', 'B', 'C', '+ 2 more']);
  d.querySelector('#deviceContent .more-row').click();
  await wait();
  assert.deepStrictEqual(rows(), ['A', 'B', 'C', 'D', 'E']);
});

await test('epubs.descriptionText turns an EPUB\'s HTML description into plain paragraphs', async () => {
  const window = await createApp();
  const text = window.epubs.descriptionText('<p>First  <i>part</i>.</p><p>Second<br/>line &amp; more.</p>', window.DOMParser);
  assert.strictEqual(text, 'First part.\n\nSecond\nline & more.');
});

// ---------- Sync (Milestone 3) ----------

const { fakeGitHub } = require('../e2e/fake-github.js');
const PASS = 'correct horse battery';

/** Waits until `cond()` is true (polling), or fails after `ms`. */
async function waitFor(cond, ms = 4000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(15);
  }
}

/** A "device": the app with its own library, talking to the shared fake GitHub; changes sync after 20 ms. */
async function device(gh) {
  const window = await createApp({ fetch: gh.fetch });
  window.syncTiming.delayMs = 20;
  return window;
}

const addBook = (window, title, author) => window.db.addBook(Object.assign(window.db.emptyBook(), { title, author }));
const titles = async (window) => (await window.db.getAllBooks()).map((b) => b.title).sort();
const syncLine = (window) => window.document.getElementById('syncLineText').textContent;
const isActive = (window, id) => window.document.getElementById(id).classList.contains('active');

/** Settings › Set Up Sync…, fills the form and taps Turn On Sync; waits until it's done. */
async function setUpSync(window, token, pass, again) {
  const d = window.document;
  d.getElementById('navSettings').click();
  await wait();
  d.getElementById('syncSetupRow').click();
  d.getElementById('syncTokenInput').value = token;
  d.getElementById('syncPassInput').value = pass;
  d.getElementById('syncPassAgainInput').value = again === undefined ? pass : again;
  d.getElementById('syncTurnOnBtn').click();
  await wait(5);
  await waitFor(() => !d.getElementById('syncTurnOnBtn').disabled);
  await wait(30);
}

/** Sync Now (the Sync screen's button), then waits for it to finish. */
async function syncNow(window) {
  window.document.getElementById('syncNowBtn').click();
  await wait(5);
  await waitFor(() => syncLine(window) !== 'Syncing…');
  await wait(20);
}

await test('sync off: the bottom bar says Sync off and opens Set Up Sync; Settings offers Set Up Sync…', async () => {
  const window = await device(fakeGitHub());
  const d = window.document;
  assert.strictEqual(syncLine(window), 'Sync off');
  d.getElementById('syncLine').click();
  assert.ok(isActive(window, 'syncSetupView'));
  d.getElementById('navSettings').click();
  await wait();
  assert.strictEqual(d.getElementById('syncSetupRow').hidden, false);
  assert.strictEqual(d.getElementById('syncOpenRow').hidden, true);
});

await test('Set Up Sync checks the form: a token, a passphrase of 8 characters typed twice the same, a token with the gist scope', async () => {
  const gh = fakeGitHub();
  const window = await device(gh);
  const error = () => window.document.getElementById('syncSetupError');
  const field = window.document.getElementById('syncTokenInput');
  assert.strictEqual(field.type, 'text', 'not a password field: Safari fills saved passwords into those');
  assert.deepStrictEqual([field.autocomplete, field.getAttribute('autocapitalize'), field.getAttribute('autocorrect')], ['off', 'off', 'off']);
  assert.ok(field.hasAttribute('data-1p-ignore') && field.getAttribute('data-lpignore') === 'true', 'password managers are asked to leave it alone');
  await setUpSync(window, '', PASS);
  assert.strictEqual(error().textContent, 'Enter your GitHub token.');
  await setUpSync(window, gh.token, 'short');
  assert.match(error().textContent, /at least 8 characters/);
  await setUpSync(window, gh.token, PASS, PASS + '!');
  assert.match(error().textContent, /don’t match/);
  gh.scopes = 'repo';
  await setUpSync(window, gh.token, PASS);
  assert.match(error().textContent, /doesn’t have the gist scope/);
  gh.scopes = 'gist';
  await setUpSync(window, 'ghp_wrong', PASS);
  assert.match(error().textContent, /didn’t accept the token/);
  assert.strictEqual(gh.gists.size, 0, 'no gist made');
  assert.strictEqual(syncLine(window), 'Sync off');
});

await test('the first device makes one secret gist holding its library, encrypted; the bottom bar then says Synced', async () => {
  const gh = fakeGitHub();
  const window = await device(gh);
  await addBook(window, 'Dune', 'Frank Herbert');
  await setUpSync(window, '- ' + gh.token + '\n', PASS); // pasted from a list in Notes
  assert.strictEqual(gh.gists.size, 1);
  const g = Array.from(gh.gists.values())[0];
  assert.deepStrictEqual([g.name, g.public, g.description], ['mybooks-sync.json', false, 'My Books sync (encrypted)']);
  assert.ok(!g.content.includes('Dune'), 'the gist holds nothing readable');
  assert.ok(isActive(window, 'syncView'), 'the Sync screen opens');
  assert.match(syncLine(window), /^Synced /);
  assert.strictEqual(window.document.getElementById('syncStatusValue').textContent, 'On');
  const stored = await window.db.getSyncSettings();
  assert.strictEqual(stored.key.extractable, false, 'the key can\'t be read back out');
  assert.ok(!('passphrase' in stored), 'the passphrase itself isn\'t kept');
});

await test('Settings › Sync shows the synced file\'s size, and warns as it nears the 10 MB limit', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await addBook(a, 'Dune', 'Frank Herbert');
  await setUpSync(a, gh.token, PASS);
  const stored = await a.db.getSyncSettings();
  assert.ok(stored.fileSize > 0, 'the size of the file written is kept');
  a.openSyncView();
  const d = a.document;
  assert.match(d.getElementById('syncSizeValue').textContent, /\d+(\.\d+)? (bytes|KB|MB)/);
  assert.strictEqual(d.getElementById('syncSizeNote').hidden, true);
  assert.strictEqual(a.sync.sizeWarning(9 * 1024 * 1024).includes('10 MB'), true);
  assert.strictEqual(a.sync.sizeWarning(2 * 1024 * 1024), '');
});

await test('cover review works offline before setup, keeps originals until confirmed, and supports a backup', async () => {
  const w = await createApp();
  const add = (title, coverUrl) => w.db.addBook({ ...w.db.emptyBook(), title, coverUrl });
  const original = 'data:image/jpeg;base64,' + 'a'.repeat(26000);
  const id = await add('Big image', original);
  await add('Smaller image', 'data:image/png;base64,YWJj');
  await add('Online', 'https://example.org/cover.jpg');
  const report = await w.coverReport();
  assert.strictEqual(report.images.length, 2);
  assert.strictEqual(report.total, 19503);
  assert.strictEqual(report.external, 1);
  assert.ok(report.bytes > 0);
  assert.strictEqual(await w.db.getSyncSettings(), null);
  await w.reviewCovers();
  assert.match(w.document.getElementById('sheetBody').textContent, /Big image.*Smaller image/);
  clickSheetButton(w, 'Optimize Covers…');
  clickSheetButton(w, 'Back Up Now');
  await waitFor(() => w.downloads.length === 1);
  assert.ok((await w.downloads[0].text()).includes(original));
  assert.strictEqual((await w.db.getBook(id)).coverUrl, original);
  w.resizeDataUrl = async () => 'data:image/jpeg;base64,YWJj';
  clickSheetButton(w, 'Optimize Covers');
  await waitFor(() => w.document.getElementById('sheetTitle').textContent === 'Cover review');
  assert.strictEqual((await w.db.getBook(id)).coverUrl, 'data:image/jpeg;base64,YWJj');
});

await test('cover optimization skips images changed while resizing', async () => {
  const w = await createApp();
  const id = await w.db.addBook({ ...w.db.emptyBook(), title: 'Test', coverUrl: 'data:image/jpeg;base64,' + 'a'.repeat(26000) });
  const latest = 'https://example.org/new.jpg';
  const changed = await w.shrinkLargeCovers(async () => {
    await w.db.updateBook(id, { coverUrl: latest });
    return 'data:image/jpeg;base64,YWJj';
  });
  assert.strictEqual(changed, 0);
  assert.strictEqual((await w.db.getBook(id)).coverUrl, latest);
});

await test('cover resizing reduces quality before dimensions and never falls back to the full image', async () => {
  const w = await createApp();
  const attempts = [];
  w.Image = class { set src(url) { this.width = 600; this.height = 900; this.onload(); } };
  w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
  w.HTMLCanvasElement.prototype.toDataURL = function encode(type, quality) {
    attempts.push([this.height, quality]);
    return 'data:image/jpeg;base64,' + 'a'.repeat(this.height > 300 ? 26000 : 20480);
  };
  assert.strictEqual(w.coverBytes(await w.resizeDataUrl('original')), 15360);
  assert.deepStrictEqual(attempts, [[360, 0.7], [360, 0.6], [360, 0.5], [300, 0.7]]);
  w.HTMLCanvasElement.prototype.getContext = () => null;
  assert.strictEqual(await w.resizeDataUrl('original'), '');
});

await test('a failed cover replacement keeps the previous cover and Remove Cover waits for Done', async () => {
  const w = await createApp();
  const original = 'https://example.org/cover.jpg';
  const id = await w.db.addBook({ ...w.db.emptyBook(), title: 'Book', coverUrl: original });
  await w.openDetail(id);
  await w.enterEditMode();
  w.resizeImageToDataUrl = async () => '';
  await w.setEditCover({});
  assert.strictEqual(w.document.getElementById('sheetTitle').textContent, 'Cover unchanged');
  clickSheetButton(w, 'OK');
  w.document.getElementById('removeCoverBtn').click();
  assert.strictEqual((await w.db.getBook(id)).coverUrl, original);
  await w.saveEdit();
  assert.strictEqual((await w.db.getBook(id)).coverUrl, '');
});

await test('covers saved at the old, larger size are shrunk once; small or unchanged ones are left alone', async () => {
  const window = await createApp();
  const big = 'data:image/jpeg;base64,' + 'b'.repeat(60010);
  const small = 'data:image/jpeg;base64,' + 's'.repeat(500);
  const a = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Big', author: 'A', coverUrl: big }));
  const b = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Small', author: 'A', coverUrl: small }));
  const c = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Web', author: 'A', coverUrl: 'https://example.org/c.jpg' }));
  const seen = [];
  const shrunk = await window.shrinkLargeCovers(async (url) => { seen.push(url.length); return 'data:image/jpeg;base64,' + 'n'.repeat(2000); });
  assert.strictEqual(shrunk, 1);
  assert.deepStrictEqual(seen, [big.length], 'only the large cover is redrawn');
  assert.strictEqual((await window.db.getBook(a)).coverUrl.length, 2023);
  assert.strictEqual((await window.db.getBook(b)).coverUrl, small);
  assert.strictEqual((await window.db.getBook(c)).coverUrl, 'https://example.org/c.jpg');
  assert.strictEqual(await window.shrinkLargeCovers(async () => 'data:image/jpeg;base64,x'), 0, 'nothing left to shrink');
  const d = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Stays', author: 'A', coverUrl: big }));
  assert.strictEqual(await window.shrinkLargeCovers(async (url) => url), 0, 'a cover that can\'t be made smaller stays');
  assert.strictEqual((await window.db.getBook(d)).coverUrl, big);
});

await test('Replace Library with Backup is refused while sync is on', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await addBook(a, 'Dune', 'Frank Herbert');
  await setUpSync(a, gh.token, PASS);
  const backup = a.records.buildBackup([], '2026-12-01T00:00:00.000Z');
  await a.handleReplaceFile({ target: { files: [Object.assign(fakeFile(JSON.stringify(backup)), { name: 'b.json' })], value: 'x' } });
  await wait(30);
  assert.strictEqual(a.document.getElementById('sheetTitle').textContent, 'Turn off sync first');
  assert.deepStrictEqual(await titles(a), ['Dune']);
});

await test('a second device finds the gist, says what changed, and both end up with both libraries', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await addBook(a, 'Dune', 'Frank Herbert');
  await addBook(a, 'Emma', 'Jane Austen');
  await setUpSync(a, gh.token, PASS);
  const b = await device(gh);
  await addBook(b, 'Emma', 'Jane Austen'); // the same book, added on both
  await addBook(b, 'Hyperion', 'Dan Simmons');
  await setUpSync(b, gh.token, PASS);
  assert.strictEqual(gh.gists.size, 1, 'no second gist');
  const d = b.document;
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Sync is on');
  assert.deepStrictEqual(Array.from(d.querySelectorAll('.sheet-count-value')).map((n) => n.textContent), ['1', '0', '0', '1']);
  assert.deepStrictEqual(await titles(b), ['Dune', 'Emma', 'Hyperion']);
  await syncNow(a);
  assert.deepStrictEqual(await titles(a), ['Dune', 'Emma', 'Hyperion']);
  const uids = async (w) => (await w.db.getAllBooks()).map((x) => x.uid).sort().join();
  assert.strictEqual(await uids(a), await uids(b), 'the same book has one id on both devices');
  const writes = gh.calls.filter((c) => c.startsWith('PATCH')).length;
  await syncNow(a);
  await syncNow(b);
  assert.strictEqual(gh.calls.filter((c) => c.startsWith('PATCH')).length, writes, 'nothing to write once they match');
});

await test('reading positions travel: a device without the file shows the progress with Find…; the further place wins, for the same file', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
  const info = { name: 'dune.epub', size: 4, hash: 'c'.repeat(64) };
  const aId = await a.db.addBookWithEpub(Object.assign(a.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert' }), bytes, info);
  await setUpSync(a, gh.token, PASS);
  await a.db.saveReadingPosition(aId, { cfi: 'epubcfi(/6/4)', fraction: 0.42, chapter: 'Chapter 12' });
  await syncNow(a);

  const b = await device(gh);
  await setUpSync(b, gh.token, PASS);
  const bId = (await b.db.getAllBooks())[0].id;
  const kept = await b.db.getEpub(bId);
  assert.deepStrictEqual([kept.bytes, kept.cfi, kept.hash], [null, 'epubcfi(/6/4)', info.hash], 'kept without the file');
  await b.openDetail(bId);
  const d = b.document;
  assert.strictEqual(d.getElementById('detailProgress').textContent, '42% · Chapter 12');
  assert.strictEqual(d.getElementById('epubRow').querySelector('.field-value').textContent, 'Not on this deviceFind…');

  await b.db.attachEpub(bId, bytes, info); // Find… with the same file
  assert.strictEqual((await b.db.getEpub(bId)).cfi, 'epubcfi(/6/4)', 'the place stays when the file is found');
  await wait(5);
  await b.db.saveReadingPosition(bId, { cfi: 'epubcfi(/6/10)', fraction: 0.6, chapter: 'Chapter 15' });
  await syncNow(b);
  await syncNow(a);
  const back = await a.db.getEpub(aId);
  assert.deepStrictEqual([back.cfi, back.fraction, back.chapter, back.bytes !== null], ['epubcfi(/6/10)', 0.6, 'Chapter 15', true], 'the further place, file kept');

  // A reads on; B, not synced since, turns a page later: B's earlier place doesn't take A back.
  await wait(5);
  await a.db.saveReadingPosition(aId, { cfi: 'epubcfi(/6/20)', fraction: 0.8, chapter: 'Chapter 20' });
  await syncNow(a);
  await wait(5);
  await b.db.saveReadingPosition(bId, { cfi: 'epubcfi(/6/11)', fraction: 0.61, chapter: 'Chapter 15' });
  await syncNow(b);
  await syncNow(a);
  assert.deepStrictEqual([(await a.db.getEpub(aId)).cfi, (await b.db.getEpub(bId)).cfi], ['epubcfi(/6/20)', 'epubcfi(/6/20)'], 'the further place on both');

  const writes = gh.calls.filter((c) => c.startsWith('PATCH')).length;
  await syncNow(a);
  await syncNow(b);
  assert.strictEqual(gh.calls.filter((c) => c.startsWith('PATCH')).length, writes, 'nothing to write once they match');
});

await test('a wrong passphrase on the second device says so and changes nothing', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await addBook(a, 'Dune', 'Frank Herbert');
  await setUpSync(a, gh.token, PASS);
  const b = await device(gh);
  await addBook(b, 'Emma', 'Jane Austen');
  await setUpSync(b, gh.token, 'another passphrase');
  assert.strictEqual(b.document.getElementById('sheetTitle').textContent, 'This passphrase doesn’t open your library');
  assert.deepStrictEqual(await titles(b), ['Emma']);
  assert.strictEqual(await b.db.getSyncSettings(), null);
  assert.strictEqual(syncLine(b), 'Sync off');
});

await test('a change syncs on its own; a deletion on one device removes the book and its EPUB copy on the other', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  const b = await device(gh);
  await setUpSync(b, gh.token, PASS);
  const id = await addBook(a, 'Dune', 'Frank Herbert');
  await waitFor(async () => (await syncNow(b), (await titles(b)).includes('Dune')));
  const onB = (await b.db.getAllBooks()).find((x) => x.title === 'Dune');
  await b.db.attachEpub(onB.id, new Uint8Array([1, 2, 3]).buffer, { name: 'dune.epub', size: 3, hash: 'a'.repeat(64) });
  await waitFor(async () => (await syncNow(a), Boolean((await a.db.getBook(id)).epubName)));
  await a.db.deleteBook(id);
  await waitFor(async () => (await syncNow(b), !(await titles(b)).includes('Dune')));
  assert.strictEqual(await b.db.getEpub(onB.id), null, 'the EPUB copy went with the book');
});

await test('offline: changes wait, the bottom bar says so, and they sync once GitHub can be reached', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  gh.down = true;
  await addBook(a, 'Dune', 'Frank Herbert');
  await waitFor(() => syncLine(a) === 'Offline · will sync');
  gh.down = false;
  a.dispatchEvent(new a.Event('online'));
  await waitFor(() => /^Synced /.test(syncLine(a)));
  const b = await device(gh);
  await setUpSync(b, gh.token, PASS);
  assert.deepStrictEqual(await titles(b), ['Dune']);
});

await test('a refused token stops sync with "GitHub didn’t accept the token"; Replace Token… with a good one carries on', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  gh.token = 'ghp_new';
  await syncNow(a);
  const d = a.document;
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'GitHub didn’t accept the token');
  assert.strictEqual(syncLine(a), 'Sync stopped');
  assert.ok(d.getElementById('syncLine').classList.contains('error'));
  clickSheetButton(a, 'Replace Token…');
  d.querySelector('#sheetBody input').value = 'ghp_new';
  clickSheetButton(a, 'Replace');
  await waitFor(() => /^Synced /.test(syncLine(a)));
  assert.strictEqual((await a.db.getSyncSettings()).token, 'ghp_new');
});

await test('a synced file that fails the checks is never applied or written over; one from a newer My Books asks to update', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await addBook(a, 'Dune', 'Frank Herbert');
  await setUpSync(a, gh.token, PASS);
  const g = Array.from(gh.gists.values())[0];
  const s = await a.db.getSyncSettings();
  const put = async (content) => {
    g.content = await a.sync.seal(content, s.key, a.sync.fromBase64(s.salt));
    g.version = 'v-other-' + Math.random();
  };
  const book = { uid: 'z', title: 'Dune', author: 'Frank Herbert', status: 'Read', rating: 7, modifiedAt: '2026-12-08T00:00:00.000Z' };
  await put({ version: 1, savedAt: '2026-12-08T00:00:00.000Z', books: [book], deleted: [] });
  const badText = g.content;
  await syncNow(a);
  assert.strictEqual(a.document.getElementById('sheetTitle').textContent, 'Your synced library can’t be read');
  assert.match(a.document.getElementById('sheetBody').textContent, /Book 1, “Dune”: Rating “7” isn't 1 to 5 stars/);
  assert.strictEqual(g.content, badText, 'the file wasn\'t written over');
  assert.strictEqual((await a.db.getAllBooks())[0].status, 'Unread', 'nothing on the device changed');
  assert.strictEqual(syncLine(a), 'Sync stopped');
  await put({ version: 4, savedAt: '2026-12-08T00:00:00.000Z', books: [], deleted: [] });
  await syncNow(a);
  assert.strictEqual(a.document.getElementById('sheetTitle').textContent, 'Update My Books to keep syncing');
});

await test('rate limit: sync pauses until GitHub\'s reset time', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  gh.rateLimited = true;
  await syncNow(a);
  assert.match(syncLine(a), /^Paused until /);
});

await test('GitHub\'s short-term limit pauses sync; it isn\'t shown as a refused token', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  gh.shortLimit = true;
  await syncNow(a);
  assert.match(syncLine(a), /^Paused until /);
  assert.strictEqual(a.document.getElementById('sheet').hidden, true, 'no message about the token');
  assert.notStrictEqual((await a.db.getSyncSettings()).token, '', 'the token is kept');
});

await test('a fault of GitHub\'s own says "GitHub error · will retry", and syncs again by itself once it clears', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  a.syncTiming.retryMs = 60;
  gh.fault = 502;
  await addBook(a, 'Dune', 'Frank Herbert');
  await waitFor(() => syncLine(a) === 'GitHub error · will retry');
  a.openSyncView();
  const d = a.document;
  assert.strictEqual(d.getElementById('syncStatusValue').textContent, 'Will retry');
  assert.match(d.getElementById('syncProblemNote').textContent, /HTTP 502.*tries again every minute/);
  assert.strictEqual(d.getElementById('sheet').hidden, true, 'nothing to do, so no message');
  gh.fault = 0;
  await waitFor(() => /^Synced /.test(syncLine(a)));
  assert.strictEqual(d.getElementById('syncProblemNote').hidden, true);
});

await test('a sync that fails on this device says so, never "GitHub returned an error": out of space, or anything else with its details', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  const b = await device(gh);
  await setUpSync(b, gh.token, PASS);
  await addBook(b, 'Dune', 'Frank Herbert');
  await waitFor(() => /^Synced /.test(syncLine(b)) && gh.calls.some((c) => c.startsWith('PATCH')));
  const realPut = a.db.mergeLibrary;
  a.db.mergeLibrary = async () => { throw Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' }); };
  await syncNow(a);
  const d = a.document;
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'This device is out of space');
  assert.strictEqual(syncLine(a), 'Sync stopped');
  a.openSyncView();
  assert.match(d.getElementById('syncProblemNote').textContent, /out of space.*then tap Sync Now/);
  assert.ok(!/GitHub returned/.test(d.getElementById('syncProblemNote').textContent));
  a.db.mergeLibrary = async () => { throw new TypeError('x is undefined'); };
  await syncNow(a);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Sync failed on this device');
  assert.match(d.getElementById('sheetBody').textContent, /Close My Books completely.*Details: TypeError: x is undefined/);
  assert.deepStrictEqual(Array.from(d.querySelectorAll('#sheetButtons button')).map((x) => x.textContent), ['Sync Now', 'Report a Problem', 'Not Now']);
  a.db.mergeLibrary = realPut;
  clickSheetButton(a, 'Sync Now');
  await waitFor(() => /^Synced /.test(syncLine(a)));
  assert.deepStrictEqual(await titles(a), ['Dune']);
});

await test('a deleted gist stops sync with the step: Turn Off Sync, then Set Up Sync again', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  gh.gists.clear();
  await syncNow(a);
  const d = a.document;
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Your synced library’s gist wasn’t found');
  assert.match(d.getElementById('sheetBody').textContent, /Turn Off Sync, then Set Up Sync again with the same token/);
  clickSheetButton(a, 'Open Sync Settings');
  assert.ok(isActive(a, 'syncView'));
  assert.match(d.getElementById('syncProblemNote').textContent, /Turn Off Sync/);
});

await test('a synced library over GitHub\'s limit isn\'t sent: sync stops and says so', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  const writes = gh.calls.filter((c) => c.startsWith('PATCH')).length;
  a.sync.sizeProblem = () => new a.sync.SyncError('size', 'Your synced library would be 10.2 MB, more than the 10 MB GitHub allows.');
  await addBook(a, 'Dune', 'Frank Herbert');
  await waitFor(() => syncLine(a) === 'Sync stopped');
  assert.strictEqual(a.document.getElementById('sheetTitle').textContent, 'Your synced library is too large');
  assert.strictEqual(gh.calls.filter((c) => c.startsWith('PATCH')).length, writes, 'nothing sent');
});

await test('a sync file too large for the API\'s answer is read from its raw address', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await addBook(a, 'Dune', 'Frank Herbert');
  await setUpSync(a, gh.token, PASS);
  gh.truncate = true;
  const b = await device(gh);
  await setUpSync(b, gh.token, PASS);
  assert.deepStrictEqual(await titles(b), ['Dune']);
  assert.ok(gh.calls.some((c) => c.startsWith('GET https://gist.githubusercontent.com/')));
});

await test('Turn Off Sync… keeps the library and the gist; the bottom bar says Sync off', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await addBook(a, 'Dune', 'Frank Herbert');
  await setUpSync(a, gh.token, PASS);
  a.document.getElementById('turnOffSyncRow').click();
  assert.strictEqual(a.document.getElementById('sheetTitle').textContent, 'Turn off sync on this device?');
  clickSheetButton(a, 'Turn Off Sync');
  await waitFor(() => syncLine(a) === 'Sync off');
  assert.strictEqual(await a.db.getSyncSettings(), null);
  assert.deepStrictEqual(await titles(a), ['Dune']);
  assert.strictEqual(gh.gists.size, 1);
  assert.ok(isActive(a, 'settingsView'));
});

await test('a legacy comparison value migrates without re-uploading the Gist', async () => {
  const gh = fakeGitHub();
  const w = await device(gh);
  await addBook(w, 'Emma', 'Jane Austen');
  await setUpSync(w, gh.token, PASS);
  const settings = await w.db.getSyncSettings();
  const content = await w.syncRun.content(new Date().toISOString());
  settings.seenKey = w.sync.libraryKey(content.books, content.deleted, content.positions);
  delete settings.session;
  await w.db.saveSyncSettings(settings);
  await w.syncRun.locked();
  assert.match((await w.db.getSyncSettings()).seenKey, /^sha256:/);
  assert.ok(!gh.calls.some((c) => c.startsWith('PATCH')));
});

await test('two secret Gists block ambiguous setup but a known Gist still accepts its replacement token', async () => {
  const gh = fakeGitHub();
  const w = await device(gh);
  await setUpSync(w, gh.token, PASS);
  const original = (await w.db.getSyncSettings()).gistId;
  gh.gists.set('extra', { ...gh.gists.get(original), id: 'extra' });
  await assert.rejects(w.gist.findSyncGist(gh.token), /More than one/);
  gh.token = 'ghp_new';
  await w.replaceToken(gh.token);
  const stored = await w.db.getSyncSettings();
  assert.strictEqual(stored.token, gh.token);
  assert.strictEqual(stored.gistId, original);
});

await test('turning sync off while a write is busy finishes with no credentials', async () => {
  const gh = fakeGitHub();
  const w = await device(gh);
  await setUpSync(w, gh.token, PASS);
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const write = w.gist.writeFile;
  let started = false;
  w.gist.writeFile = async (...args) => { started = true; await barrier; return write(...args); };
  await addBook(w, 'Emma', 'Jane Austen');
  await waitFor(() => started);
  w.confirmTurnOffSync();
  clickSheetButton(w, 'Turn Off Sync');
  release();
  await waitFor(() => syncLine(w) === 'Sync off');
  assert.strictEqual(await w.db.getSyncSettings(), null);
  assert.strictEqual(await w.syncRun.locked(), null);
  assert.deepStrictEqual(await titles(w), ['Emma']);
});

await test('support validates a local draft, remembers it and protects typed details on Report a Problem', async () => {
  const w = await createApp();
  const d = w.document;
  await w.openSettings();
  d.getElementById('supportOpen').click();
  assert.ok(isActive(w, 'supportView'));
  d.getElementById('supportCreate').click();
  assert.strictEqual(d.activeElement.id, 'supportName');
  d.getElementById('supportName').value = 'Alex';
  d.getElementById('supportEmail').value = 'bad';
  d.getElementById('supportCreate').click();
  assert.strictEqual(d.activeElement.id, 'supportEmail');
  d.getElementById('supportDetails').value = 'Keep me';
  d.getElementById('supportBack').click();
  assert.ok(isActive(w, 'settingsView'));
  w.confirm = () => false;
  w.openReportPage();
  assert.strictEqual(d.getElementById('supportDetails').value, 'Keep me');
  w.confirm = () => true;
  w.openReportPage();
  assert.strictEqual(d.getElementById('supportType').value, 'Problem');
  assert.match(d.getElementById('supportDetails').value, /What I was doing/);
});

await test('editing notes preserves a rating changed elsewhere while the editor was open', async () => {
  const w = await createApp();
  const id = await addBook(w, 'Emma', 'Jane Austen');
  await w.openDetail(id);
  await w.enterEditMode();
  await w.db.updateBook(id, { rating: 5 });
  w.document.getElementById('editNotes').value = 'Read again';
  await w.saveEdit();
  const book = await w.db.getBook(id);
  assert.strictEqual(book.rating, 5);
  assert.strictEqual(book.notes, 'Read again');
});

await test('a deleted or replaced token cannot be restored by a delayed sync completion', async () => {
  const gh = fakeGitHub();
  const w = await device(gh);
  await setUpSync(w, gh.token, PASS);
  const old = await w.db.getSyncSettings();
  assert.match(old.seenKey, /^sha256:/);
  const next = { ...old, token: 'another', session: 'new' };
  assert.ok(await w.db.saveSyncSettings(next, old));
  assert.strictEqual(await w.db.saveSyncSettings(old, old), false);
  assert.strictEqual((await w.db.getSyncSettings()).token, 'another');
  await w.db.clearSyncSettings();
  assert.strictEqual(await w.db.saveSyncSettings(next, next), false);
  assert.strictEqual(await w.db.getSyncSettings(), null);
});

await test('a competing device that publishes during sealing is merged before PATCH', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  const b = await device(gh);
  await setUpSync(a, gh.token, PASS);
  await setUpSync(b, gh.token, PASS);
  a.syncTiming.delayMs = b.syncTiming.delayMs = 60000;
  await addBook(a, 'A', 'A');
  await addBook(b, 'B', 'B');
  const seal = a.sync.seal;
  a.sync.seal = async (...args) => {
    a.sync.seal = seal;
    await b.syncRun.locked();
    return seal(...args);
  };
  await a.syncRun.locked();
  await b.syncRun.locked();
  assert.deepStrictEqual(await titles(a), ['A', 'B']);
  assert.deepStrictEqual(await titles(b), ['A', 'B']);
  const writes = () => gh.calls.filter((c) => c.startsWith('PATCH')).length;
  const before = writes();
  await a.syncRun.locked();
  assert.strictEqual(writes(), before);
  a.close(); b.close();
});

await test('a saved GitHub pause blocks the next sync without another request', async () => {
  const gh = fakeGitHub();
  const a = await device(gh);
  await setUpSync(a, gh.token, PASS);
  gh.rateLimited = true;
  await assert.rejects(a.syncRun.locked(), (e) => e.kind === 'rate');
  const before = gh.calls.length;
  gh.rateLimited = false;
  await assert.rejects(a.syncRun.locked(), (e) => e.kind === 'rate' && e.until > Date.now());
  assert.strictEqual(gh.calls.length, before);
});

await test('invalid backup positions and cancelled previews cannot alter the library', async () => {
  const w = await createApp();
  await addBook(w, 'Original', 'Author');
  const data = { format: 'mybooks-backup', version: 3, books: [], deleted: [], positions: [{ uid: 'missing' }] };
  const load = () => w.handleRestoreFile({ target: { files: [fakeFile(JSON.stringify(data))], value: 'x' } });
  await load();
  assert.match(w.document.getElementById('sheetTitle').textContent, /can't be restored/);
  data.positions = [];
  await load();
  clickSheetButton(w, 'Cancel');
  assert.deepStrictEqual(await titles(w), ['Original']);
});

await test('clearing downloaded covers targets only the linked image cache', async () => {
  const w = await createApp();
  const removed = [];
  w.caches = { delete: async (name) => removed.push(name) };
  w.confirmClearCovers();
  clickSheetButton(w, 'Clear Downloaded Covers');
  await wait(5);
  assert.deepStrictEqual(removed, ['mybooks-covers']);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('Failed:', failures.join(', '));
process.exit(fail === 0 ? 0 : 1);
}

main();

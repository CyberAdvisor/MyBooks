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
const HTML = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
const JS_FILES = ['js/logic.js', 'js/records.js', 'js/db.js', 'js/api.js', 'js/csv.js', 'js/rating.js', 'js/app.js'];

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
  window.fetch = async (url) => { throw new Error('unexpected real fetch: ' + url); };
  window.downloads = [];
  window.URL.createObjectURL = (blob) => { window.downloads.push(blob); return 'blob:test'; };
  window.URL.revokeObjectURL = () => {};
  if (options.before) await options.before(window);

  for (const file of JS_FILES) {
    window.eval(fs.readFileSync(path.join(APP_DIR, file), 'utf8'));
  }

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

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));

async function main() {
// ---------- Startup and the page ----------

await test('the Library shows the My Books header, Find, the view bar and the version in the bottom bar', async () => {
  const window = await createApp();
  const d = window.document;
  assert.strictEqual(d.title, 'My Books');
  assert.strictEqual(d.querySelector('.brand-name').textContent, 'My Books');
  assert.strictEqual(d.querySelector('.brand-tagline').textContent, 'Find. Read. Remember.');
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

await test('a waiting new version shows "Update available" with its version; Restart tells it to take over', async () => {
  const fake = fakeServiceWorker({ controller: true, waiting: true });
  const window = await createApp(withServiceWorker(fake));
  const d = window.document;
  assert.strictEqual(d.getElementById('updateBar').hidden, false);
  assert.strictEqual(d.getElementById('updateDetail').textContent, 'A new version is ready.');
  assert.strictEqual(JSON.stringify(fake.posted), '[{"type":"version"}]');
  fake.sw.emit('message', { data: { type: 'version', version: 'v9.9.9' } });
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
  assert.strictEqual(d.getElementById('announcementLink').getAttribute('href'), 'https://mybooks.fyi/#whats-coming');
  assert.strictEqual(d.getElementById('announcementLink').getAttribute('rel'), 'noopener');
  d.getElementById('announcementDismiss').click();
  assert.strictEqual(banner.hidden, true);
  assert.strictEqual(window.localStorage.getItem('book_library_dismissed_announcement'), '2026-12-whats-coming');
  window.renderAnnouncement();
  assert.strictEqual(banner.hidden, true);
});

await test('pages carry a Content Security Policy and load nothing inline or from other sites', async () => {
  const landing = fs.readFileSync(path.join(APP_DIR, '..', 'index.html'), 'utf8');
  for (const [name, html] of [['app', HTML], ['landing', landing]]) {
    const csp = (html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/) || [])[1];
    assert.ok(csp, name + ': no CSP meta tag');
    assert.match(csp, /default-src 'self'/, name);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/, name);
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc="js\/)[^>]*>/, name + ': inline or third-party <script>');
    assert.doesNotMatch(html, /\sstyle="/, name + ': style="" attribute');
    assert.doesNotMatch(html, /<style[\s>]/, name + ': <style> block');
    assert.doesNotMatch(html, /\s(src|href)="https?:\/\/(?!openlibrary\.org|github\.com|ko-fi\.com|mybooks\.fyi)/, name + ': resource from another site');
  }
  const appCsp = HTML.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  assert.match(appCsp, /connect-src 'self' https:\/\/openlibrary\.org;/, 'connect-src: the site and Open Library only');
  assert.doesNotMatch(HTML, /maximum-scale/, 'pinch-zoom stays on');
  assert.doesNotMatch(HTML, /(fill|stroke)="#/, 'colours come from style.css, not the markup');
  const appJs = fs.readFileSync(path.join(APP_DIR, 'js', 'app.js'), 'utf8');
  assert.doesNotMatch(appJs, /style="/, 'app.js renders a style="" attribute');
  assert.doesNotMatch(appJs, /innerHTML/, 'app.js builds elements, never HTML strings');
  const versions = new Set(HTML.match(/\?v=[\d.]+/g));
  assert.strictEqual(versions.size, 1, 'every ?v= is the same version');
  assert.strictEqual(Array.from(versions)[0], '?v=' + appJs.match(/APP_VERSION = 'v([\d.]+)'/)[1], '?v= matches APP_VERSION');

  // The service worker keeps exactly what the page loads, under the same version.
  const sw = require('./sw.js');
  assert.strictEqual(sw.VERSION, appJs.match(/APP_VERSION = '([^']+)'/)[1], 'sw.js VERSION matches APP_VERSION');
  const pageFiles = Array.from(HTML.matchAll(/\s(?:src|href)="((?:js\/|style\.css|manifest|icons\/)[^"]*)"/g), (m) => m[1]);
  pageFiles.forEach((f) => assert.ok(sw.appFiles(sw.VERSION).includes(f), `sw.js doesn't keep ${f}`));
  sw.appFiles(sw.VERSION).filter((f) => f !== './').forEach((f) => assert.ok(fs.existsSync(path.join(APP_DIR, f.split('?')[0])), `${f} is missing`));
  const manifest = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'manifest.webmanifest'), 'utf8'));
  manifest.icons.forEach((icon) => assert.ok(sw.appFiles(sw.VERSION).includes(icon.src), `sw.js doesn't keep ${icon.src}`));
});

// ---------- Database version 2: the upgrade from version 1 ----------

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
  await wait(30);
  assert.strictEqual(window.downloads.length, 1);
  const saved = JSON.parse(await window.downloads[0].text());
  assert.ok(Array.isArray(saved) && saved.length === 4 && saved[0].status === 'To Read', 'the backup is the library as it was, before the upgrade');

  const books = await window.db.getAllBooks();
  const byTitle = Object.fromEntries(books.map((b) => [b.title, b]));
  assert.deepStrictEqual(
    ['Dune', 'Emma', 'Sapiens', 'Foundation'].map((t) => byTitle[t].status),
    ['Next Up', 'Next Up', 'Unread', 'Read']
  );
  assert.strictEqual(byTitle.Sapiens.source, 'Library', 'an old array source keeps its first value');
  assert.strictEqual(byTitle.Dune.rating, 5);
  assert.strictEqual(byTitle.Dune.notes, 'keep me');
  assert.strictEqual(byTitle.Foundation.finished, '', 'a book read before Finished existed has none');
  assert.strictEqual(new Set(books.map((b) => b.uid)).size, 4, 'every book gets its own uid');
  assert.ok(books.every((b) => !Number.isNaN(Date.parse(b.modifiedAt))));
  assert.ok(d.getElementById('listContent').textContent.includes('Dune'));

  const conn = await window.db.openDB();
  assert.strictEqual(conn.version, 2);
  assert.ok(conn.objectStoreNames.contains('epubs'));

  const again = await createApp({ factory });
  assert.strictEqual(again.document.getElementById('sheet').hidden, true, 'asked once: an upgraded library is not asked again');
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
  await new Promise((resolve) => { const r = factory.open('book_library', 3); r.onsuccess = () => { r.result.close(); resolve(); }; });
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
  assert.deepStrictEqual(labels(), ['Series', 'Category', 'Status', 'Rating', 'Source']);
  assert.strictEqual(d.querySelector('#detailFields .stars').textContent, '★★★★☆');
  assert.strictEqual(d.getElementById('detailStatusBadge').textContent, 'Next Up');
  assert.strictEqual(d.getElementById('bookActionBtn').textContent, 'Read Now');
  assert.ok(d.getElementById('detailNotes').classList.contains('empty'));

  d.getElementById('bookActionBtn').click();
  await wait();
  assert.strictEqual((await window.db.getBook(id)).status, 'Reading');
  assert.strictEqual(d.getElementById('bookActionBtn').textContent, 'Mark Read');

  d.getElementById('bookActionBtn').click();
  await wait();
  const read = await window.db.getBook(id);
  assert.strictEqual(read.status, 'Read');
  assert.strictEqual(read.finished, window.records.localDateString(), 'Mark Read sets Finished to today');
  assert.strictEqual(d.getElementById('bookActionBtn'), null, 'Read has no button');
  assert.deepStrictEqual(labels(), ['Series', 'Category', 'Status', 'Rating', 'Source', 'Finished']);
});

await test('Unread: the Book page button moves the book to Next Up', async () => {
  const window = await createApp();
  const d = window.document;
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A' }));
  await window.openDetail(id);
  assert.strictEqual(d.getElementById('bookActionBtn').textContent, 'Next Up');
  d.getElementById('bookActionBtn').click();
  await wait();
  assert.strictEqual((await window.db.getBook(id)).status, 'Next Up');
});

await test('editing and saving persists every field, including a pasted cover image and a Finished date', async () => {
  const window = await createApp();
  const d = window.document;
  let resizeCalls = 0;
  window.resizeImageToDataUrl = async () => { resizeCalls++; return `data:image/jpeg;base64,FAKE${resizeCalls}`; };

  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Other', author: 'X', category: 'Fantasy' }));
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
  d.getElementById('editSynopsis').value = 'A synopsis.';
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

await test('Source select: seeds plus the values books use, then "+ Add new source…", which adds and selects a value', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'P', author: 'B', source: 'Paper' }));
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'T', author: 'A' }));
  await window.openDetail(id);
  await window.enterEditMode();
  const options = () => Array.from(d.getElementById('editSource').options).map((o) => o.textContent);
  assert.deepStrictEqual(options(), ['—', 'Kindle', 'Kobo', 'Library', 'Paper', 'Yomu', '+ Add new source…']);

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
  assert.deepStrictEqual(Object.keys(ids).map(button), ['Mark Read', 'Read Now', 'Next Up', null, null]);
  assert.strictEqual(row('Reading').querySelector('.row-source').textContent, 'Kindle');
  assert.strictEqual(row('Read').querySelector('.row-source'), null);
  assert.strictEqual(row('Next Up').querySelector('.row-series').textContent, 'Dune · #1');
  assert.strictEqual(row('Read').querySelector('.stars').textContent, '★★★★★');
  assert.deepStrictEqual(Array.from(d.querySelectorAll('.section-header .label')).map((x) => x.textContent), ['Reading', 'Next Up', 'Read', 'Unread', 'Wanted']);

  row('Unread').querySelector('.row-action-btn').click();
  await wait();
  assert.strictEqual((await window.db.getBook(ids.Unread)).status, 'Next Up');
  row('Reading').querySelector('.row-action-btn').click();
  await wait();
  const done = await window.db.getBook(ids.Reading);
  assert.deepStrictEqual([done.status, done.finished], ['Read', window.records.localDateString()]);
});

await test('Find filters every view, series included, and says when nothing matches', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert', series: 'Arrakis' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Emma', author: 'Jane Austen' }));
  await window.renderListView();
  const find = (q) => { d.getElementById('searchInput').value = q; d.getElementById('searchInput').dispatchEvent(new window.Event('input', { bubbles: true })); };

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
});

await test('Categories: built from the books, Uncategorized when some book has none, and drilling into it works', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Has Category', author: 'A', category: 'Fiction' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'No Category', author: 'B' }));
  d.querySelector('#librarySegmented .segment[data-mode="categories"]').click();
  await wait();
  assert.deepStrictEqual(Array.from(d.querySelectorAll('#listContent .row')).map((r) => r.dataset.indexValue), ['Fiction', 'Uncategorized']);
  d.querySelector('#listContent .row[data-index-value="Uncategorized"]').click();
  await wait();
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

await test('Settings › Sources: seeds always listed, counts per value, and a rename to an existing name joins the two', async () => {
  const window = await createApp();
  const d = window.document;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'A', author: 'X', source: 'Paper' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'B', author: 'Y', source: 'Paper' }));
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'C', author: 'Z', source: 'Kindle' }));
  await window.openSettings();
  assert.strictEqual(d.getElementById('sourcesCount').textContent, '5');
  assert.strictEqual(d.getElementById('categoriesCount').textContent, '0');
  d.getElementById('sourcesListBtn').click();
  await wait();
  const rows = () => Array.from(d.querySelectorAll('#listsContent .settings-row')).map((r) => r.textContent.replace('›', '').trim());
  assert.deepStrictEqual(rows(), ['Kindle1 book', 'Kobo0 books', 'Library0 books', 'Paper2 books', 'Yomu0 books']);

  d.querySelector('#listsContent .settings-row[data-value="Paper"]').click();
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Rename “Paper”');
  assert.ok(d.getElementById('sheetBody').textContent.includes('Changes it on 2 books.'));
  d.querySelector('#sheetBody input').value = 'kindle';
  clickSheetButton(window, 'Rename');
  await wait(30);
  assert.deepStrictEqual((await window.db.getAllBooks()).map((b) => b.source), ['Kindle', 'Kindle', 'Kindle']);
  assert.deepStrictEqual(rows(), ['Kindle3 books', 'Kobo0 books', 'Library0 books', 'Yomu0 books'], 'Paper is gone: no book uses it');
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

await test('Back Up Now downloads a version-2 backup with books and deletions', async () => {
  const window = await createApp();
  window.confirm = () => true;
  await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Kept', author: 'A' }));
  const gone = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Gone', author: 'B' }));
  await window.db.deleteBook(gone);
  await window.handleBackupNow();
  const backup = JSON.parse(await window.downloads[0].text());
  assert.deepStrictEqual([backup.format, backup.version], ['mybooks-backup', 2]);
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
  await wait(30);
  assert.strictEqual(d.getElementById('sheetTitle').textContent, 'Restore complete');
  assert.deepStrictEqual(Array.from(d.querySelectorAll('.sheet-count-value')).map((x) => x.textContent), ['1', '0', '0', '0']);
  const books = await window.db.getAllBooks();
  assert.deepStrictEqual(books.map((b) => b.title).sort(), ['From Backup', 'Only here']);
  assert.ok(await window.db.getBook(keepId));
  assert.strictEqual(books.find((b) => b.uid === 'f1').finished, '2026-11-30');

  await window.handleRestoreFile({ target: { files: [fakeFile(JSON.stringify(backup))], value: 'x' } });
  await wait(30);
  assert.deepStrictEqual(Array.from(d.querySelectorAll('.sheet-count-value')).map((x) => x.textContent), ['0', '0', '0', '1'], 'the same file again changes nothing');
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
  await wait(30);
  assert.deepStrictEqual(Array.from(d.querySelectorAll('.sheet-count-value')).map((x) => x.textContent), ['1', '0', '0', '1']);
  assert.strictEqual((await window.db.getBook(id)).notes, 'mine');
  const emma = (await window.db.getAllBooks()).find((b) => b.title === 'Emma');
  assert.deepStrictEqual([emma.status, emma.source], ['Next Up', 'Library']);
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

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('Failed:', failures.join(', '));
process.exit(fail === 0 ? 0 : 1);
}

main();

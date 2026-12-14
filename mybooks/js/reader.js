/**
 * reader.js
 * The EPUB reader page (reader.html, opened as reader?book=<id>): opens the book's EPUB kept
 * on this device with the pinned foliate-js (js/foliate/), at the saved
 * position, and keeps the position as you read. Page turns: tap the left or
 * right third, swipe (foliate-js), or the arrow keys. Aa opens the reading
 * settings, kept per device for every book (epubs.js turns them into CSS).
 * On the last page it offers Mark Read once each time the book is opened.
 *
 * With sync on, the reader syncs too (syncrun.js): as it opens, 5 seconds
 * after the last page turn, and when the page is hidden. A position is
 * saved only once you have turned a page (not when the page merely settles
 * as the book opens), and sync keeps the further place (epubs.positionWins),
 * so neither opening a book nor turning a page on a device that hadn't synced
 * yet takes you back; a further position that arrives before you turn a page
 * takes the reader there. Sync
 * problems stay in the console here: the Library shows them when it opens.
 *
 * A module, loaded after the classic scripts it uses: logic, records,
 * epubs, db, sync, gist and syncrun. Book pages run no scripts: the page's policy blocks them,
 * and their script elements, handlers and javascript: links are removed
 * before a page is shown (epubs.cleanPage).
 */
import { makeBook } from './foliate/view.js';

const SETTINGS_KEY = 'mybooks_reader_settings';
const SAVE_DELAY_MS = 600; // a position is saved this long after the last page turn
const SYNC_DELAY_MS = 5000; // and synced this long after it
// Why the renderer moved, when it was you: a page turn (keys, taps), a swipe
// or scrolling. Layout settling as a book opens, a resize and a jump to a
// synced position move it too ('anchor', 'navigation'), but aren't you.
const YOUR_MOVES = ['page', 'snap', 'scroll'];

const $ = (id) => document.getElementById(id);

const reader = {
  bookId: null,
  book: null,
  view: null,
  settings: null,
  saveTimer: null,
  pending: null,      // a position waiting to be saved
  offeredMarkRead: false,
  ready: false,       // the book has opened at its saved place
  moved: false,       // you have turned a page: positions are saved from now on
  syncTimer: null,
  syncing: false,
  syncAgain: false,
  pausedUntil: 0,     // GitHub asked to wait until then (ms)
  saveProblem: '',    // why your place isn't being saved (the foot line says so until a save works)
  footText: '',       // the chapter and progress, shown when there's no problem
};

/** Shows why there is no book to read, with a way back to its Book page. */
function showMissing(title, text) {
  $('readerMissingTitle').textContent = title;
  $('readerMissingText').textContent = text;
  $('readerMissing').hidden = false;
  $('readerBook').hidden = true;
  $('readerFoot').hidden = true;
}

function loadSettings() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(SETTINGS_KEY)); } catch (e) { /* defaults */ }
  return epubs.normalizeReaderSettings(raw);
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(reader.settings)); } catch (e) { /* this visit only */ }
}

/** Puts the settings on the page around the book, on the book's pages, and in the Aa sheet. */
function applySettings() {
  const s = reader.settings;
  document.documentElement.classList.toggle('theme-light', s.theme === 'light');
  document.documentElement.classList.toggle('theme-dark', s.theme === 'dark');
  // The browser's own bar (Safari's on iPhone) takes the page's colour.
  const barColour = document.querySelector('meta[name="theme-color"]');
  if (barColour) barColour.setAttribute('content', epubs.readerBarColour(s));
  document.querySelectorAll('#readerSettings [data-setting]').forEach((group) => {
    group.querySelectorAll('.segment').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.value === s[group.dataset.setting]);
    });
  });
  $('fontSizeValue').textContent = String(s.fontSize);
  const renderer = reader.view && reader.view.renderer;
  if (!renderer) return;
  Object.entries(epubs.readerLayout(s)).forEach(([name, value]) => renderer.setAttribute(name, value));
  renderer.setStyles(epubs.readerCss(s));
}

function changeSetting(key, value) {
  reader.settings = epubs.normalizeReaderSettings(Object.assign({}, reader.settings, { [key]: value }));
  saveSettings();
  applySettings();
}

/** Saves the position waiting to be saved, now. */
function savePending() {
  clearTimeout(reader.saveTimer);
  const position = reader.pending;
  reader.pending = null;
  if (!position) return Promise.resolve();
  return db.saveReadingPosition(reader.bookId, position).then(() => {
    if (reader.saveProblem) { reader.saveProblem = ''; showFoot(); }
  }, (e) => {
    console.error('Saving the position failed:', e);
    reader.saveProblem = epubs.saveProblemLabel(e);
    showFoot();
  });
}

/** The foot line: why your place isn't being saved, else the chapter and progress. */
function showFoot() {
  const foot = $('readerFoot');
  foot.textContent = reader.saveProblem || reader.footText;
  foot.classList.toggle('problem', Boolean(reader.saveProblem));
}

/** Saves the position a moment after the last page turn, and syncs a few seconds later. */
function queuePositionSave(position) {
  reader.pending = position;
  clearTimeout(reader.saveTimer);
  reader.saveTimer = setTimeout(savePending, SAVE_DELAY_MS);
  clearTimeout(reader.syncTimer);
  reader.syncTimer = setTimeout(syncNow, SYNC_DELAY_MS);
}

/**
 * One sync (syncrun.js), if sync is on here and the device is online. When
 * it brings a further position for this book and you haven't moved yet, the
 * reader goes there.
 */
async function syncNow() {
  if (reader.syncing) { reader.syncAgain = true; return; }
  clearTimeout(reader.syncTimer);
  if (navigator.onLine === false || reader.pausedUntil > Date.now()) return;
  reader.syncing = true;
  try {
    const result = await syncRun.locked();
    if (result && result.moved.includes(reader.bookId) && !reader.moved && reader.ready) await goToSyncedPosition();
  } catch (e) {
    if (e && e.kind === 'rate') reader.pausedUntil = e.until;
    console.warn('Sync from the reader stopped:', e && e.message ? e.message : e);
  } finally {
    reader.syncing = false;
  }
  if (reader.syncAgain) { reader.syncAgain = false; syncNow(); }
}

/** Goes to the position sync just stored for this book. */
async function goToSyncedPosition() {
  const copy = await db.getEpub(reader.bookId);
  if (!copy || !copy.cfi || reader.moved) return;
  await reader.view.goTo(copy.cfi);
}

/** A location as the reader shows and saves it. */
function placeOf(location) {
  const chapter = ((location.tocItem && location.tocItem.label) || '').trim();
  const fraction = typeof location.fraction === 'number' ? location.fraction : null;
  return { cfi: location.cfi, fraction, chapter };
}

/**
 * The renderer moved, for the reason it gives; runs after the view has
 * updated lastLocation. Once you have moved, every new place is saved.
 */
function onRendererRelocate(reason) {
  if (YOUR_MOVES.includes(reason)) reader.moved = true;
  if (reader.moved && reader.view.lastLocation) queuePositionSave(placeOf(reader.view.lastLocation));
}

/** The view moved: the foot line, and Mark Read on the last page. */
function onRelocate(detail) {
  const place = placeOf(detail);
  reader.footText = epubs.footLabel(place.chapter, place.fraction);
  showFoot();
  const renderer = reader.view.renderer;
  if (renderer && renderer.atEnd && !reader.offeredMarkRead && reader.book.status !== 'Read') {
    reader.offeredMarkRead = true;
    $('readerFinished').hidden = false;
  }
}

/** Arrow keys turn pages, on the page and inside the book's pages. */
function onKeydown(e) {
  if (!reader.view || !$('readerSettings').hidden || !$('readerFinished').hidden) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); reader.view.goLeft(); }
  if (e.key === 'ArrowRight') { e.preventDefault(); reader.view.goRight(); }
}

/**
 * A tap in a book page: the left third of the window goes back a page, the
 * right third forward. Links and selected text are left alone. The tap's
 * place in the window is where the book's frame sits plus where in the
 * frame the tap was.
 */
function onBookClick(e) {
  const doc = e.target.ownerDocument;
  if (e.target.closest && e.target.closest('a[href]')) return;
  const selection = doc.getSelection();
  if (selection && !selection.isCollapsed) return;
  const frame = doc.defaultView.frameElement;
  const x = ((frame ? frame.getBoundingClientRect().left : 0) + e.clientX) / window.innerWidth;
  if (x < 1 / 3) reader.view.goLeft();
  else if (x > 2 / 3) reader.view.goRight();
}

function wireControls() {
  document.addEventListener('keydown', onKeydown);
  $('readerSettingsBtn').addEventListener('click', () => { $('readerSettings').hidden = false; });
  $('readerSettingsDone').addEventListener('click', () => { $('readerSettings').hidden = true; });
  document.querySelectorAll('#readerSettings [data-setting]').forEach((group) => {
    group.addEventListener('click', (e) => {
      const btn = e.target.closest('.segment');
      if (btn) changeSetting(group.dataset.setting, btn.dataset.value);
    });
  });
  $('fontSmaller').addEventListener('click', () => changeSetting('fontSize', epubs.stepFontSize(reader.settings.fontSize, -1)));
  $('fontLarger').addEventListener('click', () => changeSetting('fontSize', epubs.stepFontSize(reader.settings.fontSize, 1)));
  $('readerNotNow').addEventListener('click', () => { $('readerFinished').hidden = true; });
  $('readerMarkRead').addEventListener('click', async () => {
    $('readerFinished').hidden = true;
    reader.book = await db.updateBook(reader.bookId, { status: 'Read' });
    syncNow();
  });
  // Leaving the page (another app, the Library, a closed tab): keep and sync the place now.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') savePending().then(syncNow);
  });
}

/** Opens the book's file with foliate-js, removing scripts from its pages first. */
async function openBook(copy) {
  const file = new File([copy.bytes], copy.name || 'book.epub', { type: 'application/epub+zip' });
  const book = await makeBook(file);
  const target = book.transformTarget;
  if (target) {
    // Script files are never loaded; pages lose their scripts and handlers.
    target.addEventListener('load', ({ detail }) => { if (detail.isScript) detail.allow = false; });
    target.addEventListener('data', ({ detail }) => {
      if (!epubs.PAGE_TYPES.includes(detail.type)) return;
      detail.data = Promise.resolve(detail.data)
        .then((data) => (typeof data === 'string' ? data : data.text()))
        .then((text) => epubs.cleanPage(text, detail.type, DOMParser, new XMLSerializer()));
    });
  }
  const view = document.createElement('foliate-view');
  reader.view = view;
  window.readerView = view; // for the browser tests and the console
  $('readerBook').append(view);
  view.addEventListener('relocate', (e) => onRelocate(e.detail));
  view.addEventListener('load', (e) => {
    const doc = e.detail.doc;
    doc.addEventListener('keydown', onKeydown);
    doc.addEventListener('click', onBookClick);
  });
  await view.open(book);
  // Added after the view's own listener, so lastLocation is already the new place.
  view.renderer.addEventListener('relocate', (e) => onRendererRelocate(e.detail.reason));
  applySettings();
  await view.init({ lastLocation: copy.cfi || null, showTextStart: !copy.cfi });
  reader.ready = true;
}

async function start() {
  if (logic.isFramed(window)) {
    document.body.textContent = 'My Books can\'t run inside another page. Open mybooks.fyi/mybooks/ directly.';
    return;
  }
  reader.settings = loadSettings();
  applySettings();
  wireControls();

  const id = Number(new URLSearchParams(location.search).get('book'));
  reader.bookId = id;
  if (id) {
    $('readerBack').href = `./#book=${id}`;
    $('readerMissingBtn').href = `./#book=${id}`;
  }
  try {
    await db.convertBlobCopies(); // a copy kept the old way (see db.js)
    reader.book = id ? await db.getBook(id) : null;
    if (!reader.book) {
      showMissing('This book isn\'t in your library', 'It may have been deleted on this device.');
      $('readerMissingBtn').textContent = 'Open My Books';
      $('readerMissingBtn').href = './';
      return;
    }
    $('readerTitle').textContent = reader.book.title || 'Untitled';
    document.title = `${reader.book.title || 'Untitled'} · My Books`;
    const copy = await db.getEpub(id);
    if (epubs.epubState(reader.book, copy) !== 'here') {
      showMissing('This book’s EPUB isn’t on this device', 'On its Book page, tap Find… and pick the file from your iCloud Drive folder.');
      return;
    }
    $('readerSettingsBtn').hidden = false;
    await openBook(copy);
    syncNow(); // a newer place read on another device, before you move

  } catch (err) {
    console.error('The reader couldn\'t open the book:', err);
    $('readerSettingsBtn').hidden = true; // no book to set up
    showMissing('This EPUB couldn’t be opened', epubs.openFailureText(logic.problemDetails(err)));
    $('readerMissingBtn').textContent = 'Open Book Page';
  }
}

start();

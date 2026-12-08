/**
 * reader.js
 * The EPUB reader page (reader.html?book=<id>): opens the book's EPUB kept
 * on this device with the pinned foliate-js (js/foliate/), at the saved
 * position, and keeps the position as you read. Page turns: tap the left or
 * right third, swipe (foliate-js), or the arrow keys. Aa opens the reading
 * settings, kept per device for every book (epubs.js turns them into CSS).
 * On the last page it offers Mark Read once each time the book is opened.
 *
 * A module, loaded after the classic scripts it uses: logic, records,
 * epubs and db. Book pages run no scripts: the page's policy blocks them,
 * and their script elements, handlers and javascript: links are removed
 * before a page is shown (epubs.cleanPage).
 */
import { makeBook } from './foliate/view.js';

const SETTINGS_KEY = 'mybooks_reader_settings';
const SAVE_DELAY_MS = 600; // a position is saved this long after the last page turn

const $ = (id) => document.getElementById(id);

const reader = {
  bookId: null,
  book: null,
  view: null,
  settings: null,
  saveTimer: null,
  offeredMarkRead: false,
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

/** Saves the position a moment after the last page turn. */
function queuePositionSave(position) {
  clearTimeout(reader.saveTimer);
  reader.saveTimer = setTimeout(() => {
    db.saveReadingPosition(reader.bookId, position).catch((e) => console.error('Saving the position failed:', e));
  }, SAVE_DELAY_MS);
}

function onRelocate(detail) {
  const chapter = (detail.tocItem && detail.tocItem.label) || '';
  const fraction = typeof detail.fraction === 'number' ? detail.fraction : null;
  $('readerFoot').textContent = epubs.footLabel(chapter.trim(), fraction);
  queuePositionSave({ cfi: detail.cfi, fraction, chapter: chapter.trim() });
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
  applySettings();
  await view.init({ lastLocation: copy.cfi || null, showTextStart: !copy.cfi });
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
  } catch (err) {
    console.error('The reader couldn\'t open the book:', err);
    showMissing('This EPUB couldn’t be opened', err && err.message ? err.message : String(err));
  }
}

start();

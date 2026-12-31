/**
 * app.js
 * DOM-facing application controller. Wires together db.js, records.js,
 * epubs.js, epubfile.js, api.js, csv.js, rating.js, logic.js, sync.js,
 * syncrun.js and gist.js to render the screens and handle what the user does.
 *
 * This file holds no business rules of its own beyond DOM wiring: filtering,
 * grouping, statuses, record stamps, backups and merging live in the modules
 * above, where the Node tests cover them. Every element that shows user text
 * is built with el() (text content, never HTML).
 */

// Refuse to run inside another site's frame (clickjacking): GitHub Pages
// can't send a frame-ancestors header, so this stands in for it. It runs
// first, before anything touches storage, and the throw stops the rest of
// this file from loading. (Scripts load at the end of <body>, so it exists.)
if (logic.isFramed(window)) {
  document.body.textContent = 'My Books can\'t run inside another page. Open mybooks.fyi/mybooks/ directly.';
  throw new Error('My Books is inside a frame; not starting.');
}

// App version, shown in the bottom bar and in Settings › About. Bump it,
// every ?v= in index.html and CHANGELOG.md together on every release.
const APP_VERSION = 'v2.5.0';

// The announcement shown at the top of the Library until dismissed. Give a
// new announcement a new id so it shows again for people who dismissed the
// last one; set ANNOUNCEMENT to null to show none.
const ANNOUNCEMENT = {
  id: '2026-12-mybooks-2',
  title: 'My Books 2.5',
  text: 'Backups now include your reading positions. Review Covers in Settings shows how much space your cover images use.',
  linkText: 'Read the guide',
  url: '/guide/',
};
const ANNOUNCEMENT_DISMISSED_KEY = 'book_library_dismissed_announcement';
const COLLAPSE_STATE_KEY = 'book_library_collapsed_sections';
// Where the category and source lists used to be kept; they are now built
// from the books, so these are cleared at start.
const OLD_LIST_KEYS = ['book_library_categories', 'book_library_sources'];

// Under "No books yet" when My Books runs from the Home Screen, which keeps
// a library of its own (logic.isHomeScreenApp).
const HOME_SCREEN_HINT = 'Have a library in Safari? The Home Screen app keeps its own. In Safari, open Settings › Back Up Now; then here, Settings › Restore from Backup…, and Match EPUBs… for your EPUB files.';

const RATING_OPTIONS = [1, 2, 3, 4, 5];
const STATUS_OPTIONS = logic.STATUS_ORDER;
// Sources always offered and listed, whether or not a book uses them.
// Sentinel option values for "+ Add new…" in the Edit screen's selects -
// never a real name, so they can't collide.
const ADD_NEW_VALUE = { category: '__add_new_category__', source: '__add_new_source__' };
const LIST_FIELDS = {
  source: {
    title: 'Sources', seeds: [], selectId: 'editSource', prompt: 'New source name:', addLabel: '+ Add new source…',
    note: 'A source stays while any book uses it.',
  },
  category: {
    title: 'Categories', seeds: [], selectId: 'editCategory', prompt: 'New category name:', addLabel: '+ Add new category…',
    note: 'A category stays while any book uses it.',
  },
};

// In-memory app state
const state = {
  currentDetailId: null,   // id of the book on the Book page / Edit Book
  addMatches: [],           // last set of match candidates shown in Add Book
  previewMatch: null,       // match candidate shown in the (unsaved) preview
  previewContext: null,     // 'add' | 'refresh' - which flow opened the preview
  refreshMatches: [],       // last set of match candidates from Refresh from Online Sources
  editCoverValue: '',       // working copy of coverUrl while editing (may be a data: URI)
  originalEdit: null, // normalized form values when Edit opened
  editValueLists: { category: [], source: [] }, // options in Edit's selects, incl. values added there
  searchQuery: '',
  listMode: 'status',       // 'status' | 'authors' | 'categories' | 'series' | 'drilldown'
  drilldownType: null,      // 'author' | 'category' | 'series', when listMode === 'drilldown'
  drilldownValue: null,     // the author/category/series name being viewed
  listsField: null,         // 'source' | 'category' on Settings › Lists
  epubIndex: new Map(),     // bookId -> this device's EPUB copy, without its file (db.getEpubIndex)
  epubPickFor: null,        // id of the book whose Find… / Add EPUB… picker is open
  epubOpenAfter: false,     // the picker came from Read Now: open the reader once the file is kept
};

// ---------- Small DOM helpers ----------

/**
 * Builds an element. props: class, text (text content), and any property or
 * attribute (data-*, aria-*, for, role, autocapitalize, autocorrect, type…). children: elements or strings
 * (added as text). Nothing is ever parsed as HTML.
 */
function el(tag, props, children) {
  const node = document.createElement(tag);
  Object.entries(props || {}).forEach(([key, value]) => {
    if (value === undefined || value === null || value === false) return;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('data-') || key.startsWith('aria-') || ['for', 'role', 'autocapitalize', 'autocorrect'].includes(key)) node.setAttribute(key, value);
    else node[key] = value;
  });
  (children || []).forEach((child) => {
    if (child === null || child === undefined || child === false) return;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  });
  return node;
}

function $(id) {
  return document.getElementById(id);
}

/** Replaces an element's children with the given nodes. */
function fill(container, nodes) {
  container.replaceChildren(...nodes.filter(Boolean));
}

/**
 * Shows a cover URL (https or data:) as an element's background. Set through
 * the CSSOM rather than an inline style attribute, so the Content Security Policy
 * can forbid inline styles, and quoted with JSON.stringify so a URL can't
 * break out of url().
 */
function setCoverImage(node, url) {
  if (node) node.style.backgroundImage = url ? `url(${JSON.stringify(url)})` : '';
}

/** Star glyphs for a rating, coloured by tier. */
function starsElement(value) {
  return el('span', { class: `stars ${rating.getRatingColorClass(value)}`, text: rating.starGlyphs(value) });
}

/** A Finished date (YYYY-MM-DD) as the user's locale writes it. */
function formatDate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function loadCollapsedSections() {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSE_STATE_KEY)) || {};
  } catch (e) {
    return {};
  }
}
function saveCollapsedSections(collapsed) {
  try { localStorage.setItem(COLLAPSE_STATE_KEY, JSON.stringify(collapsed)); } catch (e) { /* remembered for this visit only */ }
}

// ---------- Message sheet ----------

/**
 * Shows the message sheet: a title, body nodes, and buttons
 * ({ label, secondary, onClick }). A button closes the sheet, then runs its
 * onClick, unless it sets keepOpen. The sheet has no other way to close, so
 * a message that needs an answer gets one.
 */
function showSheet({ title, body, buttons }) {
  $('sheetTitle').textContent = title;
  fill($('sheetBody'), body || []);
  fill($('sheetButtons'), (buttons || []).map((b) => el('button', {
    class: 'sheet-btn' + (b.secondary ? ' secondary' : '') + (b.destructive ? ' destructive' : ''),
    text: b.label,
    onclick: () => { if (!b.keepOpen) hideSheet(); if (b.onClick) b.onClick(); },
  })));
  $('sheet').hidden = false;
  const focusTarget = $('sheet').querySelector('input') || $('sheet').querySelector('button');
  if (focusTarget) focusTarget.focus();
}

function hideSheet() {
  $('sheet').hidden = true;
}

// ---------- View switching ----------

const SETTINGS_VIEWS = ['settingsView', 'supportView', 'listsView', 'csvHelpView', 'freeBooksView', 'matchView', 'deviceView', 'syncSetupView', 'syncView'];

function showView(viewId) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === viewId));
  $('navAdd').classList.toggle('active', viewId === 'addView');
  $('navSettings').classList.toggle('active', SETTINGS_VIEWS.includes(viewId));
  window.scrollTo(0, 0);
}

async function goToLibrary() {
  showView('listView');
  await renderListView();
}

// ---------- Library ----------

/** Top-level entry point: shows the right nav bar, then renders the current mode. */
async function renderListView() {
  updateLibraryNavBar();
  const { allRecords, copies } = await db.snapshot();
  const allBooks = allRecords.filter((record) => !records.isTombstone(record));
  state.epubIndex = new Map(copies.map((copy) => [copy.bookId, copy]));
  const container = $('listContent');

  if (allBooks.length === 0) {
    fill(container, [el('div', { class: 'empty-state' }, [
      el('p', { text: 'No books yet. Tap Add Book below to get started.' }),
      logic.isHomeScreenApp(window) ? el('p', { class: 'empty-hint', text: HOME_SCREEN_HINT }) : null,
    ])]);
    return;
  }
  const books = logic.filterBooks(allBooks, state.searchQuery, (book) => epubs.epubState(book, state.epubIndex.get(book.id)));
  if (books.length === 0) {
    fill(container, [el('div', { class: 'empty-state', text: `No books match “${state.searchQuery.trim()}”.` })]);
    return;
  }

  if (state.listMode === 'authors') return renderAuthorsMode(books);
  if (state.listMode === 'categories') return renderCategoriesMode(books);
  if (state.listMode === 'series') return renderSeriesMode(books);
  if (state.listMode === 'drilldown') return renderDrilldownMode(books);
  return renderStatusMode(books);
}

const DRILLDOWN_BACK_LABEL = { author: '‹ Author', category: '‹ Category', series: '‹ Series' };

/** Shows the header and view bar, or (in a drilldown) the back button and its title. */
function updateLibraryNavBar() {
  const inDrilldown = state.listMode === 'drilldown';
  $('libraryMainNav').style.display = inDrilldown ? 'none' : 'flex';
  $('librarySegmented').style.display = inDrilldown ? 'none' : 'flex';
  $('libraryDrilldownNav').style.display = inDrilldown ? 'flex' : 'none';

  document.querySelectorAll('#librarySegmented .segment').forEach((seg) => {
    seg.classList.toggle('active', seg.dataset.mode === state.listMode);
  });

  if (inDrilldown) {
    $('libraryDrilldownBackBtn').textContent = DRILLDOWN_BACK_LABEL[state.drilldownType];
    $('libraryDrilldownTitle').textContent = state.drilldownValue;
  }
}

function renderStatusMode(books) {
  const collapsed = loadCollapsedSections();
  const nodes = [];
  logic.groupBooksByStatus(books).forEach(({ status, books: group }) => {
    const isCollapsed = !!collapsed[status];
    nodes.push(el('button', {
      class: 'section-header' + (isCollapsed ? ' collapsed' : ''),
      'data-status': status,
      'aria-expanded': String(!isCollapsed),
      onclick: () => toggleSection(status),
    }, [
      el('span', { class: 'title-group' }, [el('span', { class: 'chevron', text: '▾' }), el('span', { class: 'label', text: status })]),
      el('span', { class: 'count', text: String(group.length) }),
    ]));
    nodes.push(el('div', { class: 'section-body' + (isCollapsed ? ' collapsed' : '') },
      group.length ? [el('div', { class: 'card' }, group.map((b) => buildBookRow(b, { showFinished: status === 'Read' })))] : []));
  });
  fill($('listContent'), nodes);
}

/** Letter-grouped index (Authors, Series): a letter label, then a card of rows. */
function renderLetterGroups(groups, key, type) {
  const nodes = [];
  groups.forEach((group) => {
    nodes.push(el('div', { class: 'section-label', text: group.letter }));
    nodes.push(el('div', { class: 'card' }, group[key].map((entry) => buildIndexRow(entry.name, entry.count, type, entry.author))));
  });
  return nodes;
}

function renderAuthorsMode(books) {
  const groups = logic.buildAuthorsIndex(books);
  fill($('listContent'), groups.length
    ? renderLetterGroups(groups, 'authors', 'author')
    : [el('div', { class: 'empty-state', text: 'No books with an author yet.' })]);
}

function renderCategoriesMode(books) {
  const categories = logic.buildCategoriesIndex(books);
  fill($('listContent'), [
    el('div', { class: 'section-label', text: 'Categories' }),
    el('div', { class: 'card' }, categories.map(({ name, count }) => buildIndexRow(name, count, 'category'))),
  ]);
}

function renderSeriesMode(books) {
  const groups = logic.buildSeriesIndex(books);
  fill($('listContent'), groups.length
    ? renderLetterGroups(groups, 'series', 'series')
    : [el('div', { class: 'empty-state', text: 'No books with a series set yet.' })]);
}

const DRILLDOWN_LOOKUPS = {
  author: logic.booksByAuthor,
  category: logic.booksByCategory,
  series: logic.booksBySeries,
};

// Which view-bar mode each drilldown returns to with its back button.
const DRILLDOWN_PARENT_MODE = {
  author: 'authors',
  category: 'categories',
  series: 'series',
};

function renderDrilldownMode(books) {
  const list = DRILLDOWN_LOOKUPS[state.drilldownType](books, state.drilldownValue);
  fill($('listContent'), list.length
    ? [el('div', { class: 'section-label', text: plural(list.length, 'book') }), el('div', { class: 'card' }, list.map((b) => buildBookRow(b)))]
    : [el('div', { class: 'empty-state', text: 'No books here.' })]);
}

function openDrilldown(type, value) {
  state.listMode = 'drilldown';
  state.drilldownType = type;
  state.drilldownValue = value;
  window.scrollTo(0, 0);
  renderListView();
}

/**
 * A name/count row for the Author, Category and Series indexes. `subtitle`
 * (Series' author) shows under the name when set.
 */
function buildIndexRow(name, count, indexType, subtitle) {
  return el('div', { class: 'row', 'data-index-type': indexType, 'data-index-value': name }, [
    el('div', { class: 'row-text' }, [
      el('div', { class: 'row-title', text: name }),
      subtitle ? el('div', { class: 'row-author', text: subtitle }) : null,
    ]),
    el('span', { class: 'index-count', text: plural(count, 'book') }),
    el('span', { class: 'chev-right', text: '›', 'aria-hidden': 'true' }),
  ]);
}

const EPUB_TAG_TITLE = { here: 'EPUB on this device', away: 'EPUB linked, not on this device' };

/**
 * A book's Library row: cover, title, author, then series and source lines
 * only when set (the source line also carries the EPUB tag: filled when the
 * file is here, outlined when it is linked but not here), its stars, its
 * status action, and a chevron. With `showFinished` (the Read section only),
 * a Read book's Finished date follows on a line of its own.
 */
function buildBookRow(book, { showFinished = false } = {}) {
  const cover = el('div', { class: 'cover' });
  setCoverImage(cover, book.coverUrl);
  const where = epubs.epubState(book, state.epubIndex.get(book.id));
  const action = epubs.bookActions(book.status, where, 'row')[0];
  return el('div', { class: 'row', 'data-book-id': String(book.id) }, [
    cover,
    el('div', { class: 'row-text' }, [
      el('div', { class: 'row-title', text: book.title || 'Untitled' }),
      el('div', { class: 'row-author', text: book.author || 'Unknown author' }),
      book.series ? el('div', { class: 'row-meta row-series', text: book.series + (book.seriesNumber ? ` · #${book.seriesNumber}` : '') }) : null,
      book.source || where !== 'none' ? el('div', { class: 'row-meta' }, [
        book.source ? el('span', { class: 'row-source', text: book.source }) : null,
        where !== 'none' ? el('span', { class: `epub-tag ${where}`, text: 'EPUB', title: EPUB_TAG_TITLE[where] }) : null,
      ]) : null,
      showFinished && book.status === 'Read' && book.finished ? el('div', { class: 'row-meta row-finished', text: formatDate(book.finished) }) : null,
    ]),
    book.rating ? starsElement(book.rating) : null,
    action ? el('button', {
      class: 'row-action-btn',
      text: action.label,
      onclick: async (e) => {
        e.stopPropagation();
        await runBookAction(book.id, action);
        if (!action.opens || action.finds) renderListView();
      },
    }) : null,
    el('span', { class: 'chev-right', text: '›', 'aria-hidden': 'true' }),
  ]);
}

/**
 * A book's button (epubs.bookActions): sets its next Status, if any, then
 * opens the reader. When the linked EPUB isn't on this device, the file
 * picker opens first (before anything is awaited, as iPhone Safari opens a
 * picker only straight from a tap) and the reader opens once the file is
 * kept; a cancelled picker leaves the new Status in place.
 */
async function runBookAction(id, action) {
  if (action.finds) pickEpubFor(id, true);
  if (action.nextStatus) await db.updateBook(id, { status: action.nextStatus });
  if (action.opens && !action.finds) openReader(id);
}

/**
 * Opens the reader on a book's EPUB (the page reader.html; its ‹ My Books
 * comes back to the Book page). Asked for without .html, the address
 * Cloudflare and GitHub Pages both serve as is: Cloudflare redirects
 * reader.html there, and a redirected page can't be kept for offline use.
 */
function openReader(id) {
  location.assign(`reader?book=${id}`);
}

function toggleSection(status) {
  const collapsed = loadCollapsedSections();
  collapsed[status] = !collapsed[status];
  saveCollapsedSections(collapsed);
  renderListView();
}

// ---------- Book page ----------

async function openDetail(id) {
  state.currentDetailId = id;
  await renderDetailView();
  showView('detailView');
}

function fieldRow(label, value) {
  return el('div', { class: 'field-row' }, [
    el('span', { class: 'field-label', text: label }),
    typeof value === 'string' ? el('span', { class: 'field-value', text: value }) : el('span', { class: 'field-value' }, [value]),
  ]);
}

const EPUB_STATE_TEXT = { here: 'On this device', away: 'Not on this device', none: 'No EPUB' };

async function renderDetailView() {
  const book = await db.getBook(state.currentDetailId);
  if (!book) { await goToLibrary(); return; }
  const copy = await db.getEpubMetadata(book.id);
  const epubState = epubs.epubState(book, copy);

  setDetailMode('view');
  renderHero(book);
  $('detailStatusBadge').textContent = book.status;

  const actions = epubs.bookActions(book.status, epubState, 'page');
  fill($('detailBookActions'), actions.map((action, i) => el('button', {
    class: 'book-action-btn' + (i > 0 ? ' secondary' : ''),
    'data-action': action.label,
    text: action.label,
    onclick: async () => {
      await runBookAction(book.id, action);
      if (!action.opens || action.finds) await renderDetailView();
    },
  })));
  const progress = epubState === 'none' ? '' : epubs.progressLabel(copy);
  $('detailProgress').textContent = progress;
  $('detailProgress').hidden = !progress;

  fill($('detailFields'), [
    fieldRow('Series', book.series ? book.series + (book.seriesNumber ? ` #${book.seriesNumber}` : '') : '—'),
    fieldRow('Category', book.category || '—'),
    fieldRow('Status', book.status),
    fieldRow('Rating', book.rating ? starsElement(book.rating) : '—'),
    fieldRow('Source', book.source || '—'),
    epubRow(epubState),
    book.finished ? fieldRow('Finished', formatDate(book.finished)) : null,
  ]);

  $('unlinkEpubBtn').style.display = epubState === 'none' ? 'none' : '';
  $('detailSynopsis').textContent = book.synopsis || 'No synopsis.';
  $('detailNotes').textContent = book.notes || 'Tap Edit to add notes…';
  $('detailNotes').classList.toggle('empty', !book.notes);
}

/** The Book page's EPUB row: where the file is, and Find… or Add EPUB… when it isn't here. */
function epubRow(epubState) {
  const label = { away: 'Find…', none: 'Add EPUB…' }[epubState];
  return el('div', { class: 'field-row', id: 'epubRow' }, [
    el('span', { class: 'field-label', text: 'EPUB' }),
    el('span', { class: 'field-value epub-value' }, [
      el('span', { text: EPUB_STATE_TEXT[epubState] }),
      label ? el('button', { class: 'inline-btn', id: 'epubPickBtn', text: label, onclick: () => pickEpubFor(state.currentDetailId, false) }) : null,
    ]),
  ]);
}

/**
 * Find… / Add EPUB… (and Read Now without the file here): opens the file
 * picker for this book; `openAfter` opens the reader once the file is kept.
 */
function pickEpubFor(id, openAfter) {
  state.epubPickFor = id;
  state.epubOpenAfter = Boolean(openAfter);
  $('epubFileInput').click();
}

const EPUB_TYPE = 'application/epub+zip';

/**
 * Reads a picked file and checks that it is an EPUB: { bytes, info: { name,
 * size, hash } }, or null after saying it isn't one. `quiet` skips the
 * message (Match EPUBs counts such files instead).
 */
async function readPickedEpub(file, quiet) {
  const bytes = await file.arrayBuffer();
  if (!epubs.looksLikeEpub(bytes)) {
    if (!quiet) showSheet({ title: 'This file isn\'t an EPUB', body: [el('p', { text: `${file.name} can't be read as an EPUB book. Pick a file ending in .epub.` })], buttons: [{ label: 'OK' }] });
    return null;
  }
  return { bytes, info: { name: file.name, size: file.size, hash: await epubs.fingerprint(bytes) } };
}

/**
 * A file picked with Find… or Add EPUB…: checked to be an EPUB,
 * fingerprinted, and kept on this device as the book's EPUB. A file other
 * than the one already linked is kept only if the user says so.
 */
async function handleEpubPicked(event) {
  const file = event.target.files[0];
  event.target.value = ''; // allow picking the same file again
  const id = state.epubPickFor;
  if (!file || !id) return;
  const picked = await readPickedEpub(file);
  if (!picked) return;
  const book = await db.getBook(id);
  if (!book) return;
  const openAfter = state.epubOpenAfter;
  confirmLinkedFile(book, picked.info, async () => {
    if (await keepEpub(book, picked.bytes, picked.info) && openAfter) openReader(book.id);
  });
}

/** Runs `use` at once, or after "Use It Anyway" when the book links a different file. */
function confirmLinkedFile(book, info, use) {
  if (!book.epubHash || epubs.isLinkedFile(book, info.hash)) return use();
  showSheet({
    title: 'This isn’t the linked file',
    body: [
      el('p', { text: `${info.name} is different from ${book.epubName}, the file linked to this book.` }),
      el('p', { text: 'Use it anyway? Your reading position is kept where the new file allows.' }),
    ],
    buttons: [{ label: 'Use It Anyway', onClick: use }, { label: 'Cancel', secondary: true }],
  });
  return undefined;
}

/** Says a book's EPUB couldn't be kept: no room (with where to free some), or another error. */
function showKeepFailedSheet(error, title, size) {
  const noRoom = error && error.name === 'QuotaExceededError';
  showSheet({
    title: noRoom ? 'Not enough space' : 'This EPUB couldn’t be kept',
    body: noRoom
      ? [
        el('p', { text: `This device has no room for ${title || 'this book'}’s EPUB (${epubs.formatSize(size)}). The book is unchanged.` }),
        el('p', { text: 'Settings › EPUB books › On this device lists the copies you can remove.' }),
      ]
      : [el('p', { text: `${(error && error.message) || String(error)} The book is unchanged.` })],
    buttons: [{ label: 'OK' }],
  });
}

/**
 * Keeps the EPUB (its bytes) on this device and links it to the book; says
 * so plainly when there is no room. Returns whether it was kept.
 */
async function keepEpub(book, bytes, info) {
  try {
    await db.attachEpub(book.id, bytes, info);
  } catch (e) {
    showKeepFailedSheet(e, book.title, info.size);
    return false;
  }
  if (state.currentDetailId === book.id && $('detailView').classList.contains('active')) await renderDetailView();
  return true;
}

/** Cover, title and author at the top of the Book page (a saved book or a match). */
function renderHero(book) {
  setCoverImage($('detailCover'), book.coverUrl);
  $('detailTitle').textContent = book.title || 'Untitled';
  $('detailAuthor').textContent = book.author || 'Unknown author';
}

/**
 * Switches the Book page between its modes:
 *   'view'            - a saved book, with Edit, its status button and actions
 *   'edit'            - a saved book's fields, with Cancel/Done
 *   'preview'         - an unsaved match, read-only, with ‹ Matches / Add (or Apply)
 *   'refresh-matches' - the picker from Refresh from Online Sources
 */
function setDetailMode(mode) {
  const show = (id, on, display) => { $(id).style.display = on ? (display || 'block') : 'none'; };
  show('viewNavRow', mode === 'view', 'flex');
  show('editNavRow', mode === 'edit', 'flex');
  show('previewNavRow', mode === 'preview', 'flex');
  show('refreshMatchesNavRow', mode === 'refresh-matches', 'flex');
  show('viewMode', mode === 'view' || mode === 'preview');
  show('editModeBlock', mode === 'edit');
  show('refreshMatchesList', mode === 'refresh-matches');
  // Status, notes and the actions don't apply to an unsaved match.
  show('detailBookActions', mode === 'view', 'flex');
  if (mode !== 'view') $('detailProgress').hidden = true;
  show('detailStatusBadge', mode === 'view', 'inline');
  show('detailNotesGroup', mode === 'view');
  show('detailActionsGroup', mode === 'view');
  window.scrollTo(0, 0);
}

async function enterEditMode() {
  const book = await db.getBook(state.currentDetailId);
  if (!book) return;
  const allBooks = await db.getAllBooks();

  setDetailMode('edit');

  coverRequest++;
  $('editDoneBtn').disabled = false;
  state.editCoverValue = book.coverUrl || '';
  updateEditCoverPreview();
  $('editTitle').value = book.title || '';
  $('editAuthor').value = book.author || '';
  $('editSeries').value = book.series || '';
  $('editSeriesNumber').value = book.seriesNumber || '';
  $('editSynopsis').value = book.synopsis || '';
  $('editNotes').value = book.notes || '';
  $('editFinished').value = book.finished || '';

  Object.keys(LIST_FIELDS).forEach((field) => {
    state.editValueLists[field] = logic.buildValueList(allBooks, field, LIST_FIELDS[field].seeds).map((v) => v.name);
    buildValueSelect(field, book[field] || '');
  });
  buildSelect('editStatus', STATUS_OPTIONS, book.status, false);
  buildSelect('editRating', RATING_OPTIONS, book.rating, true, '—', plainStarsLabel);
  state.originalEdit = editValues();
}

function buildSelect(elementId, options, selectedValue, allowBlank, blankLabel, labelFn) {
  const opts = [];
  if (allowBlank) opts.push(el('option', { value: '', text: blankLabel || '—' }));
  options.forEach((val) => opts.push(el('option', { value: String(val), text: labelFn ? labelFn(val) : String(val), selected: val === selectedValue })));
  fill($(elementId), opts);
}

/** Plain-text (uncoloured) star glyphs for a <select> option label. */
function plainStarsLabel(n) {
  return rating.starGlyphs(n);
}

/**
 * Edit's Category or Source select: a blank option, every value the books
 * use (plus the seeds, and any value added during this edit), then
 * "+ Add new…".
 */
function buildValueSelect(field, selectedValue) {
  const values = state.editValueLists[field];
  if (selectedValue && !values.includes(selectedValue)) values.push(selectedValue);
  values.sort((a, b) => a.localeCompare(b));
  buildSelect(LIST_FIELDS[field].selectId, values, selectedValue, true);
  $(LIST_FIELDS[field].selectId).appendChild(el('option', { value: ADD_NEW_VALUE[field], text: LIST_FIELDS[field].addLabel }));
}

/**
 * "+ Add new…" in Edit's Category or Source select: asks for a name, reuses
 * an existing value that matches it case-insensitively, and selects it. The
 * value becomes part of the list once the book is saved with it. Cancelling
 * or entering nothing selects the blank option.
 */
function handleValueSelectChange(field, event) {
  if (event.target.value !== ADD_NEW_VALUE[field]) return;
  const typed = prompt(LIST_FIELDS[field].prompt);
  const name = logic.canonicalValue(state.editValueLists[field], typed);
  buildValueSelect(field, name);
}

// Covers stay in the edit form until Done. A failed replacement keeps the previous image.
const COVER_TARGET_BYTES = 15 * 1024;
let coverRequest = 0;

function updateEditCoverPreview() {
  const node = $('editCover');
  setCoverImage(node, state.editCoverValue);
  node.classList.toggle('no-cover', !state.editCoverValue);
  $('removeCoverBtn').hidden = !state.editCoverValue;
}

/** Size of the image payload, excluding the data URL prefix and Base64 expansion. */
function coverBytes(url) {
  if (!url || !url.startsWith('data:image/')) return 0;
  const comma = url.indexOf(',');
  if (comma < 0) return 0;
  if (!url.slice(0, comma).endsWith(';base64')) return new TextEncoder().encode(url.slice(comma + 1)).length;
  const padding = url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((url.length - comma - 1) * 3 / 4) - padding);
}

function resizeImageToDataUrl(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => resolve('');
    reader.onload = () => resolve(resizeDataUrl(reader.result));
    reader.readAsDataURL(blob);
  });
}

/** Keep the original resolution up to 360 px where possible, then try smaller dimensions. */
function resizeDataUrl(original) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onerror = () => resolve('');
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        for (const edge of [logic.COVER_MAX_EDGE, 300, 240, 180, 120]) {
          const scale = Math.min(1, edge / Math.max(img.width, img.height));
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          for (const quality of [logic.COVER_QUALITY, 0.6, 0.5]) {
            const url = canvas.toDataURL('image/jpeg', quality);
            if (url.startsWith('data:image/jpeg;base64,') && coverBytes(url) && coverBytes(url) <= COVER_TARGET_BYTES) {
              resolve(url);
              return;
            }
          }
        }
      } catch (e) { /* unsupported or unavailable canvas */ }
      resolve('');
    };
    img.src = original;
  });
}

// Work on the reviewed images only. The final check is inside the database write transaction.
async function shrinkLargeCovers(resize = resizeDataUrl, books, progress) {
  const candidates = (books || await db.getAllBooks()).filter((b) => coverBytes(b.coverUrl) > COVER_TARGET_BYTES);
  let shrunk = 0;
  for (const [i, book] of candidates.entries()) {
    if (progress) progress.textContent = `Checking cover ${i + 1} of ${candidates.length}…`;
    const smaller = await resize(book.coverUrl);
    const size = coverBytes(smaller);
    if (size && size <= COVER_TARGET_BYTES && smaller.length < book.coverUrl.length * 0.8) {
      if (await db.updateBook(book.id, { coverUrl: smaller }, book.coverUrl)) shrunk++;
    }
  }
  return shrunk;
}

async function setEditCover(file) {
  const request = ++coverRequest;
  $('editDoneBtn').disabled = true;
  let image;
  try {
    image = await resizeImageToDataUrl(file);
  } catch (e) {
    image = '';
  } finally {
    if (request === coverRequest) $('editDoneBtn').disabled = false;
  }
  if (request !== coverRequest || $('editModeBlock').style.display === 'none') return;
  if (!image) {
    showSheet({
      title: 'Cover unchanged',
      body: [el('p', { text: 'This image couldn’t be resized. Try a smaller JPEG or PNG.' })],
      buttons: [{ label: 'OK' }],
    });
    return;
  }
  state.editCoverValue = image;
  updateEditCoverPreview();
}

async function handleCoverFileSelected(event) {
  const file = event.target.files[0];
  event.target.value = '';
  if (file) await setEditCover(file);
}

async function handleCoverPaste(event) {
  const items = (event.clipboardData && event.clipboardData.items) || [];
  const image = Array.from(items).find((item) => item.type.startsWith('image/'));
  if (!image) return;
  event.preventDefault();
  const file = image.getAsFile();
  if (file) await setEditCover(file);
}

/**
 * Done on Edit Book. Finished is saved only when the user changed it, so a
 * Status that becomes Read with Finished untouched gets today
 * (records.applyChanges).
 */
function editValues() {
  const seriesNumberRaw = $('editSeriesNumber').value;
  const changes = {
    title: $('editTitle').value.trim(),
    author: $('editAuthor').value.trim(),
    coverUrl: state.editCoverValue,
    series: $('editSeries').value.trim(),
    seriesNumber: seriesNumberRaw ? Number(seriesNumberRaw) : null,
    category: $('editCategory').value,
    status: $('editStatus').value,
    rating: rating.normalizeRating($('editRating').value),
    source: $('editSource').value,
    synopsis: logic.cleanSynopsis($('editSynopsis').value),
    notes: $('editNotes').value,
  };
  changes.finished = $('editFinished').value;
  return changes;
}

async function saveEdit() {
  const changes = editValues();
  for (const field of Object.keys(changes)) {
    if (changes[field] === state.originalEdit[field]) delete changes[field];
  }
  if (Object.keys(changes).length) await db.updateBook(state.currentDetailId, changes);
  await renderDetailView();
}

/** Unlink EPUB…: asks, then clears the book's EPUB link and this device's copy. */
async function confirmUnlinkEpub() {
  const book = await db.getBook(state.currentDetailId);
  if (!book || !book.epubHash) return;
  showSheet({
    title: 'Unlink the EPUB?',
    body: [
      el('p', { text: `${book.title || 'This book'} keeps its details. Its link to ${book.epubName || 'its EPUB file'} and your place in it are removed, on all your devices once they sync, and the copy kept on each device is deleted.` }),
      el('p', { class: 'sheet-note', text: 'The file in your EPUB folder isn’t touched. Add EPUB… links a file again.' }),
    ],
    buttons: [
      { label: 'Unlink', destructive: true, onClick: async () => { await db.unlinkEpub(book.id); await renderDetailView(); } },
      { label: 'Cancel', secondary: true },
    ],
  });
}

async function deleteCurrentBook() {
  if (!confirm('Delete this book? This can\'t be undone.')) return;
  await db.deleteBook(state.currentDetailId);
  state.currentDetailId = null;
  await goToLibrary();
}

/** One match from Open Library, as a tappable row (Add Book and Refresh). */
function buildMatchItem(match, onClick) {
  const cover = el('div', { class: 'cover' });
  setCoverImage(cover, match.coverUrl);
  return el('button', { class: 'match-item', onclick: onClick }, [
    cover,
    el('span', { class: 'match-text' }, [
      el('span', { class: 'match-title', text: match.title || 'Untitled' }),
      el('span', { class: 'match-author', text: match.author || 'Unknown author' }),
      el('span', { class: 'match-source-tag', text: (match.year ? `${match.year} · ` : '') + 'via Open Library' }),
    ]),
    el('span', { class: 'chev-right', text: '›', 'aria-hidden': 'true' }),
  ]);
}

/**
 * Refresh from Online Sources: searches for this book and shows the matches
 * as a picker, even for a single match. A failed search (network or HTTP
 * error, thrown by api.findMatches) reads differently from no matches, so an
 * outage doesn't look like a broken app.
 */
async function refreshCurrentBookFromOnline() {
  const book = await db.getBook(state.currentDetailId);
  let matches;
  try {
    matches = await api.findMatches(book.title, book.author);
  } catch (e) {
    alert(`Couldn't search Open Library: ${e.message}`);
    return;
  }
  if (matches.length === 0) {
    alert('No matches found online for this book.');
    return;
  }
  state.refreshMatches = matches;
  fill($('refreshMatchesList'), matches.map((match, idx) => buildMatchItem(match, () => openRefreshPreview(idx))));
  setDetailMode('refresh-matches');
}

/** Opens the preview for a candidate picked from the Refresh matches. */
async function openRefreshPreview(idx) {
  const enriched = withCleanSynopsis(await api.enrichMatchSynopsis(state.refreshMatches[idx]));
  state.previewMatch = enriched;
  state.previewContext = 'refresh';
  renderMatchPreview(enriched);
}

/** Cancel on the Refresh picker: discards the search and shows the saved book. */
function cancelRefreshMatches() {
  state.refreshMatches = [];
  renderDetailView();
}

/**
 * Apply (preview, Refresh): fills only this book's empty fields from the
 * previewed match (api.fillEmptyFields); never overwrites what's there.
 */
async function applyRefreshMatch() {
  const match = state.previewMatch;
  if (!match) return;
  const book = await db.getBook(state.currentDetailId);
  const changes = api.fillEmptyFields(book, match);
  if (Object.keys(changes).length === 0) {
    alert('No new information to fill in from this match (all fields already filled).');
  } else {
    await db.updateBook(state.currentDetailId, changes);
  }
  state.previewMatch = null;
  state.previewContext = null;
  state.refreshMatches = [];
  await renderDetailView();
}

// ---------- Add Book ----------

function showMatchNote(text) {
  fill($('addMatchResults'), [el('div', { class: 'match-note', text })]);
}

/** Search for Matches: shows the matches, no matches, or why the search failed. */
async function searchAddMatches() {
  const title = $('addSearchTitle').value.trim();
  const author = $('addSearchAuthor').value.trim();
  if (!title && !author) {
    alert('Enter a title and/or author to search.');
    return;
  }
  showMatchNote('Searching…');

  let matches;
  try {
    matches = await api.findMatches(title, author);
  } catch (e) {
    showMatchNote(`Couldn't search Open Library: ${e.message} You can still add this book without a match below.`);
    return;
  }
  state.addMatches = matches;
  if (matches.length === 0) {
    showMatchNote('No matches found. You can add this book without a match below.');
    return;
  }
  fill($('addMatchResults'), matches.map((match, idx) => buildMatchItem(match, () => openMatchPreview(idx))));
}

/** Shows a match read-only before it's added; nothing is saved until Add. */
async function openMatchPreview(idx) {
  const enriched = withCleanSynopsis(await api.enrichMatchSynopsis(state.addMatches[idx]));
  state.previewMatch = enriched;
  state.previewContext = 'add';
  renderMatchPreview(enriched);
  showView('detailView');
}

/**
 * Renders a match in the Book page's preview mode. Shared by Add Book and
 * Refresh; state.previewContext decides whether the button says Add or Apply.
 */
function renderMatchPreview(match) {
  setDetailMode('preview');
  renderHero(match);
  fill($('detailBookActions'), []);
  fill($('detailFields'), [fieldRow('Category', match.category || '—')]);
  $('detailSynopsis').textContent = match.synopsis || 'No synopsis available.';
  $('previewAddBtn').textContent = state.previewContext === 'refresh' ? 'Apply' : 'Add';
}

/** ‹ Matches: discards the preview and returns to the list it came from. */
function cancelMatchPreview() {
  state.previewMatch = null;
  if (state.previewContext === 'refresh') {
    setDetailMode('refresh-matches');
  } else {
    showView('addView');
  }
  state.previewContext = null;
}

/** The preview's right-hand button: Add (Add Book) or Apply (Refresh). */
async function confirmMatchPreview() {
  if (state.previewContext === 'refresh') {
    await applyRefreshMatch();
  } else {
    await addBookFromPreview();
  }
}

function clearAddForm() {
  $('addSearchTitle').value = '';
  $('addSearchAuthor').value = '';
  fill($('addMatchResults'), []);
  state.addMatches = [];
}

/** A match with its description as plain text (logic.cleanSynopsis). */
function withCleanSynopsis(match) {
  return Object.assign({}, match, { synopsis: logic.cleanSynopsis(match.synopsis || '') });
}

/** Add: saves the previewed match as a new (Unread) book, then shows the Library. */
async function addBookFromPreview() {
  const match = state.previewMatch;
  if (!match) return;
  await db.addBook(Object.assign(db.emptyBook(), {
    title: match.title,
    author: match.author,
    synopsis: match.synopsis || '',
    category: match.category || '',
    coverUrl: match.coverUrl || '',
  }));
  state.previewMatch = null;
  state.previewContext = null;
  clearAddForm();
  await goToLibrary();
}

/** Add Without a Match: saves a book with the typed title and author, and opens Edit. */
async function addBookBlank() {
  const title = $('addSearchTitle').value.trim();
  const author = $('addSearchAuthor').value.trim();
  const id = await db.addBook(Object.assign(db.emptyBook(), { title, author }));
  clearAddForm();
  await openDetail(id);
  await enterEditMode();
  return id;
}

// ---------- Add from EPUB ----------

/** Add from EPUB… on Add Book: one file. */
async function handleAddFromEpub(event) {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const picked = await readPickedEpub(file);
  if (picked) await addFromEpub(picked.bytes, picked.info);
}

/**
 * The file's title, author, synopsis and cover (epubfile.js); a file whose
 * details can't be read gets its file name as the title and nothing else.
 */
async function readEpubDetailsSafely(bytes, info) {
  try {
    return await epubfile.readEpubDetails(new Blob([bytes], { type: EPUB_TYPE }), info.name);
  } catch (e) {
    console.warn('Couldn\'t read the EPUB\'s details:', e);
    return Object.assign(epubs.bookDetailsFromEpub(null, info.name), { cover: null });
  }
}

/**
 * Adds a book from an EPUB (Add Book › Add from EPUB…). A book that
 * links this file, or has the same title and author, gets the EPUB attached
 * (asking first when it links a different file) and says so; otherwise a
 * new Unread book with Source blank is made from the file's details, with
 * the EPUB kept on this device, and opens in Edit.
 */
async function addFromEpub(bytes, info) {
  const details = await readEpubDetailsSafely(bytes, info);
  const existing = epubs.findBookForEpub(await db.getAllBooks(), info.hash, details.title, details.author, db.makeDedupeKey);
  if (existing) {
    confirmLinkedFile(existing, info, async () => {
      if (!(await keepEpub(existing, bytes, info))) return;
      showAttachedSheet(existing);
    });
    return;
  }
  const coverUrl = details.cover ? await resizeImageToDataUrl(details.cover) : '';
  let id;
  try {
    id = await db.addBookWithEpub(Object.assign(db.emptyBook(), {
      title: details.title, author: details.author, synopsis: logic.cleanSynopsis(details.synopsis), coverUrl, source: '',
    }), bytes, info);
  } catch (e) {
    showKeepFailedSheet(e, details.title, info.size);
    return;
  }
  clearAddForm();
  await openDetail(id);
  await enterEditMode();
}

/** "EPUB added to …": the book was already in the library, so the EPUB went to it. */
function showAttachedSheet(book) {
  const who = book.author ? `${book.title || 'This book'} by ${book.author}` : (book.title || 'This book');
  showSheet({
    title: `EPUB added to ${book.title || 'this book'}`,
    body: [el('p', { text: `${who} is already in your library, so this EPUB was attached to it. Nothing else about the book changed.` })],
    buttons: [{ label: 'Open Book', onClick: () => openDetail(book.id) }, { label: 'Done', secondary: true }],
  });
}

// ---------- Settings ----------

async function openSettings() {
  const allBooks = await db.getAllBooks();
  $('sourcesCount').textContent = String(logic.buildValueList(allBooks, 'source', []).length);
  $('categoriesCount').textContent = String(logic.buildValueList(allBooks, 'category', []).length);
  const space = epubs.copiesOnDevice(allBooks, await db.getEpubIndex());
  $('deviceSummary').textContent = space.count ? `${space.count} · ${epubs.formatSize(space.bytes)}` : 'None';
  renderSyncSettingsGroup();
  showView('settingsView');
}

// Rows a Match EPUBs group or the On this device list shows before "+ N more".
const ROWS_SHOWN = 3;

/** A row of the EPUB screens: a title, a line under it, and an optional button. */
function epubListRow(title, detail, button) {
  return el('div', { class: 'list-row' }, [
    el('span', { class: 'list-row-text' }, [
      el('span', { class: 'list-row-title', text: title }),
      detail ? el('span', { class: 'list-row-detail', text: detail }) : null,
    ]),
    button || null,
  ]);
}

/**
 * Rows, the first ROWS_SHOWN of them and a "+ N more" row that shows the
 * rest when tapped (`expanded` says it was).
 */
function rowsWithMore(rows, expanded, onExpand) {
  if (expanded || rows.length <= ROWS_SHOWN) return rows;
  return rows.slice(0, ROWS_SHOWN).concat(el('button', { class: 'list-row more-row', onclick: onExpand }, [
    el('span', { class: 'list-row-title', text: `+ ${rows.length - ROWS_SHOWN} more` }),
    el('span', { class: 'chev-right', text: '›', 'aria-hidden': 'true' }),
  ]));
}

// ---------- Settings › Match EPUBs ----------

const match = {
  files: [],        // the picked files that are EPUBs: { file, name, size, hash, title, author }
  notEpubs: 0,      // picked files that aren't EPUBs
  kept: new Map(),  // bookId -> 'kept' | 'here' | 'no-room': Matched files and this device
  expanded: {},     // group -> shows every row
};

/**
 * Match EPUBs…: checks each picked file in turn (an EPUB, its fingerprint),
 * keeps on this device the ones a book links but this device lacks, then
 * lists every file and linked book as Matched, Changed, No book yet or
 * Missing (epubs.matchEpubs). Link All then links or adds the No book yet
 * files, after a preview.
 */
async function handleMatchFiles(event) {
  const files = Array.from(event.target.files || []);
  event.target.value = '';
  if (!files.length) return;
  Object.assign(match, { files: [], notEpubs: 0, kept: new Map(), expanded: {} });
  fill($('matchContent'), []);
  showView('matchView');
  const index = await db.getEpubIndex();
  for (let i = 0; i < files.length; i++) {
    $('matchSummary').textContent = `Checking ${i + 1} of ${files.length}…`;
    const picked = await readPickedEpub(files[i], true);
    if (!picked) { match.notEpubs++; continue; }
    const entry = Object.assign({ file: files[i], author: '' }, picked.info);
    const book = (await db.getAllBooks()).find((b) => b.epubHash === entry.hash);
    if (book && !match.kept.has(book.id)) {
      if (epubs.epubState(book, index.get(book.id)) === 'here') {
        match.kept.set(book.id, 'here');
      } else {
        try {
          await db.attachEpub(book.id, picked.bytes, picked.info);
          match.kept.set(book.id, 'kept');
        } catch (e) {
          match.kept.set(book.id, 'no-room');
        }
      }
    } else if (!book) {
      const details = await readEpubDetailsSafely(picked.bytes, picked.info);
      Object.assign(entry, { title: details.title, author: details.author });
    }
    match.files.push(entry);
  }
  await renderMatchView();
}

/** The Match EPUBs list, from the files checked and the library as it is now. */
async function renderMatchView() {
  const books = await db.getAllBooks();
  const result = epubs.matchEpubs(books, await db.getEpubIndex(), match.files, db.makeDedupeKey);
  const checked = match.files.length + match.notEpubs;
  $('matchSummary').textContent = `${plural(checked, 'file')} checked.`
    + (match.notEpubs ? ` ${match.notEpubs === 1 ? 'One wasn’t an EPUB' : `${match.notEpubs} weren’t EPUBs`}.` : '');
  const keptText = { here: 'on this device', kept: 'now on this device', 'no-room': 'no room on this device' };
  const pending = result.noBook;
  const groups = [
    ['matched', 'Matched', result.matched.map(({ book, file }) => epubListRow(book.title || 'Untitled', `${file.name} · ${keptText[match.kept.get(book.id)] || 'on this device'}`))],
    ['changed', 'Changed', result.changed.map(({ book, file }) => epubListRow(book.title || 'Untitled',
      book.epubHash ? `${file.name} differs from the one linked` : `${file.name}: another file is set to link to this book`,
      el('button', { class: 'inline-btn', text: 'Use New', onclick: () => useNewFile(book, file) })))],
    ['noBook', 'No book yet', result.noBook.map(({ file, book }) => epubListRow(file.name, noBookDetail(file, book)))],
    ['missing', 'Missing', result.missing.map(({ book }) => epubListRow(book.title || 'Untitled', 'linked file wasn’t among those picked'))],
  ];
  fill($('matchContent'), groups.filter(([, , rows]) => rows.length).flatMap(([key, label, rows]) => [
    el('div', { class: 'group-label', 'data-group': key, text: `${label} · ${rows.length}` }),
    key === 'noBook' && pending.length ? linkAllControls(pending) : null,
    el('div', { class: 'field-group' }, rowsWithMore(rows, match.expanded[key], () => { match.expanded[key] = true; renderMatchView(); })),
  ]));
}

/** What Link All will do with a No book yet file. */
function noBookDetail(file, book) {
  return book ? `links to “${book.title || 'Untitled'}”` : `${file.author ? `${file.author} · ` : ''}adds a new book`;
}

/** Counts of a Link All plan: files that link to a book, and files that become new books. */
function linkAllCounts(pending) {
  const link = pending.filter((p) => p.book).length;
  return { link, add: pending.length - link };
}

/** "Link 5 and Add 4", "Link 5" or "Add 4". */
function linkAllLabel(counts) {
  return [counts.link ? `Link ${counts.link}` : '', counts.add ? `Add ${counts.add}` : ''].filter(Boolean).join(' and ');
}

/** The Link All button and the line under it, above the No book yet rows. */
function linkAllControls(pending) {
  const counts = linkAllCounts(pending);
  const parts = [];
  if (counts.link) parts.push(`${plural(counts.link, 'file')} ${counts.link === 1 ? 'links' : 'link'} to ${counts.link === 1 ? 'a book' : 'books'} in your library`);
  if (counts.add) parts.push(`${counts.add} ${counts.add === 1 ? 'becomes a new book' : 'become new books'}`);
  return el('div', { class: 'link-all' }, [
    el('button', { class: 'big-button', id: 'linkAllBtn', text: 'Link All', onclick: () => previewLinkAll(pending) }),
    el('div', { class: 'group-note', text: `Shows what it will do before anything changes: ${parts.join(', ')}.` }),
  ]);
}

/** A list in a sheet: the first ROWS_SHOWN lines, then "+ N more", which shows the rest. */
function sheetList(lines) {
  const list = el('ul', { class: 'sheet-list' }, lines.slice(0, ROWS_SHOWN).map((t) => el('li', { text: t })));
  if (lines.length > ROWS_SHOWN) {
    const more = el('li', {}, [el('button', {
      class: 'inline-btn', text: `+ ${lines.length - ROWS_SHOWN} more`,
      onclick: () => { more.remove(); lines.slice(ROWS_SHOWN).forEach((t) => list.appendChild(el('li', { text: t }))); },
    })]);
    list.appendChild(more);
  }
  return list;
}

/** Link All: a preview of every link and new book; nothing changes until it is confirmed. */
function previewLinkAll(pending) {
  const counts = linkAllCounts(pending);
  const links = pending.filter((p) => p.book).map(({ file, book }) => `${file.name} → ${book.title || 'Untitled'}${book.author ? ` · ${book.author}` : ''}`);
  const adds = pending.filter((p) => !p.book).map(({ file }) => `${file.title || file.name}${file.author ? ` · ${file.author}` : ''} · Unread`);
  const title = [counts.link ? `Link ${plural(counts.link, 'EPUB')}` : '', counts.add ? `${counts.link ? 'add' : 'Add'} ${plural(counts.add, 'book')}` : ''].filter(Boolean).join(' and ');
  showSheet({
    title: `${title}?`,
    body: [
      el('p', { class: 'sheet-note', text: 'Nothing has changed yet. The EPUB files are kept on this device; the links sync to your other devices, the files don’t.' }),
      links.length ? el('div', { class: 'sheet-group-label', text: `Will link · ${links.length}` }) : null,
      links.length ? sheetList(links) : null,
      adds.length ? el('div', { class: 'sheet-group-label', text: `Will add as new books · ${adds.length}` }) : null,
      adds.length ? sheetList(adds) : null,
    ],
    buttons: [{ label: linkAllLabel(counts), onClick: () => runLinkAll(pending) }, { label: 'Cancel', secondary: true }],
  });
}

/**
 * Carries out a confirmed Link All, one file at a time (so only one file is
 * in memory): each is read again and checked to be the file that was
 * checked, then attached to its book (still without an EPUB) or added as a
 * new Unread book with Source blank, filled in from the file. A file that
 * changed, or whose book took an EPUB meanwhile, stays listed. With no room
 * left it stops and says so; the files not yet done stay listed. Done files
 * move to Matched ("now on this device"), as their books now use them.
 */
async function runLinkAll(pending) {
  const counts = { linked: 0, added: 0 };
  let stopped = null;
  for (let i = 0; i < pending.length && !stopped; i++) {
    const { file, book } = pending[i];
    $('matchSummary').textContent = `Linking ${i + 1} of ${pending.length}…`;
    const picked = await readPickedEpub(file.file, true);
    if (!picked || picked.info.hash !== file.hash) continue;
    try {
      if (book) {
        const current = await db.getBook(book.id);
        if (!current || current.epubHash) continue;
        await db.attachEpub(book.id, picked.bytes, picked.info);
        match.kept.set(book.id, 'kept');
        counts.linked++;
      } else {
        const details = await readEpubDetailsSafely(picked.bytes, picked.info);
        const coverUrl = details.cover ? await resizeImageToDataUrl(details.cover) : '';
        const id = await db.addBookWithEpub(Object.assign(db.emptyBook(), {
          title: details.title, author: details.author, synopsis: logic.cleanSynopsis(details.synopsis), coverUrl, source: '',
        }), picked.bytes, picked.info);
        match.kept.set(id, 'kept');
        counts.added++;
      }
    } catch (e) {
      stopped = { error: e, at: i };
    }
  }
  await renderMatchView();
  if (stopped && stopped.error && stopped.error.name === 'QuotaExceededError') {
    showSheet({
      title: 'Not enough space',
      body: [
        el('p', { text: `This device ran out of room after ${stopped.at} of ${pending.length} files. The others are still listed.` }),
        el('p', { text: 'Settings › EPUB books › On this device lists the copies you can remove.' }),
      ],
      buttons: [{ label: 'OK' }],
    });
    return;
  }
  if (stopped) { showKeepFailedSheet(stopped.error, pending[stopped.at].file.name, pending[stopped.at].file.size); return; }
  const count = (value, label) => el('div', {}, [el('div', { class: 'sheet-count-value', text: String(value) }), el('div', { class: 'sheet-count-label', text: label })]);
  showSheet({
    title: 'EPUBs linked',
    body: [
      el('div', { class: 'sheet-counts two' }, [count(counts.linked, 'Linked'), count(counts.added, 'Added')]),
      counts.added ? el('p', { class: 'sheet-note', text: 'New books are Unread with Source blank; set them on each book’s page.' }) : null,
    ],
    buttons: [{ label: 'Done' }],
  });
}

/** Reads a listed file again: its bytes and info, checked to be the file that was checked. */
async function rereadMatchFile(entry) {
  const picked = await readPickedEpub(entry.file);
  if (picked && picked.info.hash !== entry.hash) {
    showSheet({ title: 'This file has changed', body: [el('p', { text: `${entry.name} changed since it was checked. Run Match EPUBs again.` })], buttons: [{ label: 'OK' }] });
    return null;
  }
  return picked;
}

/** Use New (Changed): links the book to the new file and keeps it here. */
async function useNewFile(book, entry) {
  const picked = await rereadMatchFile(entry);
  if (!picked) return;
  if (await keepEpub(book, picked.bytes, picked.info)) {
    match.kept.set(book.id, 'kept');
    await renderMatchView();
  }
}

// ---------- Settings › On this device ----------

let deviceExpanded = false;

async function openDeviceView() {
  deviceExpanded = false;
  await renderDeviceView();
  showView('deviceView');
}

/** Every EPUB kept on this device: how many and how much space, and each with Remove. */
async function renderDeviceView() {
  const space = epubs.copiesOnDevice(await db.getAllBooks(), await db.getEpubIndex());
  $('deviceTotal').textContent = `${plural(space.count, 'EPUB')} · ${epubs.formatSize(space.bytes)} on this device`;
  const rows = space.copies.map((copy) => epubListRow(copy.title,
    epubs.formatSize(copy.size) + (copy.percent === null ? '' : ` · ${copy.percent}%`),
    el('button', { class: 'inline-btn destructive', text: 'Remove', 'data-book-id': String(copy.bookId), onclick: () => confirmRemoveCopy(copy) })));
  fill($('deviceContent'), rows.length
    ? rowsWithMore(rows, deviceExpanded, () => { deviceExpanded = true; renderDeviceView(); })
    : [el('div', { class: 'match-note', text: 'No EPUBs are kept on this device.' })]);
}

/** Remove: asks, then removes the copy; the book and its reading position stay. */
function confirmRemoveCopy(copy) {
  showSheet({
    title: 'Remove this copy?',
    body: [el('p', { text: `The EPUB of ${copy.title} leaves this device. The book and its reading position stay.` })],
    buttons: [
      { label: 'Remove', onClick: async () => { await db.removeEpubCopy(copy.bookId); await renderDeviceView(); } },
      { label: 'Cancel', secondary: true },
    ],
  });
}

/** Settings › Sources or Categories: every value with its book count. */
async function openListsView(field) {
  state.listsField = field;
  await renderListsView();
  showView('listsView');
}

async function renderListsView() {
  const config = LIST_FIELDS[state.listsField];
  const values = logic.buildValueList(await db.getAllBooks(), state.listsField, config.seeds);
  $('listsTitle').textContent = config.title;
  $('listsNote').textContent = config.note;
  fill($('listsContent'), values.length
    ? values.map(({ name, count }) => el('button', {
      class: 'settings-row',
      'data-value': name,
      onclick: () => openRenameSheet(state.listsField, name, count, values.map((v) => v.name)),
    }, [
      el('span', { class: 'settings-label', text: name }),
      el('span', { class: 'settings-value', text: plural(count, 'book') }),
      el('span', { class: 'chev-right', text: '›', 'aria-hidden': 'true' }),
    ]))
    : [el('div', { class: 'match-note', text: 'None yet. Choose one for a book on its Edit screen.' })]);
}

/**
 * Rename a source or category on every book that uses it. Renaming to a name
 * already in the list (any letter case) joins the two.
 */
function openRenameSheet(field, name, count, allNames) {
  const input = el('input', { class: 'sheet-input', type: 'text', value: name, 'aria-label': 'New name' });
  showSheet({
    title: `Rename “${name}”`,
    body: [
      input,
      el('p', { text: `Changes it on ${plural(count, 'book')}.` }),
      el('p', { class: 'sheet-note', text: `Renaming to a name already in the list joins the two: its books and ${count === 1 ? 'this one' : `these ${count}`} then share it.` }),
    ],
    buttons: [
      {
        label: 'Rename',
        onClick: async () => {
          const target = logic.canonicalValue(allNames.filter((n) => n !== name), input.value);
          if (!target || target === name) return;
          await db.renameValue(field, name, target);
          await renderListsView();
        },
      },
      { label: 'Delete…', destructive: true, onClick: () => openDeleteValueSheet(field, name, count, allNames) },
      { label: 'Cancel', secondary: true },
    ],
  });
}

/**
 * Delete a source or category: its books move to None (the field left
 * empty) or to another value in the list, and the value leaves the list.
 */
function openDeleteValueSheet(field, name, count, allNames) {
  let target = '';
  const options = [''].concat(allNames.filter((n) => n !== name));
  const rows = options.map((value) => el('button', {
    class: 'settings-row choice-row', 'data-value': value,
    onclick: () => { target = value; mark(); },
  }, [
    el('span', { class: 'settings-label', text: value || 'None' }),
    el('span', { class: 'choice-check', text: '✓', 'aria-hidden': 'true' }),
  ]));
  const mark = () => rows.forEach((r) => {
    const on = r.dataset.value === target;
    r.classList.toggle('chosen', on);
    r.setAttribute('aria-pressed', String(on));
  });
  mark();
  showSheet({
    title: `Delete “${name}”?`,
    body: [
      el('p', { text: `Move its ${plural(count, 'book')} to:` }),
      el('div', { class: 'field-group choice-group' }, rows),
      el('p', { class: 'sheet-note', text: `“${name}” leaves the list. The books stay; only their ${field === 'source' ? 'source' : 'category'} changes.` }),
    ],
    buttons: [
      {
        label: `Delete and Move ${plural(count, 'Book')}`,
        destructive: true,
        onClick: async () => {
          await db.renameValue(field, name, target);
          await renderListsView();
        },
      },
      { label: 'Cancel', secondary: true },
    ],
  });
}

// ---------- Failures on this device ----------

/**
 * Says that something failed on this device, and what to do: out of space
 * (where to free some), or anything else (restart, then Report a Problem,
 * with the details). `lead` says what didn't happen and what that left;
 * `spaceLead` the same when the device is full.
 */
function showDeviceFailure(error, { title, lead, spaceLead }) {
  console.error(`${title}:`, error);
  if (logic.isStorageFull(error)) {
    showSheet({
      title: 'This device is out of space',
      body: [
        el('p', { text: spaceLead || lead }),
        el('p', { text: 'Free some space: Settings › EPUB books › On this device lists the EPUB copies you can remove, or remove photos or apps you don’t need. Then try again.' }),
      ],
      buttons: [{ label: 'OK' }],
    });
    return;
  }
  showSheet({
    title,
    body: [
      el('p', { text: lead }),
      el('p', { text: 'If it happens again, close My Books completely and open it again. Still happening? Tap Report a Problem and say what you were doing.' }),
      el('p', { class: 'sheet-note', text: `Details: ${logic.problemDetails(error)}` }),
    ],
    buttons: [{ label: 'OK' }, { label: 'Report a Problem', secondary: true, onClick: openReportPage }],
  });
}

const SAME_FAILURE_MS = 5000;
let lastUnexpected = { text: '', at: 0 };

/**
 * Anything that failed without its own message (saving an edit, a delete,
 * a rename, Back Up Now…): says so, with what to do, instead of nothing.
 * The same failure again within a few seconds isn't said twice. The
 * browser's ResizeObserver notices aren't failures.
 */
function onUnexpectedFailure(error) {
  if (!error || /ResizeObserver/.test(String(error.message || error))) return;
  const text = logic.problemDetails(error);
  if (text === lastUnexpected.text && Date.now() - lastUnexpected.at < SAME_FAILURE_MS) return;
  lastUnexpected = { text, at: Date.now() };
  showDeviceFailure(error, {
    title: 'That didn’t finish',
    lead: 'My Books couldn’t save what you just did, so it may not have changed. Check your library, then try again.',
    spaceLead: 'My Books couldn’t save what you just did, because this device has no room left for it.',
  });
}

/** Every failure no part of the app caught reaches onUnexpectedFailure. */
function watchForUnexpectedFailures() {
  window.addEventListener('unhandledrejection', (event) => onUnexpectedFailure(event.reason));
  window.addEventListener('error', (event) => { if (event.error) onUnexpectedFailure(event.error); });
}

/** A picked file's text, or null after saying it couldn't be read (an iCloud file not yet downloaded, say). */
async function readPickedText(file) {
  try {
    return await file.text();
  } catch (e) {
    console.error('A picked file couldn’t be read:', e);
    showSheet({
      title: 'This file couldn’t be read',
      body: [
        el('p', { text: `${file.name || 'The file'} couldn’t be opened on this device. If it’s in iCloud Drive or another cloud folder, open the folder in Files first so the file downloads, then pick it again.` }),
        el('p', { class: 'sheet-note', text: `Details: ${logic.problemDetails(e)}` }),
      ],
      buttons: [{ label: 'OK' }],
    });
    return null;
  }
}

// ---------- Import (CSV) ----------

async function handleCsvImport(event) {
  const file = event.target.files[0];
  if (!file) return;
  event.target.value = ''; // allow re-selecting the same file later
  const text = await readPickedText(file);
  if (text === null) return;
  let books;
  try {
    books = csv.csvToBooks(text);
  } catch (e) {
    if (!(e instanceof csv.CsvError)) throw e;
    showSheet({
      title: 'This file can’t be imported',
      body: [el('p', { text: e.message }), el('p', { text: 'Nothing was added to your library.' })],
      buttons: [{ label: 'CSV Format and Example', onClick: () => showView('csvHelpView') }, { label: 'OK', secondary: true }],
    });
    return;
  }
  let result;
  try {
    result = await db.bulkAddBooks(books);
  } catch (e) {
    showDeviceFailure(e, {
      title: 'The books couldn’t be imported',
      lead: 'My Books couldn’t save the file’s books on this device, so nothing was added. The file itself is fine.',
      spaceLead: 'The file’s books couldn’t be imported, because this device has no room left for them. Nothing was added.',
    });
    return;
  }

  const body = [el('p', { text: `${plural(result.added, 'book')} added.` })];
  if (result.skipped.length > 0) {
    body.push(el('p', { text: `${result.skipped.length} skipped, already in your library:` }));
    body.push(el('ul', { class: 'sheet-list' }, result.skipped.map((s) => el('li', { text: `${s.title} — ${s.author}` }))));
  }
  showSheet({ title: 'Import complete', body, buttons: [{ label: 'Done' }] });
  renderListView();
}

// ---------- Backup and Restore ----------

/** Downloads a value as a JSON file. */
function downloadJson(value, fileName) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: fileName });
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Positions are an optional addition to version 3. Older clients can
// still restore the books. No EPUB bytes or credentials enter the file.
function backupWithPositions(allRecords, copies) {
  const backup = records.buildBackup(allRecords, new Date().toISOString());
  backup.positions = sync.positionsOf(copies, allRecords);
  return backup;
}

function checkedBackup(text) {
  const parsed = records.parseBackup(text);
  if (parsed.version === 3 && parsed.positions !== undefined) {
    parsed.positions = sync.checkPositions(parsed.positions, parsed.books);
  }
  return parsed;
}

async function handleBackupNow() {
  const { allRecords, copies } = await db.snapshot();
  downloadJson(backupWithPositions(allRecords, copies), records.backupFileName(new Date()));
}

/**
 * Restore from Backup…: checks the whole file first (refused with the book
 * and field named, nothing changed), then merges it book by book in one
 * transaction and shows what changed.
 */
async function handleRestoreFile(event) {
  const file = event.target.files[0];
  if (!file) return;
  event.target.value = '';
  const text = await readPickedText(file);
  if (text === null) return;

  let parsed;
  try {
    parsed = checkedBackup(text);
  } catch (e) {
    showSheet({
      title: 'This file can\'t be restored',
      body: [el('p', { text: e.message }), el('p', { text: 'Nothing in your library was changed.' })],
      buttons: [{ label: 'OK' }],
    });
    return;
  }

  const { counts } = records.mergeBackup(await db.getAllRecords(), parsed, new Date().toISOString(), () => records.newUid());
  showSheet({
    title: 'Restore from backup?',
    body: [countsRow(counts), el('p', { class: 'sheet-note', text: 'These counts are based on your current library. Restore merges changes and reading positions. Deletions can remove local EPUB copies.' })],
    buttons: [{ label: 'Restore', onClick: () => restoreChecked(parsed) }, { label: 'Cancel', secondary: true }],
  });
}

async function restoreChecked(parsed) {
  let counts;
  try {
    ({ counts } = await db.mergeLibrary(parsed));
  } catch (e) {
    showDeviceFailure(e, {
      title: 'The backup couldn’t be restored',
      lead: 'My Books couldn’t save the backup’s books on this device. Nothing in your library was changed, and the backup file is fine.',
      spaceLead: 'The backup couldn’t be restored, because this device has no room left for it. Nothing in your library was changed.',
    });
    return;
  }
  showSheet({
    title: 'Restore complete',
    body: [countsRow(counts), el('p', { class: 'sheet-note', text: 'Newer changes win; a book deleted on this device stays deleted.' })],
    buttons: [{ label: 'Done' }],
  });
  renderListView();
}

/**
 * Replace Library with Backup…: only while sync is off on this device (with
 * sync on, the synced library would merge straight back in). Checks the whole
 * file first, asks, then swaps the library and this device's EPUB copies for
 * the backup's books exactly as they are in the file.
 */
async function handleReplaceFile(event) {
  const file = event.target.files[0];
  if (!file) return;
  event.target.value = '';
  const text = await readPickedText(file);
  if (text === null) return;
  if (syncState.settings) {
    showSheet({
      title: 'Turn off sync first',
      body: [el('p', { text: 'With sync on, your synced library would merge straight back in. Turn off sync on this device (Settings › Sync › Turn Off Sync…), replace the library, then set up sync again if you want it.' })],
      buttons: [{ label: 'OK' }],
    });
    return;
  }
  let parsed;
  try {
    parsed = checkedBackup(text);
  } catch (e) {
    showSheet({
      title: 'This file can\'t be restored',
      body: [el('p', { text: e.message }), el('p', { text: 'Nothing in your library was changed.' })],
      buttons: [{ label: 'OK' }],
    });
    return;
  }
  const { counts } = records.mergeBackup([], parsed, new Date().toISOString(), () => records.newUid());
  const current = (await db.getAllBooks()).length;
  showSheet({
    title: 'Replace your library?',
    body: [
      el('p', { text: `The ${plural(current, 'book')} on this device are removed and replaced by the ${plural(counts.added, 'book')} in ${file.name}. EPUB files kept on this device are removed too; bring them back with Read Now or Match EPUBs.` }),
      el('p', { class: 'sheet-note', text: 'This can’t be undone. Back Up Now first if you might want the library you have now.' }),
    ],
    buttons: [
      {
        label: 'Replace Library',
        destructive: true,
        onClick: async () => {
          try {
            const replaced = await syncRun.exclusive(async () => {
              if (await db.getSyncSettings()) return false;
              await db.mergeLibrary(parsed, true);
              return true;
            });
            if (!replaced) {
              showSheet({ title: 'Turn off sync first', body: [el('p', { text: 'Sync was switched on in another window. Your library has not changed.' })], buttons: [{ label: 'OK' }] });
              return;
            }
          } catch (e) {
            showDeviceFailure(e, {
              title: 'The library wasn’t replaced',
              lead: 'My Books couldn’t save the backup’s books on this device. Your library is as it was, and the backup file is fine.',
              spaceLead: 'The library wasn’t replaced, because this device has no room left for the backup. Your library is as it was.',
            });
            return;
          }
          showSheet({ title: 'Library replaced', body: [el('p', { text: `Your library now holds the ${plural(counts.added, 'book')} from the backup.` })], buttons: [{ label: 'Done' }] });
          renderListView();
        },
      },
      { label: 'Cancel', secondary: true },
    ],
  });
}

/** Added / Updated / Removed / Unchanged, as Restore and Turn On Sync show them. */
function countsRow(counts) {
  const count = (value, label) => el('div', {}, [
    el('div', { class: 'sheet-count-value', text: String(value) }),
    el('div', { class: 'sheet-count-label', text: label }),
  ]);
  return el('div', { class: 'sheet-counts' }, [
    count(counts.added, 'Added'), count(counts.updated, 'Updated'),
    count(counts.removed, 'Removed'), count(counts.unchanged, 'Unchanged'),
  ]);
}

// ---------- Sync (Settings › Sync and the bottom bar's sync line) ----------

// A change is synced this long after the last one; coming back to the front
// syncs at most once a minute, unless changes are waiting; waiting changes
// are tried again this often while sync can't reach GitHub. (A var, so the
// tests can shorten the waits through window.syncTiming.)
var syncTiming = { delayMs: 5000, frontMs: 60 * 1000, retryMs: 60 * 1000 }; // eslint-disable-line no-var
const syncState = {
  settings: null,   // this device's sync settings (db.getSyncSettings), or null when off
  syncing: false,
  again: false,     // a change came in during a sync: sync once more after it
  unreachable: false, // the last try couldn't reach GitHub
  pausedUntil: 0,   // GitHub asked to wait until then (ms)
  problem: null,    // the SyncError that stopped sync, until Sync Now or a new token
  retrying: null,   // GitHub's own fault (a SyncError 'server'): tried again every syncTiming.retryMs
  timer: null,
  retryTimer: null, // tries waiting changes again (scheduleRetry)
  pending: false,   // this device holds changes the gist hasn't got
  lastStart: 0,
};

function syncStatus() {
  return sync.statusLine({
    on: Boolean(syncState.settings),
    syncing: syncState.syncing,
    online: navigator.onLine !== false && !syncState.unreachable,
    pausedUntil: syncState.pausedUntil,
    problem: syncState.problem,
    retrying: Boolean(syncState.retrying),
    lastSynced: syncState.settings && syncState.settings.lastSynced,
    pending: syncState.pending,
  }, Date.now());
}

/** The sync line, and the Sync rows of Settings and the Sync screen when shown. */
function renderSync() {
  const line = syncStatus();
  $('syncLineText').textContent = line.text;
  $('syncLine').className = 'sync-line' + (line.tone ? ' ' + line.tone : '');
  $('syncLine').dataset.tap = line.tap;
  renderSyncSettingsGroup();
  renderSyncView();
}

function lastSyncedText() {
  const last = syncState.settings && syncState.settings.lastSynced;
  return last ? sync.shortTime(Date.parse(last), Date.now()) : 'Not yet';
}

/** Settings › Sync: Set Up Sync… when off; Sync (its status) and Sync Now when on. */
function renderSyncSettingsGroup() {
  const on = Boolean(syncState.settings);
  $('syncSetupRow').hidden = on;
  $('reviewLocalCoversRow').hidden = on;
  $('syncOpenRow').hidden = !on;
  $('syncNowRow').hidden = !on;
  $('syncSettingsValue').textContent = syncStatus().word;
  $('syncSettingsNote').textContent = on
    ? `Last synced ${lastSyncedText()}.`
    : 'Keep the same library on all your devices, through a secret gist in your own GitHub account. EPUB files stay on each device.';
}

/** Settings › Sync, on: status, last synced, why it stopped, Sync Now and the changes. */
function renderSyncView() {
  $('syncStatusValue').textContent = syncStatus().word;
  $('syncLastValue').textContent = lastSyncedText();
  const size = syncState.settings && syncState.settings.fileSize;
  $('syncSizeValue').textContent = size ? epubs.formatSize(size) : '—';
  const warning = localWarning === null ? sync.sizeWarning(size) : localWarning;
  $('syncSizeNote').hidden = !warning;
  $('syncSizeNote').textContent = warning;
  const note = sync.problemNote(syncState.problem || syncState.retrying);
  $('syncProblemNote').hidden = !note;
  $('syncProblemNote').textContent = note;
  $('syncNowBtn').disabled = syncState.syncing;
}

function onSyncLineTap() {
  const tap = $('syncLine').dataset.tap;
  if (tap === 'setup') openSyncSetup();
  else if (tap === 'open') openSyncView();
  else runSync({ manual: true });
}

function openSyncSetup() {
  if (syncState.settings) { openSyncView(); return; }
  ['syncTokenInput', 'syncPassInput', 'syncPassAgainInput'].forEach((id) => { $(id).value = ''; });
  showSetupError('');
  showView('syncSetupView');
}

// Calculate locally, even before setup. An ephemeral key gives the same envelope
// length without reading credentials, contacting GitHub or changing the library.
async function coverReport() {
  const { allRecords, copies } = await db.snapshot();
  const books = allRecords.filter((book) => !records.isTombstone(book));
  const images = books.map((book) => ({ book, bytes: coverBytes(book.coverUrl) }))
    .filter((item) => item.bytes).sort((a, b) => b.bytes - a.bytes);
  const total = images.reduce((sum, item) => sum + item.bytes, 0);
  const external = books.filter((b) => (b.coverUrl || '').startsWith('https://')).length;
  let bytes = 0;
  let warning = '';
  try {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const content = sync.buildContent(allRecords, new Date().toISOString(), copies);
    bytes = (await sync.seal(content, key, sync.newSalt())).length;
    warning = bytes > sync.SIZE_LIMIT_BYTES
      ? 'This library exceeds the 10 MB sync limit. Review embedded covers before trying again.'
      : sync.sizeWarning(bytes);
  } catch (e) {
    warning = e.kind === 'size' ? e.message : 'Unable to estimate the sync size on this device.';
  }
  return { images, total, external, bytes, warning };
}

let capacityRequest = 0;
let localWarning = null;
async function refreshCapacity() {
  const request = ++capacityRequest;
  localWarning = null;
  $('localSyncSize').textContent = $('localCoverCount').textContent = '…';
  try {
    const report = await coverReport();
    if (request !== capacityRequest) return;
    $('localSyncSize').textContent = report.bytes ? epubs.formatSize(report.bytes) : '—';
    $('localCoverCount').textContent = String(report.images.length);
    localWarning = report.warning;
    renderSyncView();
  } catch (e) {
    if (request !== capacityRequest) return;
    $('localSyncSize').textContent = $('localCoverCount').textContent = 'Unavailable';
  }
}

async function reviewCovers() {
  const status = el('p', { role: 'status', text: 'Checking the library on this device…' });
  showSheet({ title: 'Review Covers', body: [status], buttons: [{ label: 'Cancel', secondary: true }] });
  let report;
  try {
    report = await coverReport();
  } catch (e) {
    status.textContent = 'The library couldn’t be read. Close My Books and try again.';
    return;
  }
  if (!status.isConnected || $('sheet').hidden) return;
  const { images, total, external, bytes, warning } = report;
  const large = images.filter((item) => item.bytes > COVER_TARGET_BYTES).map((item) => item.book);
  const body = [
    el('p', { text: `${images.length} embedded · ${epubs.formatSize(total)} of images. ${external} linked online.` }),
    el('p', { text: 'To remove or replace one cover, open the book and tap Edit.' }),
  ];
  if (bytes) body.unshift(el('p', { text: `Estimated sync file on this device: ${epubs.formatSize(bytes)}.` }));
  if (warning) body.push(el('p', { text: warning }));
  if (images.length) {
    body.push(el('p', { class: 'sheet-group-label', text: 'Largest embedded covers' }),
      el('ol', { class: 'sheet-list' }, images.slice(0, 5).map((item) =>
        el('li', { text: `${item.book.title || 'Untitled'} · ${epubs.formatSize(item.bytes)}` }))));
  }
  const buttons = [{ label: 'Done', secondary: true }];
  if ('caches' in window) buttons.unshift({ label: 'Clear Downloaded Covers…', onClick: confirmClearCovers });
  if (large.length) buttons.unshift({ label: 'Optimize Covers…', onClick: () => confirmCoverOptimization(large) });
  showSheet({ title: 'Review Covers', body, buttons });
}

function confirmClearCovers() {
  showSheet({
    title: 'Clear downloaded covers?',
    body: [el('p', { text: 'Linked covers will load again when you view them online. Embedded covers, books, reading positions and EPUB files stay on this device.' })],
    buttons: [
      { label: 'Clear Downloaded Covers', destructive: true, onClick: async () => {
        try {
          await window.caches.delete('mybooks-covers');
          showSheet({ title: 'Downloaded covers cleared', buttons: [{ label: 'Done' }] });
        } catch (e) {
          showSheet({ title: 'Covers couldn’t be cleared', body: [el('p', { text: 'Reopen My Books and try again.' })], buttons: [{ label: 'OK' }] });
        }
      } },
      { label: 'Cancel', secondary: true },
    ],
  });
}

function confirmCoverOptimization(large) {
  let backingUp = false;
  showSheet({
    title: 'Optimize covers?',
    body: [
      el('p', { text: `Check ${plural(large.length, 'large cover')} for smaller copies. Replacing an image can reduce detail on every synced device. The original EPUB files stay unchanged.` }),
      el('p', { class: 'sheet-note', text: 'Back up first to keep the originals. The backup includes private notes and isn’t encrypted.' }),
    ],
    buttons: [
      { label: 'Back Up Now', keepOpen: true, onClick: async () => {
        if (backingUp) return;
        backingUp = true;
        const buttons = $('sheetButtons').querySelectorAll('button');
        buttons.forEach((button) => { button.disabled = true; });
        try {
          await handleBackupNow();
        } finally {
          backingUp = false;
          buttons.forEach((button) => { button.disabled = false; });
        }
      } },
      { label: 'Optimize Covers', onClick: async () => {
        const status = el('p', { role: 'status' });
        showSheet({ title: 'Optimizing covers', body: [status], buttons: [] });
        let message;
        try {
          const count = await shrinkLargeCovers(resizeDataUrl, large, status);
          message = `${plural(count, 'cover')} optimized. ${large.length - count} left unchanged. Review the size again before syncing.`;
        } catch (e) {
          message = 'Optimization stopped. Earlier changes were saved. Review your covers and available storage before trying again.';
        }
        if ($('syncView').classList.contains('active')) refreshCapacity();
        if (!status.isConnected || $('sheet').hidden) return;
        showSheet({ title: 'Cover review', body: [el('p', { text: message })],
          buttons: [{ label: 'Review Covers…', onClick: reviewCovers }, { label: 'Done', secondary: true }] });
      } },
      { label: 'Cancel', secondary: true },
    ],
  });
}

function openSyncView() {
  if (!syncState.settings) { openSyncSetup(); return; }
  refreshCapacity();
  renderSyncView();
  showView('syncView');
}

function showSetupError(text) {
  $('syncSetupError').textContent = text;
  $('syncSetupError').hidden = !text;
}

/** Whether this device holds changes the gist hasn't got: its library differs from the one it last synced. */
async function checkPending() {
  const s = syncState.settings;
  if (!s) { syncState.pending = false; return; }
  const content = await syncRun.content(new Date().toISOString());
  syncState.pending = await syncRun.key(content) !== await syncRun.previous(s.seenKey);
}

/**
 * While changes wait, tries them again after syncTiming.retryMs, without
 * waiting for the browser's back-online event (iOS doesn't always send it).
 * Only while the page is showing; a hidden page checks again later.
 */
function scheduleRetry() {
  clearTimeout(syncState.retryTimer);
  if (!syncState.settings || !syncState.pending) return;
  syncState.retryTimer = setTimeout(() => {
    if (document.visibilityState === 'visible') runSync({ retry: true });
    else scheduleRetry();
  }, syncTiming.retryMs);
}

/** db.js says the books changed: sync a few seconds after the last change. */
function onLibraryChanged() {
  if (!syncState.settings) return;
  syncState.pending = true;
  renderSync();
  if (syncState.syncing) { syncState.again = true; return; }
  if (syncState.pausedUntil > Date.now() || syncState.retrying) return;
  clearTimeout(syncState.timer);
  syncState.timer = setTimeout(() => runSync(), syncTiming.delayMs);
}

/**
 * Syncs, one window at a time (Web Locks), unless sync stopped, GitHub
 * asked to wait or the device is offline; Sync Now (manual) tries anyway,
 * and a retry of waiting changes tries even if the browser says offline.
 * While changes wait afterwards, they are tried again (scheduleRetry).
 */
async function runSync(options) {
  const manual = Boolean(options && options.manual);
  const retry = Boolean(options && options.retry);
  if (!syncState.settings) return;
  if (syncState.syncing) { syncState.again = true; return; }
  if (!manual && (syncState.problem || syncState.pausedUntil > Date.now())) return;
  clearTimeout(syncState.timer);
  clearTimeout(syncState.retryTimer);
  if (navigator.onLine === false && !manual && !retry) { renderSync(); scheduleRetry(); return; }
  syncState.syncing = true;
  syncState.lastStart = Date.now();
  renderSync();
  let changed = false;
  try {
    const result = await syncRun.locked(); // syncrun.js
    syncState.settings = result ? result.settings : null;
    changed = Boolean(result && (result.changed || result.moved.length));
    syncState.problem = null;
    syncState.retrying = null;
    syncState.pausedUntil = 0;
    syncState.unreachable = false;
    syncState.pending = false;
  } catch (e) {
    handleSyncError(e);
  } finally {
    syncState.syncing = false;
  }
  renderSync();
  if (!syncState.problem && !(syncState.pausedUntil > Date.now())) scheduleRetry();
  if (changed) {
    await refreshAfterSync();
    if ($('syncView').classList.contains('active')) refreshCapacity();
  }
  if (syncState.again) { syncState.again = false; onLibraryChanged(); }
}

/**
 * What a failed sync leaves: offline, a wait, a retry after GitHub's own
 * fault, or a stop with its message. A failure that isn't a SyncError
 * happened on this device (storage full, the database, a bug): it stops
 * sync with a message saying so, never one blaming GitHub.
 */
function handleSyncError(error) {
  const e = error instanceof sync.SyncError ? error : sync.deviceError(error);
  if (!(error instanceof sync.SyncError)) console.error('Sync failed on this device:', error);
  if (e.kind === 'network') { syncState.unreachable = true; return; }
  if (e.kind === 'rate') {
    syncState.pausedUntil = e.until;
    clearTimeout(syncState.timer);
    syncState.timer = setTimeout(() => runSync(), Math.max(1000, e.until - Date.now() + 1000));
    return;
  }
  if (e.kind === 'server') {
    syncState.retrying = e;
    clearTimeout(syncState.timer);
    syncState.timer = setTimeout(() => runSync({ retry: true }), syncTiming.retryMs);
    return;
  }
  syncState.retrying = null;
  const isNew = !syncState.problem || syncState.problem.kind !== e.kind;
  syncState.problem = e;
  if (isNew) showSyncProblemSheet(e);
}

// Keep typed details in the page only, including when returning to Settings.
let supportReturn = 'settingsView';
function openSupport(summary = '') {
  if (summary && $('supportDetails').value.trim() &&
      !window.confirm('Replace your current details with this problem?')) return;
  if (summary) {
    $('supportType').value = 'Problem';
    $('supportDetails').value = summary + '\n\nWhat I was doing: ';
  }
  const current = document.querySelector('.view.active');
  if (current && current.id !== 'supportView') supportReturn = current.id;
  $('supportBack').textContent = supportReturn === 'settingsView' ? '‹ Settings' : '‹ Back';
  $('supportError').hidden = $('supportFallback').hidden = true;
  showView('supportView');
  $('supportTitle').focus();
}

function openReportPage() {
  openSupport('Something went wrong while using My Books.');
}

function createSupportEmail() {
  const draft = bookSupport.prepare({
    name: $('supportName').value, email: $('supportEmail').value,
    type: $('supportType').value, details: $('supportDetails').value,
  }, {
    version: APP_VERSION, online: navigator.onLine !== false,
    syncStatus: $('startRetryBtn') ? 'Unavailable' : syncStatus().word,
  });
  if (draft.error) {
    $('supportError').textContent = draft.error;
    $('supportError').hidden = false;
    $('support' + draft.field).focus();
    return;
  }
  $('supportError').hidden = true;
  $('supportFallback').hidden = false;
  location.href = draft.url;
}

function showSyncProblemSheet(e) {
  if (e.kind === 'auth') {
    showSheet({
      title: 'GitHub didn’t accept the token',
      body: [el('p', { text: 'It may have expired or been revoked. Make a new classic token with the gist scope, then replace it here. Your changes wait on this device.' })],
      buttons: [{ label: 'Replace Token…', onClick: openReplaceTokenSheet }, { label: 'Not Now', secondary: true }],
    });
  } else if (e.kind === 'newer') {
    showSheet({
      title: 'Update My Books to keep syncing',
      body: [
        el('p', { text: 'Another device synced your library with a newer version of My Books. This device stops syncing until it is updated; your changes wait here.' }),
        el('p', { text: 'When “Update available” shows at the top of your library, tap Restart. If it doesn’t show, close My Books completely and open it again.' }),
      ],
      buttons: [{ label: 'OK' }],
    });
  } else if (e.kind === 'device' || e.kind === 'space') {
    const space = e.kind === 'space';
    showSheet({
      title: space ? 'This device is out of space' : 'Sync failed on this device',
      body: space
        ? [el('p', { text: e.message })]
        : [
          el('p', { text: 'My Books couldn’t read or save your library on this device, so this sync didn’t finish. Your synced library is safe in your gist.' }),
          el('p', { text: 'Close My Books completely and open it again, then tap Sync Now. If it happens again, tap Report a Problem and say what you were doing.' }),
          el('p', { class: 'sheet-note', text: `Details: ${e.details}` }),
        ],
      buttons: [{ label: 'Sync Now', onClick: () => runSync({ manual: true }) }]
        .concat(space ? [] : [{ label: 'Report a Problem', secondary: true, onClick: () => openSupport('My Books could not sync on this device.') }])
        .concat([{ label: 'Not Now', secondary: true }]),
    });
  } else if (e.kind === 'locked') {
    showSheet({
      title: 'Your passphrase no longer opens your synced library',
      body: [el('p', { text: sync.problemNote(e) })],
      buttons: [{ label: 'Open Sync Settings', onClick: openSyncView }, { label: 'Not Now', secondary: true }],
    });
  } else if (e.kind === 'missing') {
    showSheet({
      title: 'Your synced library’s gist wasn’t found',
      body: [el('p', { text: sync.problemNote(e) })],
      buttons: [{ label: 'Open Sync Settings', onClick: openSyncView }, { label: 'Not Now', secondary: true }],
    });
  } else if (e.kind === 'size') {
    showSheet({
      title: 'Your synced library is too large',
      body: [el('p', { text: e.message })],
      buttons: [{ label: 'Review Covers…', onClick: reviewCovers }, { label: 'OK', secondary: true }],
    });
  } else if (e.kind === 'bad') {
    showSheet({
      title: 'Your synced library can’t be read',
      body: [
        el('p', { text: `The file in your gist didn’t pass My Books’ checks: ${e.message}` }),
        el('p', { text: 'Nothing on this device changed, and the file wasn’t written over. Sync is stopped; Back Up Now keeps a copy of this device’s library.' }),
      ],
      buttons: [{ label: 'OK' }],
    });
  }
}

/** After a sync changed the library: show it as it is now (never during an edit). */
async function refreshAfterSync() {
  if ($('listView').classList.contains('active')) await renderListView();
  else if ($('syncView').classList.contains('active')) refreshCapacity();
  else if ($('detailView').classList.contains('active') && $('viewNavRow').style.display !== 'none' && state.currentDetailId) await renderDetailView();
}

/** At start: this device's settings, the sync line, and a first sync; then sync on returning or reconnecting. */
async function startSync() {
  try {
    syncState.settings = await db.getSyncSettings();
    await checkPending();
  } catch (e) {
    syncState.settings = null; // the settings can't be read here: sync stays off
  }
  renderSync();
  window.addEventListener('online', () => { syncState.unreachable = false; runSync(); });
  window.addEventListener('offline', renderSync);
  // Back at the front: sync at most once a minute, or at once while changes wait.
  const onFront = () => {
    if (syncState.pending) runSync({ retry: true });
    else if (Date.now() - syncState.lastStart > syncTiming.frontMs) runSync();
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') onFront(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) onFront(); });
  window.addEventListener('focus', () => { if (syncState.pending) runSync({ retry: true }); });
  await runSync();
}

/** Says why setting up sync failed, in a message sheet or under the form. */
function showSetupFailure(e) {
  const err = e instanceof sync.SyncError ? e : sync.deviceError(e);
  if (!(e instanceof sync.SyncError)) console.error('Turning on sync failed on this device:', e);
  if (err.kind === 'locked') {
    showSheet({
      title: 'This passphrase doesn’t open your library',
      body: [
        el('p', { text: 'Your GitHub account already has a synced library, locked with a different passphrase. Use the one you chose on your first device.' }),
        el('p', { text: 'Nothing on this device changed.' }),
      ],
      buttons: [{ label: 'Try Again', onClick: () => { $('syncPassInput').value = ''; $('syncPassAgainInput').value = ''; $('syncPassInput').focus(); } }],
    });
  } else if (err.kind === 'newer' || err.kind === 'bad' || err.kind === 'size') {
    showSyncProblemSheet(err);
  } else if (err.kind === 'rate') {
    showSetupError(`GitHub asked My Books to wait. Try again after ${sync.shortTime(err.until, Date.now())}.`);
  } else if (err.kind === 'server') {
    showSetupError(`${err.message} This is usually brief: try again in a minute.`);
  } else if (err.kind === 'space') {
    showSetupError('This device is out of space, so sync wasn’t turned on. Free some space (Settings › EPUB books › On this device lists the copies you can remove), then tap Turn On Sync again.');
  } else if (err.kind === 'device') {
    showSetupError(`My Books couldn’t read or save your library on this device, so sync wasn’t turned on. Close My Books completely and open it again, then try again. If it happens again, use Contact support in Settings. Details: ${err.details}`);
  } else {
    showSetupError(err.message);
  }
}

/**
 * Turn On Sync: finds the gist holding the sync file among the token's
 * gists. None: creates it with this device's library. One: opens it with
 * the passphrase, merges it into the library (item 14 shows what changed)
 * and syncs.
 */
async function turnOnSync() {
  const token = sync.cleanToken($('syncTokenInput').value);
  const pass = $('syncPassInput').value;
  const problem = token ? sync.passphraseProblem(pass, $('syncPassAgainInput').value) : 'Enter your GitHub token.';
  showSetupError(problem);
  if (problem) return;
  const button = $('syncTurnOnBtn');
  button.disabled = true;
  button.textContent = 'Turning On…';
  try {
    const { settings, counts, found } = await syncRun.exclusive(async () => {
      if (await db.getSyncSettings()) throw new sync.SyncError('http', 'Sync is already set up. Reopen My Books.');
      const found = await gist.findSyncGist(token);
      const now = new Date().toISOString();
      let settings;
      let counts = null;
      if (!found) {
        const salt = sync.newSalt();
        const key = await sync.deriveKey(pass, salt);
        const content = await syncRun.content(now);
        const sealed = await sync.seal(content, key, salt);
        const created = await gist.createGist(token, sealed);
        settings = {
          token, gistId: created.id, salt: sync.toBase64(salt), key, fileSize: sealed.length,
          seenVersion: created.version, seenKey: await syncRun.key(content), lastSynced: now,
        };
      } else {
        const file = await gist.readFile(token, found.id);
        const salt = sync.readEnvelope(file.content).salt;
        const key = await sync.deriveKey(pass, salt);
        const remote = await sync.openFile(file.content, key);
        counts = (await syncRun.applyRemote(remote.parsed)).counts;
        settings = { token, gistId: found.id, salt: sync.toBase64(salt), key, fileSize: file.content.length, seenVersion: file.version, seenKey: await sync.digest(remote.key), lastSynced: null };
      }
      settings.session = records.newUid();
      if (!await db.saveSyncSettings(settings, null)) throw new sync.SyncError('http', 'Sync was set up in another tab. Reopen My Books.');
      return { settings, counts, found };
    });
    Object.assign(syncState, { settings, problem: null, retrying: null, pausedUntil: 0, unreachable: false });
    if (found) await runSync({ manual: true });
    else { await checkPending(); if (syncState.pending) onLibraryChanged(); }
    renderSync();
    ['syncTokenInput', 'syncPassInput', 'syncPassAgainInput'].forEach((id) => { $(id).value = ''; });
    openSyncView();
    if (counts && !syncState.problem && !syncState.retrying && !syncState.unreachable && !syncState.pausedUntil) {
      showSheet({
        title: 'Sync is on',
        body: [countsRow(counts), el('p', { class: 'sheet-note', text: 'Your synced library and this device’s are now one. Newer changes won; a book deleted on either side stays deleted.' })],
        buttons: [{ label: 'Done' }],
      });
    }
  } catch (e) {
    showSetupFailure(e);
  } finally {
    button.disabled = false;
    button.textContent = 'Turn On Sync';
  }
}

/** Replace Token… (item 19): checked against the gist before it is kept. */
function openReplaceTokenSheet() {
  // Plain text, like the Token field: Safari fills saved passwords into password fields.
  const input = el('input', { class: 'sheet-input', type: 'text', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: false, placeholder: 'ghp_…', 'aria-label': 'New token', 'data-1p-ignore': '', 'data-lpignore': 'true', 'data-form-type': 'other' });
  showSheet({
    title: 'Replace the token',
    body: [input, el('p', { class: 'sheet-note', text: 'A classic token with only the gist scope and an expiry date. Your passphrase and synced library stay as they are.' })],
    buttons: [
      { label: 'Replace', onClick: () => replaceToken(sync.cleanToken(input.value)) },
      { label: 'Cancel', secondary: true },
    ],
  });
}

async function replaceToken(token) {
  if (!token || !syncState.settings) return;
  try {
    const expected = syncState.settings;
    const settings = await syncRun.exclusive(async () => {
      const current = await db.getSyncSettings();
      if (!current || current.session !== expected.session || current.gistId !== expected.gistId) return null;
      const match = await gist.findSyncGist(token, current.gistId);
      if (!match || match.id !== current.gistId) throw new sync.SyncError('missing', 'Use the same GitHub account.');
      const next = { ...current, token, session: records.newUid() };
      return await db.saveSyncSettings(next, current) ? next : null;
    });
    if (!settings) { await openSettings(); return; }
    Object.assign(syncState, { settings, problem: null, retrying: null, pausedUntil: 0 });
  } catch (e) {
    const text = e.kind === 'missing'
      ? 'This token can’t see the gist that holds your synced library. Use a token from the same GitHub account.'
      : e.message;
    showSheet({ title: 'The token wasn’t replaced', body: [el('p', { text })], buttons: [{ label: 'OK' }] });
    return;
  }
  await runSync({ manual: true });
}

/** Turn Off Sync… (item 20): this device forgets the token and key; the library and the gist stay. */
function confirmTurnOffSync() {
  showSheet({
    title: 'Turn off sync on this device?',
    body: [el('p', { text: 'Your library and EPUB files stay on this device, and the gist stays in your GitHub account until you delete it there. This device forgets the token and passphrase.' })],
    buttons: [
      {
        label: 'Turn Off Sync',
        destructive: true,
        onClick: async () => {
          await syncRun.exclusive(() => db.clearSyncSettings());
          clearTimeout(syncState.timer);
          clearTimeout(syncState.retryTimer);
          Object.assign(syncState, { settings: null, problem: null, retrying: null, pausedUntil: 0, unreachable: false, pending: false });
          renderSync();
          await openSettings();
        },
      },
      { label: 'Cancel', secondary: true },
    ],
  });
}

// ---------- Wiring ----------

function wireEvents() {
  $('supportOpen').addEventListener('click', () => openSupport());
  $('supportBack').addEventListener('click', () => {
    showView(supportReturn);
    if (supportReturn === 'settingsView') $('supportOpen').focus();
  });
  $('supportCreate').addEventListener('click', createSupportEmail);
  $('supportView').addEventListener('input', () => { $('supportError').hidden = true; });
  $('navAdd').addEventListener('click', () => showView('addView'));
  $('navSettings').addEventListener('click', openSettings);
  $('addBackBtn').addEventListener('click', goToLibrary);
  $('settingsBackBtn').addEventListener('click', goToLibrary);
  $('listsBackBtn').addEventListener('click', openSettings);
  $('csvHelpBackBtn').addEventListener('click', openSettings);
  $('freeBooksBackBtn').addEventListener('click', openSettings);
  $('matchBackBtn').addEventListener('click', openSettings);
  $('deviceBackBtn').addEventListener('click', openSettings);

  $('announcementDismiss').addEventListener('click', dismissAnnouncement);

  // Find: every view. Safari's clear button (ⓧ) fires 'search', not always
  // 'input', so all three events refresh the list; an unchanged query is skipped.
  // Find runs on Return (the Search key on iPhone and iPad), not on every
  // keystroke: rebuilding a large library per key made typing lag. Clearing
  // the box (its clear button, or deleting every character) shows every book
  // at once. Safari and Chrome send 'search' on Return and on the clear button.
  const runFind = () => {
    const query = $('searchInput').value;
    if (query === state.searchQuery) return;
    state.searchQuery = query;
    renderListView();
  };
  $('searchInput').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    runFind();
    // On a touch screen, close the keyboard so the results show.
    if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) $('searchInput').blur();
  });
  $('searchInput').addEventListener('search', runFind);
  $('searchInput').addEventListener('input', () => { if ($('searchInput').value === '') runFind(); });

  // All / Author / Category / Series
  document.querySelectorAll('#librarySegmented .segment').forEach((seg) => {
    seg.addEventListener('click', () => {
      state.listMode = seg.dataset.mode;
      renderListView();
    });
  });

  // Drilldown back button: return to the index that led here
  $('libraryDrilldownBackBtn').addEventListener('click', () => {
    state.listMode = DRILLDOWN_PARENT_MODE[state.drilldownType];
    state.drilldownType = null;
    state.drilldownValue = null;
    renderListView();
  });

  // One delegated handler for every Library row (books and index rows). The
  // container is never replaced, only its children, so this is attached once.
  $('listContent').addEventListener('click', (e) => {
    if (e.target.closest('.row-action-btn')) return; // handled by its own listener
    const row = e.target.closest('.row');
    if (!row) return;
    if (row.dataset.bookId) {
      openDetail(Number(row.dataset.bookId));
    } else if (row.dataset.indexType) {
      openDrilldown(row.dataset.indexType, row.dataset.indexValue);
    }
  });

  // Book page
  $('detailBackBtn').addEventListener('click', goToLibrary);
  $('editEnterBtn').addEventListener('click', enterEditMode);
  $('editCancelBtn').addEventListener('click', renderDetailView);
  $('editDoneBtn').addEventListener('click', saveEdit);
  $('refreshOnlineBtn').addEventListener('click', refreshCurrentBookFromOnline);
  $('deleteBookBtn').addEventListener('click', deleteCurrentBook);
  $('unlinkEpubBtn').addEventListener('click', confirmUnlinkEpub);
  $('removeCoverBtn').addEventListener('click', () => {
    coverRequest++;
    $('editDoneBtn').disabled = false;
    state.editCoverValue = '';
    updateEditCoverPreview();
  });
  $('reviewCoversRow').addEventListener('click', reviewCovers);
  $('reviewLocalCoversRow').addEventListener('click', reviewCovers);
  $('editCoverFileInput').addEventListener('change', handleCoverFileSelected);
  $('editCover').addEventListener('paste', handleCoverPaste);
  $('editCategory').addEventListener('change', (e) => handleValueSelectChange('category', e));
  $('editSource').addEventListener('change', (e) => handleValueSelectChange('source', e));
  $('previewBackBtn').addEventListener('click', cancelMatchPreview);
  $('previewAddBtn').addEventListener('click', confirmMatchPreview);
  $('refreshMatchesCancelBtn').addEventListener('click', cancelRefreshMatches);

  // Add Book
  $('addSearchBtn').addEventListener('click', searchAddMatches);
  $('addBlankBtn').addEventListener('click', addBookBlank);
  $('addEpubFileInput').addEventListener('change', handleAddFromEpub);

  // Settings
  $('backupNowBtn').addEventListener('click', handleBackupNow);
  $('restoreFileInput').addEventListener('change', handleRestoreFile);
  $('replaceFileInput').addEventListener('change', handleReplaceFile);
  $('csvFileInput').addEventListener('change', handleCsvImport);
  $('epubFileInput').addEventListener('change', handleEpubPicked);
  $('csvHelpBtn').addEventListener('click', () => showView('csvHelpView'));
  $('freeBooksBtn').addEventListener('click', () => showView('freeBooksView'));
  $('sourcesListBtn').addEventListener('click', () => openListsView('source'));
  $('categoriesListBtn').addEventListener('click', () => openListsView('category'));
  $('matchFileInput').addEventListener('change', handleMatchFiles);
  $('deviceListBtn').addEventListener('click', openDeviceView);

  $('updateRestartBtn').addEventListener('click', restartIntoUpdate);

  // Sync
  $('syncLine').addEventListener('click', onSyncLineTap);
  $('syncSetupRow').addEventListener('click', openSyncSetup);
  $('syncOpenRow').addEventListener('click', openSyncView);
  $('syncNowRow').addEventListener('click', () => runSync({ manual: true }));
  $('syncSetupBackBtn').addEventListener('click', openSettings);
  $('syncBackBtn').addEventListener('click', openSettings);
  $('syncTurnOnBtn').addEventListener('click', turnOnSync);
  $('syncNowBtn').addEventListener('click', () => runSync({ manual: true }));
  $('replaceTokenRow').addEventListener('click', openReplaceTokenSheet);
  $('turnOffSyncRow').addEventListener('click', confirmTurnOffSync);
}

/** Shows the announcement banner unless this browser has dismissed it. */
function renderAnnouncement() {
  const banner = $('announcement');
  let dismissedId = null;
  try { dismissedId = localStorage.getItem(ANNOUNCEMENT_DISMISSED_KEY); } catch (e) { /* storage blocked: show it */ }
  if (!logic.shouldShowAnnouncement(ANNOUNCEMENT, dismissedId)) {
    banner.hidden = true;
    return;
  }
  $('announcementTitle').textContent = ANNOUNCEMENT.title;
  $('announcementText').textContent = ANNOUNCEMENT.text;
  const link = $('announcementLink');
  link.textContent = ANNOUNCEMENT.linkText;
  link.href = ANNOUNCEMENT.url;
  banner.hidden = false;
}

function dismissAnnouncement() {
  try { localStorage.setItem(ANNOUNCEMENT_DISMISSED_KEY, ANNOUNCEMENT.id); } catch (e) { /* hides for this visit only */ }
  $('announcement').hidden = true;
}

// ---------- Offline: the service worker and the update bar ----------

// How often a running app asks whether a new version is out (also at start
// and whenever it comes back to the front).
const UPDATE_CHECK_MS = 60 * 60 * 1000;
const update = {
  registration: null,
  waiting: null,     // the new version's worker, waiting for Restart
  restarting: false, // this tab tapped Restart
};

/**
 * Registers sw.js (see that file), where the browser has service workers,
 * and offers "Update available · Restart" when a new version is waiting.
 * The new version never takes over by itself.
 */
async function startServiceWorker() {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  const hadController = Boolean(sw.controller);
  sw.addEventListener('controllerchange', () => {
    if (update.restarting) { location.reload(); return; }
    // Another tab restarted into the new version: offer the same here.
    if (hadController) showUpdateBar(null);
  });
  sw.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'version') offerVersion(event.data.version);
  });
  try {
    update.registration = await sw.register('sw.js');
  } catch (e) {
    return; // not offered here (private browsing, a blocked worker): My Books runs as before
  }
  if (!update.registration) return;
  watchForUpdate(update.registration);
  checkForUpdate();
  setInterval(checkForUpdate, UPDATE_CHECK_MS);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
}

function checkForUpdate() {
  if (update.registration) update.registration.update().catch(() => { /* offline: next time */ });
}

/** Offers a waiting version, now or once one finishes installing. Not on the first install. */
function watchForUpdate(registration) {
  const offer = (worker) => { if (worker && navigator.serviceWorker.controller) showUpdateBar(worker); };
  offer(registration.waiting);
  registration.addEventListener('updatefound', () => {
    const worker = registration.installing;
    if (!worker) return;
    worker.addEventListener('statechange', () => { if (worker.state === 'installed') offer(worker); });
  });
}

/**
 * Shows the update bar. `worker` is the waiting version: it is asked which
 * version it is, and the bar shows once it answers with a later one
 * (offerVersion). null: another tab already restarted into a new version.
 */
function showUpdateBar(worker) {
  update.waiting = worker;
  if (worker) { worker.postMessage({ type: 'version' }); return; }
  $('updateDetail').textContent = 'A new version is ready.';
  $('updateBar').hidden = false;
}

/** The waiting worker said which version it is: offered only if later than this one. */
function offerVersion(version) {
  if (!logic.isNewerVersion(version, APP_VERSION)) {
    update.waiting = null;
    return;
  }
  $('updateDetail').textContent = `${version} is ready.`;
  $('updateBar').hidden = false;
}

/** Restart: the waiting version takes over (then the page reloads), or just reload. */
function restartIntoUpdate() {
  if (update.waiting) {
    update.restarting = true;
    update.waiting.postMessage({ type: 'skip-waiting' });
  } else {
    location.reload();
  }
}

// ---------- Start-up ----------

/**
 * Once, before the database moves to version 3: offers to back up the
 * library as it is. Resolves when the user has chosen (after the download
 * when they back up).
 */
function askForBackupFirst(backup) {
  return new Promise((resolve) => {
    // Starting a download doesn't prove it was saved (especially on iOS).
    const offer = () => showSheet({
      title: 'Back up your library first',
      body: [el('p', { text: 'My Books is updating storage on this device. Older versions cannot open the updated library. Back up first and keep the original EPUB files separately.' })],
      buttons: [
        { label: 'Back Up Now', onClick: () => {
          showSheet({
            title: 'Check your backup',
            body: [el('p', { text: 'Make sure the JSON file was saved before updating this library. The file contains private reading data and is unencrypted.' })],
            buttons: [
              { label: 'Continue Upgrade', onClick: resolve },
              { label: 'Back', secondary: true, onClick: offer },
            ],
          });
          downloadJson(backup, records.backupFileName(new Date()));
        } },
        { label: 'Continue Without a Backup', secondary: true, onClick: resolve },
      ],
    });
    offer();
  });
}

// How long opening the library may take before the app says another tab
// may be holding it. An open queued behind another tab's waiting upgrade
// gets no blocked event, so this wait is the only sign.
const OPEN_WAIT_MS = 3000;
let blockedMessageShown = false;

/** An older My Books tab holds the database open, so the upgrade waits. */
function showBlockedSheet() {
  blockedMessageShown = true;
  showSheet({
    title: 'Close other My Books tabs',
    body: [el('p', { text: 'My Books is updating how it keeps your library, and another My Books tab or window is still open. Close it, then tap Try Again.' })],
    buttons: [{ label: 'Try Again', keepOpen: true, onClick: () => location.reload() }],
  });
}

/** Takes the "Close other My Books tabs" message away once the library opens. */
function hideBlockedSheet() {
  if (!blockedMessageShown) return;
  blockedMessageShown = false;
  hideSheet();
}

/**
 * Waits for a step that opens the library, showing "Close other My Books
 * tabs" if it takes longer than OPEN_WAIT_MS, and taking it away when the
 * step finishes.
 */
async function sayBlockedIfSlow(step) {
  const timer = setTimeout(showBlockedSheet, OPEN_WAIT_MS);
  try {
    return await step;
  } finally {
    clearTimeout(timer);
    hideBlockedSheet();
  }
}

/** A newer My Books in another tab needed the database, so this tab let go of it. */
function showUpdatedSheet() {
  showSheet({
    title: 'My Books was updated',
    body: [el('p', { text: 'This tab is running an older version. Reload to keep working with your library.' })],
    buttons: [{ label: 'Reload', keepOpen: true, onClick: () => location.reload() }],
  });
}

/** Asks the browser to keep the library's storage rather than clear it under pressure. */
async function requestPersistentStorage() {
  try {
    if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) {
      await navigator.storage.persist();
    }
  } catch (e) { /* not offered: the library is stored as before */ }
}

/**
 * The reader's ‹ My Books comes back as ./#book=<id>: opens that book's
 * page, and takes the address back to plain ./ so a reload shows the Library.
 */
async function openBookFromAddress() {
  const match = /^#book=(\d+)$/.exec(location.hash);
  if (!match) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (await db.getBook(Number(match[1]))) await openDetail(Number(match[1]));
}

let appInitialized = false;

async function init() {
  if (appInitialized) return; // guard against duplicate DOMContentLoaded firings
  appInitialized = true;

  watchForUnexpectedFailures();
  $('versionLink').textContent = APP_VERSION;
  $('settingsVersion').textContent = APP_VERSION;
  renderAnnouncement();
  wireEvents();
  try { OLD_LIST_KEYS.forEach((key) => localStorage.removeItem(key)); } catch (e) { /* nothing to clear */ }
  db.setEventHandlers({ blocked: showBlockedSheet, unblocked: hideBlockedSheet, versionchange: showUpdatedSheet, changed: onLibraryChanged });

  try {
    const stored = await sayBlockedIfSlow(db.peekStoredLibrary());
    if (stored.version === 1 && stored.books.length > 0) await askForBackupFirst(stored.books);
    if (stored.version === 2 && stored.books.length > 0) await askForBackupFirst(backupWithPositions(stored.books, stored.copies));
    await sayBlockedIfSlow(db.openDB());
  } catch (err) {
    showStartFailure(err, true);
    return;
  }
  try {
    await db.convertBlobCopies(); // EPUBs kept the old way become bytes (see db.js)
    requestPersistentStorage();
    await goToLibrary();
    await openBookFromAddress();
    startServiceWorker();
    await startSync();
  } catch (err) {
    showStartFailure(err, false);
  }
}

/**
 * Start-up failed: a page saying why and what to do, never a blank screen.
 * `storage`: the library itself couldn't be opened, which means the browser
 * won't let My Books keep data here (some private windows, website data
 * blocked, a full device); otherwise something else failed after it opened.
 */
function showStartFailure(err, storage) {
  console.error('My Books couldn’t start:', err);
  const full = logic.isStorageFull(err);
  const title = storage ? 'My Books can’t store your library in this browser' : 'My Books couldn’t start';
  const text = storage
    ? [
      full
        ? 'This device is out of space, so your browser didn’t let My Books open your library.'
        : 'Your browser didn’t let My Books keep data on this device. This happens in some private windows, when website data is blocked, or when the device is out of space.',
      full
        ? 'Free some space (remove photos, files or apps you don’t need), then tap Try Again.'
        : 'Open My Books in an ordinary window, allow website data for this site, or free some space. Then tap Try Again. The Guide shows where to allow website data in each browser.',
    ]
    : [
      'Something went wrong while opening your library. Your library is still stored on this device.',
      'Tap Try Again. If it happens again, close My Books completely and open it again; still happening? Tap Report a Problem and say what you were doing.',
    ];
  const box = el('div', { class: 'start-failure' }, [el('h2', { class: 'start-failure-title', text: title })]
    .concat(text.map((t) => el('p', { text: t })))
    .concat([
      el('button', { class: 'big-button', id: 'startRetryBtn', text: 'Try Again', onclick: () => location.reload() }),
      storage ? el('a', { class: 'big-button secondary', href: '../guide/#storage', target: '_blank', rel: 'noopener', text: 'Help in the Guide' }) : null,
      el('button', { class: 'big-button secondary', text: 'Report a Problem', onclick: () => openSupport('My Books could not open the library on this device.') }),
      el('p', { class: 'group-note', text: `Details: ${logic.problemDetails(err)}` }),
    ].filter(Boolean)));
  $('announcement').hidden = true;
  fill($('listContent'), [box]);
  showView('listView');
}

document.addEventListener('DOMContentLoaded', init);

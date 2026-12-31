/**
 * epubs.js
 * Pure rules for EPUB books: whether a book's EPUB is on this device, the
 * buttons a book gets, its progress line, recognising and fingerprinting a
 * picked file, a new book's details read from its file, sorting picked
 * files for Match EPUBs, the copies kept on this device, the reader's
 * settings and the CSS they make, and removing
 * scripts from a book's pages before they are shown. No DOM of the page and
 * no IndexedDB: app.js, reader.js and db.js call these, and logic.test.js
 * tests them directly.
 *
 * A book links its EPUB by three fields: epubName, epubSize, epubHash (the
 * file's SHA-256, hex). The file itself, kept in `epubFiles`, is separate from the
 * reading position and metadata in the `epubs` store:
 *   { bookId, hasFile, name, size, hash, cfi, fraction, chapter, positionAt }
 * Positions also travel with sync (sync.js); a position from another device
 * for a file this device lacks is kept in a record without its file.
 */

/**
 * True when a copy holds its file: a record with its bytes, or an entry of
 * db.getEpubIndex (hasFile). An old copy still holding a Blob doesn't count
 * until db.convertBlobCopies has read it.
 */
function hasFile(copy) {
  return Boolean(copy && (copy.bytes || copy.hasFile === true));
}

/** Where a book's EPUB is: 'here' (this device holds the linked file), 'away' (linked, not here) or 'none'. */
function epubState(book, copy) {
  if (!book || !book.epubHash) return 'none';
  return hasFile(copy) && copy.hash === book.epubHash ? 'here' : 'away';
}

/**
 * The buttons for a book, by its Status and where its EPUB is (epubState:
 * 'here', 'away' or 'none'): { label, nextStatus (or null: Status stays),
 * opens (opens the reader), finds (asks for the linked file first, as
 * Find… does, because this device doesn't hold it) }. `place` is 'row'
 * (one button) or 'page' (Reading with an EPUB gets Read Now and Mark Read
 * side by side). A book with no EPUB is read elsewhere: Reading gets Mark
 * Read only. Unread, Read and Wanted get Next Up.
 */
function bookActions(status, where, place) {
  const markRead = { label: 'Mark Read', nextStatus: 'Read', opens: false, finds: false };
  const hasEpub = where === 'here' || where === 'away';
  const finds = where === 'away';
  if (status === 'Reading') {
    if (!hasEpub) return [markRead];
    const readNow = { label: 'Read Now', nextStatus: null, opens: true, finds };
    return place === 'page' ? [readNow, markRead] : [readNow];
  }
  if (status === 'Next Up') return [{ label: 'Read Now', nextStatus: 'Reading', opens: hasEpub, finds }];
  if (['Unread', 'Read', 'Wanted'].includes(status)) return [{ label: 'Next Up', nextStatus: 'Next Up', opens: false }];
  return [];
}

const BOOK_END = 0.99; // progress from which a place counts as the end of the book

/**
 * Whether a reading position ({ cfi, fraction, positionAt }) wins over the
 * one kept: the further place in the book wins, so a page turned on a device
 * that hadn't synced yet can't take you back. When either place is at the
 * end of the book, or either has no progress, the later time wins instead,
 * so starting a book over carries to every device. At the same progress the
 * later time, then the larger CFI, so every device picks the same. A
 * position without a place never wins.
 */
function positionWins(incoming, current) {
  if (!incoming || !incoming.cfi) return false;
  if (!current || !current.cfi) return true;
  const fa = incoming.fraction;
  const fb = current.fraction;
  const comparable = [fa, fb].every((f) => typeof f === 'number' && Number.isFinite(f) && f < BOOK_END);
  if (comparable && fa !== fb) return fa > fb;
  const a = Date.parse(incoming.positionAt) || 0;
  const b = Date.parse(current.positionAt) || 0;
  return a > b || (a === b && incoming.cfi > current.cfi);
}

/** Progress as a whole percentage, or null when there is none. */
function percent(fraction) {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return null;
  return Math.round(Math.min(1, Math.max(0, fraction)) * 100);
}

/** "42% · Chapter 12" for a copy that has been read in the app, else ''. */
function progressLabel(copy) {
  const pct = copy ? percent(copy.fraction) : null;
  if (pct === null) return '';
  return copy.chapter ? `${pct}% · ${copy.chapter}` : `${pct}%`;
}

/** The reader's foot line: "Chapter 1 · 3%". */
function footLabel(chapter, fraction) {
  const pct = percent(fraction);
  const parts = [];
  if (chapter) parts.push(chapter);
  if (pct !== null) parts.push(`${pct}%`);
  return parts.join(' · ');
}

/**
 * The reader's foot line when your place couldn't be saved: why, and what
 * to do. `error` is what saving the position failed with.
 */
function saveProblemLabel(error) {
  const isFull = typeof window !== 'undefined' && window.logic ? window.logic.isStorageFull : require('./logic.js').isStorageFull;
  return isFull(error)
    ? 'Your place isn’t being saved: this device is out of space.'
    : 'Your place isn’t being saved on this device. Go back to My Books and open the book again.';
}

/** What the reader says when a book's EPUB won't open, with what to do and the details. */
function openFailureText(details) {
  return `The file may be damaged, or made in a way My Books can’t read. On its Book page, tap Find… and pick the file again. If it still won’t open, use Report a problem in Settings with these details: ${details}`;
}

/** A file size for people: "740 KB", "8.1 MB". */
function formatSize(bytes) {
  if (!bytes) return '0 KB';
  if (bytes < 1000 * 1000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  return `${(bytes / (1000 * 1000)).toFixed(1)} MB`;
}

/**
 * True when the bytes start like an EPUB: a zip whose first entry is the
 * `mimetype` file saying application/epub+zip.
 */
function looksLikeEpub(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 58 || b[0] !== 0x50 || b[1] !== 0x4b || b[2] !== 0x03 || b[3] !== 0x04) return false;
  const head = String.fromCharCode.apply(null, Array.from(b.subarray(0, Math.min(b.length, 200))));
  return head.includes('mimetype') && head.includes('application/epub+zip');
}

// Inspect the archive directory before Foliate expands any item. The
// declared sizes are a resource safeguard, not proof of actual memory use.
async function checkArchive(file) {
  const { ZipReader, BlobReader } = await import('./foliate/vendor/zip.js');
  const zip = new ZipReader(new BlobReader(file));
  try {
    await checkEntriesSize(zip.getEntriesGenerator());
  } finally {
    await zip.close();
  }
}

async function checkEntriesSize(entries) {
  let total = 0;
  let count = 0;
  for await (const entry of entries) {
    const size = entry.uncompressedSize;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid EPUB entry size.');
    total += size;
    if (++count > 20000 || size > 128 * 1024 * 1024 || total > 1024 ** 3) {
      throw new Error('This EPUB is too large to open safely. Try a smaller edition.');
    }
  }
}

/** The SHA-256 of the bytes, as hex: the file's fingerprint. */
async function fingerprint(bytes, subtle) {
  const s = subtle || (typeof crypto !== 'undefined' && crypto.subtle);
  const digest = await s.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, '0')).join('');
}

/** True when a picked file is the one linked to the book. */
function isLinkedFile(book, hash) {
  return Boolean(book && book.epubHash && book.epubHash === hash);
}

// ---------- Details read from an EPUB (Add from EPUB, Match EPUBs) ----------

/** A foliate-js language map (a string, or { lang: text }) as one string. */
function languageText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    const first = Object.values(value).find((v) => typeof v === 'string' && v.trim());
    return first ? first.trim() : '';
  }
  return '';
}

const BLOCK_TAGS = ['p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote'];

/**
 * A description as plain text: HTML (as many EPUBs write it) turned into
 * paragraphs, spaces tidied. `DOMParserCtor` comes from the window; plain
 * text without tags comes back trimmed.
 */
function descriptionText(html, DOMParserCtor) {
  if (typeof html !== 'string' || !html.trim()) return '';
  let text = html;
  if (/<[a-z!/]/i.test(html) && DOMParserCtor) {
    const doc = new DOMParserCtor().parseFromString(html, 'text/html');
    doc.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    doc.querySelectorAll(BLOCK_TAGS.join(',')).forEach((node) => node.append('\n\n'));
    text = doc.body ? doc.body.textContent : '';
  }
  return text
    .split('\n').map((line) => line.replace(/[ \t ]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * A new book's title, author and synopsis from an EPUB's details (foliate-js
 * `book.metadata`). Several authors are joined with ", ". A file with no
 * title takes its file name without ".epub".
 */
function bookDetailsFromEpub(metadata, fileName, DOMParserCtor) {
  const m = metadata || {};
  const authors = [].concat(m.author || []).map((a) => languageText(a && typeof a === 'object' && 'name' in a ? a.name : a)).filter(Boolean);
  const title = languageText(m.title) || String(fileName || '').replace(/\.epub$/i, '').trim();
  return { title, author: authors.join(', '), synopsis: descriptionText(m.description, DOMParserCtor) };
}

/**
 * The book an EPUB belongs to: the one that links this exact file, else
 * one with the same title and author (makeDedupeKey). null when none.
 */
function findBookForEpub(books, hash, title, author, makeDedupeKey) {
  const byHash = books.find((b) => b.epubHash && b.epubHash === hash);
  if (byHash) return byHash;
  const key = makeDedupeKey(title, author);
  return books.find((b) => makeDedupeKey(b.title, b.author) === key) || null;
}

// ---------- Match EPUBs and On this device ----------

const byTitle = (a, b) => String(a.title || '').localeCompare(String(b.title || ''));

/**
 * Sorts picked files (each { name, size, hash, title, author, … }; title and
 * author read from the file) against the library:
 *   matched - a book links this exact file
 *   changed - a book links a file of the same name with another fingerprint,
 *             or the book with the file's title and author already uses a
 *             different file, or another picked file is set to link to it
 *   noBook  - no book links it: { file, book } where book is the one with
 *             the file's title and author that Link All attaches it to, or
 *             null when Link All adds the file as a new book
 *   missing - a book links a file that isn't on this device (index: bookId
 *             -> copy, as db.getEpubIndex gives) and wasn't picked
 * A file picked twice counts once. Files are matched by title and author in
 * file-name order, so of two files for one book the first links and the
 * other is Changed. Each list is sorted by title (noBook by file name):
 * matched/changed entries are { book, file }, missing { book }.
 * `makeDedupeKey` (records.makeDedupeKey) compares title and author as Add
 * from EPUB does; without it no file is matched by title and author.
 */
function matchEpubs(books, index, files, makeDedupeKey) {
  const linked = books.filter((b) => b.epubHash);
  const seen = new Set();
  const unique = files.filter((f) => !seen.has(f.hash) && seen.add(f.hash));
  const result = { matched: [], changed: [], noBook: [], missing: [] };
  const claimed = new Set();
  const rest = [];
  unique.forEach((file) => {
    const book = linked.find((b) => b.epubHash === file.hash);
    if (book) { result.matched.push({ book, file }); claimed.add(book.id); } else rest.push(file);
  });
  const unlinked = [];
  rest.forEach((file) => {
    const book = linked.find((b) => !claimed.has(b.id) && b.epubName === file.name);
    if (book) { result.changed.push({ book, file }); claimed.add(book.id); } else unlinked.push(file);
  });
  const byKey = new Map();
  if (makeDedupeKey) books.forEach((b) => { if (!byKey.has(makeDedupeKey(b.title, b.author))) byKey.set(makeDedupeKey(b.title, b.author), b); });
  unlinked.sort((a, b) => a.name.localeCompare(b.name)).forEach((file) => {
    const book = makeDedupeKey && file.title !== undefined ? byKey.get(makeDedupeKey(file.title, file.author)) : undefined;
    if (!book) { result.noBook.push({ file, book: null }); return; }
    if (book.epubHash || claimed.has(book.id)) { result.changed.push({ book, file }); claimed.add(book.id); return; }
    claimed.add(book.id);
    result.noBook.push({ file, book });
  });
  linked.forEach((book) => {
    if (!claimed.has(book.id) && epubState(book, (index && index.get(book.id)) || null) !== 'here') result.missing.push({ book });
  });
  result.matched.sort((a, b) => byTitle(a.book, b.book));
  result.changed.sort((a, b) => byTitle(a.book, b.book));
  result.missing.sort((a, b) => byTitle(a.book, b.book));
  result.noBook.sort((a, b) => a.file.name.localeCompare(b.file.name));
  return result;
}

/**
 * The EPUB copies kept on this device (index as db.getEpubIndex gives,
 * books the live books): { count, bytes, copies: [{ bookId, title, size,
 * percent }] } sorted by title. A copy whose book is gone shows its file name.
 */
function copiesOnDevice(books, index) {
  const titles = new Map(books.map((b) => [b.id, b.title || 'Untitled']));
  const copies = [];
  (index || new Map()).forEach((copy, bookId) => {
    if (!hasFile(copy)) return;
    copies.push({ bookId, title: titles.get(bookId) || copy.name || 'Untitled', size: copy.size || 0, percent: percent(copy.fraction) });
  });
  copies.sort(byTitle);
  return { count: copies.length, bytes: copies.reduce((n, c) => n + c.size, 0), copies };
}

// ---------- Reader settings ----------

const READER_CHOICES = {
  theme: ['light', 'dark'],
  font: ['book', 'serif', 'sans'],
  margins: ['narrow', 'medium', 'wide'],
  spacing: ['tight', 'normal', 'loose'],
  paragraphs: ['book', 'indented', 'spaced'],
  justify: ['on', 'off'],
  columns: ['auto', 'one'],
};
const FONT_SIZES = [14, 16, 18, 20, 22, 24, 28, 32];
const READER_DEFAULTS = {
  theme: 'light', fontSize: 18, font: 'book', margins: 'medium', spacing: 'normal',
  paragraphs: 'book', justify: 'on', columns: 'auto',
};

/** Settings as stored, with anything missing or unknown replaced by its default. */
function normalizeReaderSettings(raw) {
  const s = Object.assign({}, READER_DEFAULTS);
  if (!raw || typeof raw !== 'object') return s;
  Object.keys(READER_CHOICES).forEach((key) => {
    if (READER_CHOICES[key].includes(raw[key])) s[key] = raw[key];
  });
  if (FONT_SIZES.includes(raw.fontSize)) s.fontSize = raw.fontSize;
  return s;
}

/** One step smaller or larger in FONT_SIZES (stays at the ends). */
function stepFontSize(size, dir) {
  const i = FONT_SIZES.indexOf(size);
  const at = i < 0 ? FONT_SIZES.indexOf(READER_DEFAULTS.fontSize) : i;
  return FONT_SIZES[Math.min(FONT_SIZES.length - 1, Math.max(0, at + dir))];
}

// Page colours, kept here because they are set inside the book's pages,
// where the app's stylesheet doesn't reach.
const THEME_COLOURS = {
  light: { bg: '#FBFAF7', text: '#1C1C1E', link: '#0A60C2' },
  dark: { bg: '#000000', text: '#E5E5EA', link: '#64A8FF' },
};
const FONT_STACKS = {
  serif: "Georgia, 'Iowan Old Style', 'Times New Roman', serif",
  sans: "-apple-system, BlinkMacSystemFont, 'Helvetica Neue', system-ui, sans-serif",
};
const LINE_HEIGHTS = { tight: 1.3, normal: 1.5, loose: 1.75 };

/** The colour for the browser's own bar around the reader (theme-color): the page's background. */
function readerBarColour(settings) {
  return THEME_COLOURS[normalizeReaderSettings(settings).theme].bg;
}

/** The paginator's layout attributes for the settings. */
function readerLayout(settings) {
  const s = normalizeReaderSettings(settings);
  return {
    margin: { narrow: '16px', medium: '24px', wide: '32px' }[s.margins],
    gap: { narrow: '4%', medium: '7%', wide: '10%' }[s.margins],
    'max-column-count': s.columns === 'one' ? '1' : '2',
  };
}

/**
 * The CSS put into every book page for the settings, as foliate-js's
 * paginator takes it: [before the book's own styles, after them].
 */
function readerCss(settings) {
  const s = normalizeReaderSettings(settings);
  const c = THEME_COLOURS[s.theme];
  const before = `html { color-scheme: ${s.theme}; }`;
  const rules = [
    `html, body { background: ${c.bg} !important; color: ${c.text} !important; }`,
    `html { font-size: ${s.fontSize}px !important; }`,
    `body { line-height: ${LINE_HEIGHTS[s.spacing]} !important; }`,
    `a:link, a:visited { color: ${c.link} !important; }`,
    // Nothing wider than the page, whatever width the book gives it (Gutenberg
    // writes style="width: 550px" around captions); pictures keep their shape.
    'body * { max-width: 100% !important; box-sizing: border-box !important; }',
    'img, svg, video { height: auto; }',
  ];
  if (s.font !== 'book') rules.push(`body, p, div, span, li, blockquote { font-family: ${FONT_STACKS[s.font]} !important; }`);
  if (s.theme === 'dark') rules.push('body * { color: inherit !important; background-color: transparent !important; }');
  if (s.paragraphs === 'indented') rules.push('p { text-indent: 1.5em !important; margin-top: 0 !important; margin-bottom: 0 !important; }');
  if (s.paragraphs === 'spaced') rules.push('p { text-indent: 0 !important; margin-top: 0 !important; margin-bottom: 0.9em !important; }');
  rules.push(s.justify === 'on'
    ? 'p, li, blockquote { text-align: justify; hyphens: auto; -webkit-hyphens: auto; }'
    : 'p, li, blockquote { text-align: start !important; hyphens: manual; -webkit-hyphens: manual; }');
  return [before, rules.join('\n')];
}

// ---------- Removing scripts from a book's pages ----------

const PAGE_TYPES = ['application/xhtml+xml', 'text/html', 'image/svg+xml'];

/**
 * Removes from a parsed page what could run code: script elements, on…
 * handlers, javascript: links and addresses, and refresh redirects.
 * Returns how many things were removed. The reader's policy blocks scripts
 * in book pages as well; this is a second guard.
 */
function stripActiveContent(doc) {
  let removed = 0;
  doc.querySelectorAll('script, meta[http-equiv]').forEach((node) => {
    if (node.localName === 'meta' && !/refresh/i.test(node.getAttribute('http-equiv') || '')) return;
    node.remove();
    removed++;
  });
  doc.querySelectorAll('*').forEach((node) => {
    Array.from(node.attributes).forEach((attr) => {
      const name = attr.name.toLowerCase();
      const value = String(attr.value || '').replace(/[\s\u0000-\u001f]/g, '').toLowerCase();
      if (name.startsWith('on') || (/(^|:)(href|src|action|formaction|data)$/.test(name) && value.startsWith('javascript:'))) {
        node.removeAttribute(attr.name);
        removed++;
      }
    });
  });
  return removed;
}

/**
 * A book page's text with active content removed, for one of PAGE_TYPES;
 * other types, and pages that don't parse, come back unchanged (a page that
 * doesn't parse is shown as an error, which runs nothing).
 * `DOMParserCtor` and `serializer` come from the window.
 */
function cleanPage(text, type, DOMParserCtor, serializer) {
  if (!PAGE_TYPES.includes(type) || typeof text !== 'string') return text;
  const doc = new DOMParserCtor().parseFromString(text, type);
  if (type !== 'text/html' && doc.getElementsByTagName('parsererror').length) return text;
  if (!stripActiveContent(doc)) return text;
  if (type === 'text/html') return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
  return serializer.serializeToString(doc);
}

const epubsExports = {
  hasFile, epubState, positionWins, bookActions, percent, progressLabel, footLabel, saveProblemLabel, openFailureText, formatSize, looksLikeEpub, checkArchive, checkEntriesSize, fingerprint, isLinkedFile,
  languageText, descriptionText, bookDetailsFromEpub, findBookForEpub, matchEpubs, copiesOnDevice,
  READER_CHOICES, FONT_SIZES, READER_DEFAULTS, normalizeReaderSettings, stepFontSize, readerBarColour, readerLayout, readerCss,
  PAGE_TYPES, stripActiveContent, cleanPage,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = epubsExports;
} else if (typeof window !== 'undefined') {
  window.epubs = epubsExports;
}

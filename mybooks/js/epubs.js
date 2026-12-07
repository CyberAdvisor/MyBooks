/**
 * epubs.js
 * Pure rules for EPUB books: whether a book's EPUB is on this device, the
 * buttons a book gets, its progress line, recognising and fingerprinting a
 * picked file, the reader's settings and the CSS they make, and removing
 * scripts from a book's pages before they are shown. No DOM of the page and
 * no IndexedDB: app.js, reader.js and db.js call these, and logic.test.js
 * tests them directly.
 *
 * A book links its EPUB by three fields: epubName, epubSize, epubHash (the
 * file's SHA-256, hex). The file itself, the reading position and the
 * progress are kept on this device only, in db.js's `epubs` store:
 *   { bookId, blob, name, size, hash, cfi, fraction, chapter, positionAt }
 */

/** Where a book's EPUB is: 'here' (this device holds the linked file), 'away' (linked, not here) or 'none'. */
function epubState(book, copy) {
  if (!book || !book.epubHash) return 'none';
  return copy && copy.blob && copy.hash === book.epubHash ? 'here' : 'away';
}

/**
 * The buttons for a book, by its Status and whether its EPUB is here:
 * { label, nextStatus (or null: Status stays), opens (opens the reader) }.
 * `place` is 'row' (one button) or 'page' (Reading with its EPUB here gets
 * Read Now and Mark Read side by side).
 */
function bookActions(status, epubHere, place) {
  const markRead = { label: 'Mark Read', nextStatus: 'Read', opens: false };
  if (status === 'Reading') {
    if (!epubHere) return [markRead];
    const readNow = { label: 'Read Now', nextStatus: null, opens: true };
    return place === 'page' ? [readNow, markRead] : [readNow];
  }
  if (status === 'Next Up') return [{ label: 'Read Now', nextStatus: 'Reading', opens: epubHere }];
  if (status === 'Unread') return [{ label: 'Next Up', nextStatus: 'Next Up', opens: false }];
  return [];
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

/** The paginator's layout attributes for the settings. */
function readerLayout(settings) {
  const s = normalizeReaderSettings(settings);
  return {
    margin: { narrow: '32px', medium: '48px', wide: '64px' }[s.margins],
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
    'img, svg, video { max-width: 100%; height: auto; }',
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
  epubState, bookActions, percent, progressLabel, footLabel, formatSize, looksLikeEpub, fingerprint, isLinkedFile,
  READER_CHOICES, FONT_SIZES, READER_DEFAULTS, normalizeReaderSettings, stepFontSize, readerLayout, readerCss,
  PAGE_TYPES, stripActiveContent, cleanPage,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = epubsExports;
} else if (typeof window !== 'undefined') {
  window.epubs = epubsExports;
}

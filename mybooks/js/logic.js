/**
 * logic.js
 * Pure, DOM-free helper functions used by the UI layer (app.js).
 * Kept separate so they can be unit-tested directly under Node.
 */

const STATUS_ORDER = ['Reading', 'Next Up', 'Unread', 'Read', 'Wanted'];

/**
 * Status names from before the redesign, and what each becomes. Used by the
 * database upgrade, CSV import and version-1 backups.
 */
const LEGACY_STATUS_MAP = {
  'to read': 'Next Up',
  'waiting': 'Unread',
  'shelved': 'Unread',
};

/**
 * The status a stored or imported value stands for: a current name (any
 * letter case) or an old one mapped, blank becomes Unread. Returns null for
 * anything else, so callers can refuse it or fall back as they need.
 */
function normalizeStatus(value) {
  const key = String(value == null ? '' : value).trim().toLowerCase();
  if (!key) return 'Unread';
  const current = STATUS_ORDER.find((s) => s.toLowerCase() === key);
  if (current) return current;
  return LEGACY_STATUS_MAP[key] || null;
}

const FIND_FIELDS = ['title', 'author', 'series', 'category', 'source', 'synopsis', 'notes'];
const FIND_FILTERS = FIND_FIELDS.concat(['status', 'epub']);
const EPUB_FILTER_VALUES = { here: ['here'], away: ['away'], linked: ['here', 'away'], none: ['none'] };

/**
 * Splits a Find query into field filters and the rest: `field:value` or
 * `field:"two words"` for each name in FIND_FILTERS (case-insensitive).
 * Returns { text, filters: [{ field, value }] }, values lower-cased; a word
 * like `foo:bar` with an unknown field stays in the text.
 */
function parseFindQuery(query) {
  const filters = [];
  const text = String(query || '').replace(/(^|\s)([a-z]+):(?:"([^"]*)"|(\S+))/gi, (whole, lead, name, quoted, plain) => {
    const field = name.toLowerCase();
    if (!FIND_FILTERS.includes(field)) return whole;
    filters.push({ field, value: (quoted !== undefined ? quoted : plain).trim().toLowerCase() });
    return lead;
  });
  return { text: text.replace(/\s+/g, ' ').trim().toLowerCase(), filters };
}

/** Whether a book passes one field filter; `none` asks for an empty field. */
function passesFilter(book, { field, value }, epubWhere) {
  if (field === 'epub') {
    const where = epubWhere ? epubWhere(book) : (book.epubHash ? 'away' : 'none');
    return (EPUB_FILTER_VALUES[value] || []).includes(where);
  }
  const have = String(book[field] == null ? '' : book[field]).trim().toLowerCase();
  if (value === 'none') return have === '';
  return have.includes(value);
}

/**
 * Find: keeps the books that pass every field filter (parseFindQuery) and
 * where any of FIND_FIELDS contains the rest of the query (case-insensitive).
 * `epubWhere(book)` gives 'here', 'away' or 'none' for epub: filters. A
 * blank query keeps every book.
 */
function filterBooks(books, query, epubWhere) {
  const { text, filters } = parseFindQuery(query);
  if (!text && !filters.length) return books;
  return books.filter((b) => filters.every((f) => passesFilter(b, f, epubWhere))
    && (!text || FIND_FIELDS.some((f) => String(b[f] == null ? '' : b[f]).toLowerCase().includes(text))));
}

/**
 * Groups books by Status into the fixed display order, each group's books
 * sorted by rating descending (unrated books last), then by title
 * alphabetically within the same rating. Read is sorted first by Finished
 * (YYYY-MM-DD), latest first, with books that have no date last. Statuses
 * with zero books are still included (as empty arrays) so the UI can render
 * a "0" count section.
 */
function groupBooksByStatus(books) {
  const groups = {};
  STATUS_ORDER.forEach((status) => { groups[status] = []; });

  books.forEach((book) => {
    const status = STATUS_ORDER.includes(book.status) ? book.status : 'Unread';
    groups[status].push(book);
  });

  STATUS_ORDER.forEach((status) => {
    groups[status].sort((a, b) => {
      if (status === 'Read') {
        const af = a.finished || '';
        const bf = b.finished || '';
        if (af !== bf) return af < bf ? 1 : -1; // '' sorts below every date
      }
      const ar = a.rating || 0;
      const br = b.rating || 0;
      if (ar !== br) return br - ar;
      return (a.title || '').localeCompare(b.title || '');
    });
  });

  return STATUS_ORDER.map((status) => ({ status, books: groups[status] }));
}

/**
 * Builds an alphabetically-grouped Authors index from a list of books:
 * one entry per distinct (trimmed) author string, with a book count,
 * grouped by first letter. Blank author strings are excluded.
 * Sorted first-name-first (the raw author string as entered) - no
 * last-name extraction or multi-author splitting.
 */
function buildAuthorsIndex(books) {
  const counts = new Map();
  books.forEach((book) => {
    const name = (book.author || '').trim();
    if (!name) return;
    counts.set(name, (counts.get(name) || 0) + 1);
  });

  const authors = Array.from(counts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const groups = [];
  let currentLetter = null;
  authors.forEach((author) => {
    const letter = author.name.charAt(0).toUpperCase();
    if (letter !== currentLetter) {
      groups.push({ letter, authors: [] });
      currentLetter = letter;
    }
    groups[groups.length - 1].authors.push(author);
  });
  return groups;
}

/**
 * Every distinct value of a field (category or source) across the books,
 * with its book count, sorted alphabetically; `seeds` are always listed,
 * at 0 when no book uses them. Blank values are left out. The pick lists
 * and Settings › Lists are built from this, so they follow the books.
 */
function buildValueList(books, field, seeds) {
  const counts = new Map((seeds || []).map((name) => [name, 0]));
  books.forEach((book) => {
    const name = String(book[field] || '').trim();
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  });
  return Array.from(counts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The Categories index: each category with its book count, then a virtual
 * "Uncategorized" entry for books with none, when there are any.
 */
function buildCategoriesIndex(books) {
  const index = buildValueList(books, 'category', []);
  const uncategorizedCount = books.filter((b) => !String(b.category || '').trim()).length;
  if (uncategorizedCount) index.push({ name: 'Uncategorized', count: uncategorizedCount });
  return index;
}

/**
 * The spelling to store for a typed value: an existing value that matches
 * it case-insensitively (so a rename to an existing name joins the two),
 * else the trimmed input.
 */
function canonicalValue(existingNames, input) {
  const trimmed = String(input || '').trim();
  const match = existingNames.find((n) => n.toLowerCase() === trimmed.toLowerCase());
  return match || trimmed;
}

/**
 * Builds an alphabetically-grouped Series index from a list of books, the
 * same shape as buildAuthorsIndex: one entry per distinct (trimmed) series
 * name, with a book count, grouped by first letter. Blank series are
 * excluded entirely - series is optional per-book metadata, like source,
 * so there's no "no series" bucket the way Categories has "Uncategorized".
 * Each entry also carries `author` - the most common (trimmed) author
 * among that series' books, so the index can show it as a subtitle the
 * same way the book list shows author under title. Series are almost
 * always single-author in practice; on the rare case of a mismatch (a
 * ghostwritten sequel, an anthology, a typo) this just picks whichever
 * author appears most often for that series, with ties going to whichever
 * was encountered first - not meant to be authoritative, just a helpful
 * label. `author` is '' if none of the series' books have one set.
 */
function buildSeriesIndex(books) {
  const counts = new Map();          // series name -> book count
  const authorCounts = new Map();    // series name -> Map(author -> count)
  books.forEach((book) => {
    const name = (book.series || '').trim();
    if (!name) return;
    counts.set(name, (counts.get(name) || 0) + 1);

    const author = (book.author || '').trim();
    if (!author) return;
    if (!authorCounts.has(name)) authorCounts.set(name, new Map());
    const perAuthor = authorCounts.get(name);
    perAuthor.set(author, (perAuthor.get(author) || 0) + 1);
  });

  const mostCommonAuthor = (name) => {
    const perAuthor = authorCounts.get(name);
    if (!perAuthor) return '';
    let best = '', bestCount = 0;
    for (const [author, count] of perAuthor) {
      if (count > bestCount) { best = author; bestCount = count; }
    }
    return best;
  };

  const series = Array.from(counts.entries())
    .map(([name, count]) => ({ name, count, author: mostCommonAuthor(name) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const groups = [];
  let currentLetter = null;
  series.forEach((s) => {
    const letter = s.name.charAt(0).toUpperCase();
    if (letter !== currentLetter) {
      groups.push({ letter, series: [] });
      currentLetter = letter;
    }
    groups[groups.length - 1].series.push(s);
  });
  return groups;
}

/** Books by a specific author (exact, trimmed match), sorted alphabetically by title. */
function booksByAuthor(books, authorName) {
  return books
    .filter((b) => (b.author || '').trim() === authorName)
    .sort((a, b) => (a.title || '').localeCompare(b.title || ''));
}

/**
 * Books in a specific series (exact, trimmed match), sorted by series
 * number when present (numbered before unnumbered), then by title.
 */
function booksBySeries(books, seriesName) {
  return books
    .filter((b) => (b.series || '').trim() === seriesName)
    .sort((a, b) => {
      const an = a.seriesNumber, bn = b.seriesNumber;
      if (an != null && bn != null) return an - bn;
      if (an != null) return -1;
      if (bn != null) return 1;
      return (a.title || '').localeCompare(b.title || '');
    });
}

/**
 * Books in a specific category, sorted alphabetically by title.
 * "Uncategorized" is a virtual category matching any book with no
 * category set, rather than an exact match against that literal string.
 */
function booksByCategory(books, categoryName) {
  const matchesCategory = categoryName === 'Uncategorized'
    ? (b) => !String(b.category || '').trim()
    : (b) => String(b.category || '').trim() === categoryName;
  return books.filter(matchesCategory).sort((a, b) => (a.title || '').localeCompare(b.title || ''));
}

/**
 * True when the app is running inside another page's frame. The app then
 * refuses to start, since GitHub Pages can't send a frame-ancestors header
 * (clickjacking protection has to be done in code).
 */
function isFramed(win) {
  try {
    return win.top !== win.self;
  } catch (e) {
    return true; // a cross-origin parent makes win.top unreadable: framed
  }
}

/**
 * Whether to show an announcement banner: there is one, and this browser
 * hasn't dismissed that announcement (by its id) already. A new id shows
 * again even if an older one was dismissed.
 */
function shouldShowAnnouncement(announcement, dismissedId) {
  return Boolean(announcement && announcement.id && announcement.id !== dismissedId);
}

/**
 * True when My Books runs as a Home Screen web app rather than in a browser
 * tab. On iPhone and iPad such an app keeps a library of its own, apart from
 * Safari's, so the empty Library says how to bring one across.
 */
function isHomeScreenApp(win) {
  if (win.navigator && win.navigator.standalone === true) return true;
  return Boolean(typeof win.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches);
}

/**
 * True when version `candidate` ('v1.10.9') is later than `current`. The
 * update bar offers only a later version: just after an upload the host can
 * briefly hand out the previous worker again, and taking it would go back.
 */
function isNewerVersion(candidate, current) {
  const parts = (v) => String(v).replace(/^v/, '').split('.').map(Number);
  const a = parts(candidate), b = parts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

/**
 * Covers kept inside a book (uploaded, pasted or from an EPUB) are stored
 * at most COVER_MAX_EDGE pixels on the long edge, JPEG quality
 * COVER_QUALITY: enough for the Book page on a sharp screen, small enough
 * that a library with many such covers stays well under the sync file's
 * limit. One longer than LARGE_COVER_CHARS was saved at the earlier, larger
 * size and is shrunk once (app.js shrinkLargeCovers).
 */
const COVER_MAX_EDGE = 360;
const COVER_QUALITY = 0.7;
const LARGE_COVER_CHARS = 60000;

/** Whether a book's cover is an embedded image larger than covers are now kept. */
function isLargeCover(url) {
  return typeof url === 'string' && url.startsWith('data:image/') && url.length > LARGE_COVER_CHARS;
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  bull: '•', middot: '·', copy: '©', reg: '®', trade: '™', deg: '°', shy: '',
  aacute: 'á', agrave: 'à', acirc: 'â', auml: 'ä', atilde: 'ã', aring: 'å', ccedil: 'ç',
  eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë', iacute: 'í', igrave: 'ì', icirc: 'î', iuml: 'ï',
  ntilde: 'ñ', oacute: 'ó', ograve: 'ò', ocirc: 'ô', ouml: 'ö', otilde: 'õ', oslash: 'ø',
  uacute: 'ú', ugrave: 'ù', ucirc: 'û', uuml: 'ü', szlig: 'ß',
};

/**
 * A description as plain text, for every way one enters the library (a
 * match from Open Library, an EPUB, CSV import, Edit Book): HTML line and
 * paragraph tags become line breaks, list items dashes, other tags go;
 * character entities (&rsquo;, &#160;, &#x2014;…) are decoded; a sentence
 * run into the next ("Bitcoin.Each") gets its space back; spaces and blank
 * lines are tidied. A lone "&" is left as it is.
 */
function cleanSynopsis(text) {
  if (typeof text !== 'string' || !text) return '';
  const decoded = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|li|ul|ol|h[1-6]|blockquote)\s*>/gi, '\n\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&#(\d+);/g, (whole, n) => { const c = Number(n); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : whole; })
    .replace(/&#x([0-9a-f]+);/gi, (whole, h) => { const c = parseInt(h, 16); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : whole; })
    .replace(/&([a-z]+);/gi, (whole, name) => (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name.toLowerCase()) ? NAMED_ENTITIES[name.toLowerCase()] : whole))
    .replace(/\u00a0/g, ' ')
    .replace(/([a-z][.!?]["”’)]?)([A-Z][a-z])/g, '$1 $2');
  return decoded
    .split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Whether a failure means this device is out of room for My Books' data:
 * the browser's QuotaExceededError, or words to that effect (some browsers
 * wrap it, or name the disk).
 */
function isStorageFull(error) {
  if (!error) return false;
  if (error.name === 'QuotaExceededError') return true;
  return /quota|disk (is )?full|not enough (space|storage)|out of (space|storage)/i.test(String(error.message || ''));
}

/** A failure as one short line for a message's Details: "Name: message". */
function problemDetails(error) {
  if (!error) return 'No details.';
  if (typeof error !== 'object') return String(error);
  const name = error.name && error.name !== 'Error' ? `${error.name}: ` : '';
  return (name + (error.message || String(error))).slice(0, 300);
}

const logicExports = {
  STATUS_ORDER, normalizeStatus, parseFindQuery, filterBooks, groupBooksByStatus,
  buildValueList, buildAuthorsIndex, buildCategoriesIndex, buildSeriesIndex, canonicalValue,
  booksByAuthor, booksByCategory, booksBySeries,
  isFramed, shouldShowAnnouncement, isHomeScreenApp, isNewerVersion, cleanSynopsis,
  COVER_MAX_EDGE, COVER_QUALITY, LARGE_COVER_CHARS, isLargeCover, isStorageFull, problemDetails,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = logicExports;
} else if (typeof window !== 'undefined') {
  window.logic = logicExports;
}

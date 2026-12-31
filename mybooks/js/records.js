/**
 * records.js
 * Pure rules for stored book records: ids for merging, change times, the
 * Finished date, deletions kept as tombstones, the version-1 upgrade of a
 * record, and the backup file (building it, checking it field by field,
 * and merging it book by book). No DOM, no IndexedDB: db.js and app.js
 * call these, and logic.test.js tests them directly.
 *
 * A live book: { id, uid, title, author, status, synopsis, source, category,
 *   series, seriesNumber, rating, notes, coverUrl, finished, epubName,
 *   epubSize, epubHash, fieldTimes, modifiedAt } (the epub fields link the
 *   book's EPUB file; see epubs.js). fieldTimes holds when each field last
 *   changed ({ title: time, …, epub: time }: the three EPUB link fields
 *   share one), so a merge takes each field from the side that changed it
 *   last; modifiedAt is the latest of them. A book stored before field
 *   times has none: every field counts as changed at its modifiedAt.
 * A tombstone: { id, uid, deleted: true, deletedAt, modifiedAt }
 * Times are ISO strings (UTC); `finished` is a local date, YYYY-MM-DD, or ''.
 */

const logicRef = (typeof module !== 'undefined' && module.exports) ? require('./logic.js') : window.logic;

const BACKUP_FORMAT = 'mybooks-backup';
const BACKUP_VERSION = 3; // 3 adds each book's fieldTimes

/** The fields a book's content is made of: what Restore compares and copies. */
const CONTENT_FIELDS = [
  'title', 'author', 'status', 'synopsis', 'source', 'category',
  'series', 'seriesNumber', 'rating', 'notes', 'coverUrl', 'finished',
  'epubName', 'epubSize', 'epubHash',
];
/** The groups that carry one change time: each content field, except the EPUB link's three, which change together. */
const FIELD_GROUPS = [
  'title', 'author', 'status', 'synopsis', 'source', 'category',
  'series', 'seriesNumber', 'rating', 'notes', 'coverUrl', 'finished', 'epub',
];
const fieldsOfGroup = (g) => (g === 'epub' ? ['epubName', 'epubSize', 'epubHash'] : [g]);
const TEXT_FIELDS = ['title', 'author', 'synopsis', 'source', 'category', 'series', 'notes', 'coverUrl', 'finished', 'epubName', 'epubHash'];

/** A random id for merging the same book across devices and backups. */
function newUid(cryptoObj) {
  const c = cryptoObj || (typeof crypto !== 'undefined' ? crypto : null);
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Today's date where the user is, as YYYY-MM-DD. */
function localDateString(date) {
  const d = date || new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Normalizes title+author into a comparable key for spotting the same book. */
function makeDedupeKey(title, author) {
  return `${String(title || '').trim().toLowerCase()}|${String(author || '').trim().toLowerCase()}`;
}

function isTombstone(record) {
  return Boolean(record && record.deleted);
}

/** Every field group at one time. */
function allFieldsAt(time) {
  const out = {};
  FIELD_GROUPS.forEach((g) => { out[g] = time; });
  return out;
}

/** A book's change time for each field group (ISO): its fieldTimes, any group missing at its modifiedAt. */
function fieldTimesOf(book) {
  const t = (book && book.fieldTimes) || {};
  const out = {};
  FIELD_GROUPS.forEach((g) => { out[g] = typeof t[g] === 'string' ? t[g] : book.modifiedAt; });
  return out;
}

/** The latest of a book's field times (ISO), or `fallback` when there is none. */
function latestOf(times, fallback) {
  const ms = (t) => Date.parse(t) || 0;
  let best = null;
  Object.values(times).forEach((t) => { if (ms(t) > 0 && (!best || ms(t) > ms(best))) best = t; });
  return best || fallback;
}

/** Whether a field group holds the same value(s) in two books. */
function sameGroup(a, b, g) {
  return fieldsOfGroup(g).every((f) => {
    const x = a[f] === undefined ? defaultFor(f) : a[f];
    const y = b[f] === undefined ? defaultFor(f) : b[f];
    return x === y;
  });
}

/** A new book as stored: given a uid (unless it has one), and every field stamped with the time. */
function stampNewBook(book, nowIso, uid) {
  return Object.assign({}, book, { uid: book.uid || uid, fieldTimes: allFieldsAt(nowIso), modifiedAt: nowIso });
}

/**
 * A book after an edit: the changes merged in, each changed field stamped
 * with the time (modifiedAt is then the latest field time), and the
 * Finished date set to `today` when Status becomes Read, unless the changes
 * set Finished themselves. Finished stays if Status later leaves Read.
 */
function applyChanges(existing, changes, nowIso, today) {
  const merged = Object.assign({}, existing, changes, { id: existing.id, uid: existing.uid });
  const becomesRead = changes.status === 'Read' && existing.status !== 'Read';
  if (becomesRead && !Object.prototype.hasOwnProperty.call(changes, 'finished')) merged.finished = today;
  const times = fieldTimesOf(existing);
  FIELD_GROUPS.forEach((g) => { if (!sameGroup(existing, merged, g)) times[g] = nowIso; });
  merged.fieldTimes = times;
  merged.modifiedAt = latestOf(times, existing.modifiedAt || nowIso);
  return merged;
}

/** What a deleted book leaves behind, so a Restore or sync knows it was deleted. */
function makeTombstone(record, deletedAtIso, modifiedAtIso) {
  return { id: record.id, uid: record.uid, deleted: true, deletedAt: deletedAtIso, modifiedAt: modifiedAtIso || deletedAtIso };
}

/**
 * A version-1 record brought up to version 2: old status names mapped, an
 * old array-shaped source cut to its first value, and a uid, change time
 * and empty Finished date added. Everything else is kept as it is.
 */
function migrateV1Record(record, nowIso, uid) {
  const out = Object.assign({}, record);
  out.status = logicRef.normalizeStatus(record.status) || 'Unread';
  if (Array.isArray(record.source)) out.source = record.source[0] || '';
  out.uid = record.uid || uid;
  out.modifiedAt = record.modifiedAt || nowIso;
  if (typeof out.finished !== 'string') out.finished = '';
  return out;
}

/** The book's content fields, as Restore compares and copies them. */
function contentOf(book) {
  const out = {};
  CONTENT_FIELDS.forEach((f) => { out[f] = book[f] === undefined ? defaultFor(f) : book[f]; });
  return out;
}

function defaultFor(field) {
  if (field === 'seriesNumber' || field === 'rating' || field === 'epubSize') return null;
  if (field === 'status') return 'Unread';
  return '';
}

function sameContent(a, b) {
  return CONTENT_FIELDS.every((f) => {
    const x = a[f] === undefined ? defaultFor(f) : a[f];
    const y = b[f] === undefined ? defaultFor(f) : b[f];
    return x === y;
  });
}

/** Backup file name for a given day. */
function backupFileName(date) {
  return `mybooks-backup-${localDateString(date)}.json`;
}

/**
 * The backup file's content: every live book (without its device-only id)
 * and every deletion, marked with the format and version.
 */
function buildBackup(allRecords, nowIso) {
  const books = [];
  const deleted = [];
  allRecords.forEach((r) => {
    if (isTombstone(r)) {
      deleted.push({ uid: r.uid, deletedAt: r.deletedAt, modifiedAt: r.modifiedAt });
    } else {
      books.push(Object.assign({ uid: r.uid }, contentOf(r), { fieldTimes: fieldTimesOf(r), modifiedAt: r.modifiedAt }));
    }
  });
  return { format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt: nowIso, books, deleted };
}

/** A backup that can't be restored; the message says why, naming the book and field. */
class BackupError extends Error {}

function shown(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  return s.length > 60 ? s.slice(0, 57) + '…' : s;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function isValidDate(s) {
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function isValidTime(s) {
  return typeof s === 'string' && !Number.isNaN(Date.parse(s));
}

/**
 * Checks one book from a backup and returns it normalized (content fields,
 * uid, modifiedAt in ms), or throws a BackupError. Version-1 books may use
 * the old status names, an array source and a numeric-string rating, and
 * carry no uid or time (they count as older than anything on the device).
 */
function checkBackupBook(raw, index, version) {
  const label = () => `Book ${index + 1}${raw && typeof raw.title === 'string' && raw.title ? `, “${shown(raw.title)}”` : ''}`;
  const refuse = (why) => { throw new BackupError(`${label()}: ${why}`); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse("isn't a book record.");

  const book = {};
  TEXT_FIELDS.forEach((f) => {
    let v = raw[f];
    if (v === undefined || v === null) v = '';
    if (f === 'source' && Array.isArray(v) && version === 1) v = v[0] || '';
    if (typeof v !== 'string') refuse(`${fieldName(f)} ${shown(v)} isn't text.`);
    book[f] = v;
  });

  const status = version === 1 ? logicRef.normalizeStatus(raw.status) : raw.status;
  if (!logicRef.STATUS_ORDER.includes(status)) refuse(`Status “${shown(raw.status)}” isn't one of My Books' statuses.`);
  book.status = status;

  let sn = raw.seriesNumber;
  if (sn === undefined || sn === '') sn = null;
  if (sn !== null && typeof sn !== 'number' && typeof sn !== 'string') refuse(`Series # ${shown(sn)} isn't a number.`);
  if (typeof sn === 'number' && !Number.isFinite(sn)) refuse(`Series # ${shown(sn)} isn't a number.`);
  book.seriesNumber = sn;

  let rt = raw.rating;
  if (rt === undefined || rt === '') rt = null;
  if (version === 1 && typeof rt === 'string' && /^\d$/.test(rt)) rt = Number(rt);
  if (rt !== null && !(Number.isInteger(rt) && rt >= 1 && rt <= 5)) refuse(`Rating “${shown(rt)}” isn't 1 to 5 stars.`);
  book.rating = rt;

  if (book.coverUrl && !/^(https:\/\/|data:image\/)/i.test(book.coverUrl)) refuse(`Cover “${shown(book.coverUrl)}” isn't an https address or an image.`);
  if (book.finished && !isValidDate(book.finished)) refuse(`Finished “${shown(book.finished)}” isn't a date (YYYY-MM-DD).`);

  // The EPUB link: all three set (a file's name, size and SHA-256) or none.
  let es = raw.epubSize;
  if (es === undefined || es === '') es = null;
  if (es !== null && !(Number.isInteger(es) && es >= 0)) refuse(`EPUB size ${shown(es)} isn't a number of bytes.`);
  book.epubSize = es;
  if (book.epubHash && !/^[0-9a-f]{64}$/.test(book.epubHash)) refuse(`EPUB fingerprint “${shown(book.epubHash)}” isn't valid.`);
  if (Boolean(book.epubHash) !== Boolean(book.epubName) || Boolean(book.epubHash) !== (es !== null)) refuse('its EPUB link is incomplete.');

  if (version === 1) {
    book.uid = '';
    book.modifiedAt = 0;
  } else {
    if (typeof raw.uid !== 'string' || !raw.uid) refuse('its id is missing.');
    if (!isValidTime(raw.modifiedAt)) refuse(`its change time “${shown(raw.modifiedAt)}” isn't a date and time.`);
    book.uid = raw.uid;
    book.modifiedAt = Date.parse(raw.modifiedAt);
  }
  // Field times (version 3): each a known field group with a time; a group
  // missing, and every group in older files, counts at the book's change time.
  const times = {};
  FIELD_GROUPS.forEach((g) => { times[g] = book.modifiedAt; });
  if (version >= 3) {
    const ft = raw.fieldTimes;
    if (!ft || typeof ft !== 'object' || Array.isArray(ft)) refuse('its change times are missing.');
    Object.keys(ft).forEach((g) => {
      if (!FIELD_GROUPS.includes(g)) refuse(`its change times name “${shown(g)}”, which isn't a field.`);
      if (!isValidTime(ft[g])) refuse(`its change time for ${g} “${shown(ft[g])}” isn't a date and time.`);
      times[g] = Date.parse(ft[g]);
    });
  }
  book.fieldTimes = times;
  return book;
}

function fieldName(f) {
  return { coverUrl: 'Cover', seriesNumber: 'Series #', epubName: 'EPUB name', epubHash: 'EPUB fingerprint' }[f] || f.charAt(0).toUpperCase() + f.slice(1);
}

/**
 * Reads a backup file's text: a version-2 file ({format, version, books,
 * deleted}) or a version-1 file (a bare array of books). Returns
 * { version, books, deleted } with every entry checked, or throws a
 * BackupError before anything could change.
 */
function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new BackupError("This file isn't a My Books backup (it can't be read as one).");
  }
  let version, rawBooks, rawDeleted;
  if (Array.isArray(data)) {
    version = 1; rawBooks = data; rawDeleted = [];
  } else if (data && data.format === BACKUP_FORMAT) {
    version = data.version;
    if (typeof version !== 'number' || version > BACKUP_VERSION) {
      throw new BackupError('This backup was made by a newer version of My Books. Update this one first: tap Restart when “Update available” shows at the top of your library, or close My Books completely and open it again. Then try again.');
    }
    if (version !== 2 && version !== BACKUP_VERSION) throw new BackupError("This file isn't a My Books backup.");
    rawBooks = data.books; rawDeleted = data.deleted || [];
    if (!Array.isArray(rawBooks) || !Array.isArray(rawDeleted)) throw new BackupError("This file isn't a My Books backup (its book list is missing).");
  } else {
    throw new BackupError("This file isn't a My Books backup.");
  }

  const parsed = checkEntries(rawBooks, rawDeleted, version);
  if (version === 3 && data.positions !== undefined) parsed.positions = data.positions;
  return parsed;
}

/**
 * Checks a file's books and deletions (a backup's, or the sync file's) and
 * returns { version, books, deleted } normalized, or throws a BackupError
 * naming the book and field. Nothing is changed by a file that fails.
 */
function checkEntries(rawBooks, rawDeleted, version) {
  const books = rawBooks.map((raw, i) => checkBackupBook(raw, i, version));
  const seen = new Set();
  books.forEach((b, i) => {
    if (!b.uid) return;
    if (seen.has(b.uid)) throw new BackupError(`Book ${i + 1}, “${shown(b.title)}”: its id is used twice in this file.`);
    seen.add(b.uid);
  });
  const deleted = rawDeleted.map((d, i) => {
    const refuse = (why) => { throw new BackupError(`Deleted entry ${i + 1}: ${why}`); };
    if (!d || typeof d !== 'object') refuse("isn't a deletion record.");
    if (typeof d.uid !== 'string' || !d.uid) refuse('its id is missing.');
    if (seen.has(d.uid)) refuse('its book is also in the file.');
    if (!isValidTime(d.deletedAt) || !isValidTime(d.modifiedAt)) refuse("its time isn't a date and time.");
    seen.add(d.uid);
    return { uid: d.uid, deletedAt: d.deletedAt, modifiedAt: Date.parse(d.modifiedAt) };
  });
  return { version, books, deleted };
}

/** A field group's value(s) as one string: decides a tie between two changes made at the same time. */
function groupKey(book, g) {
  return JSON.stringify(fieldsOfGroup(g).map((f) => (book[f] === undefined ? defaultFor(f) : book[f])));
}

/**
 * Merges a checked backup (or the sync file) into the device's records,
 * book by book: matched by uid, else (a live book) by title+author; then
 * field by field, the later change wins (at the same time, the larger
 * value, so every device picks the same), so edits to different fields on
 * two devices both survive; a deletion beats an edit; a time in the future
 * counts as now. A book found by title+author under another uid keeps the
 * smaller of the two uids, and the same content keeps the later change
 * time, so devices that sync end up with identical records.
 * Returns { puts, counts }: the records to store in one transaction, and
 * how many books were added, updated, removed and left unchanged.
 */
function mergeBackup(localRecords, parsed, nowIso, makeUid) {
  const nowMs = Date.parse(nowIso);
  const counts = { added: 0, updated: 0, removed: 0, unchanged: 0 };
  const puts = [];
  const byUid = new Map();
  const byKey = new Map();
  const index = (r) => {
    if (r.uid) byUid.set(r.uid, r);
    if (!isTombstone(r)) byKey.set(makeDedupeKey(r.title, r.author), r);
  };
  const unindex = (r) => {
    if (r.uid && byUid.get(r.uid) === r) byUid.delete(r.uid);
    const key = makeDedupeKey(r.title, r.author);
    if (byKey.get(key) === r) byKey.delete(key);
  };
  const store = (oldRecord, newRecord) => {
    const pending = oldRecord ? puts.indexOf(oldRecord) : -1;
    if (pending >= 0) puts[pending] = newRecord; else puts.push(newRecord);
    if (oldRecord) unindex(oldRecord);
    index(newRecord);
  };
  localRecords.forEach(index);

  parsed.books.forEach((inc) => {
    let match = inc.uid ? byUid.get(inc.uid) : null;
    if (match && isTombstone(match)) { counts.unchanged++; return; }
    if (!match) match = byKey.get(makeDedupeKey(inc.title, inc.author)) || null;
    const joined = Boolean(match && inc.uid && match.uid && match.uid !== inc.uid);
    // A time in the future counts as now; a version-1 book (time 0) counts as now when added, and never wins a field.
    const capped = (ms) => Math.min(ms, nowMs);
    const isoOf = (ms) => (ms > 0 ? new Date(ms).toISOString() : nowIso);
    const incTimes = {};
    FIELD_GROUPS.forEach((g) => { incTimes[g] = capped(inc.fieldTimes ? inc.fieldTimes[g] : inc.modifiedAt); });
    if (!match) {
      const fieldTimes = {};
      FIELD_GROUPS.forEach((g) => { fieldTimes[g] = isoOf(incTimes[g]); });
      store(null, Object.assign(contentOf(inc), { uid: inc.uid || makeUid(), fieldTimes, modifiedAt: latestOf(fieldTimes, nowIso) }));
      counts.added++;
      return;
    }
    const uid = joined ? (inc.uid < match.uid ? inc.uid : match.uid) : (inc.uid || match.uid);
    const localTimes = fieldTimesOf(match);
    const result = Object.assign({}, match, { uid });
    const times = {};
    let taken = false;
    let timesMoved = false;
    FIELD_GROUPS.forEach((g) => {
      const incTime = incTimes[g];
      const localTime = Date.parse(localTimes[g]) || 0;
      const same = sameGroup(match, inc, g);
      // The later change wins; at the same time, the larger value, so every device picks the same.
      const newer = incTime > localTime || (incTime === localTime && !same && groupKey(inc, g) > groupKey(match, g));
      if (!same && newer) {
        fieldsOfGroup(g).forEach((f) => { result[f] = inc[f] === undefined ? defaultFor(f) : inc[f]; });
        times[g] = isoOf(incTime);
        taken = true;
      } else if (same && inc.uid && incTime > localTime) {
        times[g] = isoOf(incTime); // same value: keep the later time, so devices end up identical
        timesMoved = true;
      } else {
        times[g] = localTimes[g];
      }
    });
    result.fieldTimes = times;
    result.modifiedAt = latestOf(times, match.modifiedAt);
    const hadTimes = Boolean(match.fieldTimes);
    if (taken) {
      store(match, result);
      counts.updated++;
      return;
    }
    if (uid !== match.uid || timesMoved || (!hadTimes && result.modifiedAt !== match.modifiedAt)) store(match, result);
    counts.unchanged++;
  });

  parsed.deleted.forEach((d) => {
    const match = byUid.get(d.uid);
    const modIso = new Date(Math.min(d.modifiedAt, nowMs)).toISOString();
    if (match && !isTombstone(match)) {
      store(match, makeTombstone(match, d.deletedAt, modIso));
      counts.removed++;
    } else if (match) {
      // Deleted on both sides: keep the later deletion, so both sides match.
      const later = [modIso, d.deletedAt].join() > [match.modifiedAt, match.deletedAt].join();
      if (later) store(match, Object.assign({}, match, { deletedAt: d.deletedAt, modifiedAt: modIso }));
    } else {
      store(null, { uid: d.uid, deleted: true, deletedAt: d.deletedAt, modifiedAt: modIso });
    }
  });
  return { puts, counts };
}

const recordsExports = {
  BACKUP_FORMAT, BACKUP_VERSION, CONTENT_FIELDS, FIELD_GROUPS, BackupError, fieldTimesOf,
  newUid, localDateString, isValidDate, makeDedupeKey, isTombstone, stampNewBook, applyChanges,
  makeTombstone, migrateV1Record, contentOf, sameContent, backupFileName, buildBackup,
  parseBackup, checkEntries, mergeBackup,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = recordsExports;
} else if (typeof window !== 'undefined') {
  window.records = recordsExports;
}

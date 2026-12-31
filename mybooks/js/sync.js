/**
 * sync.js
 * Pure rules for Gist sync: the sync file (what it holds, its envelope,
 * encrypting and decrypting it), comparing the library with the file, and
 * the bottom bar's sync line. No DOM, no IndexedDB, no network: app.js and
 * gist.js call these, and logic.test.js tests them under Node.
 *
 * The gist holds one file, FILE_NAME. Its text is the envelope:
 *   { format: 'mybooks-sync', v: 1,
 *     kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt },
 *     iv, data }
 * salt, iv and data are base64. data is AES-256-GCM over the gzipped JSON of
 * the library: { version: 3, savedAt, books, deleted, positions }: the same
 * books (with their field times) and deletions a backup holds (records.js
 * checks them field by field),
 * and each book's reading position in the app's reader:
 *   { uid (the book's), hash (its EPUB's fingerprint), cfi, fraction, chapter, at }
 * A version 1 file (no positions) is read as having none, and a version 1
 * or 2 file's books as having every field changed at their change time. The key
 * comes from the passphrase (PBKDF2-SHA-256) with the gist's salt; it is kept
 * on the device and can't be read back out (non-extractable).
 */

const syncRecords = (typeof module !== 'undefined' && module.exports) ? require('./records.js') : window.records;
const syncEpubs = (typeof module !== 'undefined' && module.exports) ? require('./epubs.js') : window.epubs;
const syncLogic = (typeof module !== 'undefined' && module.exports) ? require('./logic.js') : window.logic;

const FILE_NAME = 'mybooks-sync.json';
const GIST_DESCRIPTION = 'My Books sync (encrypted)';
const ENVELOPE_FORMAT = 'mybooks-sync';
const ENVELOPE_VERSION = 1;
const MAX_PLAIN_BYTES = 128 * 1024 * 1024;
const CONTENT_VERSION = 3; // 2 added reading positions, 3 each book's field times
const MAX_CFI = 4000; // characters; a CFI is a short path into the book
const MAX_CHAPTER = 500;
const KDF_ITERATIONS = 600000;
const MIN_PASSPHRASE = 8;

/**
 * Why a sync or its setup stopped. kind: 'network' (GitHub not reached),
 * 'rate' (GitHub asked to wait: `until`, a time in ms), 'server' (GitHub
 * had a fault of its own: tried again by itself), 'auth' (token refused or
 * without the gist scope), 'missing' (the gist is gone), 'http' (another
 * GitHub error), 'locked' (the passphrase doesn't open the file), 'newer'
 * (made by a newer My Books), 'bad' (the file fails the checks), 'size'
 * (the file would be over GitHub's limit), 'space' (this device is out of
 * room), 'device' (anything else that failed on this device: `details`).
 */
class SyncError extends Error {
  constructor(kind, message, extra) {
    super(message);
    this.name = 'SyncError';
    this.kind = kind;
    Object.assign(this, extra || {});
  }
}

const cryptoOf = (c) => c || crypto;

function toBase64(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text) {
  const s = atob(text);
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}

/** Runs bytes through a compression stream and returns the bytes out. */
async function throughStream(bytes, stream, ceiling = Infinity) {
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > ceiling) {
      await reader.cancel();
      throw bad('The expanded library is too large to open safely.');
    }
    chunks.push(value);
    length += value.length;
  }
  const out = new Uint8Array(length);
  let at = 0;
  chunks.forEach((c) => { out.set(c, at); at += c.length; });
  return out;
}

/** A new random salt for a new gist. */
function newSalt(c) {
  return cryptoOf(c).getRandomValues(new Uint8Array(16));
}

/** The key a passphrase makes with a gist's salt (PBKDF2-SHA-256, KDF_ITERATIONS rounds). */
async function deriveKey(passphrase, salt, c) {
  const subtle = cryptoOf(c).subtle;
  const base = await subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: KDF_ITERATIONS },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

/**
 * The reading positions to sync, from this device's copies (db.getEpubIndex
 * entries with their bookId) and records: one per live book whose copy has
 * a place in the book, a time, and the book's linked file.
 */
function positionsOf(copies, allRecords) {
  const byId = new Map(allRecords.filter((r) => !syncRecords.isTombstone(r) && r.uid).map((r) => [r.id, r]));
  const out = [];
  copies.forEach((c) => {
    const book = byId.get(c.bookId);
    if (!book || !c.cfi || !c.positionAt || !book.epubHash || c.hash !== book.epubHash) return;
    const fraction = typeof c.fraction === 'number' && Number.isFinite(c.fraction) ? Math.min(1, Math.max(0, c.fraction)) : null;
    out.push({ uid: book.uid, hash: c.hash, cfi: c.cfi, fraction, chapter: (c.chapter || '').slice(0, MAX_CHAPTER), at: c.positionAt });
  });
  return out;
}

/**
 * The positions from the file that move this device's: for each, the
 * further one wins (epubs.positionWins; at the end of the book, the later
 * one), only for the book's linked file and a copy of that same file; a time
 * in the future counts as now. A book with
 * no copy here gets a record without the file (name and size from its
 * link), so its Book page shows the progress with Find…. Returns
 * [{ bookId, name, size, hash, cfi, fraction, chapter, positionAt }] for
 * db.putPositions.
 */
function mergePositions(copies, allRecords, positions, nowIso) {
  const nowMs = Date.parse(nowIso);
  const byUid = new Map(allRecords.filter((r) => !syncRecords.isTombstone(r) && r.uid).map((r) => [r.uid, r]));
  const copyOf = new Map(copies.map((c) => [c.bookId, c]));
  const out = [];
  positions.forEach((p) => {
    const book = byUid.get(p.uid);
    if (!book || book.epubHash !== p.hash) return;
    const copy = copyOf.get(book.id);
    if (copy && copy.hash !== p.hash) return;
    const at = Math.min(Date.parse(p.at), nowMs);
    const incoming = { cfi: p.cfi, fraction: p.fraction, chapter: p.chapter, positionAt: new Date(at).toISOString() };
    if (!syncEpubs.positionWins(incoming, copy)) return;
    out.push(Object.assign({ bookId: book.id, name: book.epubName, size: book.epubSize, hash: p.hash }, incoming));
  });
  return out;
}

/** What the sync file holds: every live book, every deletion (as a backup has them) and the reading positions. */
function buildContent(allRecords, nowIso, copies) {
  const backup = syncRecords.buildBackup(allRecords, nowIso);
  return {
    version: CONTENT_VERSION, savedAt: nowIso, books: backup.books, deleted: backup.deleted,
    positions: positionsOf(copies || [], allRecords),
  };
}

/**
 * The library as one string, for telling whether the device and the file
 * hold the same books, deletions, change times and positions (order
 * doesn't matter).
 */
function libraryKey(books, deleted, positions) {
  const b = books.map((x) => JSON.stringify([x.uid, syncRecords.contentOf(x), x.modifiedAt, syncRecords.fieldTimesOf(x)])).sort();
  const d = deleted.map((x) => JSON.stringify([x.uid, x.deletedAt, x.modifiedAt])).sort();
  const p = (positions || []).map((x) => JSON.stringify([x.uid, x.hash, x.cfi, x.fraction, x.chapter, x.at])).sort();
  return JSON.stringify([b, d, p]);
}

/** Compact local comparison value. Never sent to GitHub. */
async function digest(value) {
  const bytes = new TextEncoder().encode(value);
  return 'sha256:' + toBase64(await crypto.subtle.digest('SHA-256', bytes));
}

async function seal(content, key, salt, c) {
  const iv = cryptoOf(c).getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(content));
  if (plain.length > MAX_PLAIN_BYTES) throw new SyncError('size', 'Your uncompressed library exceeds 128 MB. Back it up and review large covers.');
  const zipped = await throughStream(plain, new CompressionStream('gzip'));
  const data = await cryptoOf(c).subtle.encrypt({ name: 'AES-GCM', iv }, key, zipped);
  return JSON.stringify({
    format: ENVELOPE_FORMAT,
    v: ENVELOPE_VERSION,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KDF_ITERATIONS, salt: toBase64(salt) },
    iv: toBase64(iv),
    data: toBase64(data),
  });
}

const bad = (why) => new SyncError('bad', why);
const NEWER = 'Your library was synced by a newer version of My Books.';

function base64Field(value, length, name) {
  let bytes;
  try { bytes = fromBase64(String(value)); } catch (e) { throw bad(`The sync file's ${name} isn't valid.`); }
  if (length && bytes.length !== length) throw bad(`The sync file's ${name} isn't valid.`);
  return bytes;
}

/** Reads the envelope (not yet decrypted): { salt, iv, data }, or a SyncError. */
function readEnvelope(text) {
  if (typeof text === 'string' && text.length > SIZE_LIMIT_BYTES) throw bad('The encrypted file is larger than the sync limit.');
  let env;
  try { env = JSON.parse(text); } catch (e) { throw bad("The file in your gist isn't a My Books sync file."); }
  if (!env || env.format !== ENVELOPE_FORMAT) throw bad("The file in your gist isn't a My Books sync file.");
  if (typeof env.v !== 'number') throw bad("The sync file's version is missing.");
  if (env.v > ENVELOPE_VERSION) throw new SyncError('newer', NEWER);
  const k = env.kdf || {};
  if (env.v !== ENVELOPE_VERSION || k.name !== 'PBKDF2' || k.hash !== 'SHA-256' || k.iterations !== KDF_ITERATIONS) {
    throw bad("The sync file's encryption settings aren't My Books'.");
  }
  return { salt: base64Field(k.salt, 16, 'salt'), iv: base64Field(env.iv, 12, 'IV'), data: base64Field(env.data, 0, 'data') };
}

/**
 * Checks the file's reading positions field by field: each belongs to a
 * book in the file, once. Returns them, or throws a SyncError('bad')
 * naming the book and field.
 */
function checkPositions(raw, books) {
  if (!Array.isArray(raw)) throw bad("The synced library's reading positions are missing.");
  const titles = new Map(books.map((b) => [b.uid, b.title]));
  const seen = new Set();
  return raw.map((p, i) => {
    const which = p && titles.has(p.uid) ? `The reading position of “${titles.get(p.uid) || 'Untitled'}”` : `Reading position ${i + 1}`;
    const refuse = (why) => { throw bad(`${which}: ${why}`); };
    if (!p || typeof p !== 'object' || Array.isArray(p)) refuse("isn't a reading position.");
    if (typeof p.uid !== 'string' || !titles.has(p.uid)) refuse("its book isn't in the file.");
    if (seen.has(p.uid)) refuse('its book has two.');
    seen.add(p.uid);
    if (typeof p.hash !== 'string' || !/^[0-9a-f]{64}$/.test(p.hash)) refuse("its EPUB fingerprint isn't valid.");
    if (typeof p.cfi !== 'string' || p.cfi.length > MAX_CFI || !/^epubcfi\(.+\)$/.test(p.cfi)) refuse("its place in the book isn't valid.");
    if (p.fraction !== null && !(typeof p.fraction === 'number' && p.fraction >= 0 && p.fraction <= 1)) refuse("its progress isn't between 0 and 100%.");
    if (typeof p.chapter !== 'string' || p.chapter.length > MAX_CHAPTER) refuse("its chapter isn't text.");
    if (typeof p.at !== 'string' || Number.isNaN(Date.parse(p.at))) refuse("its time isn't a date and time.");
    return { uid: p.uid, hash: p.hash, cfi: p.cfi, fraction: p.fraction, chapter: p.chapter, at: p.at };
  });
}

/**
 * Checks the decrypted content: { parsed, key } where parsed is what
 * records.mergeBackup takes, plus `positions` (mergePositions), and key is
 * its libraryKey; or a SyncError ('newer', or 'bad' naming the book and
 * field). A version 1 file has no positions.
 */
function parseContent(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw bad("The synced library can't be read.");
  if (typeof content.version !== 'number') throw bad("The synced library's version is missing.");
  if (content.version > CONTENT_VERSION) throw new SyncError('newer', NEWER);
  if (![1, 2, CONTENT_VERSION].includes(content.version)) throw bad("The synced library's version isn't one My Books knows.");
  if (!Array.isArray(content.books) || !Array.isArray(content.deleted)) throw bad("The synced library's book list is missing.");
  let parsed;
  try {
    parsed = syncRecords.checkEntries(content.books, content.deleted, content.version >= 3 ? 3 : 2);
  } catch (e) {
    if (e instanceof syncRecords.BackupError) throw bad(e.message);
    throw e;
  }
  parsed.positions = content.version === 1 ? [] : checkPositions(content.positions, content.books);
  return { parsed, key: libraryKey(content.books, content.deleted, parsed.positions) };
}

/** Decrypts and checks the file's text with the key: parseContent's result, or a SyncError. */
async function openFile(text, key, c) {
  const env = readEnvelope(text);
  let zipped;
  try {
    zipped = await cryptoOf(c).subtle.decrypt({ name: 'AES-GCM', iv: env.iv }, key, env.data);
  } catch (e) {
    throw new SyncError('locked', "This passphrase doesn't open your synced library.");
  }
  let content;
  try {
    const plain = await throughStream(new Uint8Array(zipped), new DecompressionStream('gzip'), MAX_PLAIN_BYTES);
    content = JSON.parse(new TextDecoder().decode(plain));
  } catch (e) {
    if (e instanceof SyncError) throw e;
    throw bad("The synced library can't be read.");
  }
  return parseContent(content);
}

/**
 * The GitHub token in what was pasted: a classic (ghp_…) or other gh?_ token,
 * or a fine-grained one (github_pat_…), without anything pasted around it
 * (a list dash from Notes, spaces, a line break). Text with no token in it
 * comes back trimmed, so GitHub says what is wrong with it.
 */
function cleanToken(text) {
  const s = String(text || '');
  const found = s.match(/github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+/);
  return found ? found[0] : s.trim();
}

/** Whether a passphrase is long enough to protect the library. */
function passphraseProblem(pass, again) {
  if (String(pass || '').length < MIN_PASSPHRASE) return `Use at least ${MIN_PASSPHRASE} characters for the passphrase.`;
  if (pass !== again) return 'The two passphrases don’t match.';
  return '';
}

/**
 * True when GitHub's answer says to wait: its hourly limit, or the short
 * limit it sets after many requests close together, which can come as a
 * 403 with no limit headers, so its reason (`message`) is read too.
 */
function isRateLimited(status, headers, message) {
  if (status === 429) return true;
  if (status !== 403) return false;
  return headers.get('x-ratelimit-remaining') === '0' || headers.get('retry-after') !== null || /rate limit|abuse/i.test(String(message || ''));
}

/**
 * A failure on this device during a sync (storing what came from the gist,
 * reading the library) as a SyncError: 'space' when the device is out of
 * room, else 'device' with the browser's words as `details`.
 */
function deviceError(error) {
  if (syncLogic.isStorageFull(error)) {
    return new SyncError('space', 'This device is out of space, so the changes from your other devices couldn’t be saved here. Free some space (Settings › EPUB books › On this device lists the copies you can remove), then tap Sync Now.');
  }
  return new SyncError('device', 'My Books couldn’t read or save your library on this device, so this sync didn’t finish. Your synced library is safe in your gist. Close My Books completely and open it again, then tap Sync Now. If it happens again, use Contact support in Settings.', { details: syncLogic.problemDetails(error) });
}

/** The sync file is too large for GitHub's gist: a SyncError('size') saying so, or null. */
function sizeProblem(bytes) {
  if (!(bytes > SIZE_LIMIT_BYTES)) return null;
  return new SyncError('size', `Your synced library would be ${syncEpubs.formatSize(bytes)}, more than the 10 MB My Books can retrieve, so sync stopped. Your changes are kept on this device. Covers added from photos or EPUBs take the most space. Use Back Up Now, then Review Covers in Settings.`);
}

/** What Settings › Sync says about a sync that stopped or will retry: the reason and what to do. */
function problemNote(e) {
  if (!e) return '';
  switch (e.kind) {
    case 'auth': return `${e.message} Make a new classic token with only the gist scope, then tap Replace Token….`;
    case 'missing': return `${e.message} It may have been deleted. Turn Off Sync, then Set Up Sync again with the same token: your library goes into a new gist, and your other devices join it when they do the same.`;
    case 'locked': return 'Your synced library is now locked with another passphrase, set up on another device. Turn Off Sync, then set it up again with the passphrase your other devices use. Your changes wait on this device.';
    case 'newer': return `${e.message} Tap Restart when “Update available” shows at the top of your library, or close My Books completely and open it again.`;
    case 'bad': return `${e.message} Nothing on this device changed, and the file wasn’t written over. Back Up Now keeps a copy of this device’s library; use Contact support in Settings.`;
    case 'server': return `${e.message} This is usually brief: My Books tries again every minute, and your changes wait on this device.`;
    default: return e.message;
  }
}

/** When to try again after a rate limit, in ms: Retry-After, else the limit's reset, else a minute. */
function retryAt(headers, nowMs) {
  const after = Number(headers.get('retry-after'));
  if (headers.get('retry-after') !== null && Number.isFinite(after)) return nowMs + after * 1000;
  const reset = Number(headers.get('x-ratelimit-reset'));
  if (headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset) && reset > 0) return Math.max(nowMs, reset * 1000);
  return nowMs + 60 * 1000;
}

/** A time for the sync line: "10:42 AM" today, else "Dec 7". */
function shortTime(ms, nowMs) {
  const d = new Date(ms);
  const now = new Date(nowMs);
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * The bottom bar's sync line for the state { on, syncing, online,
 * pausedUntil, problem, retrying (GitHub had a fault), lastSynced, pending (this device holds changes the
 * gist hasn't got) }: { text, tone ('' | 'error'), tap
 * ('sync' syncs now, 'open' opens Settings › Sync, 'setup' Set Up Sync),
 * word (the Status on the Sync screen) }.
 */
function statusLine(s, nowMs) {
  if (!s.on) return { text: 'Sync off', tone: '', tap: 'setup', word: 'Off' };
  if (s.syncing) return { text: 'Syncing…', tone: '', tap: 'sync', word: 'Syncing…' };
  if (s.problem) return { text: 'Sync stopped', tone: 'error', tap: 'open', word: 'Stopped' };
  if (s.pausedUntil > nowMs) {
    const t = `Paused until ${shortTime(s.pausedUntil, nowMs)}`;
    return { text: t, tone: '', tap: 'open', word: t };
  }
  if (s.retrying) return { text: 'GitHub error · will retry', tone: '', tap: 'open', word: 'Will retry' };
  if (!s.online) return { text: 'Offline · will sync', tone: '', tap: 'sync', word: 'Offline' };
  if (s.pending || !s.lastSynced) return { text: 'Not synced yet', tone: '', tap: 'sync', word: 'Not synced yet' };
  return { text: `Synced ${shortTime(Date.parse(s.lastSynced), nowMs)}`, tone: '', tap: 'sync', word: 'On' };
}

/**
 * GitHub serves a gist file in full only up to 10 MB; past that this app
 * can't read the synced library. Settings › Sync warns from SIZE_WARN_BYTES.
 */
const SIZE_LIMIT_BYTES = 10 * 1024 * 1024;
const SIZE_WARN_BYTES = 8 * 1024 * 1024;

/** The warning for a synced file of this many bytes, or '' when it is well under the limit. */
function sizeWarning(bytes) {
  if (!(bytes >= SIZE_WARN_BYTES)) return '';
  return 'Your synced library is close to the 10 MB My Books can retrieve. Past that, sync stops. Covers added from photos or EPUBs take the most space.';
}

const syncExports = {
  FILE_NAME, GIST_DESCRIPTION, ENVELOPE_FORMAT, ENVELOPE_VERSION, CONTENT_VERSION, KDF_ITERATIONS, MIN_PASSPHRASE,
  SyncError, digest, toBase64, fromBase64, newSalt, deriveKey, positionsOf, mergePositions, buildContent, libraryKey, seal, readEnvelope,
  checkPositions, parseContent, openFile, cleanToken, passphraseProblem, isRateLimited, retryAt, shortTime, statusLine,
  SIZE_LIMIT_BYTES, SIZE_WARN_BYTES, sizeWarning, deviceError, sizeProblem, problemNote,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = syncExports;
} else if (typeof window !== 'undefined') {
  window.sync = syncExports;
}

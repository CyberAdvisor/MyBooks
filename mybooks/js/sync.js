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
 * the library: { version: 1, savedAt, books, deleted }, the same books and
 * deletions a backup holds (records.js checks them field by field). The key
 * comes from the passphrase (PBKDF2-SHA-256) with the gist's salt; it is kept
 * on the device and can't be read back out (non-extractable).
 */

const syncRecords = (typeof module !== 'undefined' && module.exports) ? require('./records.js') : window.records;

const FILE_NAME = 'mybooks-sync.json';
const GIST_DESCRIPTION = 'My Books sync (encrypted)';
const ENVELOPE_FORMAT = 'mybooks-sync';
const ENVELOPE_VERSION = 1;
const CONTENT_VERSION = 1;
const KDF_ITERATIONS = 600000;
const MIN_PASSPHRASE = 8;

/**
 * Why a sync or its setup stopped. kind: 'network' (GitHub not reached),
 * 'rate' (GitHub asked to wait: `until`, a time in ms), 'auth' (token
 * refused or without the gist scope), 'missing' (the gist is gone), 'http'
 * (another GitHub error), 'locked' (the passphrase doesn't open the file),
 * 'newer' (made by a newer My Books), 'bad' (the file fails the checks).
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
async function throughStream(bytes, stream) {
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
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

/** What the sync file holds: every live book and every deletion, as a backup has them. */
function buildContent(allRecords, nowIso) {
  const backup = syncRecords.buildBackup(allRecords, nowIso);
  return { version: CONTENT_VERSION, savedAt: nowIso, books: backup.books, deleted: backup.deleted };
}

/**
 * The library as one string, for telling whether the device and the file
 * hold the same books, deletions and change times (order doesn't matter).
 */
function libraryKey(books, deleted) {
  const b = books.map((x) => JSON.stringify([x.uid, syncRecords.contentOf(x), x.modifiedAt])).sort();
  const d = deleted.map((x) => JSON.stringify([x.uid, x.deletedAt, x.modifiedAt])).sort();
  return JSON.stringify([b, d]);
}

/** The envelope's text for the content: gzipped, then encrypted with a fresh IV. */
async function seal(content, key, salt, c) {
  const iv = cryptoOf(c).getRandomValues(new Uint8Array(12));
  const zipped = await throughStream(new TextEncoder().encode(JSON.stringify(content)), new CompressionStream('gzip'));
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
 * Checks the decrypted content: { parsed, key } where parsed is what
 * records.mergeBackup takes and key is its libraryKey; or a SyncError
 * ('newer', or 'bad' naming the book and field).
 */
function parseContent(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw bad("The synced library can't be read.");
  if (typeof content.version !== 'number') throw bad("The synced library's version is missing.");
  if (content.version > CONTENT_VERSION) throw new SyncError('newer', NEWER);
  if (content.version !== CONTENT_VERSION) throw bad("The synced library's version isn't one My Books knows.");
  if (!Array.isArray(content.books) || !Array.isArray(content.deleted)) throw bad("The synced library's book list is missing.");
  let parsed;
  try {
    parsed = syncRecords.checkEntries(content.books, content.deleted, 2);
  } catch (e) {
    if (e instanceof syncRecords.BackupError) throw bad(e.message);
    throw e;
  }
  return { parsed, key: libraryKey(content.books, content.deleted) };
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
    const plain = await throughStream(new Uint8Array(zipped), new DecompressionStream('gzip'));
    content = JSON.parse(new TextDecoder().decode(plain));
  } catch (e) {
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

/** True when GitHub's answer says to wait (its rate limit). */
function isRateLimited(status, headers) {
  if (status === 429) return true;
  return status === 403 && (headers.get('x-ratelimit-remaining') === '0' || headers.get('retry-after') !== null);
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
 * pausedUntil, problem, lastSynced }: { text, tone ('' | 'error'), tap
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
  if (!s.online) return { text: 'Offline · will sync', tone: '', tap: 'sync', word: 'Offline' };
  if (!s.lastSynced) return { text: 'Not synced yet', tone: '', tap: 'sync', word: 'On' };
  return { text: `Synced ${shortTime(Date.parse(s.lastSynced), nowMs)}`, tone: '', tap: 'sync', word: 'On' };
}

const syncExports = {
  FILE_NAME, GIST_DESCRIPTION, ENVELOPE_FORMAT, ENVELOPE_VERSION, CONTENT_VERSION, KDF_ITERATIONS, MIN_PASSPHRASE,
  SyncError, toBase64, fromBase64, newSalt, deriveKey, buildContent, libraryKey, seal, readEnvelope,
  parseContent, openFile, cleanToken, passphraseProblem, isRateLimited, retryAt, shortTime, statusLine,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = syncExports;
} else if (typeof window !== 'undefined') {
  window.sync = syncExports;
}

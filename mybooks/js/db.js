/**
 * db.js
 * IndexedDB persistence for My Books. All functions return Promises. No
 * DOM/UI code lives here; the record rules (ids, change times, Finished,
 * tombstones, backups) are in records.js.
 *
 * Database `book_library`, version 3:
 * - store `books` (auto-increment `id`): live books and tombstones of
 *   deleted ones; indexes title, author, category, status, uid (unique).
 * - store `epubs` (key `bookId`): EPUB metadata and reading position.
 * - store `epubFiles` (key `bookId`): local ArrayBuffers, never backed up.
 *   Reading an index or updating a position never requests a file.
 *   Copies once kept the file as a Blob (`blob`); Safari keeps a Blob in a
 *   separate file beside the database and can lose it, so they are
 *   converted to bytes (convertBlobCopies).
 *
 * Sync's settings live in a database of their own, `mybooks_sync` (see
 * getSyncSettings below).
 */

const DB_NAME = 'book_library';
const DB_VERSION = 3;
const STORE_NAME = 'books';
const EPUB_STORE = 'epubs';
const FILE_STORE = 'epubFiles';
const LIBRARY_STORES = [STORE_NAME, EPUB_STORE, FILE_STORE];

let dbPromise = null;

// Set by app.js: told when another tab's older connection holds up the
// upgrade (blocked, then unblocked once it closes), when a newer version in
// another tab needs this connection closed (versionchange), and after every
// change to the books (changed: sync then writes the change to the gist).
const events = { blocked: () => {}, unblocked: () => {}, versionchange: () => {}, changed: () => {} };
function setEventHandlers(handlers) {
  Object.assign(events, handlers);
}

const nowIso = () => new Date().toISOString();

/**
 * Upgrades the database from whatever version it is at (0: new; 1: the
 * original books store; 2: combined EPUB records) to version 3, in the upgrade's own transaction:
 * creates what is missing, then brings every version-1 record up to date
 * (records.migrateV1Record).
 */
function upgrade(db, tx, oldVersion, guard) {
  const store = db.objectStoreNames.contains(STORE_NAME)
    ? tx.objectStore(STORE_NAME)
    : db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
  ['title', 'author', 'category', 'status'].forEach((name) => {
    if (!store.indexNames.contains(name)) store.createIndex(name, name, { unique: false });
  });
  if (!store.indexNames.contains('uid')) store.createIndex('uid', 'uid', { unique: true });
  if (!db.objectStoreNames.contains(EPUB_STORE)) db.createObjectStore(EPUB_STORE, { keyPath: 'bookId' });

  const files = db.createObjectStore(FILE_STORE);
  if (oldVersion === 2) {
    // Move one file at a time. A failed upgrade rolls back both stores.
    // Leave legacy Blobs in place until convertBlobCopies can read them.
    tx.objectStore(EPUB_STORE).openCursor().onsuccess = guard((event) => {
      const cursor = event.target.result;
      if (!cursor) return;
      const { bytes, ...metadata } = cursor.value;
      if (bytes) files.put(bytes, metadata.bookId);
      if (!metadata.blob) cursor.update({ ...metadata, hasFile: Boolean(bytes) });
      cursor.continue();
    });
  }

  if (oldVersion >= 1 && oldVersion < 2) {
    const stamp = nowIso();
    store.openCursor().onsuccess = guard((event) => {
      const cursor = event.target.result;
      if (!cursor) return;
      cursor.update(records.migrateV1Record(cursor.value, stamp, records.newUid()));
      cursor.continue();
    });
  }
}

/**
 * Opens (and upgrades if needed) the database. Safe to call repeatedly:
 * the connection is cached. A failed open is not cached, so it can be
 * tried again.
 */
function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    let wasBlocked = false;

    // A thrown cursor error would reach the global error dialog and then
    // surface as a generic AbortError at startup. Roll back explicitly and
    // let the open request report the original cause once rollback finishes.
    let upgradeError;
    request.onupgradeneeded = (event) => {
      const tx = request.transaction;
      tx.onabort = () => { upgradeError = upgradeError || tx.error; };
      const guard = (work) => (e) => {
        try {
          work(e);
        } catch (error) {
          upgradeError = error;
          tx.abort();
        }
      };
      guard(() => upgrade(request.result, tx, event.oldVersion, guard))();
    };
    request.onblocked = () => { wasBlocked = true; events.blocked(); };
    request.onsuccess = (event) => {
      const db = event.target.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
        events.versionchange();
      };
      if (wasBlocked) events.unblocked();
      resolve(db);
    };
    request.onerror = (event) => {
      dbPromise = null;
      reject(upgradeError || event.target.error);
    };
  });

  return dbPromise;
}

/**
 * Offer a pre-upgrade backup without advancing the database version.
 * Scan older combined EPUB records one by one, retaining no file contents.
 */
function peekStoredLibrary() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    let created = false;
    request.onupgradeneeded = () => { created = true; };
    request.onsuccess = (event) => {
      const db = event.target.result;
      const version = created ? 0 : db.version;
      const result = { version, books: [], copies: [] };
      if (![1, 2].includes(version) || !db.objectStoreNames.contains(STORE_NAME)) {
        db.close();
        resolve(result);
        return;
      }
      const scan = version === 2 && db.objectStoreNames.contains(EPUB_STORE);
      const tx = db.transaction(scan ? [STORE_NAME, EPUB_STORE] : STORE_NAME, 'readonly');
      tx.objectStore(STORE_NAME).getAll().onsuccess = (e) => { result.books = e.target.result; };
      if (scan) tx.objectStore(EPUB_STORE).openCursor().onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) return;
        const { bytes, blob, ...metadata } = cursor.value;
        result.copies.push({ ...metadata, hasFile: Boolean(bytes || blob) });
        cursor.continue();
      };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error('Backup scan aborted')); };
    };
    request.onerror = (event) => reject(event.target.error);
  });
}

/**
 * Runs `work(store, done, tx)` in one transaction on `storeName` (default
 * `books`; an array opens several, and `store` is then the first) and
 * resolves with the value passed to `done` once the transaction has
 * committed. `work` uses plain request callbacks (no await), so the
 * transaction stays open on every browser. A failed transaction rejects
 * with its error (a QuotaExceededError when the device is out of room).
 */
async function inTransaction(mode, work, storeName, notify = true) {
  const db = await openDB();
  const names = storeName ? [].concat(storeName) : [STORE_NAME];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, mode);
    let result;
    tx.oncomplete = () => {
      resolve(result);
      if (notify && result !== false && mode === 'readwrite' && names.includes(STORE_NAME)) events.changed();
    };
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    try {
      work(tx.objectStore(names[0]), (value) => { result = value; }, tx);
    } catch (err) {
      tx.abort();
      reject(err);
    }
  });
}

/** Returns a fresh, empty book with every field defaulted. */
function emptyBook() {
  return {
    title: '',
    author: '',
    status: 'Unread',
    synopsis: '',
    source: '', // where the book itself is (a value from the Source list; none until chosen)
    category: '',
    series: '',
    seriesNumber: null,
    rating: null,      // 1-5 stars, or null
    notes: '',
    coverUrl: '',
    finished: '',      // the date it was finished, YYYY-MM-DD, or ''
    epubName: '',      // the linked EPUB file (epubs.js): its name,
    epubSize: null,    // size in bytes
    epubHash: '',      // and SHA-256
  };
}

/** Adds a new book (given a uid and change time). Returns its id. */
async function addBook(book) {
  return inTransaction('readwrite', (store, done) => {
    store.add(records.stampNewBook(book, nowIso(), records.newUid())).onsuccess = (e) => done(e.target.result);
  });
}

/** Fetches a single live book by id. Resolves null if not found or deleted. */
async function getBook(id) {
  const record = await inTransaction('readonly', (store, done) => {
    store.get(id).onsuccess = (e) => done(e.target.result);
  });
  return record && !records.isTombstone(record) ? record : null;
}

/** Every record, tombstones included (for backups and Restore). */
async function getAllRecords() {
  return inTransaction('readonly', (store, done) => {
    store.getAll().onsuccess = (e) => done(e.target.result || []);
  });
}

/** Every live book. */
async function getAllBooks() {
  return (await getAllRecords()).filter((r) => !records.isTombstone(r));
}

/** Applies a partial update to a book (records.applyChanges: change time, Finished). */
async function updateBook(id, changes, expectedCover) {
  return inTransaction('readwrite', (store, done, tx) => {
    store.get(id).onsuccess = (e) => {
      const existing = e.target.result;
      if (expectedCover !== undefined && (!existing || records.isTombstone(existing) || existing.coverUrl !== expectedCover)) {
        done(false);
        return;
      }
      if (!existing || records.isTombstone(existing)) { tx.abort(); return; }
      const merged = records.applyChanges(existing, changes, nowIso(), records.localDateString());
      store.put(merged).onsuccess = () => done(merged);
    };
  });
}

/**
 * Deletes a book, leaving a tombstone so Restore and sync know it was
 * deleted, and its EPUB copy on this device, in one transaction.
 */
async function deleteBook(id) {
  return inTransaction('readwrite', (store, done, tx) => {
    store.get(id).onsuccess = (e) => {
      const existing = e.target.result;
      if (existing && !records.isTombstone(existing)) store.put(records.makeTombstone(existing, nowIso()));
    };
    dropCopy(tx, id);
  }, LIBRARY_STORES);
}

// ---------- EPUB copies on this device ----------

function dropCopy(tx, bookId) {
  tx.objectStore(EPUB_STORE).delete(bookId);
  tx.objectStore(FILE_STORE).delete(bookId);
}

function getEpubMetadata(bookId) {
  return inTransaction('readonly', (store, done) => {
    store.get(bookId).onsuccess = (e) => done(e.target.result || null);
  }, EPUB_STORE);
}

/** Retrieve a single file and its metadata in the same snapshot. */
function getEpub(bookId) {
  return inTransaction('readonly', (store, done, tx) => {
    store.get(bookId).onsuccess = (e) => {
      const copy = e.target.result;
      if (!copy) { done(null); return; }
      tx.objectStore(FILE_STORE).get(bookId).onsuccess = (ev) => {
        done({ ...copy, bytes: ev.target.result || null, hasFile: Boolean(ev.target.result) });
      };
    };
  }, [EPUB_STORE, FILE_STORE]);
}

/** Read the book and position sets consistently, without local files. */
function snapshot() {
  return inTransaction('readonly', (store, done, tx) => {
    const result = {};
    store.getAll().onsuccess = (e) => { result.allRecords = e.target.result; };
    tx.objectStore(EPUB_STORE).getAll().onsuccess = (e) => { result.copies = e.target.result; };
    done(result);
  }, [STORE_NAME, EPUB_STORE]);
}

/**
 * Every EPUB record on this device without its file: a Map of bookId to
 * { name, size, hash, hasFile, fraction, chapter } for the Library rows and
 * Book pages.
 */
async function getEpubIndex() {
  const list = await inTransaction('readonly', (store, done) => {
    store.getAll().onsuccess = (e) => done(e.target.result || []);
  }, EPUB_STORE);
  return new Map(list.map((r) => [r.bookId, {
    name: r.name, size: r.size, hash: r.hash, hasFile: Boolean(r.hasFile),
    cfi: r.cfi || '', fraction: r.fraction, chapter: r.chapter, positionAt: r.positionAt || '',
  }]));
}

/**
 * Keeps `bytes` (the file, an ArrayBuffer) on this device as the book's EPUB
 * and links the book to it ({ name, size, hash }), in one transaction. A position saved for the
 * same book stays. Rejects with QuotaExceededError when there is no room;
 * nothing changes then.
 */
async function attachEpub(bookId, bytes, info) {
  return inTransaction('readwrite', (store, done, tx) => {
    store.get(bookId).onsuccess = (e) => {
      const book = e.target.result;
      if (!book || records.isTombstone(book)) { tx.abort(); return; }
      const link = { epubName: info.name, epubSize: info.size, epubHash: info.hash };
      store.put(records.applyChanges(book, link, nowIso(), records.localDateString()));
      const epubStore = tx.objectStore(EPUB_STORE);
      epubStore.get(bookId).onsuccess = (ev) => {
        const old = ev.target.result || {};
        const copy = Object.assign({ cfi: '', fraction: null, chapter: '', positionAt: '' }, old,
          { bookId, hasFile: true, name: info.name, size: info.size, hash: info.hash });
        delete copy.blob;
        tx.objectStore(FILE_STORE).put(bytes, bookId);
        epubStore.put(copy);
        done(true);
      };
    };
  }, LIBRARY_STORES);
}

/**
 * Adds a new book linked to `bytes` (the file, an ArrayBuffer) and keeps the
 * file on this device, in one transaction: with no room (QuotaExceededError) neither is
 * saved. Returns the new book's id.
 */
async function addBookWithEpub(book, bytes, info) {
  return inTransaction('readwrite', (store, done, tx) => {
    const linked = Object.assign({}, book, { epubName: info.name, epubSize: info.size, epubHash: info.hash });
    store.add(records.stampNewBook(linked, nowIso(), records.newUid())).onsuccess = (e) => {
      const bookId = e.target.result;
      tx.objectStore(FILE_STORE).put(bytes, bookId);
      tx.objectStore(EPUB_STORE).put({
        bookId, hasFile: true, name: info.name, size: info.size, hash: info.hash, cfi: '', fraction: null, chapter: '', positionAt: '',
      });
      done(bookId);
    };
  }, LIBRARY_STORES);
}

/**
 * Removes a book's EPUB file from this device. The book, its link and its
 * reading position stay (its Book page then says Not on this device); a
 * copy whose book is gone is removed entirely.
 */
async function removeEpubCopy(bookId) {
  return inTransaction('readwrite', (store, done, tx) => {
    const epubStore = tx.objectStore(EPUB_STORE);
    store.get(bookId).onsuccess = (e) => {
      const book = e.target.result;
      epubStore.get(bookId).onsuccess = (ev) => {
        const copy = ev.target.result;
        if (!copy) return;
        tx.objectStore(FILE_STORE).delete(bookId);
        if (!book || records.isTombstone(book)) epubStore.delete(bookId);
        else epubStore.put(withoutFile(copy));
        done(true);
      };
    };
  }, LIBRARY_STORES);
}

/**
 * Unlinks a book from its EPUB: clears the link (name, size, fingerprint),
 * which syncs, and deletes this device's copy and reading position, in one
 * transaction. The book's other details stay.
 */
async function unlinkEpub(bookId) {
  return inTransaction('readwrite', (store, done, tx) => {
    store.get(bookId).onsuccess = (e) => {
      const book = e.target.result;
      if (!book || records.isTombstone(book)) { tx.abort(); return; }
      const link = { epubName: '', epubSize: null, epubHash: '' };
      store.put(records.applyChanges(book, link, nowIso(), records.localDateString()));
      dropCopy(tx, bookId);
      done(true);
    };
  }, LIBRARY_STORES);
}

/** A copy record with its file let go (old Blob included); name, fingerprint and position stay. */
function withoutFile(copy) {
  const out = Object.assign({}, copy, { hasFile: false });
  delete out.bytes;
  delete out.blob;
  return out;
}

/**
 * Converts copies kept the old way (the file as a Blob) to bytes, one at a
 * time so only one file is in memory. A Blob that can't be read any more
 * (Safari lost its file: NotFoundError) leaves the copy without its file,
 * so its book says Not on this device and offers Find…; its position stays.
 * Returns { converted, lost }. Safe to run on every start: a copy already
 * converted is skipped.
 */
async function convertBlobCopies() {
  const ids = await inTransaction('readonly', (store, done) => {
    store.getAll().onsuccess = (e) => done((e.target.result || []).filter((r) => r.blob).map((r) => r.bookId));
  }, EPUB_STORE);
  const counts = { converted: 0, lost: 0 };
  for (const bookId of ids) {
    const copy = await getEpub(bookId);
    if (!copy || !copy.blob) continue;
    let bytes = null;
    try {
      bytes = await copy.blob.arrayBuffer();
    } catch (e) {
      console.warn(`The EPUB kept for book ${bookId} can't be read any more (${e.name}: ${e.message}); it is now Not on this device.`);
    }
    await inTransaction('readwrite', (store, done, tx) => {
      store.get(bookId).onsuccess = (ev) => {
        const current = ev.target.result;
        if (!current || !current.blob) return; // changed meanwhile (another tab)
        if (bytes) tx.objectStore(FILE_STORE).put(bytes, bookId);
        else tx.objectStore(FILE_STORE).delete(bookId);
        store.put({ ...withoutFile(current), hasFile: Boolean(bytes) });
      };
    }, [EPUB_STORE, FILE_STORE]);
    counts[bytes ? 'converted' : 'lost']++;
  }
  return counts;
}

/** Saves where the reader is in a book on this device. */
async function saveReadingPosition(bookId, position, expectedHash) {
  const saved = await inTransaction('readwrite', (store, done) => {
    store.get(bookId).onsuccess = (e) => {
      const record = e.target.result;
      if (expectedHash && (!record || record.hash !== expectedHash)) { done(false); return; }
      if (!record || (position.cfi === record.cfi && record.positionAt)) return;
      store.put(Object.assign({}, record, {
        cfi: position.cfi || '', fraction: position.fraction, chapter: position.chapter || '', positionAt: nowIso(),
      }));
    };
  }, EPUB_STORE);
  if (saved === false) throw new Error('The linked EPUB changed. Reopen this book.');
}

/**
 * Stores prebuilt records for bulk import, all in
 * one transaction. A book that becomes a tombstone, or has no EPUB link,
 * loses its EPUB copy on this device, as when it is deleted or unlinked here.
 */
async function putRecords(list) {
  if (!list.length) return undefined;
  return inTransaction('readwrite', (store, done, tx) => {
    list.forEach((record) => {
      store.put(record);
      // A deleted book, or one whose EPUB was unlinked elsewhere, loses its copy here.
      if (record.id !== undefined && (records.isTombstone(record) || !record.epubHash)) dropCopy(tx, record.id);
    });
  }, LIBRARY_STORES);
}

/**
 * Read, merge and apply under one IndexedDB write lock. The metadata
 * request runs after all the book writes supply their generated ids.
 * All reads and writes use request callbacks so Safari keeps the tx open.
 */
function mergeLibrary(parsed, replace = false, notify = true) {
  return inTransaction('readwrite', (books, done, tx) => {
    const copies = tx.objectStore(EPUB_STORE);
    const stamp = nowIso();
    if (replace) {
      books.clear();
      copies.clear();
      tx.objectStore(FILE_STORE).clear();
    }
    books.getAll().onsuccess = (event) => {
      const local = event.target.result;
      const { puts, counts } = records.mergeBackup(local, parsed, stamp, () => records.newUid());
      const result = { counts, changed: replace || puts.length > 0, moved: [] };
      done(result);
      const merged = new Map(local.map((book) => [book.id, book]));
      for (const record of puts) {
        const prior = merged.get(record.id);
        if (prior && (records.isTombstone(record) || !record.epubHash)) {
          dropCopy(tx, record.id);
        }
        books.put(record).onsuccess = (e) => {
          const id = e.target.result;
          merged.set(id, { ...record, id });
        };
      }
      if (!parsed.positions || !parsed.positions.length) return;
      copies.getAll().onsuccess = (indexed) => {
        const current = new Map(indexed.target.result.map((copy) => [copy.bookId, copy]));
        const updates = sync.mergePositions(indexed.target.result, Array.from(merged.values()), parsed.positions, stamp);
        for (const update of updates) {
          const copy = current.get(update.bookId);
          copies.put({ hasFile: false, ...copy, ...update });
          result.moved.push(update.bookId);
        }
      };
    };
  }, LIBRARY_STORES, notify);
}

// ---------- Sync settings on this device ----------

// A database of its own, so turning sync on changes nothing in the
// library's database (no upgrade). It holds one record: the token, the
// gist's id, its salt, the key (a non-extractable CryptoKey), the gist
// version and library last seen, and when this device last synced. Never
// in backups or in the sync file.
const SYNC_DB = 'mybooks_sync';
const SYNC_STORE = 'settings';
const SYNC_KEY = 'sync';
let syncDbPromise = null;

function openSyncDB() {
  if (syncDbPromise) return syncDbPromise;
  syncDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(SYNC_DB, 1);
    request.onupgradeneeded = (e) => {
      const sdb = e.target.result;
      if (!sdb.objectStoreNames.contains(SYNC_STORE)) sdb.createObjectStore(SYNC_STORE);
    };
    request.onsuccess = (e) => {
      const sdb = e.target.result;
      sdb.onversionchange = () => { sdb.close(); syncDbPromise = null; };
      resolve(sdb);
    };
    request.onerror = (e) => { syncDbPromise = null; reject(e.target.error); };
  });
  return syncDbPromise;
}

async function syncRequest(mode, act) {
  const sdb = await openSyncDB();
  return new Promise((resolve, reject) => {
    const tx = sdb.transaction(SYNC_STORE, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    const req = act(tx.objectStore(SYNC_STORE));
    req.onsuccess = () => { result = req.result; };
  });
}

/** This device's sync settings, or null when sync is off here. */
async function getSyncSettings() {
  return (await syncRequest('readonly', (store) => store.get(SYNC_KEY))) || null;
}

// Compare and update in one transaction, even without Web Locks. A late
// completion cannot restore a deleted token or overwrite a replacement.
async function saveSyncSettings(settings, expected) {
  let saved = false;
  await syncRequest('readwrite', (store) => {
    const req = store.get(SYNC_KEY);
    req.addEventListener('success', () => {
      const current = req.result;
      if (expected === null && current) return;
      if (expected && (!current || current.session !== expected.session ||
          current.token !== expected.token || current.gistId !== expected.gistId ||
          current.seenVersion !== expected.seenVersion)) return;
      store.put(settings, SYNC_KEY);
      saved = true;
    });
    return req;
  });
  return saved;
}

/** Turns sync off on this device: the token, key and gist id are forgotten. */
async function clearSyncSettings() {
  await syncRequest('readwrite', (store) => store.delete(SYNC_KEY));
}

/**
 * Renames a category or source value on every live book that uses it, in
 * one transaction. Returns how many books changed.
 */
async function renameValue(field, from, to) {
  return inTransaction('readwrite', (store, done) => {
    store.getAll().onsuccess = (e) => {
      const stamp = nowIso();
      let changed = 0;
      (e.target.result || []).forEach((book) => {
        if (records.isTombstone(book) || String(book[field] || '').trim() !== from) return;
        store.put(records.applyChanges(book, { [field]: to }, stamp, records.localDateString()));
        changed++;
      });
      done(changed);
    };
  });
}

/**
 * Bulk-adds books (CSV import), skipping any whose title+author
 * (case-insensitive, trimmed) is already in the library or earlier in the
 * same batch. Returns { added: number, skipped: Array<{title, author}> }.
 */
async function bulkAddBooks(newBooks) {
  const existing = await getAllBooks();
  const existingKeys = new Set(existing.map((b) => makeDedupeKey(b.title, b.author)));

  const toAdd = [];
  const skipped = [];
  for (const book of newBooks) {
    const key = makeDedupeKey(book.title, book.author);
    if (existingKeys.has(key)) {
      skipped.push({ title: book.title, author: book.author });
      continue;
    }
    existingKeys.add(key);
    toAdd.push(records.stampNewBook(Object.assign(emptyBook(), book), nowIso(), records.newUid()));
  }
  await putRecords(toAdd);
  return { added: toAdd.length, skipped };
}

/** Normalizes title+author into a comparable key (see records.makeDedupeKey). */
function makeDedupeKey(title, author) {
  return records.makeDedupeKey(title, author);
}

// Exported as a single namespaced object: `db.openDB()`, `db.addBook()`, etc.
// In the browser this becomes `window.db`; under Node (tests) it's module.exports.
const dbExports = {
  DB_NAME,
  DB_VERSION,
  setEventHandlers,
  openDB,
  peekStoredLibrary,
  emptyBook,
  addBook,
  getBook,
  getAllRecords,
  getAllBooks,
  updateBook,
  deleteBook,
  getEpub,
  getEpubMetadata,
  snapshot,
  mergeLibrary,
  getEpubIndex,
  attachEpub,
  addBookWithEpub,
  removeEpubCopy,
  unlinkEpub,
  convertBlobCopies,
  saveReadingPosition,
  putRecords,
  getSyncSettings,
  saveSyncSettings,
  clearSyncSettings,
  renameValue,
  bulkAddBooks,
  makeDedupeKey,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = dbExports;
} else if (typeof window !== 'undefined') {
  window.db = dbExports;
}

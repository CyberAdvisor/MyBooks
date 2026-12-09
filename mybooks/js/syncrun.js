/**
 * syncrun.js
 * One sync with GitHub, shared by the Library (app.js) and the reader
 * (reader.js): read the gist's newest version; if it changed, read,
 * decrypt, check and merge the file (books first, then reading positions,
 * with the books' ids as merged); then write the file if this device holds
 * anything it doesn't. One window at a time, under the Web Lock
 * `mybooks-sync`. The screens, the sync line and when to sync stay with the
 * pages.
 *
 * A classic script: everything is under `syncRun`, so no top-level name
 * here can replace another module's (they share one global scope). Uses
 * records, db, sync and gist.
 */

const syncRun = {
  /** True while a sync is storing what came from the gist (db.js `changed` then isn't the user's). */
  applying: false,

  /** This device's EPUB copies (without their files), as sync.positionsOf and mergePositions take them. */
  async copies() {
    return Array.from(await db.getEpubIndex(), ([bookId, copy]) => Object.assign({ bookId }, copy));
  },

  /**
   * Merges a checked sync file into this device: the books (as Restore
   * does), then the reading positions. Returns { counts, changed (the
   * books), moved (ids of books whose position moved) }.
   */
  async applyRemote(parsed) {
    const now = new Date().toISOString();
    const { puts, counts } = records.mergeBackup(await db.getAllRecords(), parsed, now, () => records.newUid());
    if (puts.length) {
      syncRun.applying = true;
      try { await db.putRecords(puts); } finally { syncRun.applying = false; }
    }
    let moved = [];
    if (parsed.positions && parsed.positions.length) {
      const updates = sync.mergePositions(await syncRun.copies(), await db.getAllRecords(), parsed.positions, now);
      moved = await db.putPositions(updates);
    }
    return { counts, changed: puts.length > 0, moved };
  },

  /**
   * One sync, with this device's settings as stored (another window may
   * have synced or turned sync off). Returns null when sync is off, else
   * { settings (as saved), changed, moved } (see applyRemote); throws a
   * SyncError when it stops.
   */
  async once() {
    const stored = await db.getSyncSettings();
    if (!stored) return null;
    const s = Object.assign({}, stored);
    const now = new Date().toISOString();
    let remoteKey = s.seenKey;
    let result = { changed: false, moved: [] };
    const latest = await gist.latestVersion(s.token, s.gistId);
    if (!latest || latest !== s.seenVersion) {
      const file = await gist.readFile(s.token, s.gistId);
      const remote = await sync.openFile(file.content, s.key);
      result = await syncRun.applyRemote(remote.parsed);
      s.seenVersion = file.version;
      s.fileSize = file.content.length;
      remoteKey = remote.key;
    }
    const content = sync.buildContent(await db.getAllRecords(), now, await syncRun.copies());
    const localKey = sync.libraryKey(content.books, content.deleted, content.positions);
    if (localKey !== remoteKey) {
      const sealed = await sync.seal(content, s.key, sync.fromBase64(s.salt));
      s.seenVersion = await gist.writeFile(s.token, s.gistId, sealed);
      s.fileSize = sealed.length;
    }
    s.seenKey = localKey;
    s.lastSynced = now;
    await db.saveSyncSettings(s);
    return { settings: s, changed: result.changed, moved: result.moved };
  },

  /** `once` under the Web Lock, so only one window syncs at a time. */
  async locked() {
    return navigator.locks ? navigator.locks.request('mybooks-sync', () => syncRun.once()) : syncRun.once();
  },
};

if (typeof window !== 'undefined') window.syncRun = syncRun;

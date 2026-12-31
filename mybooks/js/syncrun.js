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
  // Snapshot both stores together. The EPUB file store stays closed.
  async content(now) {
    const { allRecords, copies } = await db.snapshot();
    return sync.buildContent(allRecords, now, copies);
  },

  key(content) {
    return sync.digest(sync.libraryKey(content.books, content.deleted, content.positions));
  },

  // Older installations stored the complete serialized library here.
  async previous(value) {
    return value && !value.startsWith('sha256:') ? sync.digest(value) : value;
  },

  applyRemote(parsed) {
    return db.mergeLibrary(parsed, false, false);
  },

  exclusive(work) {
    if (navigator.locks) return navigator.locks.request('mybooks-sync', work);
    const next = (syncRun.queue || Promise.resolve()).then(work);
    syncRun.queue = next.catch(() => {});
    return next;
  },

  async locked() {
    return syncRun.exclusive(async () => {
      const stored = await db.getSyncSettings();
      if (!stored) return null;
      if (stored.pausedUntil > Date.now()) {
        throw new sync.SyncError('rate', 'GitHub asked My Books to wait.', { until: stored.pausedUntil });
      }
      try {
        return await syncRun.once(stored);
      } catch (e) {
        if (e.kind === 'rate') {
          await db.saveSyncSettings({ ...stored, pausedUntil: e.until }, stored);
        }
        throw e;
      }
    });
  },

  async once(stored) {
    const s = { ...stored, pausedUntil: 0 };
    const result = { changed: false, moved: [] };
    let remoteKey = await syncRun.previous(s.seenKey);
    // Gist PATCH has no atomic version condition. Narrow the race, then
    // reconcile a competing revision without unbounded retries.
    for (let attempt = 0; attempt < 3; attempt++) {
      const latest = await gist.latestVersion(s.token, s.gistId);
      if (!latest || latest !== s.seenVersion) {
        const file = await gist.readFile(s.token, s.gistId);
        const remote = await sync.openFile(file.content, s.key);
        const applied = await syncRun.applyRemote(remote.parsed);
        result.changed ||= applied.changed;
        result.moved.push(...applied.moved);
        s.seenVersion = file.version;
        s.fileSize = file.content.length;
        remoteKey = await sync.digest(remote.key);
      }
      const now = new Date().toISOString();
      const content = await syncRun.content(now);
      const localKey = await syncRun.key(content);
      if (localKey !== remoteKey) {
        const sealed = await sync.seal(content, s.key, sync.fromBase64(s.salt));
        const tooLarge = sync.sizeProblem(sealed.length);
        if (tooLarge) throw tooLarge;
        if (!s.seenVersion || await gist.latestVersion(s.token, s.gistId) !== s.seenVersion) continue;
        const active = await db.getSyncSettings();
        if (!active || active.session !== stored.session || active.token !== s.token || active.gistId !== s.gistId) return null;
        s.seenVersion = await gist.writeFile(s.token, s.gistId, sealed);
        s.fileSize = sealed.length;
        remoteKey = localKey;
        if (!s.seenVersion || await gist.latestVersion(s.token, s.gistId) !== s.seenVersion) continue;
      }
      s.seenKey = localKey;
      s.lastSynced = now;
      if (!await db.saveSyncSettings(s, stored)) return null;
      return { settings: s, ...result };
    }
    throw new sync.SyncError('server', 'Another device changed the library during sync.');
  },
};

if (typeof window !== 'undefined') window.syncRun = syncRun;

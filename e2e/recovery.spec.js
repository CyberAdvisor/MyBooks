const { test, expect } = require('@playwright/test');

test.use({ serviceWorkers: 'block' });

async function legacyLibrary(page) {
  await page.goto('/guide/');
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('book_library', 2);
    request.onupgradeneeded = () => {
      const books = request.result.createObjectStore('books', { keyPath: 'id', autoIncrement: true });
      const copies = request.result.createObjectStore('epubs', { keyPath: 'bookId' });
      const stamp = '2026-12-05T11:00:00.000Z';
      for (const id of [1, 2, 3]) {
        const hash = String(id).repeat(64);
        const name = id + '.epub';
        const bytes = new Uint8Array([id, 0, 255]).buffer;
        books.put({ id, uid: 'legacy-' + id, title: 'Synthetic ' + id, author: 'Test', status: 'Reading',
          modifiedAt: stamp, epubName: name, epubSize: bytes.byteLength, epubHash: hash });
        copies.put({ bookId: id, bytes, hash, name, size: bytes.byteLength, cfi: 'epubcfi(/6/2!/4/' + id + ')',
          fraction: id / 4, chapter: 'Test', positionAt: stamp });
      }
    };
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  }));
}

// Inspect the persisted state without triggering another upgrade.
async function inspect(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('book_library');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction([...db.objectStoreNames]);
    const read = name => new Promise((resolve, reject) => {
      const request = tx.objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const [books, copies, files] = await Promise.all([
      read('books'), read('epubs'), db.version === 3 ? read('epubFiles') : [],
    ]);
    db.close();
    return { version: db.version, books, positions: copies.map(c => [c.cfi, c.fraction]),
      files: (db.version === 3 ? files : copies.map(c => c.bytes)).map(bytes => [...new Uint8Array(bytes)]) };
  });
}

const button = (page, name) => page.getByRole('button', { name, exact: true });

for (const fault of ['abort', 'quota']) {
  test('upgrade rolls back and retries with one recovery screen: ' + fault, async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await legacyLibrary(page);
    const before = await inspect(page);
    await page.goto('/mybooks/');
    await expect(page.locator('#sheetTitle')).toHaveText('Back up your library first');
    // Fail after the first file has been written. Reload removes this injection.
    await page.evaluate(fault => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'epubFiles' && args[1] === 2) {
          if (fault === 'quota') throw new DOMException('Storage full', 'QuotaExceededError');
          const request = put.apply(this, args);
          request.onsuccess = () => this.transaction.abort();
          return request;
        }
        return put.apply(this, args);
      };
    }, fault);
    await button(page, 'Continue Without a Backup').click();
    await expect(page.locator('#startRetryBtn')).toBeVisible();
    await expect(page.locator('#sheet')).toBeHidden();
    if (fault === 'quota') await expect(page.locator('.start-failure')).toContainText('out of space, so');
    expect(errors).toEqual([]);
    expect(await inspect(page)).toEqual(before);
    await button(page, 'Try Again').click();
    await button(page, 'Continue Without a Backup').click();
    await expect(page.getByText('Synthetic 1', { exact: true })).toBeVisible();
    expect(await inspect(page)).toEqual({ ...before, version: 3 });
  });
}

async function downloadBackup(page) {
  await legacyLibrary(page);
  const before = await inspect(page);
  await page.goto('/mybooks/');
  const download = page.waitForEvent('download');
  await button(page, 'Back Up Now').click();
  const buffer = await require('node:fs/promises').readFile(await (await download).path());
  await expect(page.locator('#sheetTitle')).toHaveText('Check your backup');
  expect(await inspect(page)).toEqual(before);
  return { buffer, before };
}

test('upgrade backup restores positions without files and failed restores preserve existing books', async ({ page, browser }) => {
  const { buffer, before } = await downloadBackup(page);
  const destination = await browser.newPage({ serviceWorkers: 'block', baseURL: page.url() });
  try {
    await destination.goto('/mybooks/');
    await expect(destination.locator('#listView')).toBeVisible();
    await destination.evaluate(() => db.addBook({ ...db.emptyBook(), title: 'Keep me', author: 'Test', status: 'Reading' }));
    const original = await inspect(destination);
    const select = data => destination.locator('#restoreFileInput').setInputFiles({
      name: 'backup.json', mimeType: 'application/json', buffer: data,
    });
    const title = destination.locator('#sheetTitle');
    await select(buffer.subarray(0, 100));
    await expect(title).toHaveText("This file can't be restored");
    await button(destination, 'OK').click();
    await select(buffer);
    await expect(title).toHaveText('Restore from backup?');
    await button(destination, 'Cancel').click();
    expect(await inspect(destination)).toEqual(original);
    await destination.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        if (this.name === 'books') request.addEventListener('success', () => this.transaction.abort(), { once: true });
        return request;
      };
    });
    await select(buffer);
    await button(destination, 'Restore').click();
    await expect(title).toHaveText('The backup couldn’t be restored');
    expect(await inspect(destination)).toEqual(original);
    await destination.reload();
    await expect(destination.getByText('Keep me', { exact: true })).toBeVisible();
    await select(buffer);
    await button(destination, 'Restore').click();
    await expect(title).toHaveText('Restore complete');
    await destination.reload();
    const restored = await inspect(destination);
    expect(restored.books.map(b => b.title)).toEqual(['Keep me', 'Synthetic 1', 'Synthetic 2', 'Synthetic 3']);
    expect(restored.positions).toEqual(before.positions);
    expect(restored.files).toEqual([]);
  } finally {
    await destination.close();
  }
});

test('Chromium storage limit rejects a large restore without partial writes', async ({ page, browser }) => {
  const { buffer } = await downloadBackup(page);
  const backup = JSON.parse(buffer);
  backup.books[0].notes = 'a'.repeat(3000000);
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const target = await context.newPage();
    await target.goto(page.url());
    await expect(target.locator('#listView')).toBeVisible();
    const session = await context.newCDPSession(target);
    const origin = new URL(page.url()).origin;
    await session.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
    const select = () => target.locator('#restoreFileInput').setInputFiles({
      name: 'large.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)),
    });
    await select();
    await button(target, 'Restore').click();
    await expect(target.locator('#sheetTitle')).toHaveText('This device is out of space');
    expect(await inspect(target)).toEqual({ version: 3, books: [], positions: [], files: [] });
    await session.send('Storage.overrideQuotaForOrigin', { origin });
    await button(target, 'OK').click();
    await select();
    await button(target, 'Restore').click();
    await expect(target.locator('#sheetTitle')).toHaveText('Restore complete');
    expect((await inspect(target)).books).toHaveLength(3);
  } finally {
    await context.close();
  }
});

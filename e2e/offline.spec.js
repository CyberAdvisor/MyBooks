/**
 * e2e/offline.spec.js
 * The service worker in a real browser: the app opens offline after one
 * visit, a cover shown once shows offline, the reader opens a kept EPUB
 * offline, a new version waits for Restart and installs only as a complete
 * set, an older one isn't offered,
 * the off switch removes the worker, and the manifest and icons are served.
 * Some tests change the built sw.js under _site, so this file runs in order
 * and puts it back after each test.
 */
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

test.describe.configure({ mode: 'serial' });

const BUILT_SW = path.join(__dirname, '..', '_site', 'mybooks', 'sw.js');
const OFF_SWITCH = path.join(__dirname, '..', 'mybooks', 'sw-off.js');
let originalSw;
test.beforeAll(() => { originalSw = fs.readFileSync(BUILT_SW, 'utf8'); });
test.afterEach(() => fs.writeFileSync(BUILT_SW, originalSw));

// A 1x1 PNG, served for the faked cover.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

/** Opens the app and waits until its service worker runs the page. */
async function openWithWorker(page) {
  await page.goto('/mybooks/');
  await expect(page.locator('#versionLink')).toHaveText(/^v\d/);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

const askForUpdate = (page) => page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));

test('after one visit the app opens with no connection', async ({ page, context }) => {
  await openWithWorker(page);
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#versionLink')).toHaveText(/^v\d/);
  await expect(page.locator('#listContent')).toContainText('No books yet');
  await context.setOffline(false);
});

test('a cover shown once still shows with no connection', async ({ page, context }) => {
  const COVER = 'https://covers.openlibrary.org/b/id/123-L.jpg';
  await context.route('https://covers.openlibrary.org/**', (route) => route.fulfill({ contentType: 'image/png', body: PNG }));
  await openWithWorker(page);
  await page.evaluate(async (url) => {
    await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Dune', author: 'Frank Herbert', coverUrl: url }));
    await window.renderListView();
  }, COVER);
  await expect.poll(() => page.evaluate(async (url) => Boolean(await (await caches.open('mybooks-covers')).match(url)), COVER)).toBe(true);

  await context.unroute('https://covers.openlibrary.org/**');
  await context.setOffline(true);
  await page.reload();
  const loaded = await page.evaluate((url) => new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 0);
    img.onerror = () => resolve(false);
    img.src = url;
  }), COVER);
  expect(loaded).toBe(true);
  await context.setOffline(false);
});

async function cacheReaderBook(page) {
  const { buildEpub } = require('./epub-fixture');
  await openWithWorker(page);
  return page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bookId = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'A Test Book', author: 'Claude Test', status: 'Reading' }));
    await window.db.attachEpub(bookId, new Uint8Array(bytes).buffer, { name: 'a-test-book.epub', size: bytes.length, hash: 'a'.repeat(64) });
    return bookId;
  }, buildEpub().toString('base64'));
}

test('a book kept on this device opens in the reader with no connection', async ({ page, context }) => {
  const id = await cacheReaderBook(page);
  await context.setOffline(true);
  await page.goto(`/mybooks/reader?book=${id}`);
  await expect(page.locator('#readerFoot')).toHaveText(/^Chapter 1 · \d+%$/);
  await context.setOffline(false);
});

for (const delay of [0, 150]) {
  test(`offline page turn survives reload after ${delay} ms`, async ({ page, context }) => {
    const id = await cacheReaderBook(page);
    await context.setOffline(true);
    await page.goto(`/mybooks/reader?book=${id}`);
    await expect(page.locator('#readerFoot')).toContainText('%');
    const initial = await page.evaluate(() => window.readerView.lastLocation.cfi);
    await page.keyboard.press('ArrowRight');
    // Reload on the visible turn, without waiting for a database write.
    const moved = await page.waitForFunction(previous => {
      const current = window.readerView.lastLocation.cfi;
      return current !== previous && current;
    }, initial);
    const expected = await moved.jsonValue();
    if (delay) await page.waitForTimeout(delay);
    await page.reload();
    await expect(page.locator('#readerFoot')).toContainText('%');
    expect(await page.evaluate(() => window.readerView.lastLocation.cfi)).toBe(expected);
    expect(await page.evaluate(async key => (await window.db.getEpubMetadata(key)).cfi, id)).toBe(expected);
  });
}

test('a new version waits for Restart, then takes over', async ({ page }) => {
  await openWithWorker(page);
  await expect(page.locator('#updateBar')).toBeHidden();
  fs.writeFileSync(BUILT_SW, originalSw.replace(/const VERSION = '[^']+';/, "const VERSION = 'v9.9.9';"));
  await askForUpdate(page);
  await expect(page.locator('#updateBar')).toBeVisible();
  await expect(page.locator('#updateDetail')).toHaveText('v9.9.9 is ready.');

  await Promise.all([page.waitForEvent('load'), page.locator('#updateRestartBtn').click()]);
  await expect(page.locator('#updateBar')).toBeHidden();
  const keys = await page.evaluate(() => caches.keys());
  expect(keys).toContain('mybooks-v9.9.9');
  expect(keys.filter((k) => /^mybooks-v/.test(k))).toEqual(['mybooks-v9.9.9']);
});

// The built sw.js lists the SHA-256 of every file it keeps (scripts/stamp-sw.js).
const BUILT_APP = path.join(__dirname, '..', '_site', 'mybooks');
const withVersion = (version) => originalSw.replace(/const VERSION = '[^']+';/, `const VERSION = '${version}';`);

test('the built worker lists a hash for every file it keeps, matching the file served', async ({ request }) => {
  const sw = await (await request.get('/mybooks/sw.js')).text();
  const hashes = JSON.parse(sw.match(/const FILE_HASHES = (\{.*\});/)[1]);
  const files = Object.keys(hashes);
  expect(files).toContain('index.html');
  expect(files).toContain('reader.html');
  expect(files.length).toBeGreaterThan(30);
  for (const file of files) {
    // Pages as the worker asks for them: without .html, as hosts serve them.
    const address = { 'index.html': '', 'reader.html': 'reader' }[file] ?? file;
    const body = await (await request.get('/mybooks/' + address)).body();
    expect(require('crypto').createHash('sha256').update(body).digest('hex'), file).toBe(hashes[file]);
  }
});

test('a new version with a file that isn\'t its own isn\'t installed; once the file is right, it is', async ({ page }) => {
  test.setTimeout(60000);
  const db = path.join(BUILT_APP, 'js', 'db.js');
  const goodDb = fs.readFileSync(db, 'utf8');
  try {
    await openWithWorker(page);
    // The host still serves an old db.js while the new sw.js is already out.
    fs.writeFileSync(BUILT_SW, withVersion('v9.9.9'));
    fs.writeFileSync(db, goodDb + '\n// an older copy\n');
    await askForUpdate(page).catch(() => {});
    // 3 tries, 2 seconds apart, then the install fails.
    await expect.poll(() => page.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      return Boolean(r.installing);
    }), { timeout: 15000 }).toBe(false);
    expect(await page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration()).waiting))).toBe(false);
    await expect(page.locator('#updateBar')).toBeHidden();
    expect(await page.evaluate(() => caches.keys())).not.toContain('mybooks-v9.9.9');

    fs.writeFileSync(db, goodDb);
    await askForUpdate(page);
    await expect(page.locator('#updateBar')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#updateDetail')).toHaveText('v9.9.9 is ready.');
  } finally {
    fs.writeFileSync(db, goodDb);
  }
});

test('an older version waiting (the host briefly serving the old sw.js) isn\'t offered', async ({ page }) => {
  await openWithWorker(page);
  fs.writeFileSync(BUILT_SW, withVersion('v1.0.0'));
  await askForUpdate(page);
  await page.waitForFunction(async () => Boolean((await navigator.serviceWorker.getRegistration()).waiting));
  await page.waitForTimeout(500);
  await expect(page.locator('#updateBar')).toBeHidden();
});

test('the off switch removes the worker and its caches, and the app still opens', async ({ page }) => {
  await openWithWorker(page);
  fs.writeFileSync(BUILT_SW, fs.readFileSync(OFF_SWITCH, 'utf8'));
  await askForUpdate(page);
  await expect.poll(() => page.evaluate(async () => (await caches.keys()).every((k) => !k.startsWith('mybooks-'))
    && (await navigator.serviceWorker.getRegistrations()).length === 0)).toBe(true);
  await page.reload();
  await expect(page.locator('#listContent')).toContainText('No books yet');
});

test('the manifest and its icons are served', async ({ request }) => {
  const res = await request.get('/mybooks/manifest.webmanifest');
  expect(res.ok()).toBe(true);
  const manifest = await res.json();
  expect(manifest.name).toBe('My Books');
  for (const src of manifest.icons.map((i) => i.src).concat('icons/icon-180.png')) {
    const icon = await request.get('/mybooks/' + src);
    expect(icon.ok(), src).toBe(true);
    expect(icon.headers()['content-type']).toBe('image/png');
  }
});

test('support opens offline on a narrow screen and keeps a draft without invoking Mail', async ({ page, context }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await openWithWorker(page);
  await context.setOffline(true);
  await page.reload();
  await page.locator('#navSettings').click();
  await page.locator('#supportOpen').click();
  await page.locator('#supportCreate').click();
  await expect(page.locator('#supportName')).toBeFocused();
  await page.locator('#supportDetails').fill('How can I make the text larger?');
  await page.locator('#supportBack').click();
  await page.locator('#supportOpen').click();
  await expect(page.locator('#supportDetails')).toHaveValue('How can I make the text larger?');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await context.setOffline(false);
});

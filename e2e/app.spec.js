/**
 * e2e/app.spec.js
 * Real-browser checks that jsdom can't make: the Content Security Policy,
 * covers loading as images, refusing to run inside a frame, the upgrade of
 * a version-1 library in a real IndexedDB, and an upgrade held up by
 * another tab.
 */
const { test, expect } = require('@playwright/test');

// These tests fake Open Library per page; a service worker's own requests
// would go past those fakes, so it stays off here (offline.spec.js has it on).
test.use({ serviceWorkers: 'block' });

// A 1x1 PNG, served for every faked cover.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

/** Records console errors, uncaught exceptions and CSP violations on a page. */
async function watchProblems(page) {
  const problems = [];
  // The browser asks for /favicon.ico on its own; the site has none, and that
  // 404 says nothing about the page. Every other failed request counts.
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().endsWith('/favicon.ico')) problems.push(`HTTP ${r.status()}: ${r.url()}`); });
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) problems.push('console: ' + m.text()); });
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  return problems;
}

/** Fakes Open Library: one search result for Dune, its work record, and covers. */
async function fakeOpenLibrary(page) {
  await page.route('https://openlibrary.org/search.json**', (route) => route.fulfill({
    json: { docs: [{ title: 'Dune', author_name: ['Frank Herbert'], subject: ['Science Fiction'], cover_i: 123, key: '/works/OL1W' }] },
  }));
  await page.route('https://openlibrary.org/works/**', (route) => route.fulfill({
    json: { description: 'A desert planet, noble houses and the spice that holds the universe together.' },
  }));
  await page.route('https://covers.openlibrary.org/**', (route) => route.fulfill({ contentType: 'image/png', body: PNG }));
}

test('the app starts with no errors or policy violations', async ({ page }) => {
  const problems = await watchProblems(page);
  await page.goto('/mybooks/');
  await expect(page.locator('#versionLink')).toHaveText(/^v\d/);
  await expect(page.locator('#listContent')).toContainText('No books yet');
  expect(problems).toEqual([]);
});

test('a book added from a search shows its cover', async ({ page }) => {
  const problems = await watchProblems(page);
  await fakeOpenLibrary(page);
  await page.goto('/mybooks/');
  await page.locator('#navAdd').click();
  await page.locator('#addSearchTitle').fill('Dune');
  await page.locator('#addSearchBtn').click();
  await page.locator('#addMatchResults .match-item').first().click();
  await page.locator('#previewAddBtn').click();

  const cover = page.locator('#listContent .row .cover').first();
  await expect(cover).toHaveCSS('background-image', /covers\.openlibrary\.org\/b\/id\/123-L\.jpg/);
  // The image itself loaded under the policy (img-src), not just the CSS value.
  const loaded = await page.evaluate(() => new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 0);
    img.onerror = () => resolve(false);
    img.src = 'https://covers.openlibrary.org/b/id/123-L.jpg';
  }));
  expect(loaded).toBe(true);
  expect(problems).toEqual([]);
});

/**
 * Opens the database as v1.6 did, from a page on the same origin (the
 * landing page; Playwright's evaluate isn't bound by its CSP). With books,
 * it creates and fills a version-1 library and closes it; with keepOpen it
 * holds the connection open, like an old tab, and never lets go.
 */
async function openV1Library(page, books, keepOpen) {
  await page.goto('/');
  await page.evaluate(([list, hold]) => new Promise((resolve, reject) => {
    const req = indexedDB.open('book_library', 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore('books', { keyPath: 'id', autoIncrement: true });
      ['title', 'author', 'category', 'status'].forEach((n) => store.createIndex(n, n, { unique: false }));
      list.forEach((b) => store.add(b));
    };
    req.onsuccess = () => { if (!hold) req.result.close(); else window.oldTab = req.result; resolve(); };
    req.onerror = () => reject(req.error);
  }), [books, keepOpen]);
}

test('a version-1 library upgrades: backup offered once, statuses mapped, books kept', async ({ page }) => {
  const problems = await watchProblems(page);
  await openV1Library(page, [
    { title: 'Dune', author: 'Frank Herbert', status: 'To Read', source: 'Kindle', rating: 5, coverUrl: '' },
    { title: 'Sapiens', author: 'Yuval Noah Harari', status: 'Shelved', source: ['Library', 'Personal'], coverUrl: '' },
    { title: 'Emma', author: 'Jane Austen', status: 'Waiting', source: 'Library', coverUrl: '' },
  ], false);
  await page.goto('/mybooks/');
  await expect(page.locator('#sheetTitle')).toHaveText('Back up your library first');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Back Up Now' }).click();
  expect((await download).suggestedFilename()).toMatch(/^mybooks-backup-\d{4}-\d{2}-\d{2}\.json$/);

  await page.getByRole('button', { name: 'Continue Upgrade' }).click();
  await expect(page.locator('.section-header[data-status="Next Up"] .count')).toHaveText('1');
  await expect(page.locator('.section-header[data-status="Unread"] .count')).toHaveText('2');
  await expect(page.locator('#listContent')).toContainText('Sapiens');
  await expect(page.locator('#sheet')).toBeHidden();

  await page.reload();
  await expect(page.locator('#listContent')).toContainText('Dune');
  await expect(page.locator('#sheet')).toBeHidden();
  expect(problems).toEqual([]);
});

test('version 2 EPUB files move to a separate store with their positions preserved', async ({ page }) => {
  const problems = await watchProblems(page);
  await page.goto('/');
  await page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('book_library', 2);
    req.onupgradeneeded = () => {
      const books = req.result.createObjectStore('books', { keyPath: 'id', autoIncrement: true });
      const copies = req.result.createObjectStore('epubs', { keyPath: 'bookId' });
      const hash = 'b'.repeat(64);
      const stamp = '2026-01-01T00:00:00.000Z';
      books.add({ id: 1, uid: 'volume-1', title: 'Volume One', author: 'Test', status: 'Reading', modifiedAt: stamp,
        epubHash: hash, epubName: 'book.epub', epubSize: 3, coverUrl: '' });
      copies.add({ bookId: 1, bytes: new Uint8Array([1, 2, 3]).buffer, name: 'book.epub', size: 3, hash,
        cfi: 'epubcfi(/6/4)', fraction: 0.42, chapter: 'Chapter 1', positionAt: stamp });
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  }));
  await page.goto('/mybooks/');
  await expect(page.locator('#sheetTitle')).toHaveText('Back up your library first');
  await page.getByRole('button', { name: 'Continue Without a Backup' }).click();
  await expect(page.locator('#listContent')).toContainText('Volume One');
  const result = await page.evaluate(async () => {
    const { copies } = await window.db.snapshot();
    const copy = await window.db.getEpub(1);
    return [copies[0].hasFile, 'bytes' in copies[0], copies[0].fraction, Array.from(new Uint8Array(copy.bytes))];
  });
  expect(result).toEqual([true, false, 0.42, [1, 2, 3]]);
  await page.reload();
  await expect(page.locator('#listContent')).toContainText('Volume One');
  await expect(page.locator('#sheet')).toBeHidden();
  expect(problems).toEqual([]);
});

test('an older tab holding the library open: "Close other My Books tabs", then the upgrade carries on', async ({ page, context }) => {
  const oldTab = await context.newPage();
  await openV1Library(oldTab, [], true);
  await page.goto('/mybooks/');
  await expect(page.locator('#sheetTitle')).toHaveText('Close other My Books tabs');
  await oldTab.evaluate(() => window.oldTab.close());
  await expect(page.locator('#sheet')).toBeHidden();
  await expect(page.locator('#listContent')).toContainText('No books yet');
});

test('a tab opened while another waits to upgrade says "Close other My Books tabs" instead of staying blank', async ({ page, context }) => {
  const oldTab = await context.newPage();
  await openV1Library(oldTab, [], true);
  const waiting = await context.newPage();
  await waiting.goto('/mybooks/');
  await expect(waiting.locator('#sheetTitle')).toHaveText('Close other My Books tabs');
  // This tab's open is queued behind the waiting upgrade: no blocked event reaches it.
  await page.goto('/mybooks/');
  await expect(page.locator('#sheetTitle')).toHaveText('Close other My Books tabs', { timeout: 6000 });
  await expect(page.locator('#sheet')).toBeVisible();
  await oldTab.evaluate(() => window.oldTab.close());
  await expect(page.locator('#sheet')).toBeHidden({ timeout: 6000 });
  await expect(page.locator('#listContent')).toContainText('No books yet');
});

test('the browser refuses to show the app inside another page (frame-ancestors header)', async ({ page, baseURL }) => {
  await page.setContent(`<iframe src="${baseURL}/mybooks/" width="400" height="300"></iframe>`);
  await page.waitForTimeout(1000);
  const frame = page.frames().find((f) => f !== page.mainFrame());
  expect(await frame.evaluate(() => document.title).catch(() => '')).not.toContain('My Books');
});

test('a copy served without the headers refuses to run inside another page itself', async ({ page, baseURL }) => {
  await page.route(`${baseURL}/mybooks/`, async (route) => {
    const response = await route.fetch();
    const headers = { ...response.headers() };
    delete headers['content-security-policy'];
    await route.fulfill({ response, headers });
  });
  await page.setContent(`<iframe src="${baseURL}/mybooks/" width="400" height="300"></iframe>`);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('body')).toContainText("can't run inside another page");
});

// The website: the landing page and its text pages, each a folder served without a redirect.
const WEBSITE = ['/', '/guide/', '/privacy/', '/security/', '/limitations/'];

for (const address of WEBSITE) {
  test(`the website page ${address} loads with no errors or policy violations, and its links to the site resolve`, async ({ page, request }) => {
    const problems = await watchProblems(page);
    const response = await page.goto(address);
    expect(response.status()).toBe(200);
    expect(response.request().redirectedFrom()).toBeNull();
    await expect(page.locator('h1')).toBeVisible();
    // Every link to this site, and each #section it names, without a redirect.
    const links = await page.$$eval('a[href^="/"], a[href^="#"]', (as) => as.map((a) => a.getAttribute('href')));
    for (const href of new Set(links)) {
      const [target, hash] = href.split('#');
      if (target) {
        const res = await request.get(target, { maxRedirects: 0 });
        expect(res.status(), `${address} → ${href}`).toBe(200);
      }
      if (hash) {
        const html = target ? await (await request.get(target)).text() : await page.content();
        expect(html.includes(`id="${hash}"`), `${address} → ${href}: #${hash} exists`).toBe(true);
      }
    }
    // Pictures are drawn in their own proportions (a height attribute without height: auto stretched them).
    const stretched = await page.$$eval('img', (imgs) => imgs.filter((i) => i.naturalWidth && Math.abs(i.clientWidth / i.clientHeight - i.naturalWidth / i.naturalHeight) > 0.02).map((i) => i.getAttribute('src')));
    expect(stretched, `${address}: pictures out of proportion`).toEqual([]);
    expect(problems).toEqual([]);
  });
}

// GoatCounter: one count per page, to mybooksfyi.goatcounter.com, with the
// path but never the query, and the page's own title (not a book's).
test('each page sends one count to GoatCounter, without its query or a book\'s title', async ({ page }) => {
  const counts = [];
  await page.route('https://mybooksfyi.goatcounter.com/**', (route) => {
    counts.push(new URL(route.request().url()));
    return route.fulfill({ status: 200, contentType: 'image/gif', body: '' });
  });
  // count.js never counts on localhost; the test allows it, as counting.js says.
  await page.addInitScript(() => { window.goatcounter = { allow_local: true }; });
  const visit = async (address, path, title, go = () => page.goto(address)) => {
    const before = counts.length;
    await go();
    await expect.poll(() => counts.length).toBe(before + 1);
    await page.waitForTimeout(500);
    expect(counts.length, address + ': one count').toBe(before + 1);
    const sent = counts[before];
    expect(sent.pathname).toBe('/count');
    expect(sent.searchParams.get('p')).toBe(path);
    expect(sent.searchParams.get('t')).toBe(title);
    expect(sent.searchParams.has('q'), address + ': no query sent').toBe(false);
    expect(sent.search.includes('book=') || sent.search.includes('secret'), address + ': nothing from the query').toBe(false);
  };
  await visit('/guide/?secret=1', '/guide/', 'Guide — My Books');
  await visit('/mybooks/?secret=1', '/mybooks/', 'My Books');
  await page.evaluate(() => db.addBook({ title: 'Claude test – delete me', author: 'Nobody', status: 'Unread' }));
  await visit('/mybooks/reader?book=1', '/mybooks/reader', 'My Books');
  // Coming back from the reader: the referring address loses its query
  // (as ‹ My Books does), so the browser sends the reader's address as the referrer.
  await visit('‹ My Books', '/mybooks/', 'My Books', () => page.evaluate(() => { location.href = './#book=1'; }));
  expect(counts.at(-1).searchParams.get('r')).toBe('http://localhost:4173/mybooks/reader');
});


test('a browser that refuses storage gets a page saying so, with Try Again, the Guide and Report a Problem', async ({ page }) => {
  await page.addInitScript(() => {
    IDBFactory.prototype.open = function open() { throw new DOMException('The user denied permission to access the database.', 'SecurityError'); };
  });
  await page.goto('/mybooks/');
  await expect(page.locator('.start-failure-title')).toHaveText('My Books can’t store your library in this browser');
  await expect(page.locator('.start-failure')).toContainText('Details: SecurityError');
  await expect(page.locator('.start-failure a', { hasText: 'Help in the Guide' })).toHaveAttribute('href', '../guide/#storage');
  await expect(page.locator('#startRetryBtn')).toBeVisible();
  const guide = await page.request.get('/guide/');
  expect(await guide.text()).toContain('id="storage"');
});

test('a failure nothing else caught shows "That didn’t finish" with what to do', async ({ page }) => {
  await page.goto('/mybooks/');
  await expect(page.locator('#versionLink')).toHaveText(/^v\d/);
  await page.evaluate(() => { setTimeout(() => Promise.reject(new DOMException('The operation failed.', 'UnknownError')), 0); });
  await expect(page.locator('#sheetTitle')).toHaveText('That didn’t finish');
  await expect(page.locator('#sheetBody')).toContainText('Details: UnknownError: The operation failed.');
});

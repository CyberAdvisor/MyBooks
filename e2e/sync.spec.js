/**
 * e2e/sync.spec.js
 * Gist sync in a real browser, two "devices" (two browser profiles, each
 * with its own storage) sharing one faked GitHub (fake-github.js): setting
 * up on each, a book added on one reaching the other, a deletion going the
 * other way, a reading position read on one opening the reader at that
 * place on the other (and not saved over by the page settling there), and two tabs of one device syncing one at a time. Real Web
 * Crypto, compression and Web Locks; GitHub's requests are routed to the
 * fake, preflights included.
 */
const { test, expect } = require('@playwright/test');
const { fakeGitHub } = require('./fake-github');
const { buildEpub } = require('./epub-fixture');

test.use({ serviceWorkers: 'block' });

const PASS = 'correct horse battery';

/** Records console errors and uncaught exceptions. */
function watchProblems(page) {
  const problems = [];
  page.on('console', (m) => {
    if (m.type() !== 'error' || m.text().startsWith('Failed to load resource')) return;
    // The browser blocking the test book's handlers is the reader's policy working.
    if (/^Executing inline event handler violates .*'script-src 'self''/.test(m.text())) return;
    problems.push('console: ' + m.text());
  });
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  return problems;
}

/** A new browser profile whose requests to GitHub reach the fake; changes sync after 50 ms. */
async function device(browser, gh) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route(/^https:\/\/(api\.github\.com|gist\.githubusercontent\.com)\//, async (route) => {
    const req = route.request();
    if (gh.down) { await route.abort('internetdisconnected'); return; }
    const r = gh.handle(req.method(), req.url(), await req.allHeaders(), req.postData());
    await route.fulfill({ status: r.status, headers: r.headers, body: r.body });
  });
  const page = await context.newPage();
  page.problems = watchProblems(page);
  await page.goto('/mybooks/');
  await expect(page.locator('#versionLink')).toHaveText(/^v\d/);
  await page.evaluate(() => { window.syncTiming.delayMs = 50; });
  return { context, page };
}

const addBook = (page, title, author) => page.evaluate(async ([t, a]) => {
  const id = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: t, author: a }));
  await window.renderListView();
  return id;
}, [title, author]);

async function setUpSync(page, token) {
  await page.locator('#navSettings').click();
  await page.locator('#syncSetupRow').click();
  await page.locator('#syncTokenInput').fill(token);
  await page.locator('#syncPassInput').fill(PASS);
  await page.locator('#syncPassAgainInput').fill(PASS);
  await page.locator('#syncTurnOnBtn').click();
  await expect(page.locator('#syncView')).toHaveClass(/active/);
}

const rowTitles = (page) => page.locator('#listContent .row-title');
const toLibrary = (page) => page.evaluate(() => window.goToLibrary());

test('two devices: setting up joins their libraries; an addition and a deletion travel both ways', async ({ browser }) => {
  const gh = fakeGitHub();
  const a = await device(browser, gh);
  await addBook(a.page, 'Dune', 'Frank Herbert');
  await setUpSync(a.page, gh.token);
  await expect(a.page.locator('#syncLineText')).toHaveText(/^Synced /);
  expect(gh.gists.size).toBe(1);
  expect(Array.from(gh.gists.values())[0].content).not.toContain('Dune');

  const b = await device(browser, gh);
  await addBook(b.page, 'Emma', 'Jane Austen');
  await setUpSync(b.page, gh.token);
  await expect(b.page.locator('#sheetTitle')).toHaveText('Sync is on');
  await b.page.locator('#sheetButtons button', { hasText: 'Done' }).click();
  await toLibrary(b.page);
  await expect(rowTitles(b.page)).toHaveText(['Dune', 'Emma']);

  // A taps its sync line ("Synced …"), which syncs now.
  await toLibrary(a.page);
  await a.page.locator('#syncLine').click();
  await expect(rowTitles(a.page)).toHaveText(['Dune', 'Emma']);

  // Added on A: written by itself a moment later, then reaches B.
  await addBook(a.page, 'Hyperion', 'Dan Simmons');
  await expect.poll(async () => (await a.page.locator('#syncLineText').textContent())).toMatch(/^Synced /);
  await expect.poll(() => gh.calls.filter((c) => c.startsWith('PATCH')).length).toBeGreaterThan(1);
  await b.page.locator('#syncLine').click();
  await expect(rowTitles(b.page)).toHaveText(['Dune', 'Emma', 'Hyperion']);

  // Deleted on B: gone from A after its next sync.
  await b.page.locator('.row', { hasText: 'Dune' }).locator('.row-title').click();
  b.page.once('dialog', (d) => d.accept());
  await b.page.locator('#deleteBookBtn').click();
  await expect(rowTitles(b.page)).toHaveText(['Emma', 'Hyperion']);
  await b.page.waitForTimeout(300);
  await a.page.locator('#syncLine').click();
  await expect(rowTitles(a.page)).toHaveText(['Emma', 'Hyperion']);

  expect(a.page.problems).toEqual([]);
  expect(b.page.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

test('a change made offline syncs by itself once GitHub can be reached, even without the back-online event, and the line never says Synced meanwhile', async ({ browser }) => {
  const gh = fakeGitHub();
  const a = await device(browser, gh);
  await addBook(a.page, 'Dune', 'Frank Herbert');
  await setUpSync(a.page, gh.token);
  await toLibrary(a.page);
  await expect(a.page.locator('#syncLineText')).toHaveText(/^Synced /);
  const before = gh.calls.filter((c) => c.startsWith('PATCH')).length;

  // Offline as iOS can leave it: navigator.onLine false, and no "online" event when it comes back.
  await a.page.evaluate(() => {
    window.fakeOnline = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => window.fakeOnline });
    window.syncTiming.retryMs = 1500;
  });
  gh.down = true;
  await addBook(a.page, 'Hyperion', 'Dan Simmons');
  await expect(a.page.locator('#syncLineText')).toHaveText('Offline · will sync');

  await a.page.evaluate(() => { window.fakeOnline = true; window.renderSync(); });
  gh.down = false;
  await expect(a.page.locator('#syncLineText')).toHaveText('Not synced yet');
  await expect.poll(() => gh.calls.filter((c) => c.startsWith('PATCH')).length, { timeout: 8000 }).toBeGreaterThan(before);
  await expect(a.page.locator('#syncLineText')).toHaveText(/^Synced /);

  const b = await device(browser, gh);
  await setUpSync(b.page, gh.token);
  await b.page.locator('#sheetButtons button', { hasText: 'Done' }).click();
  await toLibrary(b.page);
  await expect(rowTitles(b.page)).toHaveText(['Dune', 'Hyperion']);

  expect(a.page.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

/** Opens a book's page and gives it the test EPUB (Add EPUB… or Find…). */
async function giveEpub(page, id) {
  await toLibrary(page);
  await page.locator(`.row[data-book-id="${id}"] .row-title`).click();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#epubPickBtn').click();
  await (await chooser).setFiles({ name: 'a-test-book.epub', mimeType: 'application/epub+zip', buffer: buildEpub() });
  await expect(page.locator('#epubRow .field-value')).toHaveText('On this device');
}

test('edits to different fields of one book on two devices both survive: a status changed offline and an EPUB linked later elsewhere', async ({ browser }) => {
  const gh = fakeGitHub();
  const a = await device(browser, gh);
  await addBook(a.page, 'Dune', 'Frank Herbert');
  // Stored as an older My Books stored it: no field times.
  await a.page.evaluate(async () => {
    const records = (await window.db.getAllRecords()).map((r) => { const c = Object.assign({}, r); delete c.fieldTimes; return c; });
    await window.db.putRecords(records);
  });
  await setUpSync(a.page, gh.token);
  const b = await device(browser, gh);
  await setUpSync(b.page, gh.token);
  await b.page.locator('#sheetButtons button', { hasText: 'Done' }).click();
  await toLibrary(b.page);
  await expect(rowTitles(b.page)).toHaveText(['Dune']);

  // A, offline: Dune → Next Up.
  await toLibrary(a.page);
  await a.context.setOffline(true);
  await a.page.locator('.row', { hasText: 'Dune' }).getByRole('button', { name: 'Next Up' }).click();
  await expect(a.page.locator('#syncLineText')).toHaveText('Offline · will sync');
  await a.page.waitForTimeout(50);

  // B, later: links Dune's EPUB, and syncs.
  const idB = await b.page.evaluate(async () => (await window.db.getAllBooks())[0].id);
  const before = writes(gh);
  await giveEpub(b.page, idB);
  await expect.poll(() => writes(gh)).toBeGreaterThan(before);

  // A comes back: both changes, on both devices.
  await a.context.setOffline(false);
  const dune = (page) => page.evaluate(async () => { const d = (await window.db.getAllBooks())[0]; return [d.status, Boolean(d.epubHash)]; });
  await expect.poll(() => dune(a.page)).toEqual(['Next Up', true]);
  await toLibrary(b.page);
  await b.page.locator('#syncLine').click();
  await expect.poll(() => dune(b.page)).toEqual(['Next Up', true]);

  expect(a.page.problems).toEqual([]);
  expect(b.page.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

/** Opens the reader on a book and waits until it shows a place. */
async function openReader(page, id) {
  await page.goto(`/mybooks/reader?book=${id}`);
  await page.waitForFunction(() => window.readerView && window.readerView.lastLocation && window.readerView.lastLocation.cfi);
}
const place = (page) => page.evaluate(() => window.readerView.lastLocation.cfi);
const writes = (gh) => gh.calls.filter((c) => c.startsWith('PATCH')).length;

test('reading positions travel: the reader syncs after page turns, and opens at the newer place on the other device', async ({ browser }) => {
  test.setTimeout(60000);
  const gh = fakeGitHub();
  const a = await device(browser, gh);
  const aId = await addBook(a.page, 'A Test Book', 'Claude Test');
  await giveEpub(a.page, aId);
  await setUpSync(a.page, gh.token);
  const b = await device(browser, gh);
  await setUpSync(b.page, gh.token);
  await b.page.locator('#sheetButtons button', { hasText: 'Done' }).click();
  const bId = await b.page.evaluate(() => window.db.getAllBooks().then((books) => books[0].id));
  await giveEpub(b.page, bId); // Find… with the same file

  // Advance only the reader's minute timer. Other timeouts run normally.
  await a.page.addInitScript(() => {
    const original = window.setTimeout;
    window.minuteTimers = [];
    window.setTimeout = (fn, ms, ...args) => {
      if (ms === 60000) window.minuteTimers.push(fn);
      return original(fn, ms, ...args);
    };
  });
  // Opening the reader runs its own sync. Its snapshot can include an
  // immediate local save, so measure the minute timer after it finishes.
  const lastSync = () => a.page.evaluate(async () => (await window.db.getSyncSettings()).lastSynced);
  const previous = await lastSync();
  await openReader(a.page, aId);
  await expect.poll(lastSync).not.toBe(previous);
  const before = writes(gh);
  const opened = await place(a.page);
  await a.page.keyboard.press('ArrowRight');
  await expect.poll(() => place(a.page)).not.toBe(opened);
  await a.page.keyboard.press('ArrowRight');
  await a.page.waitForTimeout(800);
  const first = await place(a.page);
  expect(writes(gh)).toBe(before);
  expect(await a.page.evaluate(() => window.minuteTimers.length)).toBe(1);
  await a.page.evaluate(() => window.minuteTimers.shift()());
  await expect.poll(() => writes(gh), { timeout: 10000 }).toBeGreaterThan(before);

  // B's reader opens there (B's Library synced as it opened).
  await b.page.goto('/mybooks/');
  await expect(b.page.locator('#syncLineText')).toHaveText(/^Synced /);
  await openReader(b.page, bId);
  await expect.poll(() => place(b.page)).toBe(first);

  // The page settling or reflowing (here a narrower window) isn't a page turn: B keeps the place it was given.
  const given = await b.page.evaluate((id) => window.db.getEpub(id).then((c) => c.positionAt), bId);
  const size = b.page.viewportSize();
  await b.page.setViewportSize({ width: 700, height: 600 });
  await expect.poll(() => place(b.page)).not.toBe(first);
  await b.page.waitForTimeout(800);
  expect(await b.page.evaluate((id) => window.db.getEpub(id).then((c) => c.positionAt), bId)).toBe(given);
  await b.page.setViewportSize(size); // as wide as A again, so the same place shows the same pages

  // A reads on; B, reopening its reader without its Library, is taken to the newer place by the reader's own sync.
  const again = writes(gh);
  await a.page.keyboard.press('ArrowRight');
  await expect.poll(() => place(a.page)).not.toBe(first);
  await a.page.waitForTimeout(800);
  const second = await place(a.page);
  await a.page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await expect.poll(() => writes(gh), { timeout: 10000 }).toBeGreaterThan(again);
  await a.page.waitForTimeout(250);
  const idle = gh.calls.length;
  await a.page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await a.page.waitForTimeout(250);
  expect(gh.calls.length).toBe(idle);
  await openReader(b.page, bId);
  await expect.poll(() => place(b.page), { timeout: 10000 }).toBe(second);
  expect(await b.page.evaluate((id) => window.db.getEpub(id).then((c) => c.cfi), bId)).toBe(second);

  expect(a.page.problems).toEqual([]);
  expect(b.page.problems).toEqual([]);
  await a.context.close();
  await b.context.close();
});

test('two tabs of one device sync one at a time', async ({ browser }) => {
  const gh = fakeGitHub();
  const a = await device(browser, gh);
  await setUpSync(a.page, gh.token);
  const second = await a.context.newPage();
  await second.goto('/mybooks/');
  await expect(second.locator('#syncLineText')).toHaveText(/^Synced /);
  // While the first tab holds the sync lock, the second tab's sync waits for it.
  await Promise.all([
    a.page.evaluate(() => window.navigator.locks.request('mybooks-sync', () => new Promise((r) => setTimeout(r, 300)))),
    second.evaluate(async () => {
      await new Promise((r) => setTimeout(r, 50));
      const started = Date.now();
      await window.runSync({ manual: true });
      window.__waited = Date.now() - started;
    }),
  ]);
  expect(await second.evaluate(() => window.__waited)).toBeGreaterThanOrEqual(200);
  await a.context.close();
});

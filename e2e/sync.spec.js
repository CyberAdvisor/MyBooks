/**
 * e2e/sync.spec.js
 * Gist sync in a real browser, two "devices" (two browser profiles, each
 * with its own storage) sharing one faked GitHub (fake-github.js): setting
 * up on each, a book added on one reaching the other, a deletion going the
 * other way, and two tabs of one device syncing one at a time. Real Web
 * Crypto, compression and Web Locks; GitHub's requests are routed to the
 * fake, preflights included.
 */
const { test, expect } = require('@playwright/test');
const { fakeGitHub } = require('./fake-github');

test.use({ serviceWorkers: 'block' });

const PASS = 'correct horse battery';

/** Records console errors and uncaught exceptions. */
function watchProblems(page) {
  const problems = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) problems.push('console: ' + m.text());
  });
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  return problems;
}

/** A new browser profile whose requests to GitHub reach the fake; changes sync after 50 ms. */
async function device(browser, gh) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route(/^https:\/\/(api\.github\.com|gist\.githubusercontent\.com)\//, async (route) => {
    const req = route.request();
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

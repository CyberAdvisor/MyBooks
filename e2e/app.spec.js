/**
 * e2e/app.spec.js
 * Real-browser checks that jsdom can't make: the Content Security Policy,
 * covers loading as images, and refusing to run inside a frame.
 */
const { test, expect } = require('@playwright/test');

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
  await expect(page.locator('#libraryVersion')).toHaveText(/^v\d/);
  await expect(page.locator('#listContent')).toContainText('No books yet');
  expect(problems).toEqual([]);
});

test('a book added from a search shows its cover', async ({ page }) => {
  const problems = await watchProblems(page);
  await fakeOpenLibrary(page);
  await page.goto('/mybooks/');
  await page.locator('#tabAdd').click();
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

test('the app refuses to run inside another page', async ({ page, baseURL }) => {
  await page.setContent(`<iframe src="${baseURL}/mybooks/" width="400" height="300"></iframe>`);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('body')).toContainText("can't run inside another page");
});

test('the landing page loads with no errors or policy violations', async ({ page }) => {
  const problems = await watchProblems(page);
  await page.goto('/');
  await expect(page.locator('h1')).toBeVisible();
  expect(problems).toEqual([]);
});

/**
 * e2e/reader.spec.js
 * The EPUB reader in a real browser: an EPUB added on its Book page opens
 * in the reader at the right place, its scripts don't run, pages turn with
 * the arrow keys and a tap, the reading settings reach the book's pages
 * and are kept, the last page offers Mark Read, and ‹ My Books returns to
 * the Book page. The book is built by epub-fixture.js.
 */
const { test, expect } = require('@playwright/test');
const { buildEpub } = require('./epub-fixture');

// Each test starts from an empty library; the worker is tested in offline.spec.js.
test.use({ serviceWorkers: 'block' });

const EPUB = buildEpub();

/**
 * Records console errors and uncaught exceptions, book pages included. The
 * browser's notes that it blocked the test book's handlers (when the page
 * is read, before they are removed) are the policy working, not a problem.
 */
function watchProblems(page) {
  const problems = [];
  page.on('console', (m) => {
    // The browser asks for /favicon.ico on its own; the site has none.
    if (m.type() !== 'error' || m.text().startsWith('Failed to load resource')) return;
    if (/^Executing inline event handler violates .*'script-src 'self''/.test(m.text())) return;
    problems.push('console: ' + m.text());
  });
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  return problems;
}

/** Adds a book, gives it the test EPUB through Add EPUB… on its Book page, and returns its id. */
async function addBookWithEpub(page, status) {
  await page.goto('/mybooks/');
  await expect(page.locator('#versionLink')).toHaveText(/^v\d/);
  const id = await page.evaluate(async (s) => {
    const newId = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'A Test Book', author: 'Claude Test', status: s }));
    await window.renderListView();
    return newId;
  }, status);
  await page.locator(`.row[data-book-id="${id}"] .row-title`).click();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#epubPickBtn').click();
  await (await chooser).setFiles({ name: 'a-test-book.epub', mimeType: 'application/epub+zip', buffer: EPUB });
  await expect(page.locator('#epubRow .field-value')).toHaveText('On this device');
  return id;
}

/** Waits until the reader shows the book and has a position. */
async function waitForBook(page) {
  await page.waitForFunction(() => window.readerView && window.readerView.lastLocation && window.readerView.lastLocation.cfi);
  await expect(page.locator('#readerFoot')).toContainText('%');
}

test('Add from EPUB fills a new book from the file: title, author, description and cover', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/mybooks/');
  await expect(page.locator('#versionLink')).toHaveText(/^v\d/);
  await page.locator('#navAdd').click();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#addEpubBtn').click();
  await (await chooser).setFiles({ name: 'a-test-book.epub', mimeType: 'application/epub+zip', buffer: EPUB });
  await expect(page.locator('#editTitle')).toHaveValue('A Test Book');
  await expect(page.locator('#editAuthor')).toHaveValue('Claude Test');
  await expect(page.locator('#editSynopsis')).toHaveValue('A small book for tests.');
  const book = await page.evaluate(() => window.db.getAllBooks().then((books) => books[0]));
  expect([book.status, book.source, book.epubName]).toEqual(['Unread', '', 'a-test-book.epub']);
  expect(book.coverUrl).toMatch(/^data:image\/jpeg;base64,/);
  await page.locator('#editDoneBtn').click();
  await expect(page.locator('#epubRow .field-value')).toHaveText('On this device');
  expect(problems).toEqual([]);
});

// The theme's background on <html>, <body> and the top bar, and in theme-color:
// Safari on iPhone tints its top and bottom bars from these.
for (const [theme, colour] of [['dark', 'rgb(0, 0, 0)'], ['light', 'rgb(251, 250, 247)']]) {
  test(`a saved ${theme} theme is on the page before the reader's script runs: page, body, top bar and theme-color`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem('mybooks_reader_settings', JSON.stringify({ theme: t })), theme);
    // Without reader.js the page shows only what the <head> script did.
    await page.route('**/js/reader.js*', (route) => route.abort());
    await page.goto('/mybooks/reader?book=1');
    await expect(page.locator('html')).toHaveClass(new RegExp(`theme-${theme}`));
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', colour);
    const bg = await page.evaluate(() => [document.documentElement, document.body, document.querySelector('.reader-bar')]
      .map((node) => getComputedStyle(node).backgroundColor));
    expect(bg).toEqual([colour, colour, colour]);
  });
}

const fraction = (page) => page.evaluate(() => window.readerView.lastLocation.fraction);

test('Read Now opens the EPUB in the reader; its scripts don\'t run; arrow keys turn pages; the place is kept', async ({ page }) => {
  const problems = watchProblems(page);
  const id = await addBookWithEpub(page, 'Next Up');
  const redirected = [];
  page.on('request', (r) => { if (r.redirectedFrom()) redirected.push(r.redirectedFrom().url()); });
  await page.locator('#detailBookActions button[data-action="Read Now"]').click();
  await expect(page).toHaveURL(new RegExp(`/mybooks/reader\\?book=${id}$`));
  expect(redirected).toEqual([]); // opened at the address the host serves as is
  await waitForBook(page);
  await expect(page.locator('#readerTitle')).toHaveText('A Test Book');
  await expect(page.locator('#readerFoot')).toHaveText(/^Chapter 1 · \d+%$/);

  // Nothing in the book ran: not its script element, script file, handler or link.
  const bookFrame = page.frames().find((f) => f.url().startsWith('blob:'));
  expect(bookFrame).toBeTruthy();
  expect(await bookFrame.evaluate(() => document.querySelectorAll('script, [onerror]').length)).toBe(0);
  await bookFrame.evaluate(() => { const a = document.getElementById('bad'); if (a) a.click(); });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.bookScriptRan)).toBeUndefined();

  const start = await fraction(page);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => fraction(page)).toBeGreaterThan(start);
  const cfi = await page.evaluate(() => window.readerView.lastLocation.cfi);
  await expect.poll(() => page.evaluate((bookId) => window.db.getEpub(bookId).then((c) => c && c.cfi), id)).toBe(cfi);

  await page.reload();
  await waitForBook(page);
  expect(await page.evaluate(() => window.readerView.lastLocation.cfi)).toBe(cfi);
  expect(problems).toEqual([]);
});

test('Read Now on a book whose linked EPUB isn\'t here opens the file picker, then the reader with the picked file', async ({ page }) => {
  const problems = watchProblems(page);
  const id = await addBookWithEpub(page, 'Reading');
  await page.evaluate(async (bookId) => { await window.db.removeEpubCopy(bookId); await window.renderDetailView(); }, id);
  await expect(page.locator('#epubRow .field-value')).toHaveText('Not on this deviceFind…');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#detailBookActions button[data-action="Read Now"]').click();
  await (await chooser).setFiles({ name: 'a-test-book.epub', mimeType: 'application/epub+zip', buffer: EPUB });
  await expect(page).toHaveURL(new RegExp(`/mybooks/reader\\?book=${id}$`));
  await waitForBook(page);
  await expect(page.locator('#readerTitle')).toHaveText('A Test Book');
  expect(problems).toEqual([]);
});

test('on a phone-width page, a box the book makes 550 pixels wide stays inside the page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = await addBookWithEpub(page, 'Next Up');
  await page.goto(`/mybooks/reader?book=${id}`);
  await waitForBook(page);
  const bookFrame = page.frames().find((f) => f.url().startsWith('blob:'));
  const widths = await bookFrame.evaluate(() => ({
    box: document.getElementById('wide').getBoundingClientRect().width,
    text: document.querySelector('body > p').getBoundingClientRect().width,
  }));
  expect(widths.text).toBeLessThan(400);
  expect(widths.box).toBeLessThanOrEqual(widths.text + 1);
});

test('a tap on the right third turns the page forward; the left third goes back', async ({ page }) => {
  const id = await addBookWithEpub(page, 'Reading');
  await page.goto(`/mybooks/reader?book=${id}`);
  await waitForBook(page);
  const box = await page.locator('#readerBook').boundingBox();
  const start = await fraction(page);
  await page.mouse.click(box.x + box.width * 0.85, box.y + box.height / 2);
  await expect.poll(() => fraction(page)).toBeGreaterThan(start);
  await page.waitForTimeout(500); // let the page-turn finish: a tap during it is ignored
  const after = await fraction(page);
  await page.mouse.click(box.x + box.width * 0.15, box.y + box.height / 2);
  await expect.poll(() => fraction(page)).toBeLessThan(after);
});

test('reading settings reach the book\'s pages and are kept for the next book opened', async ({ page }) => {
  const id = await addBookWithEpub(page, 'Reading');
  await page.goto(`/mybooks/reader?book=${id}`);
  await waitForBook(page);
  const bookStyle = () => page.frames().find((f) => f.url().startsWith('blob:')).evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return { size: cs.fontSize, bg: getComputedStyle(document.body).backgroundColor };
  });
  expect(await bookStyle()).toEqual({ size: '18px', bg: 'rgb(251, 250, 247)' });

  await page.locator('#readerSettingsBtn').click();
  await page.locator('#fontLarger').click();
  await page.locator('[data-setting="theme"] [data-value="dark"]').click();
  await expect(page.locator('#fontSizeValue')).toHaveText('20');
  await expect.poll(bookStyle).toEqual({ size: '20px', bg: 'rgb(0, 0, 0)' });
  await expect(page.locator('html')).toHaveClass(/theme-dark/);
  // The browser's own bar (Safari's) follows the theme.
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#000000');
  await page.locator('[data-setting="theme"] [data-value="light"]').click();
  await expect(page.locator('html')).toHaveClass(/theme-light/);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#FBFAF7');
  await page.locator('[data-setting="theme"] [data-value="dark"]').click();
  await page.locator('#readerSettingsDone').click();

  await page.reload();
  await waitForBook(page);
  await expect.poll(bookStyle).toEqual({ size: '20px', bg: 'rgb(0, 0, 0)' });
});

test('the last page offers Mark Read, which sets Status Read and Finished', async ({ page }) => {
  const id = await addBookWithEpub(page, 'Reading');
  await page.goto(`/mybooks/reader?book=${id}`);
  await waitForBook(page);
  await expect(page.locator('#readerFinished')).toBeHidden();
  await page.evaluate(() => window.readerView.goTo(2));
  for (let i = 0; i < 40 && !(await page.locator('#readerFinished').isVisible()); i++) {
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(150);
  }
  await expect(page.locator('#readerFinished')).toBeVisible();
  await page.locator('#readerMarkRead').click();
  await expect.poll(() => page.evaluate((bookId) => window.db.getBook(bookId).then((b) => [b.status, Boolean(b.finished)]), id)).toEqual(['Read', true]);
});

test('‹ My Books returns to the Book page; a book without its EPUB here says so', async ({ page }) => {
  const id = await addBookWithEpub(page, 'Reading');
  await page.goto(`/mybooks/reader?book=${id}`);
  await waitForBook(page);
  await page.locator('#readerBack').click();
  await expect(page.locator('#detailView')).toHaveClass(/active/);
  await expect(page.locator('#detailTitle')).toHaveText('A Test Book');
  await expect(page).toHaveURL(/\/mybooks\/$/);

  const other = await page.evaluate(() => window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Paper Only', author: 'X' })));
  await page.goto(`/mybooks/reader?book=${other}`);
  await expect(page.locator('#readerMissingTitle')).toHaveText('This book’s EPUB isn’t on this device');
  await expect(page.locator('#readerSettingsBtn')).toBeHidden();
});

test('a place that can\'t be saved says so at the foot, why, until a save works again; an EPUB that won\'t open says what to do', async ({ page }) => {
  const id = await addBookWithEpub(page, 'Reading');
  await page.goto(`/mybooks/reader?book=${id}`);
  await waitForBook(page);
  await page.evaluate(() => {
    window.realSave = window.db.saveReadingPosition;
    window.db.saveReadingPosition = async () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
  });
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#readerFoot')).toHaveText('Your place isn’t being saved: this device is out of space.');
  await expect(page.locator('#readerFoot')).toHaveClass(/problem/);
  await page.evaluate(() => {
    window.db.saveReadingPosition = window.realSave;
    window.dispatchEvent(new Event('pagehide'));
  });
  await expect.poll(() => page.evaluate(async (bookId) =>
    (await window.db.getEpubMetadata(bookId)).cfi === window.readerView.lastLocation.cfi, id)).toBe(true);
  await expect(page.locator('#readerFoot')).toHaveText(/^Chapter 1 · \d+%$/);
  await expect(page.locator('#readerFoot')).not.toHaveClass(/problem/);

  const broken = await page.evaluate(async () => {
    const bookId = await window.db.addBook(Object.assign(window.db.emptyBook(), { title: 'Broken File', author: 'Claude Test' }));
    const bytes = new TextEncoder().encode('PK\u0003\u0004 not really a book').buffer;
    await window.db.attachEpub(bookId, bytes, { name: 'broken.epub', size: bytes.byteLength, hash: 'b'.repeat(64) });
    return bookId;
  });
  await page.goto(`/mybooks/reader?book=${broken}`);
  await expect(page.locator('#readerMissingTitle')).toHaveText('This EPUB couldn’t be opened');
  await expect(page.locator('#readerMissingText')).toContainText('tap Find… and pick the file again');
  await expect(page.locator('#readerMissingText')).toContainText('these details:');
  await expect(page.locator('#readerMissingBtn')).toHaveAttribute('href', `./#book=${broken}`);
  await expect(page.locator('#readerSettingsBtn')).toBeHidden();
});

test('a reader bookmark offers a backup before converting an old Blob library', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/');
  const id = 1;
  await page.evaluate((b64) => new Promise((resolve, reject) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const hash = 'e'.repeat(64);
    const req = indexedDB.open('book_library', 2);
    req.onupgradeneeded = () => {
      const books = req.result.createObjectStore('books', { keyPath: 'id', autoIncrement: true });
      books.put({
        id: 1, uid: 'legacy-book', modifiedAt: '2026-12-05T11:00:00.000Z',
        title: 'A Test Book', author: 'Claude Test', status: 'Reading',
        epubName: 'a-test-book.epub', epubSize: bytes.length, epubHash: hash,
      });
      const copies = req.result.createObjectStore('epubs', { keyPath: 'bookId' });
      copies.put({
        bookId: 1, blob: new Blob([bytes], { type: 'application/epub+zip' }), name: 'a-test-book.epub',
        size: bytes.length, hash, cfi: '', fraction: null, chapter: '', positionAt: '',
      });
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  }), EPUB.toString('base64'));
  await page.goto(`/mybooks/reader?book=${id}`);
  await expect(page.locator('#sheetTitle')).toHaveText('Back up your library first');
  await page.getByRole('button', { name: 'Continue Without a Backup' }).click();
  await expect(page.locator('#epubRow .field-value')).toHaveText('On this device');
  await page.locator('#detailBookActions button[data-action="Read Now"]').click();
  await waitForBook(page);
  const copy = await page.evaluate((bookId) => window.db.getEpub(bookId).then((c) => [c.bytes instanceof ArrayBuffer, c.bytes.byteLength, 'blob' in c]), id);
  expect(copy).toEqual([true, EPUB.length, false]);
  expect(problems).toEqual([]);
});

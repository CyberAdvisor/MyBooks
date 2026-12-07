# MyBooks
A free, private book-library tracker that runs in the browser (mybooks.fyi/mybooks/), for the public. Spec, design, roadmap and working rules: the Claude Project "MyBooks".

# Layout
- Repo root: the mybooks.fyi landing page (`index.html`, `images/`). Separate from the app; nothing below applies to it.
- `mybooks/`: the app. Plain HTML, CSS and browser JavaScript, no build step, no framework.
- `mybooks/sw.js`: the service worker (app files cached per version, covers kept once shown, updates wait for Restart). `mybooks/sw-off.js`: its off switch, not published; copy it over `sw.js` in a PR to remove the worker and its caches everywhere. `mybooks/manifest.webmanifest` and `mybooks/icons/` (PNGs rendered from `icon.svg`).
- `mybooks/js/`: `logic.js` (pure rules: statuses, Find, grouping, lists), `records.js` (pure record rules: uid, change times, Finished, tombstones, backup check and merge), `epubs.js` (pure EPUB rules: on this device or not, book buttons, file check and fingerprint, reader settings and their CSS, removing scripts from book pages), `db.js` (IndexedDB), `api.js` (Open Library), `csv.js`, `rating.js`, `app.js` (DOM wiring only, no business logic). Scripts load in that order.
- `mybooks/reader.html` and `mybooks/js/reader.js` (a module): the EPUB reader, its own page with its own policy. `mybooks/js/foliate/`: foliate-js, pinned and unchanged (`PINNED.md` names the commit).

# Commands (from the repo root)
- Install: `npm ci`
- All tests: `npm test` (unit, then browser)   unit only: `npm run test:unit`   one suite: `node mybooks/logic.test.js` or `node mybooks/app.test.js`
- Browser tests: `npm run test:e2e` (Playwright, Chromium; builds `_site` with `scripts/build-site.sh` and serves it locally; Open Library is faked). First run: `npx playwright install chromium`, or set `PW_CHROMIUM_PATH` to an installed Chrome.
- Serve locally: `npx serve .` then open `/mybooks/` (owner runs it; IndexedDB and Open Library need http(s), not `file://`)
- Bulk covers (owner's own Google Books key): `python3 mybooks/refresh_covers_from_google.py --help`

# Conventions
- Every module exports both ways: `module.exports` for Node tests, `window.<name>` in the browser. New rules go in a testable module, not `app.js`.
- Build new books with `Object.assign(db.emptyBook(), {...})`; compare duplicates with `db.makeDedupeKey()`. Write books only through `db` (it stamps `uid` and `modifiedAt`, and sets Finished when Status becomes Read).
- `app.js` builds elements with `el()` (text content); never `innerHTML` with any value.
- Colours only through the `:root` variables in `mybooks/style.css` (star-rating tier colours excepted).
- Every release bumps `APP_VERSION` (`app.js`), every `?v=` in `mybooks/index.html` and `VERSION` in `mybooks/sw.js` together, with a `CHANGELOG.md` section. A file the page loads must be in `sw.js`'s `appFiles` (app.test.js checks both).
- No scripts or other resources from other sites on any page of mybooks.fyi (they could read the app's storage).
- User-facing words: "My Books", "book", "library", the status names in `logic.STATUS_ORDER`; other products named only where the app uses them (Open Library, GitHub, iCloud Drive, Source values).

# Gotchas
- Category and Source lists are built from the books (`logic.buildValueList`; sources plus the four seeds), not stored: a value no book uses disappears.
- `Uncategorized` is a virtual bucket for `category: ''`, never a stored category.
- Deleting a book leaves a tombstone (`deleted: true`) in the `books` store; `db.getAllBooks()` returns live books only, `db.getAllRecords()` both.
- IndexedDB work inside a transaction uses request callbacks, never `await` (older Safari closes the transaction across a microtask).
- Database version changes: `db.js` upgrade plus `records.migrateV1Record`-style migration, a v1 upgrade test in `app.test.js` and in `e2e/`, and the backup prompt and blocked/updated messages kept working.
- Open Library search failures throw; only a real zero-result search returns `[]`. Synopsis enrichment fails silently on purpose.
- Refresh from Online Sources fills only empty synopsis, category and cover fields; it never overwrites.
- Google Books is never called from the browser (its keyless quota is shared and exhausted); it lives only in the Python script with the user's own key.
- Covers are an https URL or a resized `data:` URI (max 600 px, JPEG 0.85); there is deliberately no way to clear one.
- `setDetailMode()` alone shows and hides the Detail view's nav rows and content blocks.
- jsdom does no layout and enforces no Content Security Policy: layout, CSP and real image loading belong in `e2e/` (Playwright).
- `app.test.js` needs a fresh `fake-indexeddb` `IDBFactory` per test; the shared one leaks data between tests.
- The service worker serves the cached page first: a reload shows the version the worker holds, and a new one arrives through the update bar. Browser tests that fake Open Library per page block service workers (`app.spec.js`); `offline.spec.js` runs them, with the worker's own requests routable (set in `playwright.config.js`).
- A Home Screen web app on iPhone and iPad keeps its own storage, apart from Safari's: same site, separate library.
- The reader page's policy allows inline styles (foliate-js and books style pages with style elements); no other page does. Scripts stay `'self'` everywhere: book pages inherit the reader's policy, and `epubs.cleanPage` also strips their scripts and handlers. Never edit `js/foliate/`: re-pin it instead.
- A book's EPUB link (`epubName`, `epubSize`, `epubHash`) is a content field (backups, Restore); the file, reading position and progress live only in the `epubs` store on each device, under the book's id. `db.deleteBook` removes the copy too. A copy keeps the file as `bytes` (an ArrayBuffer), never a Blob: Safari keeps a Blob stored in IndexedDB as a separate file and can lose it ("The object can not be found here", NotFoundError), while bytes live inside the record. Copies kept as Blobs before v1.9.1 are converted at start (`db.convertBlobCopies`).
- foliate-js uses closed shadow roots: browser tests reach a book page through `page.frames()` (its `blob:` frame) and the reader through `window.readerView`.
- Dropbox sync was built and reverted (v1.1–1.5): a device loaded zero books from a correct file and no fetch-layer workaround helped. Don't retry a cloud sync without console access to the failing device.

# Compact instructions
Keep: the plan, the branch and PR, test commands and their last results, open questions.

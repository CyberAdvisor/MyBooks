# MyBooks
A free, private book-library tracker that runs in the browser (mybooks.fyi/mybooks/), for the public. Spec, design, roadmap and working rules: the Claude Project "MyBooks".

# Layout
- Repo root: the mybooks.fyi landing page (`index.html`, `images/`). Separate from the app; nothing below applies to it.
- `mybooks/`: the app. Plain HTML, CSS and browser JavaScript, no build step, no framework.
- `mybooks/js/`: `logic.js` (pure rules), `db.js` (IndexedDB), `api.js` (Open Library), `csv.js`, `rating.js`, `app.js` (DOM wiring only, no business logic).

# Source of truth
- The owner's local folder (`~/Documents/Projects/MyBooks`) is the master copy. Commit on `main` and push straight to GitHub; no branches or pull requests. GitHub is only the public copy of the code (force pushes and deleting `main` are blocked there).

# Commands (from the repo root)
- Install: `npm ci`
- All tests: `npm test`   one suite: `node mybooks/logic.test.js` or `node mybooks/app.test.js`
- Build the public site into `_site/`: `npm run build` (`scripts/build-site.mjs` lists every public path; add new public files there)
- Deploy (owner's Mac, logged in with `npx netlify-cli login`): `npm run deploy:draft` gives a free preview URL; test there first. `npm run deploy:live` publishes to mybooks.fyi, costs 15 Netlify credits, and runs only when the owner says so. Batch changes into few live deploys.
- Serve locally: `npx serve .` then open `/mybooks/` (owner runs it; IndexedDB and Open Library need http(s), not `file://`)
- Bulk covers (owner's own Google Books key): `python3 mybooks/refresh_covers_from_google.py --help`

# Conventions
- Every module exports both ways: `module.exports` for Node tests, `window.<name>` in the browser. New rules go in a testable module, not `app.js`.
- Build new books with `Object.assign(db.emptyBook(), {...})`; compare duplicates with `db.makeDedupeKey()`.
- Colours only through the `:root` variables in `mybooks/style.css` (star-rating tier colours excepted).
- Every release bumps `APP_VERSION` (`app.js`) and every `?v=` in `mybooks/index.html` together, with a `CHANGELOG.md` section.
- No scripts or other resources from other sites on any page of mybooks.fyi (they could read the app's storage).
- User-facing words: "book", "library", the status names in `logic.STATUS_ORDER`; other products named only where the app uses them (Open Library, GitHub, iCloud Drive, Source values).

# Gotchas
- Any path that sets a book's `category` or `source` from outside (search, import, restore) must also call `addCategoryIfNew()` / `addSourceIfNew()`, or the book vanishes from the Categories view.
- `Uncategorized` is a virtual bucket for `category: ''`, never a stored category.
- Open Library search failures throw; only a real zero-result search returns `[]`. Synopsis enrichment fails silently on purpose.
- Refresh from Online Sources fills only empty synopsis, category and cover fields; it never overwrites.
- Google Books is never called from the browser (its keyless quota is shared and exhausted); it lives only in the Python script with the user's own key.
- Covers are an https URL or a resized `data:` URI (max 600 px, JPEG 0.85); there is deliberately no way to clear one.
- `setDetailMode()` alone shows and hides the Detail view's nav rows and content blocks.
- jsdom does no layout: a popover or menu clipped by `overflow: hidden` passes `app.test.js`; check it in a real browser.
- `app.test.js` needs a fresh `fake-indexeddb` `IDBFactory` per test; the shared one leaks data between tests.
- Dropbox sync was built and reverted (v1.1–1.5): a device loaded zero books from a correct file and no fetch-layer workaround helped. Don't retry a cloud sync without console access to the failing device.

# Compact instructions
Keep: the plan, the branch and PR, test commands and their last results, open questions.

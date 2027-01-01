# MyBooks

**Current version 2.5.1**

[View changelog](CHANGELOG.md)

A personal book tracker that runs in your browser: what you're reading, what's next, and what you've finished, with ratings, notes and covers. You can read DRM-free EPUB books in it. No account is required for local use. Optional sync uses your own GitHub account to keep your library and reading progress up to date across devices. My Books encrypts this data with your passphrase before uploading it. No ads or social feed.

It is part of the "My" family of free utilities from [Michael Lines](https://michaellines.fyi/tools).

Use it at **<https://mybooks.fyi/mybooks/>**. The [Guide](https://mybooks.fyi/guide/) explains every feature; read [Risks and limitations](https://mybooks.fyi/limitations/) before you rely on it.

<p>
  <img src="images/library.jpg" alt="My Books library in dark mode with one book each in Reading, Next Up and Unread" width="260">
  <img src="images/book-page.jpg" alt="A Fortress of Virtue by Michael Lines in My Books, with Reading status, the Mark Read button and book details" width="260">
  <img src="images/reader.jpg" alt="Reading a book in MyBooks: the start of its Introduction, in the dark theme" width="260">
</p>

This repo holds the website (the landing page, Guide, Privacy, Security, and Risks and limitations) and the app itself in `mybooks/`.

## What it does

- **Library:** five statuses (Reading, Next Up, Unread, Read and Wanted) with one-tap buttons to move a book along. Browse by status, author, category or series; a series lists its books in order.
- **Find:** searches every field, or one field with `field:value`, such as `source:kindle`, `author:"jack vance"`, `status:reading` or `epub:none`. `none` finds books where the field is empty, and filters combine.
- **Add books** by searching [Open Library](https://openlibrary.org) (a preview shows before anything is added), from an EPUB file (title, author, description and cover come from the file), by hand, or in bulk from a CSV file.
- **A book's page:** title, author, series and number, category, status, Finished date, rating (1 to 5 stars), source, synopsis, notes and cover. Descriptions are kept as plain text, whatever formatting they arrive with.
- **EPUB reader:** reads DRM-free EPUBs kept on the device, with light or dark pages and your own font, size, margins and spacing. It saves your place on this device as you turn pages, even offline. A row's EPUB tag shows whether the book's file is on this device. **Match EPUBs** picks up a whole folder of files at once, and **Link All** links each file to its book or adds the book.
- **Sync (optional):** one library and your reading positions on every device, through a secret gist in your own GitHub account, encrypted with your passphrase (AES-GCM, key from PBKDF2) before it leaves the device. Changes merge field by field; for each field, the latest change wins. The reader syncs changed positions at most once per minute while you read and tries again when you leave. EPUB files aren't synced.
- **Offline:** after one visit the app opens without a connection, and it can be added to the Home Screen or Dock. Updates wait until you tap Restart.
- **Free eBooks:** Settings › Books › Free eBooks links to sites with free EPUB files: Project Gutenberg, Standard Ebooks, Wikisource, ManyBooks and epubBooks.
- **Backup and restore:** Back Up Now saves library records and reading positions in a plain JSON file. Restore previews the merge. Replace Library with Backup removes local EPUB copies. Keep the original files separately.
- **When something goes wrong:** each message says what happened and what to do (out of space, a refused token, a deleted gist, a browser that won't store data, a file that can't be imported), and sync tries again by itself after a fault at GitHub. The Guide's [Troubleshooting](https://mybooks.fyi/guide/#troubleshooting) lists them.
- **Review Covers:** check the estimated encrypted file size under Settings, or Settings → Sync when connected. Back up before optimizing embedded images. Every upload still contains the complete encrypted library. The app warns at 8 MiB and stops above 10 MiB.
- **Upgrading to 2.5:** each device offers a backup before moving local EPUB files into a separate IndexedDB store. Close other tabs and keep the original EPUBs. Earlier releases cannot open the upgraded database. Existing Gist credentials and sync format remain compatible.
- **Upgrading from 1.6:** happens by itself, after offering a backup first. See [Upgrading from My Books 1.6](https://mybooks.fyi/guide/#upgrade).

## Your data

- Your library and EPUB files are kept in your browser's storage (IndexedDB) on each device. Browsers, iOS Safari especially, can clear it, so back up or use sync.
- There's no MyBooks server and no account. The app talks to Open Library when you search, to GitHub when sync is on, and, on mybooks.fyi only, to GoatCounter to count visits (which page, never your library). It loads no outside scripts. See [Privacy](https://mybooks.fyi/privacy/) and [Security](https://mybooks.fyi/security/).
- Backup files aren't encrypted; the synced file is.

## How it's built

Plain HTML, CSS and JavaScript, with no framework and no bundler:

```
index.html            Landing page (what mybooks.fyi shows first)
guide/ privacy/ security/ limitations/
                      Website pages, each a folder holding its index.html
site.css              Styles for the website pages
images/               Screenshots for the landing page
CHANGELOG.md          What changed in each version
mybooks/              The app
  index.html          Every screen of the app
  reader.html         The EPUB reader
  style.css           The app's styles
  sw.js               Service worker: keeps the app's files and shown covers for offline use
  sw-off.js           Off switch for the service worker, kept for emergencies
  manifest.webmanifest, icons/
                      Home Screen install
  js/app.js           Wires the modules below to the screens
  js/logic.js         Filtering, Find, grouping and other pure helpers
  js/records.js       Record rules: ids, change times, Finished, deletions, the 1.6 upgrade, merging backups
  js/db.js            IndexedDB storage (books and EPUB files)
  js/epubs.js         EPUB rules: on this device or not, a book's buttons, fingerprints
  js/epubfile.js      Reads an EPUB's title, author, description and cover
  js/reader.js, js/readertheme.js
                      The reader page
  js/foliate/         foliate-js, pinned (see PINNED.md there)
  js/sync.js          Sync rules: the sync file, encryption, comparing and merging
  js/support.js       Local validation and email draft preparation
  js/syncrun.js       One sync with GitHub, shared by the app and the reader
  js/gist.js          GitHub gist requests
  js/api.js           Open Library search
  js/csv.js           CSV import
  js/rating.js        Star ratings
  js/counting.js      Visit counting setup: only on mybooks.fyi, no query strings
  js/goatcounter/     GoatCounter's count.js, pinned (see PINNED.md there)
  sample-import.csv   Example CSV file
  refresh_covers_from_google.py
                      Optional script that fills missing covers in a backup file
scripts/              Build: copies the public files to _site/ and stamps sw.js
e2e/                  Browser tests (Playwright)
```

### Tests

`npm ci` and `npx playwright install chromium` once, then `npm test` from the repo root (Node 22 or later). That runs the unit tests (`mybooks/logic.test.js`), the app tests in a simulated browser (`mybooks/app.test.js`) the reader scheduling tests (`mybooks/reader.test.js`) and the browser tests in `e2e/`. Use `npm run test:unit` for the first three groups.

### How mybooks.fyi is published

`npm run build` copies the public files into `_site/` and writes the SHA-256 of every file the service worker keeps into `_site/mybooks/sw.js` (`scripts/stamp-sw.js`), so a device updates only once it has every file of the new version. mybooks.fyi is served by Cloudflare from that folder: `npm run deploy:draft` runs the tests and uploads a draft to a separate address for checking, then `npm run deploy:live` runs them again and publishes to mybooks.fyi. These scripts need the maintainer's Cloudflare login, so they do nothing for a fork.

## Hosting your own copy

Serve the folder from any static host over https (a page opened as a `file://` file can't store your library in iOS Safari). Run `npm run build` and publish `_site/`, so the service worker's update check works; a copy served unbuilt still runs, but skips that check. The build also writes `_site/_headers`, the security headers Cloudflare sends (some other hosts read it too). A copy hosted anywhere other than mybooks.fyi counts no visits. Your library stays in your own browser whichever copy you use.

## Filling in covers in bulk

`mybooks/refresh_covers_from_google.py` fills missing covers in a backup file using the Google Books API and a free API key (it isn't called from the browser).

1. Get a key: [console.cloud.google.com](https://console.cloud.google.com), enable the **Books API**, then **Credentials › Create Credentials › API key**. No billing needed.
2. In the app, **Settings › Back Up Now**.
3. Run `python3 refresh_covers_from_google.py mybooks-backup-YYYY-MM-DD.json --api-key YOUR_KEY`. It fills only missing covers (`--force` replaces them all) and writes a new file, `…_updated.json`.
4. In the app, **Settings › Restore from Backup…** with the new file. The changed books take the new covers.

Python 3.7 or later, no packages needed.

## Questions, ideas and bugs

Choose **Settings → Questions, Problems, Suggestions? → Contact support**. Enter your name, contact email, message type and details. **Create Email** opens a draft to cyberadvisor@icloud.com in your mail app. Review the message and send it yourself. If no mail app opens, you can write directly to that address.

The draft includes My Books version, connection state and sync status. Automatic diagnostics exclude book details, notes, account identifiers, passwords, tokens and raw errors. Keep private information out of descriptions and screenshots.

- Questions, tips and ideas: [r/mybooksfyi](https://www.reddit.com/r/mybooksfyi/) on Reddit.
- Bugs: [GitHub Issues](https://github.com/CyberAdvisor/MyBooks/issues).

## License

MIT, see `LICENSE`. foliate-js and GoatCounter's script keep their own licences (MIT and ISC; see PINNED.md in each folder).

# Changelog

## 2.1.1
- **Find waits for Return:** Find searches when you press Return (the Search key on iPhone and iPad) instead of on every key, so typing no longer lags in a large library. Clearing the box shows every book at once.

## 2.1.0
- **Free eBooks:** Settings › Books › Free eBooks lists five sites with free EPUB files (Project Gutenberg, Standard Ebooks, Wikisource, ManyBooks and epubBooks). Each opens in a new tab.

## 2.0.0
My Books 2.0 replaces 1.6 at the same address. Your library moves across by itself the first time you open it, after an offer to back it up first. See [Upgrading from My Books 1.6](https://mybooks.fyi/guide/#upgrade) in the Guide.

- **A new look:** the My Books header with Find; All · Author · Category · Series; and a bottom bar with the version, the sync line, Add Book and Settings. You can pinch to zoom.
- **Statuses** are now Reading, Next Up, Unread, Read and Wanted. To Read becomes Next Up; Waiting and Shelved become Unread. One button on each row and book page moves a book along, and books record the date you finished them.
- **Find** searches every field, or one field with `field:value`, such as `source:kindle` or `epub:none`.
- **Works offline** after one visit, and can be added to the Home Screen or Dock. Updates wait until you tap Restart, and arrive complete or not at all.
- **A built-in EPUB reader** for DRM-free books, with Add from EPUB, Match EPUBs with Link All for a whole folder, On this device, Unlink EPUB, and an EPUB tag on Library rows. EPUB files stay on each device.
- **Sync between your devices, if you want it:** a secret gist in your own GitHub account, encrypted with your passphrase before it leaves the device. Changes merge field by field, and your place in a book travels too.
- **Backups:** Restore adds and updates books instead of replacing your library; Replace Library with Backup swaps the library for a backup's. Backups are named mybooks-backup-YYYY-MM-DD.json, and older backups still restore.
- **Sources and categories** come from your books, and can be renamed or deleted in Settings. Descriptions are saved as plain text, and covers kept inside books are stored smaller.
- **A Guide, Privacy, Security and Risks and limitations** on mybooks.fyi, linked from Settings › About. Visits are counted with GoatCounter, through a copy of its script served from mybooks.fyi; your library isn't sent.

## 1.6.0
- A banner at the top of the Library links to "What's coming" on mybooks.fyi; tap × to hide it.
- MyBooks no longer loads analytics or any other outside script.
- The app and the mybooks.fyi page carry a Content Security Policy, and the app won't run inside another site's page.
- The Ko-fi button on mybooks.fyi is now a plain link.

## 1.5
- Backup and restore are manual again (Backup Now / Restore from Backup File); automatic Dropbox sync is removed.
- The version next to the Library title shows which release a device is running.

## 1.1–1.4
- Automatic Dropbox sync, later removed in 1.5.

## 1.0
- The Status list sorts by rating (highest first), then by title.

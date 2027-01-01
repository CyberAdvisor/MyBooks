# Changelog

## 2.5.1
- The website and README now show the current library and book detail screens in dark mode. The homepage heading now matches the app version.
- **Reading progress** starts saving on this device as soon as you turn a page, reducing the risk of losing your place on a quick reload. The sync schedule stays the same.

## 2.5.0
- **Contact support** in Settings prepares a question, problem or suggestion in your own mail app. You review and send the draft.
- **Reading progress** saves on this device as you read. With sync on, the reader sends a changed position at most once a minute during reading and tries again when you leave. Temporary failures are retried.
- **Review Covers** shows the estimated sync size and the largest embedded covers. You can back up and optimize oversized images, remove a cover in Edit or clear downloaded covers.
- **Local storage** keeps EPUB files separate from reading progress. The first upgrade offers a backup. Keep the original EPUBs separately because earlier releases cannot open the upgraded database.
- **Backups** include saved reading positions. Restore previews the changes before you confirm.
- **Sync and editing** preserve unrelated edits, check for competing Gist updates, share GitHub pauses and prevent a late sync from restoring old credentials.

## 2.4.1
- **Read books** show the date you finished them, on its own line under the source, so the order of the Read section is easy to follow. Only books in the Read section show it.

## 2.4.0
- **Read books** are now sorted by the date you finished them, latest first. Books with no Finished date go to the bottom. Books finished on the same day are sorted by rating, then title. The other statuses are sorted as before: by rating, then title.

## 2.3.0
- **Questions and ideas** now have a home: [r/mybooksfyi](https://www.reddit.com/r/mybooksfyi/) on Reddit. It's linked from Settings › About, the website's footer, the Guide's Troubleshooting section and Risks and limitations. Bugs still go to [GitHub issues](https://github.com/CyberAdvisor/MyBooks/issues).

## 2.2.2
- **Sync:** your place in a book no longer goes back. If you turned a page on a device that hadn't caught up yet, its earlier place could win and take your other devices back with it. Now the furthest place you've read wins. Once you reach the end of a book, the most recent place wins instead, so starting it over carries to your other devices.

## 2.2.1
- **Reader:** when an EPUB can't be opened, the Aa button (reading settings) no longer shows, since there is no book to set up.

## 2.2.0 · Reliability and usability
I reviewed the whole app for the ways things can fail. My Books now checks for more of them, and when one happens, it tells you what's wrong and what to do, instead of saying nothing or blaming the wrong thing.

- **Sync:**
  - When GitHub has a problem of its own, the sync line says **GitHub error · will retry**, and My Books tries again every minute. Before, sync stopped until you tapped Sync Now.
  - GitHub's short-term limit on requests no longer shows as a refused token ("The token needs the gist scope"). Sync now pauses and carries on by itself.
  - A sync that fails on this device says so: **This device is out of space**, with where to free some, or **Sync failed on this device**, with what to do and Report a Problem. Before, it was reported as a GitHub error, or as the browser's own words.
  - A deleted gist, or a library that another device set up again with a different passphrase, now comes with the steps to put sync right. A synced library that would be over GitHub's 10 MB limit isn't sent, and My Books says so.
- **Start-up:** if the browser won't let My Books store data (some private windows, website data blocked, a full device), a page says so, with Try Again, Help in the Guide and Report a Problem. It used to say the page had been opened from a file. The Guide has a new section, [My Books can't store your library in this browser](https://mybooks.fyi/guide/#storage).
- **Anything that fails without its own message**, such as saving an edit, a delete or a rename, now shows **That didn't finish** with what to do, or **This device is out of space**. Before, nothing was said.
- **Restore, Replace Library and Import from CSV** say when saving failed on this device, and that nothing changed. A file that can't be read (an iCloud Drive file not yet downloaded, say) is named, with what to do.
- **Import from CSV:**
  - Column names can be in any case, and the mark Excel puts at the start of a file is ignored.
  - A value in quotes can hold line breaks, as the CSV format page says. Before, such a line was split into broken books.
  - A file without a title column, such as another app's export, is refused with what to do. Before, it added one blank book and listed the rest as already in your library.
- **Reader:** if your place can't be saved, the line at the foot of the page says so, and why. **This EPUB couldn't be opened** now says what to do.
- **Updating:** "Update My Books" messages now say how: tap Restart on "Update available", or close My Books completely and open it again.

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

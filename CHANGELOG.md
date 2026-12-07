# Changelog

## 1.9.1
- EPUBs kept on this device are now stored in a way Safari keeps reliably. On iPhone, Safari could lose a stored EPUB, and the reader then said "This EPUB couldn't be opened". Existing copies are converted the first time this version opens. A copy Safari had already lost shows Not on this device, with Find… to bring the file back, and your place in the book is kept.

## 1.9.0
- In the reader's Light theme, the strip by Safari's bottom toolbar is now light too, instead of black.

## 1.8.3
- The Library's subtitle is now "Find. Read. Organize."

## 1.8.2
- In the reader, Safari's bar now has the colour of your Light or Dark theme from the moment the book opens. (In 1.8.1 it kept the colour of the page as first drawn.)

## 1.8.1
- Add Book › Add from EPUB… makes a book from an EPUB file: title, author, description and cover come from the file, and the EPUB is kept on this device. If the book is already in your library, the EPUB is attached to it instead.
- Settings › EPUB books › Match EPUBs…: pick the EPUBs in your iCloud Drive folder, and My Books keeps the ones its books use but this device lacks. It lists files that changed (Use New), files with no book yet (Add…) and books whose file wasn't picked.
- Settings › EPUB books › On this device shows how many EPUBs this device keeps and the space they use. Remove frees a copy and keeps the book and your place in it.
- "Not enough space" now says where to free some.
- In the reader, Safari's bar follows the Light or Dark theme.

## 1.8.0
- A built-in EPUB reader. On a book's page, Add EPUB… keeps a DRM-free EPUB from your iCloud Drive folder on this device; Read Now opens it.
- The reader turns pages with a tap on either side, a swipe or the arrow keys, and opens where you left off. Aa sets the theme (Light or Dark), font size, font, margins, line spacing, paragraphs, justification and columns, for every book on this device.
- On the last page, My Books offers to mark the book Read.
- A book's page shows whether its EPUB is on this device, how far you've read, and Find… to bring the file back when it isn't here. Picking a different file asks before it's used.
- Deleting a book also removes its EPUB from this device. Backups record which EPUB a book uses, but not the file itself.
- Scripts inside EPUB books never run.

## 1.7.2
- My Books works offline: after one visit it opens without a connection, and covers you've seen keep showing.
- When a new version is ready, "Update available" appears at the top of the library with a Restart button. My Books never reloads by itself.
- My Books can be added to the Home Screen with its own icon. On iPhone and iPad the Home Screen app keeps a library of its own: back up in Safari, then restore in the Home Screen app. Its empty library says how.

## 1.7.1
- When another My Books tab is holding up the upgrade, a newly opened tab now says "Close other My Books tabs" instead of staying blank.

## 1.7.0
- A new look: the My Books header with Find, which searches every field in every view; All · Author · Category · Series; and a bottom bar with the version, Add Book and Settings.
- Statuses are now Reading, Next Up, Read, Unread and Wanted. To Read and Waiting books become Next Up, and Shelved books become Unread.
- Each row and book page has one button to move a book along: Next Up, Read Now or Mark Read.
- Books record the date you finished them. It's set when a book becomes Read, and you can change it on Edit Book.
- Settings holds Backup, Restore, CSV import, the Source and Category lists, and links about My Books.
- Sources and categories come from your books. Rename one in Settings and every book using it changes.
- Restore adds and updates books instead of replacing your library: the newer change wins, and a book you deleted stays deleted. A file with a problem is refused before anything changes, and older backups still restore.
- Backups are named mybooks-backup-YYYY-MM-DD.json. CSV import reads an optional finished column.
- Before the upgrade, My Books offers once to back up your library.
- You can pinch to zoom in the app.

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

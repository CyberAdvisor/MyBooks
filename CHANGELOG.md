# Changelog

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

# Changelog

## 1.10.26
- The banner at the top of the Library now says MyBooks is updated to 2.0, with a link to the Guide. It shows once more for everyone, including those who dismissed the old one, until dismissed.

## 1.10.25
- Settings › Replace Library with Backup… swaps the library on this device for a backup's, exactly as it is in the file, instead of merging the two as Restore does. Books not in the backup are removed, and so are the EPUB files kept on this device. It asks first, and works only while sync is off on this device.

## 1.10.24
- Covers kept inside a book (pasted, uploaded, or taken from an EPUB) are now stored smaller: 360 pixels on the long side instead of 600, at a lower JPEG quality. Covers already stored at the larger size are shrunk once when this version starts. A library with many such covers had made the synced file nearly 7 MB; GitHub serves a gist file in full only up to 10 MB.
- Settings › Sync shows the size of the synced file, and warns from 8 MB that sync will stop at 10 MB.
- Risks and limitations explains the limit.

## 1.10.23
- Clearing Find with the ⓧ button in Safari now brings back every book. Before, the box emptied but the list stayed filtered until the page was reloaded.

## 1.10.22
- Descriptions are now saved as plain text, however they arrive: from Open Library when you add or refresh a book, from an EPUB, from a CSV import, or pasted on the Edit screen. Web formatting such as `<p>` and codes such as `&rsquo;` become ordinary text and line breaks, and sentences that ran together get their space back.

## 1.10.21
- A book's page has **Unlink EPUB…** when the book is linked to an EPUB file. After you confirm, the link and your place in the book are removed on all your devices once they sync, and the copy kept on each device is deleted. The book keeps its other details, and the file in your EPUB folder isn't touched.

## 1.10.20
- Find can search one field: type the field, a colon and the value, such as `source:kindle`, `author:"jack vance"` or `status:reading`. `none` finds books where the field is empty (`source:none`), and `epub:` finds books by their EPUB (`here`, `away`, `linked` or `none`). Filters and other words combine, so `source:ppld epub:none` lists the PPLD books with no EPUB. A word without a field still searches every field.

## 1.10.19
- Library rows show an **EPUB** tag on the source line when the book is linked to an EPUB file: filled blue when the file is on this device, outlined grey when it is linked but not here yet. Books with no EPUB have no tag.

## 1.10.18
- A book whose EPUB is linked but not on this device now has **Read Now**, on its row and its page, as it does when the file is here. Read Now opens the file picker; pick the book's file and it is kept on this device and opens in the reader where you left off. Before, a Reading book in that state showed only Mark Read, and Read Now on a Next Up book moved it to Reading without opening anything.
- A book with no EPUB is unchanged: Reading shows Mark Read.

## 1.10.17
- Settings › Sources and Categories: tap a value, then **Delete…** to remove it. Its books move to None or to another value you pick, and nothing else about them changes.
- Sources have no built-in values any more: like categories, the list holds the sources your books use, and you add your own on a book's Edit screen. A new book starts with no source (it was Kindle).

## 1.10.16
- Sync and Restore now merge each book field by field: when two devices change different fields of the same book (say, the status on one and the EPUB link on the other), both changes stay. Before, the device that changed the book last won the whole book, and the other change was lost. When both change the same field, the later change still wins.
- Backups and the sync file now carry when each field changed (version 3). Older backups still restore, and an older synced library is read and upgraded. A device still on an older My Books asks to be updated before it syncs again.

## 1.10.15
- The sync line says **Not synced yet** while this device has changes that haven't reached GitHub, instead of the time of the last sync. Before, it could say Synced with a change still waiting.
- Waiting changes are sent by themselves: My Books tries again every minute and whenever you come back to it, without waiting for the device to report that it is back online (iPhone doesn't always).

## 1.10.14
- The reader leaves half as much space above and below the text, so more of the book fits on each page. Margins in Aa still sets how much: a little less with Narrow, a little more with Wide.

## 1.10.13
- Read and Wanted books now have a Next Up button, on their row and their page, so you can line one up to read (again) without editing it. A Read book keeps its Finished date.

## 1.10.12
- The statuses now run Reading, Next Up, Unread, Read, Wanted, in the Library and in Edit Book's Status list, so the books you haven't read yet come before the ones you have.

## 1.10.11
- Books with the old status Waiting now become Unread, not Next Up, when an old backup is restored, a CSV is imported, or a library from before the new statuses is upgraded. To Read still becomes Next Up, and Shelved still becomes Unread.

## 1.10.10
- In the reader, nothing in a book is wider than the page any more. Some books (many from Project Gutenberg) give the box around a picture's caption a fixed width; on a phone it ran off the right edge and spilled onto the next page, over the text. Pictures still shrink to fit, keeping their shape.

## 1.10.9
- An update now arrives complete or not at all. Just after a new version is published, the host can serve old and new files side by side for a minute or two; My Books now checks every file it keeps against the new version's list and, if any isn't the new one yet, keeps running the current version and tries again later. Before, a device updating in those minutes could keep a mix of both versions.
- The update bar offers only a newer version. Before, it could briefly offer the previous one right after an update was published.

## 1.10.8
- mybooks.fyi now counts visits with GoatCounter: which pages of the website, the app and the reader are opened, and from which site. Your library, book titles and EPUB files aren't sent, and the reader is counted without saying which book. The counting script is a copy served from mybooks.fyi, so no outside code runs on the pages. Privacy (What is counted), the Guide and Security say what is sent and kept.

## 1.10.7
- Match EPUBs › Link All handles a whole folder at once. Each file goes to the book in your library with the same title and author, and a file with no such book becomes a new book (Unread, filled in from the file). A preview lists every link and new book first, and nothing changes until you confirm it.
- A file whose book already uses a different EPUB, or a second file for the same book, is listed under Changed with Use New, so no book's file is replaced without your tap.

## 1.10.6
- Backup, sync and the Home Screen hint now say plainly that your library (your books and their details) and your EPUB files are kept apart: Back Up Now and sync carry your library, never your EPUB files, and turning sync off keeps both on the device.

## 1.10.5
- Settings › About links to four new pages on mybooks.fyi: the Guide (setting up, adding books, reading EPUBs, sync, a forgotten passphrase or a lost device, and what each message means), Risks and limitations, Privacy and Security.
- Set Up Sync asks you to read Risks and limitations before you rely on sync, with a link to it.

## 1.10.4
- Books open in the reader at an address without .html, which mybooks.fyi's new host serves as it is. Before, the host's redirect could stop the reader from opening, and from opening without a connection.

## 1.10.3
- Your place in a book now travels with sync. Read a few pages on one device, and the reader opens at that page on your others. If you open a book before the newer place arrives, the reader moves there as long as you haven't turned a page yet.
- The reader syncs too: a few seconds after you stop turning pages, and when you leave it.
- A device without the book's EPUB shows the progress on the Book page with Find…; once the file is found, the reader opens at that place.
- Your place is now saved only once you turn a page, so just opening a book on one device can't take you back from a page you reached on another.
- A device still on 1.10.2 that meets the synced file asks you to update My Books before it syncs again.

## 1.10.2
- Set Up Sync and Replace Token… take the GitHub token out of whatever you paste, so a dash, a space or a line break pasted along with it no longer makes GitHub refuse it. Password managers are asked to leave the token field alone.

## 1.10.1
- The GitHub token field in Set Up Sync and Replace Token… now shows what you paste. In Safari on iPhone it was a hidden password field, and Safari could fill a saved password into it, so GitHub refused the token.

## 1.10.0
- Sync between your devices, if you want it. Settings › Set Up Sync… keeps your library in a secret gist in your own GitHub account, using a GitHub token (a classic token with only the gist scope) and a passphrase. The library is encrypted with your passphrase before it leaves the device. EPUB files aren't synced.
- Setting up a second device with the same token and passphrase joins the two libraries and shows what changed. The same book added on both devices becomes one book.
- After that, My Books syncs when it opens, when you come back to it, and a few seconds after each change. Changes made offline wait until you're back online. The line under the version says when it last synced; tap it to sync now.
- If sync stops (the token was refused, the synced file can't be read, or another device has a newer My Books), the line says Sync stopped and Settings › Sync says why. Nothing on the device changes, and the synced file isn't written over. Replace Token… takes a new token; Turn Off Sync… keeps your library on the device and the gist in your account.
- A book deleted by a Restore (or by sync) now also loses its EPUB copy on this device, as when you delete it yourself.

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

/**
 * epubfile.js
 * Reads a picked EPUB's details for Add from EPUB and Match EPUBs: title,
 * author, description (as plain text) and cover image. It opens the file
 * with the pinned foliate-js (js/foliate/), loaded only the first time a
 * file is read, so the Library starts without it. Nothing in the book is
 * shown or run: only its package document and cover are read.
 *
 * The rules that turn foliate-js's details into a book's fields are in
 * epubs.js (bookDetailsFromEpub), where the Node tests cover them.
 */

/**
 * { title, author, synopsis, cover } for an EPUB Blob or File named
 * `fileName`; `cover` is an image Blob or null. Throws when the file can't
 * be opened as an EPUB.
 */
async function readEpubDetails(file, fileName) {
  const { makeBook } = await import('./foliate/view.js');
  const named = file instanceof File ? file : new File([file], fileName || 'book.epub', { type: 'application/epub+zip' });
  await epubs.checkArchive(named);
  const book = await makeBook(named);
  const details = epubs.bookDetailsFromEpub(book.metadata, fileName || named.name, DOMParser);
  let cover = null;
  try {
    cover = book.getCover ? await book.getCover() : null;
  } catch (e) {
    cover = null; // a missing or unreadable cover leaves the book without one
  }
  if (cover && !/^image\//.test(cover.type)) cover = null;
  return Object.assign(details, { cover });
}

const epubfileExports = { readEpubDetails };

if (typeof module !== 'undefined' && module.exports) {
  module.exports = epubfileExports;
} else if (typeof window !== 'undefined') {
  window.epubfile = epubfileExports;
}

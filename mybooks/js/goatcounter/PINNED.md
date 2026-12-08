# GoatCounter count.js, pinned

`count.js` is GoatCounter's counting script (https://github.com/arp242/goatcounter, `public/count.js`, ISC licence, see the header in the file), copied at tag v2.7.0 (commit 7e91d8a9bdbb0dd48496e498c5680f8f3477a1b4; SHA-256 of the original 030ad75a7c80a04107a9b91f79e4b1572da0a583a80a9b67e111b310da11cbe9).

One change: the line `q: location.search,` in `get_data` is removed, so the page's query (such as the reader's `?book=<id>`) is never sent. Everything else is unchanged.

It is served from mybooks.fyi itself, so no outside code runs on the pages; only the counts go to https://mybooksfyi.goatcounter.com. `js/counting.js` runs just before it and sets what is sent. To update: copy `public/count.js` from a newer tag, remove the same line, update this note, and run `npm test`.

/**
 * e2e/epub-fixture.js
 * Builds a small EPUB in memory for the browser tests: three chapters long
 * enough to turn pages, a table of contents, a description and a cover
 * image (for Add from EPUB), and, in chapter 1, things that
 * would run code if the reader let them: a script element, a script file,
 * (and a caption box 550 pixels wide, as Gutenberg's books have),
 * an onerror handler and a javascript: link. Each would set
 * `bookScriptRan` on the reader page.
 *
 * The zip is written by hand (stored, not compressed) so the tests need no
 * zip library.
 */

/** CRC-32 of a buffer, as the zip format needs. */
function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A zip of [name, text or Buffer] entries, in order, uncompressed. */
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  entries.forEach(([name, text]) => {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10); central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  });
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat(locals.concat(centrals, [end]));
}

// A 2×3 px blue PNG: the test book's cover.
const COVER_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEklEQVR4nGPQj12hH7uCAYUCAEkLBzkhKut+AAAAAElFTkSuQmCC', 'base64');

const PARAGRAPH = 'It is a truth universally acknowledged, that a single reader in possession of a good book, '
  + 'must be in want of a quiet afternoon. However little known the feelings of such a reader may be, '
  + 'this truth is so well fixed in the minds of booksellers that every shelf is arranged around it.';

function chapter(n, extra) {
  const body = Array.from({ length: 40 }, (_, i) => `<p>${i === 0 ? `Chapter ${n} begins. ` : ''}${PARAGRAPH}</p>`).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter ${n}</title>${extra.head || ''}</head>
<body><h1>Chapter ${n}</h1>${extra.body || ''}
${body}
<p>${n === 3 ? 'THE END' : `End of chapter ${n}.`}</p></body></html>`;
}

/** The test book, as a Buffer. */
function buildEpub() {
  const ch1 = chapter(1, {
    head: '<script>parent.bookScriptRan = "inline script";</script><script src="run.js"></script>',
    body: '<img src="missing.png" alt="" onerror="parent.bookScriptRan = \'handler\'"/><a id="bad" href="javascript:parent.bookScriptRan=\'link\'">a link</a>'
      // A caption box with a fixed width, as Project Gutenberg writes them.
      + '<div id="wide" style="width: 550px; text-align: center"><p>A caption set 550 pixels wide</p></div>',
  });
  return zip([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`],
    ['OEBPS/content.opf', `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">urn:uuid:4b0e3c8e-0000-4000-8000-000000000001</dc:identifier>
<dc:title>A Test Book</dc:title><dc:creator>Claude Test</dc:creator><dc:language>en</dc:language>
<dc:description>&lt;p&gt;A small book &lt;i&gt;for&lt;/i&gt; tests.&lt;/p&gt;</dc:description>
<meta property="dcterms:modified">2026-12-07T00:00:00Z</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml" properties="scripted"/>
<item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
<item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
<item id="js" href="run.js" media-type="application/javascript"/>
<item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/>
</manifest>
<spine><itemref idref="ch1"/><itemref idref="ch2"/><itemref idref="ch3"/></spine>
</package>`],
    ['OEBPS/nav.xhtml', `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head>
<body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Chapter 1</a></li><li><a href="ch2.xhtml">Chapter 2</a></li><li><a href="ch3.xhtml">Chapter 3</a></li></ol></nav></body></html>`],
    ['OEBPS/ch1.xhtml', ch1],
    ['OEBPS/ch2.xhtml', chapter(2, {})],
    ['OEBPS/ch3.xhtml', chapter(3, {})],
    ['OEBPS/run.js', 'parent.bookScriptRan = "script file";'],
    ['OEBPS/cover.png', COVER_PNG],
  ]);
}

module.exports = { buildEpub };

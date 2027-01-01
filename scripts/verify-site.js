// Validate deployment contents against the offline manifest and public site files.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(process.argv[2] || '_site');
const sw = require(path.join(root, 'mybooks/sw.js'));
const home = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const version = sw.VERSION.replace(/^v/, '');
if (!home.includes('<div class="kicker">My Books ' + version + '</div>') ||
    !home.includes('<span class="site-version-number">' + version + '</span>')) {
  throw new Error('Update the homepage heading and footer to match ' + sw.VERSION);
}
const expected = new Set([
  '_headers', 'index.html', 'site.css', 'mybooks/sw.js', 'mybooks/icons/icon.svg',
  'guide/index.html', 'limitations/index.html', 'privacy/index.html', 'security/index.html',
  'images/book-page.jpg', 'images/library.jpg', 'images/reader.jpg',
  'mybooks/js/foliate/LICENSE', 'mybooks/js/foliate/PINNED.md', 'mybooks/js/goatcounter/PINNED.md',
]);
for (const entry of sw.appFiles(sw.VERSION)) {
  const name = 'mybooks/' + sw.fileOf(entry);
  expected.add(name);
  const bytes = fs.readFileSync(path.join(root, name));
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (sw.FILE_HASHES[sw.fileOf(entry)] !== hash) throw new Error('Incorrect offline hash for ' + name);
}
const count = expected.size;
for (const file of fs.readdirSync(root, { recursive: true })) {
  const stat = fs.lstatSync(path.join(root, file));
  if (stat.isDirectory()) continue;
  if (!stat.isFile() || !expected.delete(file)) throw new Error('Unexpected public file: ' + file);
}
if (expected.size) throw new Error('Missing public files: ' + [...expected].join(', '));
console.log('Verified ' + count + ' public files and all offline hashes for ' + sw.VERSION);

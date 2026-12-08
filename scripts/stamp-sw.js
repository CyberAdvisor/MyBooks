#!/usr/bin/env node
/**
 * scripts/stamp-sw.js <site folder>
 * Writes the SHA-256 of every file the service worker keeps into the built
 * <site>/mybooks/sw.js (FILE_HASHES), so a new version installs only when
 * every file it fetches is this version's (see sw.js). Run by
 * scripts/build-site.sh after the files are copied.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const appDir = path.join(process.argv[2] || '_site', 'mybooks');
const swPath = path.join(appDir, 'sw.js');
const sw = require(path.resolve(swPath));
const hashes = {};
for (const entry of sw.appFiles(sw.VERSION)) {
  const bytes = fs.readFileSync(path.join(appDir, sw.fileOf(entry)));
  hashes[sw.fileOf(entry)] = crypto.createHash('sha256').update(bytes).digest('hex');
}
const source = fs.readFileSync(swPath, 'utf8');
const marker = 'const FILE_HASHES = {};';
if (source.split(marker).length !== 2) throw new Error('sw.js: expected one line "' + marker + '"');
fs.writeFileSync(swPath, source.replace(marker, 'const FILE_HASHES = ' + JSON.stringify(hashes) + ';'));
console.log(`stamp-sw: ${Object.keys(hashes).length} file hashes written into ${swPath}`);

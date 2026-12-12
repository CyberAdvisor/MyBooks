#!/usr/bin/env node
/**
 * scripts/build-headers.js <site folder>
 * Writes <site>/_headers: the security headers Cloudflare sends with the
 * built site's files (the file itself isn't served). Run by
 * scripts/build-site.sh after the files are copied; e2e/server.js sends the
 * same headers, so the browser tests run under them.
 *
 * - Every file: HSTS, nosniff, Referrer-Policy and Permissions-Policy.
 * - Each page: its own <meta> Content Security Policy, copied, with
 *   frame-ancestors added (a meta tag can't set it). The copy keeps header
 *   and meta from drifting apart. No other file gets a policy: on sw.js it
 *   would bind the service worker, which keeps covers from other sites.
 * - A page is listed at its address (/guide/, /mybooks/reader) and at its
 *   file name, since Cloudflare's docs don't say which one a rule matches.
 *   No address gets two policies: Cloudflare would join them, and both apply.
 */
const fs = require('fs');
const path = require('path');

const site = path.resolve(process.argv[2] || '_site');

const EVERY_FILE = {
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

// The reader shows each book page in a frame of its own (a blob: address
// made by the reader), so it allows frames from mybooks.fyi itself.
const FRAME_ANCESTORS = { '/mybooks/reader': "'self'" };

function pagesIn(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return pagesIn(full);
    return entry.name.endsWith('.html') ? [full] : [];
  });
}

/** The addresses a page answers at: [address, file name]. */
function addressesOf(file) {
  const rel = '/' + path.relative(site, file).split(path.sep).join('/');
  const address = rel.endsWith('/index.html') ? rel.slice(0, -'index.html'.length) : rel.slice(0, -'.html'.length);
  return [address, rel];
}

function metaPolicy(file) {
  const html = fs.readFileSync(file, 'utf8');
  const found = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  if (!found) throw new Error(`build-headers: ${file} has no Content-Security-Policy meta tag`);
  return found[1];
}

const lines = ['/*', ...Object.entries(EVERY_FILE).map(([name, value]) => `  ${name}: ${value}`)];
for (const file of pagesIn(site).sort()) {
  const [address, fileName] = addressesOf(file);
  const policy = `${metaPolicy(file)}; frame-ancestors ${FRAME_ANCESTORS[address] || "'none'"}`;
  for (const p of [address, fileName]) lines.push(p, `  Content-Security-Policy: ${policy}`);
}
const tooLong = lines.find((line) => line.length > 2000);
if (tooLong) throw new Error('build-headers: a line is over Cloudflare\'s 2,000 characters: ' + tooLong.slice(0, 80));
fs.writeFileSync(path.join(site, '_headers'), lines.join('\n') + '\n');
console.log(`build-headers: ${(lines.length - 5) / 2} page rules written into ${path.join(site, '_headers')}`);

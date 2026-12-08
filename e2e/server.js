/**
 * e2e/server.js
 * Minimal static server for the built site (_site/), used by the browser
 * tests. Serves files only; no headers beyond Content-Type (the CSP comes
 * from the pages' own <meta> tags). Pages are handled as Cloudflare's
 * default does: `x.html` is redirected (307) to `x`, `dir/index.html` to
 * `dir/`, and `x` serves `x.html`. GitHub Pages serves `x` too.
 *
 * Usage: node e2e/server.js [port]
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '_site');
const PORT = Number(process.argv[2]) || 4173;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = path.normalize(path.join(ROOT, urlPath));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  if (urlPath.endsWith('.html')) {
    const query = new URL(req.url, 'http://x').search;
    const to = urlPath.endsWith('/index.html') ? urlPath.slice(0, -'index.html'.length) : urlPath.slice(0, -'.html'.length);
    res.writeHead(307, { Location: to + query });
    res.end();
    return;
  }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  else if (!path.extname(file) && fs.existsSync(file + '.html')) file += '.html';
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`Serving _site on http://localhost:${PORT}`));

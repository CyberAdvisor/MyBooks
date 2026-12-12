/**
 * e2e/server.js
 * Minimal static server for the built site (_site/), used by the browser
 * tests. Sends the headers in _site/_headers as Cloudflare does (rules in
 * file order; a header set twice is joined with a comma; `*` matches the
 * rest of the address), so the tests run under the published headers. Pages are handled as Cloudflare's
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

// [[pattern, [[name, value], ...]], ...] from _site/_headers.
const HEADER_RULES = [];
for (const line of fs.readFileSync(path.join(ROOT, '_headers'), 'utf8').split('\n')) {
  if (/^\S/.test(line)) HEADER_RULES.push([line.trim(), []]);
  else if (line.trim()) {
    const at = line.indexOf(':');
    HEADER_RULES[HEADER_RULES.length - 1][1].push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
}

function headersFor(urlPath) {
  const headers = {};
  for (const [pattern, rule] of HEADER_RULES) {
    const matches = pattern.endsWith('*') ? urlPath.startsWith(pattern.slice(0, -1)) : urlPath === pattern;
    if (!matches) continue;
    for (const [name, value] of rule) headers[name] = headers[name] ? headers[name] + ', ' + value : value;
  }
  return headers;
}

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
    res.writeHead(307, { ...headersFor(urlPath), Location: to + query });
    res.end();
    return;
  }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  else if (!path.extname(file) && fs.existsSync(file + '.html')) file += '.html';
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { ...headersFor(urlPath), 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`Serving _site on http://localhost:${PORT}`));

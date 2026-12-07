// Assembles the public site into one folder for hosting: the mybooks.fyi
// landing page plus the app, without tests, docs or tooling.
// Usage: node scripts/build-site.mjs [outDir]   (default: _site)
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, process.argv[2] || '_site');

// Every file or folder visitors need, relative to the repo root.
const PUBLIC_PATHS = [
  'index.html',
  'site.css',
  'images',
  'mybooks/index.html',
  'mybooks/style.css',
  'mybooks/js',
  'mybooks/sample-import.csv',
];

rmSync(out, { recursive: true, force: true });
for (const path of PUBLIC_PATHS) {
  const target = join(out, path);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(root, path), target, { recursive: true });
}
console.log(`Site built in ${out}`);

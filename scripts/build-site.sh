#!/usr/bin/env bash
# Builds _site/: only what visitors need (the website pages and the app),
# not tests, docs or tooling. Used by local releases and the browser tests,
# so both see exactly the published files.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf _site
mkdir -p _site/mybooks
cp index.html site.css _site/
cp -R guide privacy security limitations _site/
cp -R images _site/
cp -R mybooks/index.html mybooks/reader.html mybooks/style.css mybooks/js mybooks/sample-import.csv mybooks/sw.js mybooks/manifest.webmanifest mybooks/icons _site/mybooks/
node scripts/stamp-sw.js _site
node scripts/build-headers.js _site
node scripts/verify-site.js _site

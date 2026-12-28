#!/usr/bin/env node
/*
 * XploBox frontend build.
 *
 * The UI lives in one file, xplobox-api-integrated.html, written in JSX so it can be
 * edited without a toolchain. This script precompiles it so the browser does not need
 * Babel or any CDN:
 *
 *   dist/index.html  - the page, loading React from /vendor and the app from /app.js
 *   dist/app.js      - the compiled application
 *
 * Usage: node build.js [--quiet]
 * The server calls ensureBuilt() on start and rebuilds when the source is newer.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'xplobox-api-integrated.html');
const LANG_DIR = path.join(ROOT, 'languages');
const SEARCH = path.join(ROOT, 'lib', 'help', 'search.js'); // the same search on the server and in the page
const DIST = path.join(ROOT, 'dist');
const OUT_HTML = path.join(DIST, 'index.html');
const OUT_JS = path.join(DIST, 'app.js');

// languages/<code>.json: English text → translated text
const languageFiles = () => fs.readdirSync(LANG_DIR).filter(f => /^[a-z]{2}\.json$/.test(f)).map(f => path.join(LANG_DIR, f));
const languages = () => Object.fromEntries(languageFiles().map(f => [path.basename(f, '.json'), JSON.parse(fs.readFileSync(f, 'utf8'))]));

function build({ quiet = false } = {}) {
  const Babel = require('@babel/standalone');
  const html = fs.readFileSync(SRC, 'utf8');

  const m = html.match(/<script type="text\/babel"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('No <script type="text/babel"> block found in ' + path.basename(SRC));

  const t0 = Date.now();
  const { code } = Babel.transform(m[1], {
    presets: [['react', { runtime: 'classic' }]],
    compact: false,
    comments: false,
    sourceType: 'script',
  });

  let page = html
    // drop CDN/runtime scripts and the inline JSX
    .replace(/\s*<script[^>]*src="https:\/\/[^"]*"[^>]*><\/script>/g, '')
    .replace(/<script type="text\/babel"[^>]*>[\s\S]*?<\/script>/, '');

  // The browser keeps these for a week: the version makes it notice a new one.
  const v = require('react-dom/package.json').version;
  const scripts = [
    `  <script src="/vendor/react.production.min.js?v=${v}"></script>`,
    `  <script src="/vendor/react-dom.production.min.js?v=${v}"></script>`,
    '  <script src="/app.js" defer></script>',
  ].join('\n');
  page = page.replace('</head>', `${scripts}\n</head>`);

  fs.mkdirSync(DIST, { recursive: true });
  // In one step: a browser (or a second XploBox that starts now) never gets half a file.
  const put = (file, text) => { const t = `${file}.${process.pid}.tmp`; fs.writeFileSync(t, text); try { fs.renameSync(t, file); } catch { fs.writeFileSync(file, text); fs.rmSync(t, { force: true }); } };
  put(OUT_JS, `window.XB_LANGUAGES = ${JSON.stringify(languages())};\nconst HelpSearch = (() => { const module = { exports: {} };\n${fs.readFileSync(SEARCH, 'utf8')}\nreturn module.exports; })();\n${code}`);
  put(OUT_HTML, page);
  if (!quiet) console.log(`Built dist/ in ${Date.now() - t0} ms (${Math.round(code.length / 1024)} KB app.js)`);
  return true;
}

function isFresh() {
  try {
    const src = fs.statSync(SRC).mtimeMs;
    const self = fs.statSync(__filename).mtimeMs;
    const outH = fs.statSync(OUT_HTML).mtimeMs;
    const outJ = fs.statSync(OUT_JS).mtimeMs;
    return Math.min(outH, outJ) >= Math.max(src, self, fs.statSync(SEARCH).mtimeMs, ...languageFiles().map(f => fs.statSync(f).mtimeMs));
  } catch {
    return false;
  }
}

function vendorPresent() {
  return ['react/umd/react.production.min.js', 'react-dom/umd/react-dom.production.min.js']
    .every(f => fs.existsSync(path.join(ROOT, 'node_modules', f)));
}

// Returns true when dist/ is ready to serve.
function ensureBuilt({ quiet = false } = {}) {
  if (!vendorPresent()) throw new Error('React runtime missing from node_modules (run npm install)');
  if (isFresh()) return true;
  return build({ quiet });
}

module.exports = { build, ensureBuilt };

if (require.main === module) {
  try {
    build({ quiet: process.argv.includes('--quiet') });
  } catch (err) {
    console.error('Build failed:', err.message);
    process.exit(1);
  }
}

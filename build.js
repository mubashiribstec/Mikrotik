#!/usr/bin/env node
/*
 * XploBox frontend build.
 *
 * The UI lives in one file, xplobox-api-integrated.html, written in JSX so it can be
 * edited without a toolchain. This script precompiles it so the browser does not need
 * Babel or any CDN:
 *
 *   dist/index.html    - the page, loading React from /vendor and then /boot.js
 *   dist/boot.js       - sets the look before anything is drawn, loads the language and the app
 *   dist/app.js        - the compiled application
 *   dist/lang-<id>.js  - one language; only sent to people who use it
 *
 * Usage: node build.js [--quiet]
 * The server calls ensureBuilt() on start and rebuilds when the source is newer.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'xplobox-api-integrated.html');
const LANG_DIR = path.join(ROOT, 'languages');
const SEARCH = path.join(ROOT, 'lib', 'help', 'search.js'); // the same search on the server and in the page
const DIST = path.join(ROOT, 'dist');
const OUT_HTML = path.join(DIST, 'index.html');

// languages/<code>.json: English text → translated text
const languageFiles = () => fs.readdirSync(LANG_DIR).filter(f => /^[a-z]{2}\.json$/.test(f)).map(f => path.join(LANG_DIR, f));
const languages = () => Object.fromEntries(languageFiles().map(f => [path.basename(f, '.json'), JSON.parse(fs.readFileSync(f, 'utf8'))]));

// Runs first and alone, so that the page never flashes in other colours. Scripts added like this run in order.
const boot = (files) => `(function () {
  var get = function (k) { try { return localStorage.getItem('xplobox_' + k); } catch (e) { return null; } };
  var pref = function (k) { try { return JSON.parse(get('pref_' + k)); } catch (e) { return null; } };
  var root = document.documentElement, theme = get('theme') || 'dark';
  if (theme === 'system') theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  root.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
  if (/^[a-z]+$/.test(pref('accent') || '')) root.setAttribute('data-accent', pref('accent'));
  if (/^[a-z]+$/.test(pref('textSize') || '')) root.setAttribute('data-size', pref('textSize'));
  var files = ${JSON.stringify(files)}, load = function (src) { var s = document.createElement('script'); s.src = src; s.async = false; document.head.appendChild(s); };
  var lang = files['lang-' + pref('lang') + '.js']; if (lang) load(lang);
  // The program draws into the page: the page has to be there, also when it arrives slowly.
  var start = function () { load(files['app.js']); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
`;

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

  const search = fs.readFileSync(SEARCH, 'utf8');
  const out = { 'app.js': `const HelpSearch = (() => { const module = { exports: {} };\n${search}\nreturn module.exports; })();\n${code}` };
  for (const [id, words] of Object.entries(languages())) out[`lang-${id}.js`] = `(window.XB_LANGUAGES = window.XB_LANGUAGES || {})[${JSON.stringify(id)}] = ${JSON.stringify(words)};\n`;
  // The browser keeps these for a long time: the number behind the name makes it notice a new one.
  const named = (name, text) => `/${name}?v=${crypto.createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
  const files = Object.fromEntries(Object.entries(out).map(([name, text]) => [name, named(name, text)]));
  out['boot.js'] = boot(files);
  const v = require('react-dom/package.json').version;
  const scripts = [
    `  <link rel="preload" as="script" href="${files['app.js']}" />`,
    `  <script src="/vendor/react.production.min.js?v=${v}"></script>`,
    `  <script src="/vendor/react-dom.production.min.js?v=${v}"></script>`,
    `  <script src="${named('boot.js', out['boot.js'])}"></script>`,
  ].join('\n');
  page = page.replace('</head>', `${scripts}\n</head>`);

  fs.mkdirSync(DIST, { recursive: true });
  // In one step: a browser (or a second XploBox that starts now) never gets half a file.
  const put = (file, text) => { const t = `${file}.${process.pid}.tmp`; fs.writeFileSync(t, text); try { fs.renameSync(t, file); } catch { fs.writeFileSync(file, text); fs.rmSync(t, { force: true }); } };
  for (const [name, text] of Object.entries(out)) put(path.join(DIST, name), text);
  put(OUT_HTML, page);
  if (!quiet) console.log(`Built dist/ in ${Date.now() - t0} ms (${Math.round(code.length / 1024)} KB app.js)`);
  return true;
}

function isFresh() {
  try {
    const src = fs.statSync(SRC).mtimeMs;
    const self = fs.statSync(__filename).mtimeMs;
    return Math.min(...builtFiles().map(f => fs.statSync(path.join(DIST, f)).mtimeMs)) >= Math.max(src, self, fs.statSync(SEARCH).mtimeMs, ...languageFiles().map(f => fs.statSync(f).mtimeMs));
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

const builtFiles = () => ['index.html', 'app.js', 'boot.js', ...languageFiles().map(f => `lang-${path.basename(f, '.json')}.js`)];

module.exports = { build, ensureBuilt, builtFiles };

if (require.main === module) {
  try {
    build({ quiet: process.argv.includes('--quiet') });
  } catch (err) {
    console.error('Build failed:', err.message);
    process.exit(1);
  }
}

/*
 * Is there a newer XploBox? Asked only when somebody presses the button. GitHub gets a plain
 * question for the newest published version: nothing about this computer, its user or the router.
 * XploBox never installs anything by itself; the page says how to do it on this computer.
 *
 *   createAppUpdate({ current, packaged }) → { kind, look() → { current, latest, newer, url, published } }
 */
'use strict';

const fs = require('fs');

const REPO = 'mubashiribstec/Mikrotik', PAGE = `https://github.com/${REPO}/releases`;
const KEEP_MS = 10 * 60000;
const numbers = (v) => { const m = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(String(v || '').trim()); return m ? m.slice(1).map(Number) : null; };

// Below zero: a is older than b.
function compare(a, b) {
  const x = numbers(a), y = numbers(b);
  if (!x || !y) return NaN;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// How XploBox got onto this computer, so the page can say how to update it.
function kindOf({ packaged, platform = process.platform, exists = fs.existsSync }) {
  if (packaged) return 'program';
  if (exists('/.dockerenv')) return 'docker';
  return platform === 'win32' ? 'windows' : 'unix';
}

function createAppUpdate({ current, packaged, get = fetch, now = Date.now }) {
  let kept = null;
  async function ask() {
    const fail = (why) => Object.assign(new Error(`The newest version could not be looked up: ${why}. You can look yourself: ${PAGE}`), { status: 502 });
    let r;
    try { r = await get(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'XploBox' }, redirect: 'error', signal: AbortSignal.timeout(8000) }); }
    catch { throw fail('GitHub did not answer, perhaps there is no internet'); }
    if (r.status === 404) return { current, latest: '', newer: false, url: PAGE, published: '' }; // nothing is published
    if (r.status === 403 || r.status === 429) throw fail('GitHub allows only some questions per hour from one address. Try again later');
    if (!r.ok) throw fail(`GitHub answered ${r.status}`);
    const b = await r.json().catch(() => null), latest = numbers(b && b.tag_name);
    if (!latest) throw fail('GitHub sent an answer that XploBox does not understand');
    const version = latest.join('.');
    return { current, latest: version, newer: compare(current, version) < 0, url: `${PAGE}/tag/${encodeURIComponent(b.tag_name)}`, published: /^\d{4}-\d\d-\d\d/.test(b.published_at || '') ? b.published_at.slice(0, 10) : '' };
  }
  async function look() {
    if (kept && now() - kept.at < KEEP_MS) return kept.answer;
    const answer = await ask(); kept = { at: now(), answer };
    return answer;
  }
  return { kind: kindOf({ packaged }), look };
}

module.exports = { createAppUpdate, compare, kindOf };

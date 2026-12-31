'use strict';
// The built-in help and the search must fit the program: every screen, button and article they name exists.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const { ARTICLES, SCREENS } = require('../../lib/help'), { createSearch } = require('../../lib/help/search.js');
const page = fs.readFileSync(path.join(__dirname, '../../xplobox-api-integrated.html'), 'utf8');
const block = (name) => { const a = page.indexOf(`const ${name} = [`); assert.ok(a > 0, name); return page.slice(a, page.indexOf('\n];', a)); };
const nav = [...block('NAV_ITEMS').matchAll(/page: '([\w ]+)'/g)].map(m => m[1]);
const ids = new Set(ARTICLES.map(a => a.id));

test('help: ids are unique, links lead somewhere, screens exist', () => {
  assert.equal(ids.size, ARTICLES.length); assert.ok(nav.length > 25); const bad = [];
  for (const a of ARTICLES) {
    for (const id of a.see) if (!ids.has(id)) bad.push(`${a.id}: see ${id}`);
    if (a.page && !nav.includes(a.page)) bad.push(`${a.id}: page ${a.page}`);
    if (a.match) assert.doesNotThrow(() => new RegExp(a.match, 'i'), a.id);
    for (const t of [a.title, a.text, ...a.steps]) for (const m of t.matchAll(/\{(#?)(\w[\w -]*)\}/g)) if (m[1] ? !ids.has(m[2]) : !nav.includes(m[2])) bad.push(`${a.id}: ${m[0]}`);
  }
  assert.deepEqual(bad, []);
  assert.deepEqual(Object.keys(SCREENS).filter(p => !nav.includes(p)), []); assert.deepEqual([...new Set(nav)].filter(p => !SCREENS[p]), []);
});

test('help: a button named in the text is on a screen', () => {
  // Words of other programs, of RouterOS and of its log.
  const other = new Set(['Forget this network', '4-way handshake timeout', 'key exchange timeout', 'bridge mode', 'DMZ', 'exposed host', 'authentication failed', 'initializing', 'queuing', 'without proper shutdown', 'Private DNS', 'Secure DNS', 'Cat 5e', 'client isolation', 'RSTP', 'could not resolve', 'not enough space', 'Netinstall', 'private address', 'IP > Cloud', 'no backup', 'stable', 'long-term']);
  const bad = [];
  for (const a of ARTICLES.filter(x => x.kind === 'problem' || x.kind === 'howto')) for (const s of [a.text, ...a.steps]) for (const m of s.matchAll(/“([^”]+)”/g)) if (!page.includes(m[1]) && !other.has(m[1])) bad.push(`${a.id}: ${m[1]}`);
  assert.deepEqual(bad, []);
});

test('search: every entry leads to a screen or an article', () => {
  const tasks = [...block('TASKS').matchAll(/\{ title: '([^']+)', find: '([^']*)', (page|help): '([\w-]+)'/g)]; assert.ok(tasks.length > 25); assert.equal(tasks.length, block('TASKS').match(/title:/g).length);
  assert.deepEqual(tasks.filter(t => !(t[3] === 'page' ? nav.includes(t[4]) : ids.has(t[4]))).map(t => t[1]), []);
  const settings = [...block('SETTINGS_FIND').matchAll(/\['(\w+)', '([^']+)', '([^']*)'\]/g)], parts = [...block('SETTINGS_NAV').matchAll(/id: '(\w+)'/g)].map(m => m[1]); assert.ok(settings.length > 18); assert.deepEqual([...new Set(settings.map(x => x[1]))].sort(), [...parts].sort(), 'every part of the settings is found');
  const find = createSearch([...tasks.map(t => ({ title: t[1], find: t[2] })), ...settings.map(x => ({ title: x[2], find: x[3] }))], t => [[8, t.title], [5, t.find]]), first = (q) => (find(q, 3)[0] || { item: {} }).item.title;
  for (const [q, want] of [['block tiktok', 'Block a website or an app'], ['net nahi chal raha', 'Internet not working?'], ['wifi password', 'Change the Wi-Fi password'], ['reboot', 'Restart the router'], ['i want to pause my phone', 'Pause the internet of a device'], ['urdu', 'Language'], ['camera port', 'Open a port'],
    // with typing errors, or written as one word
    ['blokc tikotk', 'Block a website or an app'], ['wifipassword', 'Change the Wi-Fi password'], ['portforward', 'Open a port'], ['intrnet not wrking', 'Internet not working?'], ['telegrm', 'Alerts by Telegram'], ['restrt router', 'Restart the router'], ['fnt size', 'Size of the text'], ['auto logout', 'Log out by itself']]) assert.equal(first(q), want, q);
  assert.equal(find('zzqx', 3).length, 0); assert.equal(find('', 3).length, 0);
});

test('help: links stay whole in every language', () => {
  const src = page.slice(page.indexOf('const I18n = {'), page.indexOf('(function applyLanguage')), I18n = new Function(`${src}; return I18n;`)(), links = (t) => (t.match(/\{[^}]*\}/g) || []).sort().join(), bad = [];
  for (const f of fs.readdirSync(path.join(__dirname, '../../languages'))) {
    I18n.words = JSON.parse(fs.readFileSync(path.join(__dirname, '../../languages', f), 'utf8'));
    for (const a of ARTICLES) for (const t of [a.text, ...a.steps]) if (links(I18n.t(t)) !== links(t)) bad.push(`${f} ${a.id}: ${I18n.t(t)}`);
  }
  assert.deepEqual(bad, []);
});

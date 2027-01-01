'use strict';
// "Look for a new version": what is asked, what is understood, and honest answers when it does not work.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAppUpdate, compare, kindOf } = require('../../lib/app-update.js');

const answer = (status, body) => ({ status, ok: status < 300, json: async () => { if (body === undefined) throw new Error('not JSON'); return body; } });

test('versions are compared as numbers', () => {
  assert.ok(compare('2.7.0', '2.10.0') < 0); assert.ok(compare('v3.0.0', '2.99.99') > 0); assert.equal(compare('2.8.0', 'v2.8.0'), 0);
  for (const bad of ['', 'latest', '2.8', '2.8.0-beta', null]) assert.ok(Number.isNaN(compare('2.8.0', bad)), String(bad));
});

test('a newer version is found; GitHub learns nothing about this computer; asked again only after ten minutes', async () => {
  const asked = []; let time = 0;
  const u = createAppUpdate({ current: '2.7.0', packaged: true, now: () => time, get: async (url, o) => { asked.push([url, o]); return answer(200, { tag_name: 'v2.8.0', published_at: '2027-01-02T10:00:00Z', html_url: 'https://evil.example/' }); } });
  const want = { current: '2.7.0', latest: '2.8.0', newer: true, url: 'https://github.com/mubashiribstec/Mikrotik/releases/tag/v2.8.0', published: '2027-01-02' };
  assert.deepEqual(await u.look(), want); assert.deepEqual(await u.look(), want); assert.equal(asked.length, 1);
  const [url, o] = asked[0]; assert.equal(url, 'https://api.github.com/repos/mubashiribstec/Mikrotik/releases/latest'); assert.deepEqual(Object.keys(o.headers).sort(), ['accept', 'user-agent']); assert.equal(o.headers['user-agent'], 'XploBox'); assert.equal(o.redirect, 'error'); assert.equal(o.body, undefined);
  time = 11 * 60000; await u.look(); assert.equal(asked.length, 2); assert.equal(u.kind, 'program');
});

test('the same, an older and no published version', async () => {
  const look = (current, r) => createAppUpdate({ current, packaged: false, get: async () => r }).look();
  assert.equal((await look('2.8.0', answer(200, { tag_name: 'v2.8.0' }))).newer, false); assert.equal((await look('2.9.0', answer(200, { tag_name: 'v2.8.0' }))).newer, false);
  assert.deepEqual(await look('2.8.0', answer(404, {})), { current: '2.8.0', latest: '', newer: false, url: 'https://github.com/mubashiribstec/Mikrotik/releases', published: '' });
});

test('no answer, a limit, or nonsense is said as it is, and not kept', async () => {
  let n = 0; const wrong = [() => { throw new TypeError('fetch failed'); }, () => answer(403, {}), () => answer(500, {}), () => answer(200), () => answer(200, { tag_name: '<script>' })];
  const u = createAppUpdate({ current: '2.8.0', get: async () => wrong[n++]() });
  for (const why of [/did not answer/, /only some questions per hour/, /answered 500/, /does not understand/, /does not understand/]) await assert.rejects(u.look(), e => why.test(e.message) && e.status === 502);
  assert.equal(n, 5);
});

test('how it was installed decides what the page says', () => {
  const none = () => false; assert.equal(kindOf({ packaged: true, exists: none }), 'program'); assert.equal(kindOf({ platform: 'win32', exists: none }), 'windows'); assert.equal(kindOf({ platform: 'linux', exists: none }), 'unix'); assert.equal(kindOf({ platform: 'darwin', exists: none }), 'unix');
  assert.equal(kindOf({ platform: 'linux', exists: (f) => f === '/.dockerenv' }), 'docker');
});

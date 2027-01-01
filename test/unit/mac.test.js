'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { MacConsole, openConsole, settings, _test: T } = require('../../lib/mac-telnet.js');
const { startMockRouter } = require('../mock-router.js');
const { startMockMac, useMockMac } = require('../mock-mac.js');

async function connect(opts = {}, login = {}) {
  const router = await startMockRouter({ port: 0 });
  const mac = await startMockMac(router, opts); useMockMac(settings, mac);
  const con = new MacConsole({ mac: mac.mac, username: 'admin', password: 'test', ...login });
  const close = async () => { con.close(); await new Promise(r => setTimeout(r, 80)); mac.close(); await router.close(); };
  try { await con.connect(); } catch (error) { await close(); return { error, mac, con }; }
  return { con, mac, router, close };
}

test('curve: the same public keys as Node\'s own X25519', () => {
  for (let i = 0; i < 12; i++) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
    const d = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url'), x = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
    d[0] &= 248; d[31] &= 127; d[31] |= 64; // what X25519 does with its key; both numbers are little-endian there
    assert.equal(T.publicKey(Buffer.from(d).reverse()).x.toString('hex'), Buffer.from(x).reverse().toString('hex'));
  }
  assert.equal(T.multiply(T.ORDER, T.BASE), null);
});

test('the number of a connection does not come back soon', () => {
  const numbers = Array.from({ length: 4000 }, () => new MacConsole({ mac: '48:A9:8A:00:00:01', username: 'a', password: 'b' }).session);
  assert.equal(new Set(numbers).size, 4000); assert.ok(numbers.every(n => n > 0 && n < 65536));
});

test('packets: header and fields', () => {
  const from = Buffer.from('020000000099', 'hex'), to = Buffer.from('48a98a000001', 'hex');
  const p = T.packet({ type: 1, from, to, session: 0x1234, counter: 7, body: Buffer.concat([T.field(3, Buffer.from('admin')), Buffer.from('hi')]) });
  assert.equal(p.toString('hex'), '0101' + '020000000099' + '48a98a000001' + '1234' + '0015' + '00000007' + '563412ff' + '03' + '00000005' + '61646d696e' + '6869');
  const back = T.readFields(T.readPacket(p).body);
  assert.deepEqual([back.fields.map(f => [f.type, f.data.toString()]), back.text.toString()], [[[3, 'admin']], 'hi']);
  assert.equal(T.readPacket(T.packet({ type: 2, from, to, session: 0x1234, counter: 0, fromServer: true })).session, 0x1234);
  assert.equal(T.readPacket(Buffer.alloc(5)), null);
  assert.equal(T.readFields(Buffer.concat([T.field(3, Buffer.alloc(4)).subarray(0, 11)])).fields.length, 0); // cut off
});

test('console text: screen, prompt, long rows, several lines', () => {
  assert.equal(T.screenText('a\r\r\nxx\ryy\r\n'), 'a\nyy\n');
  for (const p of ['[admin@MikroTik] > ', '\n[a b@Büro 1] /ip/address> ', '\n[admin@x] <SAFE> ']) assert.match(p.replace('<SAFE> ', '<SAFE> > '), T.PROMPT);
  assert.doesNotMatch('comment=[x@y] > z', T.PROMPT);
  assert.equal(T.oneLine('# note\n/ip address\nadd address=1.1.1.1/32 \\\n  comment="a"\tdisabled=no'), '/ip address; add address=1.1.1.1/32 comment="a" disabled=no');
  assert.equal(T.joinWrapped(` 0 ${'a'.repeat(508)}\nbb\n 1 c`), ` 0 ${'a'.repeat(508)}bb\n 1 c`);
});

test('login and commands: the answer is exactly what the command printed', async () => {
  const { con, mac, router, close } = await connect();
  try {
    assert.match(await con.exec('/system identity print'), /^\s*name: /);
    assert.equal(await con.exec('/ip address print terse'), router.run('/ip address print terse'));
    assert.equal(await con.exec('/ip address add address=10.9.9.1/24 interface=bridge comment="a \\"b\\" ü"'), '');
    assert.equal(router.config['/ip address'].at(-1).comment, 'a "b" ü');
    assert.equal((await con.exec('/bad command')).trim(), 'bad command name bad'); // refused as a whole
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => con.exec(`:put "n${i}"`)));
    assert.deepEqual(many.map(x => x.trim()), Array.from({ length: 12 }, (_, i) => `n${i}`));
    assert.ok(!mac.typed.join().includes('test'), 'the password is never typed');
  } finally { await close(); }
  assert.equal(mac.ended.length, 1);
});

test('a bad network: lost and repeated packets change nothing', async () => {
  const { con, router, close, error } = await connect({ loss: 4, twice: true, color: true, noise: true });
  assert.ifError(error);
  try {
    for (let i = 0; i < 60; i++) router.config['/ip firewall address-list'].push({ list: 'big', address: `10.1.${i}.0/24`, comment: 'x'.repeat(40) });
    const want = router.run('/ip firewall address-list print terse');
    for (let i = 0; i < 3; i++) assert.equal(await con.exec('/ip firewall address-list print terse'), want);
  } finally { await close(); }
});

test('wrong password, no such user, silent router, old login', async () => {
  for (const login of [{ password: 'nope' }, { username: 'bob' }]) assert.match((await connect({}, login)).error.message, /invalid user name or password/);
  assert.equal((await connect({ silent: true })).error.noAnswer, true);
  assert.equal((await connect({ oldLogin: true })).error.oldLogin, true); // only when the user allows it
  const old = await connect({ oldLogin: true }, { allowOldLogin: true }); assert.ifError(old.error);
  assert.match(await old.con.exec('/system identity print'), /name:/); await old.close();
  assert.match((await connect({ oldLogin: true }, { allowOldLogin: true, password: 'x' })).error.message, /invalid user name/);
  assert.equal(T.hub.sessions.size, 0);
});

test('a login the router forgets halfway: one more try, but never after a wrong password', async () => {
  const router = await startMockRouter({ port: 0 }), login = { username: 'admin', password: 'test' }, usual = settings.silentMs;
  const go = async (opts, extra = {}) => {
    const mac = await startMockMac(router, opts); useMockMac(settings, mac); settings.silentMs = 1000; const tries = [];
    try { const con = await openConsole({ mac: mac.mac, ...login, ...extra }, (c, n) => tries.push(n)); const said = await con.exec(':put "in"'); con.close(); return { said, tries, asked: mac.count.started }; }
    catch (e) { return { error: e.message, tries, asked: mac.count.started }; } finally { await new Promise(r => setTimeout(r, 60)); mac.close(); }
  };
  try {
    for (const opts of [{ forget: 1 }, { forgetLate: 1 }]) { const r = await go(opts); assert.deepEqual([r.said && r.said.trim(), r.tries, r.asked], ['in', [1, 2], 2], JSON.stringify(r)); }
    const gone = await go({ forgetLate: 9 }); assert.match(gone.error, /did not finish the login in time/); assert.deepEqual([gone.tries, gone.asked], [[1, 2], 2]);
    const wrong = await go({}, { password: 'nope' }); assert.match(wrong.error, /invalid user name/); assert.equal(wrong.asked, 1, 'a wrong password is sent once');
    // Logging out while it is still trying ends it
    const mac = await startMockMac(router, { forgetLate: 9 }); useMockMac(settings, mac); settings.silentMs = 5000; let first;
    const p = openConsole({ mac: mac.mac, ...login }, (c) => { first ||= c; }).then(() => 'in', e => e.message); await new Promise(r => setTimeout(r, 150)); first.close(); assert.match(await p, /was lost/); assert.equal(mac.count.started, 1); mac.close();
    assert.equal(T.hub.sessions.size, 0);
  } finally { settings.silentMs = usual; await router.close(); }
});

test('a refused command is recognised even without an echo', async () => {
  const { con, close } = await connect({ noEcho: true });
  try { assert.equal((await con.exec('/bad command')).trim(), 'bad command name bad'); assert.match(await con.exec(':put "7"'), /7/); } finally { await close(); }
});

test('this computer gets another address during the connection', async () => {
  const { con, mac, close } = await connect();
  try {
    const old = con.link.socket; old.close(); con.link.write = () => {}; // what a vanished address looks like
    useMockMac(settings, mac, { address: '127.0.0.5' });
    assert.match(await con.exec('/system identity print'), /name:/);
    assert.equal(con.link.address, '127.0.0.5');
  } finally { await close(); }
});

test('a new router: its questions are answered without removing its default settings', async () => {
  const { con, mac, close, error } = await connect({ license: true, defaults: true, newPassword: true, password: '' }, { password: '' });
  assert.ifError(error);
  assert.equal(mac.opts.wrongAnswer, undefined); assert.equal(con.passwordAsked, true);
  assert.match(await con.exec('/system identity print'), /name:/); await close();
});

test('live output, Stop, questions, no answer and a lost connection', async () => {
  const { con, mac, close } = await connect();
  try {
    let seen = ''; const p = con.exec('/ping 1.1.1.1', { onData: d => { seen += d; }, timeoutMs: 0 });
    while (seen.split('\n').length < 4) await new Promise(r => setTimeout(r, 10));
    p.stop(); assert.ok((await p).startsWith(seen.slice(0, 40)));
    assert.match(await con.exec('/system backup load name="x"', { answer: 'y\n' }), /rebooting now/);
    await assert.rejects(con.exec('/hang', { timeoutMs: 150 }), /did not answer/);
    assert.match(await con.exec(':put "still here"'), /still here/);
    const hung = con.exec('/hang'); setTimeout(() => { for (const c of mac.clients.values()) c.hangup(); }, 60);
    await assert.rejects(hung, /MAC connection .* lost/);
    await assert.rejects(con.exec(':put 1'), /lost/);
  } finally { await close(); }
});

test('login: zeros in front of the shared number are left out, as RouterOS does', () => {
  // Numbers of a login RouterOS 6.49 refused while XploBox still sent the zeros (made-up test router).
  const router = Buffer.from('0b95cc8e233a1ebab4bff9dcea138c9faff992bbd546c8905cdb440ed9c831f901ff2856b69d45185218822f74c3a88ee8', 'hex');
  const proof = T.loginProof({ user: 'admin', password: '', salt: router.subarray(33), server: router.subarray(0, 32), serverOdd: router[32],
    secret: Buffer.from('e1944c25655eb401e55e66ccb2dc51fa0f90bbd5b3d1c641662a1f43b8557fd9', 'hex'), own: Buffer.from('61788fce8efceb34985c0efb0a4fb3ef10a02a2cf2a996389b5f6863dc17c4a4', 'hex') });
  assert.equal(proof.toString('hex'), '88874a74e1b904d89fe2928411c1b2b069ada8aac6fe72abdb0be0bff1847815');
});

test('login: a user whose hidden number starts with a zero can log in too', async () => {
  // A user RouterOS 6.49 refused every time (made-up password).
  const who = { user: 'u508', password: 'Str0ng-pass-7', salt: Buffer.from('5a323016def023d8b354e7e95afab4c7', 'hex') };
  const key = T.publicKey(T.passwordSecret(who.user, who.password, who.salt)).x;
  assert.equal(crypto.createHash('sha256').update(key).digest()[0], 0, 'this is such a user');
  const { con, close, error } = await connect(who, { username: who.user, password: who.password });
  assert.ifError(error); con.close(); await close();
});

test('login: old "login failure" warnings after a good login do not mean it was refused', async () => {
  const { con, close, error } = await connect({ oldWarnings: true });
  assert.ifError(error);
  try { assert.match(await con.exec('/system identity print'), /name: /); } finally { await close(); }
});

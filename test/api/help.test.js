'use strict';
// Without internet and without AI: the built-in help and "Internet not working?". And the AI on one's own computer.
const os = require('os'), fs = require('fs'), path = require('path');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-help-'));
process.env.XPLOBOX_API_RATE_LIMIT = '1000000'; process.env.XPLOBOX_MONITOR_MS = 'off'; process.env.XPLOBOX_TEST_MEMORY_GB = '8';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startMockRouter } = require('../mock-router.js'), { startMockOllama } = require('../mock-ollama.js'), { startMockAi } = require('../mock-ai.js');

let I, router, srv, base, sid, own, ai;
const call = async (p, body, h = {}) => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-session-id': sid, ...h }, body: body && JSON.stringify(body) }); const text = await r.text(); let b; try { b = JSON.parse(text); } catch { b = text.trim().split('\n').map(l => JSON.parse(l)); } return { status: r.status, body: b, headers: r.headers }; };
const rows = (m) => router.config[m];
const step = async (id) => { const r = await call(`/api/internet-check/${id}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const fix = async (s) => { const r = await call(s.fix.path, s.fix.body); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

before(async () => {
  own = await startMockOllama(); process.env.XPLOBOX_OLLAMA_URL = own.url; ai = await startMockAi();
  const mod = require('../../server-enhanced.js'); I = mod._internals; router = await startMockRouter({ port: 0 });
  rows('/ip address').push({ address: '127.0.0.1/8', interface: 'bridge' }); rows('/ip arp').push({ address: '127.0.0.1', 'mac-address': '02:00:00:00:AA:01', interface: 'bridge' });
  srv = await mod.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`;
  const go = (b) => call('/api/login', { host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', ...b }).then(r => r.body); sid = (await go({ acceptFingerprint: (await go()).hostKey.fingerprint })).sessionId; assert.ok(sid);
});
after(async () => { for (const id of [...I.sessions.keys()]) I.endSession(id); srv.closeAllConnections(); srv.close(); router.close(); own.close(); ai.close(); fs.rmSync(process.env.XPLOBOX_DATA_DIR, { recursive: true, force: true }); });

test('internet check: everything works, and it only reads', async () => {
  const from = router.log.length, seen = []; let id = 'cable';
  while (id) { const r = await step(id); seen.push([id, r.state]); assert.ok(r.text); id = r.next; }
  assert.deepEqual(seen.map(x => x[1]), Array(7).fill('ok'), JSON.stringify(seen)); assert.equal(seen.length, 7);
  assert.deepEqual(router.log.slice(from).filter(c => !/ print|^:put|^\/ping|^\/export/.test(c)), []);
  assert.equal((await call('/api/internet-check/constructor')).status, 400); assert.equal((await call('/api/internet-check/fix', { id: 'x' })).status, 400);
});

test('internet check: every fault is found, and its button repairs it', async () => {
  const wan = rows('/ip dhcp-client')[0].interface, port = rows('/interface').find(i => i.name === wan), client = rows('/ip dhcp-client')[0], flags = port._flags;
  // the cable, the port
  port._flags = ''; let s = await step('cable'); assert.equal(s.state, 'bad'); assert.match(s.text, /no signal/); assert.ok(s.todo.length > 1); assert.equal(s.names, wan);
  port._flags = 'X'; s = await step('cable'); assert.match(s.text, /switched off/); await fix(s); assert.ok(!port._flags.includes('X')); port._flags = flags;
  client._flags = 'X'; const has = rows('/ip address').filter(a => a.interface === wan), rt = rows('/ip route').splice(0); router.config['/ip address'] = rows('/ip address').filter(a => a.interface !== wan);
  s = await step('address'); assert.match(s.text, /DHCP client is switched off/, JSON.stringify(s)); await fix(s); assert.ok(!client._flags.includes('X')); rows('/ip address').push(...has); rows('/ip route').push(...rt);
  // the provider gives no address
  const status = client.status, given = rows('/ip address').filter(a => a.interface === wan); client.status = 'searching...'; router.config['/ip address'] = rows('/ip address').filter(a => a.interface !== wan);
  s = await step('address'); assert.equal(s.state, 'bad'); assert.match(s.text, /no address/); const from = router.log.length; await fix(s); assert.ok(router.log.slice(from).some(c => /dhcp-client release/.test(c))); client.status = status; rows('/ip address').push(...given);
  assert.equal((await call('/api/internet-check/fix', { id: 'client-on' })).status, 409);
  // two lines, one of them asks for no address: the internet works, and the line still gets its button
  const second = { _flags: 'X', interface: 'ether5', 'add-default-route': 'yes', status: 'stopped' }; rows('/ip dhcp-client').push(second); rows('/interface list member').push({ list: 'WAN', interface: 'ether5' });
  const unused = { _flags: 'X', interface: 'ether8', status: 'stopped' }, link = rows('/interface').find(i => i.name === 'ether5'), was = link._flags; rows('/ip dhcp-client').splice(0, 0, unused); link._flags = 'R';
  s = await step('address'); assert.equal(s.state, 'warn', JSON.stringify(s)); assert.match(s.text, /One internet line asks for no address/); assert.equal(s.names, 'ether5'); await fix(s); assert.ok(!second._flags.includes('X')); assert.equal(unused._flags, 'X', 'only the line that was shown'); link._flags = was; rows('/ip dhcp-client').shift(); rows('/ip dhcp-client').pop(); rows('/interface list member').pop();
  // nothing answers: the way, the box, the provider
  router.config._dead = ['1.1.1.1', '8.8.8.8', 'example.com']; router.config._noDns = true; s = await step('internet'); assert.equal(s.state, 'bad'); assert.match(s.text, /box of your provider answers/, JSON.stringify(s));
  router.config._dead.push(s.names); s = await step('internet'); assert.match(s.text, /nothing on the internet answers/);
  // names from the router's memory or the box of the provider prove nothing: without a default route there is no internet
  router.config._noDns = false; assert.equal((await step('internet')).state, 'bad', 'pings and servers on the internet are silent');
  const all = rows('/ip route').splice(0); s = await step('internet'); assert.match(s.text, /no default route/); client['add-default-route'] = 'no'; await fix(s); assert.equal(client['add-default-route'], 'yes'); rows('/ip route').push(...all); router.config._dead = []; router.config._noDns = true;
  // names
  s = await step('names'); assert.equal(s.state, 'bad'); await fix(s); assert.match(JSON.stringify((await call('/api/dns')).body), /1\.1\.1\.1.{1,3}8\.8\.8\.8/); s = await step('names'); assert.match(s.fix.label, /9\.9\.9\.9/, 'not the same servers again'); router.config._noDns = false; assert.equal((await step('names')).state, 'ok');
  // sharing
  const nat = rows('/ip firewall nat').find(r => r.action === 'masquerade'); nat._flags = 'X'; s = await step('sharing'); assert.equal(s.state, 'bad'); await fix(s); assert.ok(!nat._flags.includes('X')); assert.equal((await step('sharing')).state, 'ok');
  // devices: no addresses, no names, a rule that stops everybody
  const server = rows('/ip dhcp-server')[0], sf = server._flags; server._flags = 'X'; s = await step('devices'); assert.match(s.text, /DHCP server is switched off/); await fix(s); assert.ok(!server._flags.includes('X')); server._flags = sf;
  const rule = { chain: 'forward', action: 'drop', 'src-address': '192.168.88.0/24' }; rows('/ip firewall filter').unshift(rule); s = await step('devices'); assert.match(s.text, /blocks the internet for all/); assert.equal(s.page, 'Firewall'); rows('/ip firewall filter').shift();
  // this device
  s = await step('you'); assert.equal(s.state, 'ok'); await call('/api/devices/pause', { mac: '02:00:00:00:AA:01', ip: '127.0.0.1', paused: true }); s = await step('you'); assert.equal(s.state, 'bad'); assert.match(s.text, /paused/); await fix(s); assert.equal((await step('you')).state, 'ok');
});

test('help: there before a login, the same for everybody', async () => {
  const r = await fetch(`${base}/api/help`); assert.equal(r.status, 200); const { articles } = await r.json(); assert.ok(articles.length > 200); assert.ok(articles.every(a => a.id && a.title && (a.text || a.cmds.length)));
  // Asked again, it isn't sent again. (fetch adds "no-cache" to such a question, a browser doesn't.)
  const http = require('http'), again = await new Promise((yes, no) => http.get(`${base}/api/help`, { headers: { 'if-none-match': r.headers.get('etag') } }, x => { x.resume(); yes(x.statusCode); }).on('error', no)); assert.equal(again, 304);
});

test('Ollama: found, a model with one click, and asked with enough room', async () => {
  let r = await call('/api/ai/ollama'); assert.equal(r.body.running, true); assert.equal(r.body.version, '0.12.3'); assert.deepEqual(r.body.models, [{ name: 'llama3.2:latest', gb: 3.4 }]); assert.equal(r.body.suggestion.name, 'qwen3.5:4b', '8 GB of memory');
  assert.equal((await call('/api/ai/ollama/pull', { model: 'evil/model' })).status, 400);
  own.state.pull = 'pull model manifest: no such host'; r = await call('/api/ai/ollama/pull', { model: 'qwen3.5:4b' }); assert.match(JSON.stringify(r.body), /could not be downloaded: .*no such host/); own.state.pull = null;
  r = await call('/api/ai/ollama/pull', { model: 'qwen3.5:4b' }); const end = r.body.at(-1); assert.equal(end.type, 'done', JSON.stringify(r.body)); assert.equal(end.settings.provider, 'ollama'); assert.equal(end.settings.model, 'qwen3.5:4b'); assert.ok(r.body.some(x => x.type === 'progress' && x.total === 1000));
  own.calls.length = 0; own.state.reply = 'Look at **Clients**.'; r = await call('/api/ai/ask', { message: 'one device has no internet', mode: 'ask' }); const done = r.body.at(-1); assert.equal(done.type, 'done', JSON.stringify(done)); assert.match(JSON.stringify(r.body), /Clients/);
  const sent = own.calls.find(c => c.url === '/api/chat').body; assert.equal(sent.options.num_ctx, 8192); assert.equal(sent.think, false); assert.equal(sent.stream, true); const all = sent.messages.map(m => m.content).join('\n'); assert.match(all, /<xplobox_help>/); assert.ok(all.length < 8192 * 3, `${all.length} characters fit`); assert.ok(done.help.includes('one-device'), JSON.stringify(done.help));
  // a model without "thinking" isn't told to stop it; a model that isn't there is said in plain words
  await call('/api/ai/settings', { provider: 'ollama', model: 'llama3.2:latest', baseUrl: own.url }); own.calls.length = 0; await call('/api/ai/ask', { message: 'hello', mode: 'ask' }); assert.equal('think' in own.calls.find(c => c.url === '/api/chat').body, false);
  await call('/api/ai/settings', { provider: 'ollama', model: 'gone:1b', baseUrl: own.url }); r = await call('/api/ai/ask', { message: 'hello', mode: 'ask' }); assert.match(JSON.stringify(r.body), /not found|does not have|not installed/i);
  // stopped half way: nothing is saved, and the next one can start
  own.state.slow = 60; own.state.models = []; const stop = new AbortController(), p = fetch(`${base}/api/ai/ollama/pull`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': sid }, body: JSON.stringify({ model: 'qwen3.5:9b' }), signal: stop.signal }).then(x => x.text()).catch(() => 'stopped');
  await new Promise(x => setTimeout(x, 90)); assert.equal((await call('/api/ai/ollama')).body.pulling.model, 'qwen3.5:9b'); assert.equal((await call('/api/ai/ollama/pull', { model: 'qwen3.5:9b' })).status, 409); stop.abort(); assert.equal(await p, 'stopped'); await new Promise(x => setTimeout(x, 150));
  assert.equal((await call('/api/ai/ollama')).body.pulling, null); assert.equal((await call('/api/ai/settings')).body.model, 'gone:1b');
});

test('Ollama: not there is an answer, not an error', async () => {
  own.close(); const r = await call('/api/ai/ollama'); assert.equal(r.status, 200); assert.equal(r.body.running, false); assert.ok(r.body.suggestion);
});

test('explain a risk: only XploBox\'s own sentences go to the AI', async () => {
  await call('/api/ai/settings', { provider: 'custom', model: 'm', key: 'mock-key-123456', baseUrl: ai.url }); ai.queue.push('This would cut you off. It is fine when you stand next to the router.');
  const risky = await call('/api/ip-addresses/remove', { id: router.idOf(rows('/ip address').find(a => a.address === '127.0.0.1/8')), address: '127.0.0.1/8' }, { 'x-check': '1' }); assert.equal(risky.status, 428); assert.equal(risky.body.check.ai, true);
  ai.calls.length = 0; const r = await call('/api/ai/explain-risk', { ids: risky.body.check.risks.map(x => x.id).concat('constructor', '<b>'), lang: 'en' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.match(r.body.text, /cut you off/);
  const sent = ai.calls[0].body; assert.match(sent, /You reach the router at this address/); assert.doesNotMatch(sent, /127\.0\.0\.1|192\.168\.88|constructor|<b>/); assert.equal((await call('/api/ai/explain-risk', { ids: ['nope'] })).status, 400);
  await fetch(`${base}/api/ai/settings`, { method: 'DELETE', headers: { 'x-session-id': sid } }); const off = await call('/api/masquerade/toggle', { enabled: false }, { 'x-check': '1' }); assert.equal(off.status, 428); assert.equal(off.body.check.ai, undefined);
});

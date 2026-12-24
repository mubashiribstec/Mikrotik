'use strict';
// What both office VPN lab tests share: starts XploBox, logs in to the first router and measures
// from the PC behind it. Every step tidies up after itself, and the tunnel must work again then.
const os = require('os'), fs = require('fs'), path = require('path');
const assert = require('node:assert/strict');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-vpn-'));
process.env.XPLOBOX_API_RATE_LIMIT = '1000000'; process.env.XPLOBOX_MONITOR_MS = '3000';
const mod = require('../../server-enhanced.js');
const { router, setUpOther, setUpOffice, pc, reaches, until, sleep, REFUSED } = require('./vpn-routers.js');

const GOOD = { ping: true, downloads: '6/6' };

async function lab(steps) {
  let sid; const failed = [], refused = []; let passed = 0, at = '';
  const [office, other] = await Promise.all([router('office', 2222), router('other', 2223)]);
  await setUpOther(other); await setUpOffice(office); await until('the first tunnel', () => reaches());
  const srv = await mod.start(0, '127.0.0.1', { quiet: true }), base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (p, body, more = {}) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', connection: 'close', ...(sid ? { 'x-session-id': sid } : {}), ...more }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const ok = async (p, body, more) => { const r = await call(p, body, more); assert.equal(r.status, 200, `${p} ${r.status} ${JSON.stringify(r.body).slice(0, 500)}`); return r.body; };
  async function login(extra = {}) {
    sid = null; const L = { host: '127.0.0.1', port: 2222, username: 'admin', password: '', connectionType: 'ssh', ...extra };
    let r; const end = Date.now() + 60000;
    for (;;) {
      r = await call('/api/login', L); if (r.status === 409) r = await call('/api/login', { ...L, acceptFingerprint: r.body.hostKey.fingerprint });
      // Just after the start RouterOS sometimes closes the connection. XploBox says: try again in a minute.
      if (!/may still be starting/.test(r.body.error || '') || Date.now() > end) break;
      console.log('      still starting, once more'); await sleep(3000);
    }
    assert.equal(r.status, 200, JSON.stringify(r.body)); sid = r.body.sessionId;
    const conn = mod._internals.connections.get(sid), name = conn._executeRaw ? '_executeRaw' : 'execute', real = conn[name].bind(conn);
    conn[name] = async (cmd, ...a) => { const o = await real(cmd, ...a); if (REFUSED.test(String(o).slice(0, 300)) && !/print/.test(cmd)) refused.push(`[${at}] ${cmd.slice(0, 300)}\n      → ${String(o).trim().slice(0, 200)}`); return o; };
    return sid;
  }
  const curl = (url, ...more) => pc('curl', '-s', '-m', '12', '-o', '/dev/null', '-w', '%{http_code} %{size_download}', ...more, url).trim();
  const online = () => /^403|^200|^30/.test(curl('http://104.16.132.229/'));
  // A download through the tunnel: many packets, many connections (ping alone doesn't meet FastTrack or load balancing).
  const downloads = (n = 6) => { let good = 0, last = ''; for (let i = 0; i < n; i++) { last = curl('http://192.168.77.10/'); if (/^200 [1-9]/.test(last)) good++; } return `${good}/${n}${good === n ? '' : ` (last: ${last})`}`; };
  const fromOther = async () => / received=[1-9]| 0% packet|packet-loss=0%/.test(await other.raw('/ping address=192.168.88.50 src-address=192.168.77.1 count=3'));
  const tunnel = async () => ({ ping: reaches(), downloads: downloads() });
  async function step(name, fn, tidy) {
    at = name; const t = Date.now();
    try { await fn(); passed++; console.log(`ok   ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`); }
    catch (e) { failed.push(name); console.log(`FAIL ${name}${e.cause ? ` (${e.cause.code || ''} ${e.cause.message})` : ''}\n     ${String(e.message).split('\n').slice(0, 14).join('\n     ')}`); console.log('     log: ' + (await office.raw('/log print')).trim().split('\n').slice(-12).join('\n          ')); }
    if (tidy) try { at = `tidy: ${name}`; await tidy(); await until('the tunnel after tidying up', () => reaches(), 60000); } catch (e) { console.log(`     TIDY UP FAILED: ${e.message}`); }
  }
  await login(); console.log('RouterOS', (await ok('/api/terminal/info')).version);
  await steps({ office, other, call, ok, login, session: (id) => { sid = id; }, curl, online, downloads, fromOther, tunnel, step, internals: mod._internals });
  for (const r of new Set(refused)) console.log('REFUSED', r);
  console.log(`\n${passed} passed, ${failed.length} failed${failed.length ? `: ${failed.join(' | ')}` : ''}, ${refused.length} refused commands`);
  office.close(); other.close(); process.exit(failed.length ? 1 : 0);
}

module.exports = { lab: (steps) => lab(steps).catch(e => { console.error('TEST BROKE', e); process.exit(1); }), GOOD, assert, pc, reaches, until, sleep };

// Asks a virtual RouterOS (CHR) how it really behaves and prints the raw answers.
//   node test/chr/probe.js            (after test/chr/boot.sh)
'use strict';
const { Client } = require('ssh2');
const { execFileSync } = require('child_process');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function connect() {
  return new Promise((resolve, reject) => {
    const c = new Client(); c.setMaxListeners(0);
    c.on('ready', () => resolve(c)).on('error', reject).on('close', () => reject(new Error('closed'))); // a router that is still starting closes without an error
    c.connect({ host: '127.0.0.1', port: 2222, username: 'admin', password: '', readyTimeout: 8000, algorithms: { kex: { append: ['diffie-hellman-group14-sha1'] } } });
  });
}
async function connectWait(max = 120) { for (let i = 0; ; i++) { try { return await connect(); } catch (e) { if (i > max) throw e; await sleep(1000); } } }
const exec = (c, cmd, ms = 25000) => new Promise((resolve) => {
  let out = ''; const t = setTimeout(() => resolve(out + '\n<<TIMEOUT>>'), ms);
  c.exec(cmd, (err, s) => { if (err) { clearTimeout(t); return resolve('<<' + err.message + '>>'); } s.on('data', d => out += d); s.stderr.on('data', d => out += '[stderr]' + d); s.on('close', () => { clearTimeout(t); resolve(out); }); });
});
const pc = (...a) => { try { return execFileSync('sudo', ['ip', 'netns', 'exec', 'pc', ...a], { encoding: 'utf8', timeout: 40000, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return 'ERR ' + e.message + (e.stderr || ''); } };
(async () => {
  let c = await connectWait();
  const show = async (cmd, ms) => { const o = await exec(c, cmd, ms); console.log(`\n$ ${cmd}\n${o.replace(/\r/g, '').trimEnd().slice(0, 3500)}`); return o; };
  for (const x of ['/system resource print', '/system license print', '/system routerboard print', '/system clock print', '/interface print terse', '/ip dhcp-client print terse', '/ip firewall filter print terse', '/user print terse']) await show(x);
  await show('/ip dhcp-client add interface=ether2 add-default-route=yes default-route-distance=2');
  await show('/ip address add address=192.168.88.1/24 interface=ether3');
  if (process.argv[2] === 'prepare') { c.end(); return; } // only what chr.test.js needs
  await show('/ip firewall nat add chain=srcnat out-interface=ether1 action=masquerade');
  await show('/ip firewall nat add chain=srcnat out-interface=ether2 action=masquerade');
  await show('/ip firewall filter add chain=forward action=fasttrack-connection connection-state=established,related');
  await show('/ip firewall filter add chain=forward action=accept connection-state=established,related');
  pc('ip', 'addr', 'add', '192.168.88.50/24', 'dev', 'xbtap0'); pc('ip', 'route', 'add', 'default', 'via', '192.168.88.1');
  await sleep(4000);
  for (const x of ['/ip route print terse', '/ip route print detail', '/ip dhcp-client print terse', '/ip arp print terse']) await show(x);
  // 1. scheduler: when does it run for the first time, and what does print show?
  await show('/system scheduler add name=t1 interval=10s on-event="/system identity set name=fired"');
  await show('/system scheduler print terse'); await show('/system scheduler print detail');
  await sleep(4000); await show('/system identity print'); await sleep(9000); await show('/system identity print');
  await show('/system scheduler remove [find name=t1]');
  // a timer that runs exactly once, set in the future
  await show(':put [/system clock get time]'); await show(':put [/system clock get date]');
  // 2. time matcher
  await show('/ip firewall filter add chain=forward src-mac-address=02:00:00:00:00:51 action=drop time=21h-23h59m59s,mon,tue comment="bed a"');
  await show('/ip firewall filter add chain=forward src-mac-address=02:00:00:00:00:51 action=drop time=0s-7h,mon,tue comment="bed b"');
  await show('/ip firewall filter add chain=forward src-mac-address=02:00:00:00:00:51 action=drop time=22h-6h,mon,tue comment="bed wrap"');
  await show('/ip firewall filter print terse where comment~"bed"');
  // 3. traffic counters, with FastTrack
  await show('/ip dns set servers=10.0.2.3 allow-remote-requests=yes');
  console.log('\n[pc] ping', pc('ping', '-c', '2', '192.168.88.1'));
  console.log('\n[pc] download', pc('curl', '-s', '-o', '/dev/null', '-w', '%{http_code} %{size_download} bytes %{time_total}s', '-m', '30', 'http://speed.cloudflare.com/__down?bytes=400000', '--resolve', 'speed.cloudflare.com:80:' + (String(execFileSync('getent', ['ahostsv4', 'speed.cloudflare.com'])).split(' ')[0])));
  for (const x of ['/ip firewall connection print terse', '/ip firewall connection print detail', '/ip firewall connection print terse proplist=protocol,src-address,dst-address,reply-src-address,orig-bytes,repl-bytes,orig-fasttrack-bytes,repl-fasttrack-bytes', '/ip firewall filter print stats', '/interface print stats']) await show(x);
  // 4. ping output and fetch
  for (const x of ['/tool ping address=10.0.2.2 count=3', '/tool ping address=10.0.2.2 count=3 interval=200ms', '/tool ping address=203.0.113.9 count=2', '/ping address=10.0.2.2 count=2', '/ping address=google.com count=2', ':put [/ip dhcp-client get [find interface="ether1"] script]', ':put [/ip route find dst-address="0.0.0.0/0"]', '/ip firewall connection remove [find src-address~"^192\\.168\\.88\\.50(:|\\$)"]', '/ip firewall connection print terse where src-address~"^192\\.168\\.88\\.50(:|\\$)"', ':put [:resolve "speed.cloudflare.com"]']) await show(x);
  await show('/tool fetch url="https://speed.cloudflare.com/__down\\?bytes=300000" output=none');
  await show('/tool fetch url="http://speed.cloudflare.com/__down\\?bytes=300000" output=none');
  // 5. undo by backup: does load work without a question, inside a scheduler?
  await show('/system backup save name=xb-undo dont-encrypt=yes'); await show('/file print terse where name~"xb-undo"');
  await show('/system identity set name=changed');
  await show('/system scheduler add name=t2 interval=5s on-event="/system scheduler remove [find name=t2]; /system backup load name=xb-undo.backup password=\\"\\""');
  const t0 = Date.now(); let gone = 0;
  for (let i = 0; i < 90; i++) { await sleep(1000); let o = ''; try { o = await exec(c, '/system identity print', 3000); } catch { /* closed */ } if (!gone && !/name/.test(o)) { gone = Date.now() - t0; break; } }
  console.log('\nconnection lost after ms', gone); try { c.end(); } catch {}
  await sleep(5000); c = await connectWait(90); console.log('back after ms', Date.now() - t0);
  for (const x of ['/system identity print', '/system scheduler print detail', '/system resource print', '/file print terse', '/log print']) await show(x);
  c.end(); process.exit(0);
})().catch(e => { console.error('PROBE FAILED', e); process.exit(1); });

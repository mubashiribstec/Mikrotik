// The two routers of the office VPN lab (vpn-lab.sh): logs in to both and gives them their settings.
'use strict';
const { Client } = require('ssh2');
const { execFileSync } = require('child_process');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const REFUSED = /expected end of command|bad command name|syntax error|bad parameter|failure:|input does not match|expected |invalid value|no such item|out of range|unknown parameter|missing value|no such command/i;

async function open(port) {
  for (let i = 0; ; i++) {
    try {
      return await new Promise((yes, no) => {
        const c = new Client(); c.setMaxListeners(0);
        c.on('ready', () => yes(c)).on('error', no).on('close', () => no(new Error('closed')));
        c.connect({ host: '127.0.0.1', port, username: 'admin', password: '', readyTimeout: 8000, algorithms: { kex: { append: ['diffie-hellman-group14-sha1'] } } });
      });
    } catch (e) { if (i > 90) throw e; await sleep(1000); }
  }
}
async function router(name, port) {
  let c = await open(port);
  const raw = (cmd, ms = 60000) => new Promise((yes) => {
    let out = ''; const t = setTimeout(() => yes(`${out}\n<<TIMEOUT>>`), ms);
    c.exec(cmd, (err, s) => { if (err) { clearTimeout(t); return yes(`<<${err.message}>>`); } s.on('data', d => { out += d; }); s.stderr.on('data', d => { out += d; }); s.on('close', () => { clearTimeout(t); yes(out.replace(/\r/g, '')); }); });
  });
  const run = async (cmd) => { const o = await raw(cmd); if (REFUSED.test(o)) throw new Error(`${name} refused: ${cmd}\n   → ${o.trim()}`); return o.trim(); };
  const upload = (file, text) => new Promise((yes, no) => c.sftp((e, s) => (e ? no(e) : s.writeFile(file, text, (x) => (x ? no(x) : yes())))));
  return { name, raw, run, upload, close: () => c.end() };
}
const KEYS = { one: 'Lab-key-number-1', two: 'Lab-key-number-2', three: 'Lab-key-number-3' };
const PINGABLE = ['1.1.1.1', '9.9.9.9', '8.8.4.4', '208.67.222.222', '1.1.1.2', '9.9.9.10', '94.140.14.14', '208.67.222.220', '1.0.0.2', '149.112.112.10'];
const LINES = [
  { tunnel: 'one', port: 'ether2', ip: '198.51.100.2', gw: '198.51.100.1', remote: '192.0.2.11', label: 'Fiber' },
  { tunnel: 'two', port: 'ether3', ip: '203.0.113.2', gw: '203.0.113.1', remote: '192.0.2.22', label: 'Cable' },
  { tunnel: 'three', port: 'ether4', ip: '198.51.100.66', gw: '198.51.100.65', remote: '192.0.2.11', label: 'Radio' },
];
// The other office answers on two addresses; the internet is behind it too.
async function setUpOther(o) {
  await o.run('/system identity set name=other');
  await o.run('/interface bridge add name=hq');
  for (const a of ['192.0.2.11/32', '192.0.2.22/32', '192.168.77.1/24', '192.168.77.10/24']) await o.run(`/ip address add address=${a} interface=hq`);
  for (const l of LINES) await o.run(`/ip address add address=${l.gw}/29 interface=${l.port}`);
  // Test addresses XploBox uses to check the internet behind a line (nobody else answers pings here).
  for (const a of PINGABLE) await o.run(`/ip address add address=${a}/32 interface=hq`);
  // The office network is only reachable through the tunnel. Without this, packets that miss the tunnel would be answered too.
  for (const chain of ['input', 'forward']) await o.run(`/ip firewall filter add chain=${chain} dst-address=192.168.77.0/24 ipsec-policy=in,none in-interface=!hq action=drop`);
  await o.run('/ip firewall nat add chain=srcnat src-address=192.168.77.0/24 dst-address=192.168.88.0/24 action=accept');
  await o.run('/ip firewall nat add chain=srcnat out-interface=ether1 action=masquerade');
  await o.run('/ip dns set servers=10.0.2.3 allow-remote-requests=yes');
  await o.run('/ip ipsec profile add name=lab enc-algorithm=aes-256,aes-128 hash-algorithm=sha256 dh-group=modp2048 dpd-interval=10s dpd-maximum-failures=3');
  await o.run('/ip ipsec proposal add name=lab enc-algorithms=aes-256-cbc auth-algorithms=sha256 pfs-group=modp2048');
  await o.run('/ip ipsec policy group add name=lab');
  await o.run('/ip ipsec policy add template=yes group=lab src-address=192.168.77.0/24 dst-address=192.168.88.0/24 proposal=lab');
  for (const l of LINES) {
    await o.run(`/ip ipsec peer add name=${l.tunnel} address=${l.ip}/32 local-address=${l.remote} passive=yes profile=lab exchange-mode=aggressive send-initial-contact=no`);
    await o.run(`/ip ipsec identity add peer=${l.tunnel} secret="${KEYS[l.tunnel]}" generate-policy=port-strict policy-template-group=lab`);
  }
}
// Our office: three lines with fixed addresses, three tunnels, the first one is used.
async function setUpOffice(r) {
  await r.run('/system identity set name=office');
  await r.raw('/ip dhcp-client remove [find]; /ip address add address=10.0.2.15/24 interface=ether1');
  await r.run('/ip address add address=192.168.88.1/24 interface=ether5');
  for (const n of ['WAN', 'LAN']) await r.raw(`/interface list add name=${n}`);
  await r.run('/interface list member add list=LAN interface=ether5');
  for (const [i, l] of LINES.entries()) {
    await r.run(`/ip address add address=${l.ip}/29 interface=${l.port}`);
    await r.run(`/interface set ${l.port} comment="${l.label}"`);
    await r.run(`/interface list member add list=WAN interface=${l.port}`);
    await r.run(`/ip route add dst-address=0.0.0.0/0 gateway=${l.gw} distance=${i + 1} check-gateway=ping`);
  }
  await r.run('/ip dns set servers=192.0.2.11 allow-remote-requests=yes');
  await r.run('/ip firewall nat add chain=srcnat out-interface-list=WAN action=masquerade ipsec-policy=out,none');
  await r.run('/ip ipsec profile add name=LAB-VPN enc-algorithm=aes-256,aes-128 hash-algorithm=sha256 dh-group=modp2048 dpd-interval=10s dpd-maximum-failures=3');
  await r.run('/ip ipsec proposal add name=LAB-VPN enc-algorithms=aes-256-cbc auth-algorithms=sha256 pfs-group=modp2048');
  for (const [i, l] of LINES.entries()) {
    await r.run(`/ip ipsec peer add name=${l.tunnel} address=${l.remote}/32 local-address=${l.ip} profile=LAB-VPN exchange-mode=aggressive disabled=${i ? 'yes' : 'no'}`);
    await r.run(`/ip ipsec identity add peer=${l.tunnel} secret="${KEYS[l.tunnel]}"`);
  }
  await r.run('/ip route add dst-address=192.0.2.11/32 gateway=198.51.100.1 comment="old route A"');
  await r.run('/ip ipsec policy add src-address=192.168.88.0/24 dst-address=192.168.77.0/24 tunnel=yes proposal=LAB-VPN peer=one');
  await r.run('/ip firewall address-list add list=VPN-PING address=192.168.77.10');
}
const pc = (...a) => { try { return execFileSync('sudo', ['ip', 'netns', 'exec', 'pc', ...a], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return `ERR ${e.stdout || ''}${e.stderr || e.message}`; } };
const reaches = (ip = '192.168.77.10') => / 0% packet loss|[12] received/.test(pc('ping', '-c', '2', '-W', '1', '-i', '0.3', ip));
async function until(what, fn, ms = 60000) { const t = Date.now(); for (;;) { const v = await fn(); if (v) return Math.round((Date.now() - t) / 100) / 10; if (Date.now() - t > ms) throw new Error(`waited ${ms / 1000}s for: ${what}`); await sleep(500); } }

module.exports = { router, setUpOther, setUpOffice, pc, reaches, until, sleep, LINES, KEYS, REFUSED };

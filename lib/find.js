/*
 * What is on the router, by name: for the search of the page (Ctrl+K).
 *
 *   names(conn, session) → { items: [{ kind, name, about, page }], services: [{ id, name, blocked }] }
 *
 * Only names, notes and addresses are asked for: never a password or a key. The answer is kept for
 * half a minute per login, because the search box is opened often and a small router answers slowly.
 */
'use strict';

const KEEP_MS = 30000, MOST = 300; // names of one kind
const text = (...parts) => parts.map(p => String(p ?? '').trim()).filter(Boolean).join(' · ');

// [menu, properties, kind, screen, row → [name, more about it], only what a person made (not what RouterOS adds itself)]
const PLACES = [
  ['/ip firewall nat', 'chain,action,comment,dst-port,to-addresses,to-ports,protocol', 'Open port', 'PortForward', r => r.chain === 'dstnat' && r.action === 'dst-nat' && [r.comment || `Port ${r.dst_port || 'any'}`, text(r.dst_port && `${r.protocol || 'tcp'} ${r.dst_port}`, r.to_addresses)]],
  ['/ip firewall filter', 'chain,action,comment', 'Firewall rule', 'Firewall', r => r.comment && [r.comment, text(r.chain, r.action)], true],
  ['/queue simple', 'name,target,comment', 'Speed limit', 'Bandwidth', r => [r.name, text(r.target, r.comment)], true],
  ['/ppp secret', 'name,service,comment', 'VPN login', 'VPN', r => r.service !== 'pppoe' && [r.name, text(r.service, r.comment)]],
  ['/interface wireguard peers', 'comment,allowed-address,interface', 'VPN device', 'VPN', r => (r.comment || r.allowed_address) && [r.comment || r.allowed_address, text(r.interface, r.comment && r.allowed_address)]],
  ['/ip ipsec peer', 'name,address,comment', 'Office VPN', 'OfficeVpn', r => [r.name, text(r.address, r.comment)], true],
  ['/ip dns static', 'name,address,comment', 'DNS name', 'DNS', r => r.name && !/^xplobox-svc-/.test(r.comment || '') && [r.name, text(r.address, r.comment)], true],
  ['/interface', 'name,type,comment', 'Port', 'Interfaces', r => [r.name, text(r.type, r.comment)]],
  ['/ip address', 'address,interface,comment', 'Address', 'IP Addresses', r => [r.address, text(r.interface, r.comment)]],
  ['/user', 'name,group,comment', 'Login', 'Users', r => [r.name, text(r.group, String(r.comment || '').replace(/\s*\[xplobox [^\]]*\]/, ''))]],
  ['/ppp secret', 'name,service,comment', 'Customer', 'Pppoe', r => /^(pppoe|any|)$/.test(r.service || '') && [r.name, r.comment || '']],
  ['/ip hotspot user', 'name,profile,comment', 'Hotspot login', 'Hotspot', r => r.name && r.name !== 'default-trial' && [r.name, text(r.profile, r.comment)]],
  ['/system script', 'name,comment', 'Script', 'Scripts', r => [r.name, text(r.comment)]],
  ['/system scheduler', 'name,comment,interval', 'Timer', 'Automation', r => [r.name, text(r.interval, r.comment)]],
];

function createFind({ rosPrintSafe, blockedServices, services }) {
  async function read(conn) {
    const items = [];
    const rows = await Promise.all(PLACES.map(([menu, props, , , , staticOnly]) => rosPrintSafe(conn, menu, { props, staticOnly })));
    PLACES.forEach(([, , kind, page, look], i) => {
      let n = 0;
      for (const r of rows[i]) { const x = look(r); if (!x || !x[0] || n >= MOST) continue; n++; items.push({ kind, name: String(x[0]).slice(0, 120), about: String(x[1] || '').slice(0, 120), page }); }
    });
    const blocked = new Set((await blockedServices(conn).catch(() => ({ blocked: [] }))).blocked);
    return { items, services: services().map(s => ({ ...s, blocked: blocked.has(s.id) })) };
  }
  async function names(conn, session) {
    const old = session.findNames;
    if (old && Date.now() - old.at < KEEP_MS) return old.answer;
    const mine = { at: Date.now(), answer: read(conn) }; session.findNames = mine;
    mine.answer.catch(() => { if (session.findNames === mine) session.findNames = null; }); // ask again next time
    return mine.answer;
  }
  return { names };
}

module.exports = { createFind, PLACES };

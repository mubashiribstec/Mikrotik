/*
 * What the AI is allowed to see (item 21c).
 *
 * Router data is read by topic with fixed read-only commands. Only the fields named here are sent;
 * password and key fields are never among them. The finished text, the question and the earlier
 * messages then all go through one scrubber that removes known secrets (router password, session id,
 * API key, and every password or key stored on the router) and anything that looks like one.
 */
'use strict';

const MAX_TOPIC = 7000, MAX_ROWS = 60;

const PATTERNS = [
  [/-----BEGIN [A-Z ]+-----[\s\S]*?(-----END [A-Z ]+-----|$)/g, '***'],
  [/\b(AIza[\w-]{30,}|gsk_\w{20,}|sk-[\w-]{16,}|gh[pousr]_\w{20,}|\d{8,10}:[\w-]{35})/g, '***'],
  [/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{43}=(?![A-Za-z0-9+/=])/g, '***'], // WireGuard keys
  [/\b((?:wi-?fi|wlan|wpa\d?|router|admin|vpn|api|pre-?shared|private|secret|psk)?[ _-]*(?:pass(?:word|wd|phrase|code)?|pwd|psk|secret|token|key|pin))(\s+is\s+|\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|\S+)/gi, '$1$2***'],
];

// secrets: strings that must never leave. Short ones are matched as whole words, so that a
// password like "test" doesn't turn "latest" into "la***".
function createScrubber(secrets) {
  const list = [...new Set(secrets.filter(s => typeof s === 'string' && s.trim()))].sort((a, b) => b.length - a.length);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const res = list.map(s => (s.length >= 8 ? new RegExp(esc(s), 'g') : new RegExp(`(?<![A-Za-z0-9])${esc(s)}(?![A-Za-z0-9])`, 'g')));
  return (text) => {
    let t = String(text ?? '');
    for (const re of res) t = t.replace(re, '***');
    for (const [re, to] of PATTERNS) t = t.replace(re, to);
    return t;
  };
}

// Every password and key the router stores, only so that they can be removed from what is sent.
async function routerSecrets(conn, rows) {
  const places = [
    ['/ppp secret', ['password']], ['/ip hotspot user', ['password']],
    ['/interface wireless security-profiles', ['wpa_pre_shared_key', 'wpa2_pre_shared_key', 'mschapv2_password']],
    ['/interface wifi security', ['passphrase']], ['/interface wifi', ['security.passphrase']], ['/caps-man security', ['passphrase']],
    ['/interface wireguard', ['private_key']], ['/interface wireguard peers', ['preshared_key', 'private_key']],
    ['/interface pppoe-client', ['password']], ['/interface l2tp-client', ['password', 'ipsec_secret']], ['/interface l2tp-server server', ['ipsec_secret']],
    ['/ip ipsec identity', ['secret']], ['/radius', ['secret']], ['/snmp community', ['name']],
  ];
  const found = await Promise.all(places.map(async ([menu, keys]) => (await rows(conn, menu)).flatMap(r => keys.map(k => r[k]))));
  return found.flat().filter(v => typeof v === 'string' && v.length >= 4 && !/^\*+$/.test(v) && v !== 'public');
}

const clean = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 120);
function lines(list, fields) {
  const out = list.slice(0, MAX_ROWS).map(r => '- ' + fields.filter(f => r[f] !== undefined && r[f] !== '' && r[f] !== false && r[f] !== null).map(f => `${f}=${clean(r[f])}`).join(' '));
  if (list.length > MAX_ROWS) out.push(`(${list.length - MAX_ROWS} more not shown)`);
  return out.join('\n') || '(none)';
}

function createTopics({ rows, one, fetchWan, fetchDevices, fetchLogs, detectGuest, healthChecks }) {
  return {
    system: { about: 'model, RouterOS version, load', when: /slow|cpu|memory|version|reboot|crash|hot|health|model/i,
      read: async (c) => lines(await Promise.all(['/system resource', '/system identity', '/system clock'].map(m => one(c, m))), ['name', 'board_name', 'version', 'uptime', 'cpu_load', 'cpu_count', 'free_memory', 'total_memory', 'free_hdd_space', 'time', 'date', 'time_zone_name']) },
    internet: { about: 'internet connections and default routes', when: /internet|slow|wan|down|offline|isp|connect|speed|failover|pppoe/i,
      read: async (c) => `${lines(await fetchWan(c), ['name', 'status', 'kind', 'ip', 'gateway', 'detail'])}\nroutes:\n${lines(await rows(c, '/ip route', { where: { 'dst-address': '0.0.0.0/0' } }), ['dst_address', 'gateway', 'distance', 'active', 'disabled'])}` },
    interfaces: { about: 'ports, bridges, addresses', when: /port\b|ether|interface|cable|link|bridge|vlan|address|network|slow/i,
      read: async (c) => `${lines(await rows(c, '/interface'), ['name', 'type', 'running', 'disabled', 'comment', 'rx_error', 'tx_error', 'link_downs'])}\naddresses:\n${lines(await rows(c, '/ip address'), ['address', 'interface', 'disabled'])}` },
    devices: { about: 'connected devices (name, IP, MAC)', when: /device|phone|laptop|tv|camera|printer|console|client|who|dhcp|pause|name|\d+\.\d+\.\d+\.\d+|forward|limit|guest/i,
      read: async (c) => lines(await fetchDevices(c), ['hostname', 'deviceName', 'ip', 'mac', 'iface', 'static', 'paused']) },
    firewall: { about: 'filter rules', when: /firewall|block|unblock|allow|rule|secur|safe|protect|fasttrack|access/i,
      read: async (c) => lines(await rows(c, '/ip firewall filter'), ['chain', 'action', 'protocol', 'src_address', 'dst_address', 'dst_port', 'in_interface', 'out_interface', 'in_interface_list', 'out_interface_list', 'connection_state', 'comment', 'disabled']) },
    nat: { about: 'port forwards and masquerade', when: /forward|port|nat|server|camera|remote|game/i,
      read: async (c) => lines(await rows(c, '/ip firewall nat'), ['chain', 'action', 'protocol', 'dst_port', 'to_addresses', 'to_ports', 'in_interface', 'in_interface_list', 'out_interface_list', 'comment', 'disabled']) },
    dns: { about: 'DNS servers and static entries (website blocks)', when: /dns|site|website|domain|block|unblock|search|youtube|tiktok|facebook|instagram|netflix|open/i,
      read: async (c) => `${lines([await one(c, '/ip dns')], ['servers', 'dynamic_servers', 'allow_remote_requests'])}\nstatic:\n${lines(await rows(c, '/ip dns static'), ['name', 'address', 'type', 'comment', 'disabled'])}` },
    speed_limits: { about: 'queues', when: /slow|speed|limit|bandwidth|queue|fast/i, read: async (c) => lines(await rows(c, '/queue simple'), ['name', 'target', 'max_limit', 'disabled', 'comment']) },
    guest: { about: 'guest network and which ports can be used for it', when: /guest|visitor|isolat/i,
      read: async (c) => { const g = await detectGuest(c); return `enabled=${g.enabled} network=${g.network || '-'} internet_port_known=${g.wanReady}\nports:\n${lines(g.candidates.map(p => ({ ...p, devices: p.devices.join(', ') })), ['name', 'usable', 'why', 'running', 'inLan', 'inGuest', 'devices'])}`; } },
    wifi: { about: 'Wi-Fi networks (no passwords)', when: /wi-?fi|wireless|wlan|ssid|signal|guest/i,
      read: async (c) => { const all = (await Promise.all(['/interface wifi', '/interface wireless', '/caps-man interface'].map(m => rows(c, m)))).flat(); return all.length ? lines(all, ['name', 'ssid', 'configuration.ssid', 'band', 'channel', 'frequency', 'disabled', 'running']) : 'This router has no Wi-Fi radio of its own.'; } },
    automations: { about: 'scheduled tasks', when: /schedul|automat|backup|hours|night|daily/i, read: async (c) => lines(await rows(c, '/system scheduler'), ['name', 'start_time', 'interval', 'disabled', 'comment']) },
    health: { about: "XploBox's own health check", when: /secur|safe|protect|health|problem|wrong|improve|check/i, read: async (c, session) => lines(await healthChecks(c, session), ['status', 'title', 'detail']) },
    logs: { about: 'the last 50 log lines', when: /log|why|error|problem|drop|disconnect|slow|crash|wrong|happen/i, read: async (c) => lines((await fetchLogs(c)).slice(0, 50), ['time', 'topic', 'msg']) },
  };
}

const pickTopics = (topics, question) => ['system', ...Object.keys(topics).filter(t => t !== 'system' && topics[t].when.test(question))].slice(0, 7);

// max: characters for all topics together (a model on a PC can't read as much).
async function readTopics(topics, names, conn, session, max = Infinity) {
  const parts = await Promise.all(names.filter(n => Object.hasOwn(topics, n)).map(async (n) => {
    let text; try { text = await topics[n].read(conn, session); } catch { text = '(could not be read)'; }
    return { head: `## ${n}: ${topics[n].about}`, text };
  }));
  // Short topics stay whole; the long ones share what is left.
  let left = max, open = parts.length; const room = new Map();
  for (const p of [...parts].sort((a, b) => a.text.length - b.text.length)) { const r = Math.min(MAX_TOPIC, p.text.length, Math.max(400, Math.floor(left / open))); room.set(p, r); left -= r; open--; }
  return parts.map(p => `${p.head}\n${p.text.length > room.get(p) ? p.text.slice(0, room.get(p)) + '\n(cut)' : p.text}`).join('\n\n');
}

module.exports = { createScrubber, routerSecrets, createTopics, pickTopics, readTopics };

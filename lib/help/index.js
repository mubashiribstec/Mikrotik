/*
 * The built-in help: own texts about MikroTik routers, in XploBox itself. It needs no internet.
 *
 *   problems  something does not work          errors  what a message means
 *   howto     how to do something              words   a technical word in plain language
 *   commands  the examples of the terminal guide
 *
 * The page gets all of it from GET /api/help and searches by itself; the AI gets the few texts that
 * fit a question. Texts for the AI and the person are the same.
 */
'use strict';

const { createSearch } = require('./search.js');
const { GUIDE, MENUS, commandsOf, versionNote } = require('../ros-commands.js');

const KINDS = { problem: require('./problems.js'), howto: require('./howto.js'), error: require('./errors.js'), word: require('./words.js') };
const ARTICLES = [
  ...Object.entries(KINDS).flatMap(([kind, list]) => list.map(a => ({ kind, steps: [], cmds: [], see: [], page: null, ...a }))),
  ...GUIDE.map((g, i) => ({ kind: 'command', id: `cmd-${i}`, title: g.purpose, find: `${g.category} ${g.syntax}`, text: '', steps: [], cmds: [[g.example, g.syntax === g.example ? '' : g.syntax]], see: [], page: 'Terminal' })),
];
const byId = new Map(ARTICLES.map(a => [a.id, a]));

// The names of the screens, for the AI: in Simple mode, then in Expert mode. The same as in the page (contract.test.js).
const SCREENS = {
  QuickSetup: 'Quick Setup',
  Dashboard: 'Home (Dashboard)',
  Routers: 'My routers (Routers)',
  FixAccess: 'Fix access',
  AI: 'AI helper (AI Assistant)',
  WAN: 'WAN & Load Balance',
  Lines: 'Internet per PC (Internet Lines)',
  Quality: 'Internet quality (Internet Quality)',
  NetworkHealth: 'Internet check (Network Health)',
  Usage: 'Data use (Data Use)',
  OfficeVpn: 'Office VPN',
  Clients: 'Connected devices (DHCP & Clients)',
  Bandwidth: 'Speed limits (Bandwidth)',
  Guest: 'Guest network (Guest Network)',
  Wireless: 'Wireless',
  Hotspot: 'Hotspot', Pppoe: 'PPPoE',
  Firewall: 'Block websites (Firewall)',
  PortForward: 'Open a port (Port Forwards)',
  VPN: 'Remote access (VPN)',
  AccessControl: 'Access Control',
  Users: 'Users',
  Interfaces: 'Interfaces',
  'IP Addresses': 'IP Addresses',
  Routes: 'Routes',
  DNS: 'DNS',
  NAT: 'NAT',
  VLANs: 'VLANs',
  Backup: 'Backup & restore (Backup)',
  Changes: 'What changed',
  Logs: 'Logs',
  Automation: 'Automation',
  Scripts: 'Scripts',
  Terminal: 'Terminal',
  Settings: 'Settings',
  Check: 'Internet not working?',
  Help: 'Help',
};

const plain = (s) => s.replace(/\{#([\w-]+)\}/g, (m, id) => `“${byId.get(id).title}”`).replace(/\{([\w ]+)\}/g, '$1');
const fields = (a) => [[8, a.title], [5, a.find], [2, plain(a.text)], [1, a.steps.map(plain).join(' ')], [1, a.cmds.map(c => c.join(' ')).join(' ')]];
const find = createSearch(ARTICLES, fields);

// A message of RouterOS inside a longer text → the article about it.
const explain = (message) => ARTICLES.find(a => a.match && a.match.test(String(message || ''))) || null;

function search(query, limit = 8) {
  const error = explain(query), rest = find(query, limit).filter(r => r.item !== error).map(r => r.item);
  return error ? [error, ...rest].slice(0, limit) : rest;
}

// What the page gets. A regular expression travels as text.
const forPage = () => ARTICLES.map(({ match, ...a }) => (match ? { ...a, match: match.source } : a));

const menus = createSearch(Object.keys(MENUS).filter(Boolean), (path) => [[6, path], [4, MENUS[path].d], [1, MENUS[path].p]]);

// For the AI: the texts that fit the question, and the exact names in the menus they use.
function forAI(question, { screens = {}, limit = 5, max = 6000 } = {}) {
  const found = search(question, limit); if (!found.length) return { text: '', ids: [] };
  const lines = found.map(a => [
    `## ${a.title}`, plain(a.text).replace(/\s+/g, ' '), ...a.steps.map(s => `- ${s.replace(/\{([\w ]+)\}/g, (m, p) => `"${screens[p] || p}"`).replace(/\{#([\w-]+)\}/g, (m, id) => `"${byId.get(id).title}"`)}`),
    ...a.cmds.map(([c, what, ros]) => `- command${ros ? ` (RouterOS ${ros})` : ''}: ${c}${what ? `  # ${what}` : ''}`), a.page ? `- XploBox screen: ${screens[a.page] || a.page}` : '',
  ].filter(Boolean).join('\n'));
  const used = found.flatMap(a => a.cmds.map(([c]) => Object.keys(MENUS).filter(m => m && c.startsWith(`/${m} `)).sort((x, y) => y.length - x.length)[0])).filter(Boolean);
  const paths = [...new Set([...used, ...menus(question, 3).map(r => r.item)])].slice(0, 6);
  const names = paths.map(p => `/${p}: ${MENUS[p].d}. Commands: ${Object.keys(commandsOf(p)).join(', ')}.${MENUS[p].p ? ` Parameters: ${MENUS[p].p}.` : ''}${versionNote(p) ? ` ${versionNote(p)}.` : ''}`);
  let text = lines.join('\n\n'); if (names.length) text += `\n\n## Menus of RouterOS\n${names.join('\n')}`;
  return { text: text.length > max ? `${text.slice(0, max)}…` : text, ids: found.map(a => a.id) };
}

module.exports = { ARTICLES, SCREENS, search, explain, forPage, forAI, byId };

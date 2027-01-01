'use strict';
// The page and the server must agree: every request the page makes has a route, and every field
// it sends is read by that route. (The port forward screen once sent names nobody read.)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Babel = require('@babel/standalone');
const root = path.join(__dirname, '../..');

test('every request from the page matches a route and the fields it reads', () => {
  const server = fs.readFileSync(path.join(root, 'server-enhanced.js'), 'utf8') + fs.readdirSync(path.join(root, 'lib')).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(root, 'lib', f), 'utf8')).join('\n');
  const routes = [...server.matchAll(/^\s*app\.(get|post|put|delete|patch)\('(\/api\/[^']+)'([\s\S]*?)(?=^\s*app\.(?:get|post|put|delete|patch|use)\(|^\/\/ =====|(?![\s\S]))/gm)].map(m => ({ method: m[1].toUpperCase(), parts: m[2].split('/'), src: m[3] }));
  const html = fs.readFileSync(path.join(root, 'xplobox-api-integrated.html'), 'utf8');
  const { ast } = Babel.transform(/<script type="text\/babel"[^>]*>([\s\S]*?)<\/script>/.exec(html)[1], { presets: ['react'], ast: true, code: false, compact: false });

  const calls = [];
  const visit = (n) => {
    if (!n || typeof n.type !== 'string') return;
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.property.name === 'call') {
      const [, u, o] = n.arguments;
      const url = !u ? '' : u.type === 'StringLiteral' ? u.value : u.type === 'TemplateLiteral' ? u.quasis.map(q => q.value.raw).join(':x') : '';
      if (url.startsWith('/api/')) {
        const call = { parts: url.split('?')[0].split('/'), method: 'GET', fields: [] };
        for (const p of (o && o.properties) || []) {
          if (p.key && p.key.name === 'method') call.method = p.value.value;
          const sent = p.key && p.key.name === 'body' && p.value.type === 'CallExpression' && p.value.arguments[0];
          if (sent && sent.type === 'ObjectExpression') call.fields = sent.properties.filter(x => x.key).map(x => x.key.name || x.key.value);
        }
        calls.push(call);
      }
    }
    for (const v of Object.values(n)) if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v.type === 'string') visit(v);
  };
  visit(ast.program);
  assert.ok(calls.length > 100, `${calls.length} calls found`);

  const problems = [];
  for (const c of calls) {
    const name = `${c.method} ${c.parts.join('/')}`;
    const route = routes.find(r => r.method === c.method && r.parts.length === c.parts.length && r.parts.every((s, i) => s.startsWith(':') || s === c.parts[i] || c.parts[i].includes(':x')));
    if (!route) { problems.push(`${name}: no such route`); continue; }
    if (/\(req\.body[,)]/.test(route.src)) continue; // handed to a builder as a whole
    const unread = c.fields.filter(f => !new RegExp(`\\b${f}\\b`).test(route.src));
    if (unread.length) problems.push(`${name}: the server never reads ${unread.join(', ')}`);
  }
  assert.deepEqual(problems, []);
});

// A new address that changes something must say who may use it (lib/rights.js).
test('every request that changes something belongs to an area', () => {
  const { areaOf, AREAS } = require('../../lib/rights.js');
  const src = fs.readFileSync(path.join(root, 'server-enhanced.js'), 'utf8') + fs.readdirSync(path.join(root, 'lib')).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(root, 'lib', f), 'utf8')).join('\n');
  const list = [...src.matchAll(/^\s*app\.(?:post|put|delete|patch)\('(\/api\/[^']+)'/gm)].map(m => m[1].replace(/:\w+/g, 'x')); assert.ok(list.length > 100, `${list.length} found`);
  assert.deepEqual(list.filter(p => areaOf(p) === 'unknown'), []);
  assert.deepEqual([...new Set(list.map(areaOf))].filter(a => a && a !== 'undo').sort(), [...AREAS].sort(), 'no area without a use');
});

// A translation whose English text changed in the page would silently stop working.
test('languages: every translated text still exists in the program, with the same numbers', () => {
  const root = path.join(__dirname, '../..'), plain = (t) => t.replace(/\\(['"`])/g, '$1').replace(/&amp;/g, '&');
  const source = plain(['xplobox-api-integrated.html', 'server-enhanced.js', ...['ai-providers', 'internet-lines', 'monitor', 'vpn-backup', 'impact', 'opposites', 'safe-undo', 'internet-check', 'ollama', 'rights', 'logins', 'queues', 'pppoe', 'hotspot', 'network-access', 'users', 'find', 'wifi', 'help/problems', 'help/howto', 'help/words', 'help/errors'].map(f => `lib/${f}.js`)].map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n'));
  const flat = source.replace(/\s+/g, ' ').replace(/\d+(?:[.,:]\d+)*/g, '#');
  const count = (t) => (t.match(/#/g) || []).length, bad = [];
  for (const file of fs.readdirSync(path.join(root, 'languages'))) {
    const words = JSON.parse(fs.readFileSync(path.join(root, 'languages', file), 'utf8'));
    // Texts the page puts together from parts.
    const built = /^# (B|MB|GB|minutes|hours?|days?) (left|used)$|^(The change is kept|# things? to look at|# chosen · automatic|Automatic means the router decides)/;
    for (const [text, local] of Object.entries(words)) {
      const en = text.replace(/\d+(?:[.,:]\d+)*/g, '#');
      if (typeof local !== 'string' || !local.trim()) bad.push(`${file}: "${en}" has no translation`);
      else if (count(text) !== count(local)) bad.push(`${file}: "${en}" and its translation do not have the same numbers`);
      const month = /^(# )?[A-Z][a-z]+( #)?$/.test(en) && !Number.isNaN(Date.parse(en.replace('#', '1') + ' 2020')); // months come from the browser
      if (!month && !built.test(en) && !flat.includes(en) && !en.split('#').every(p => p.trim().length < 2 || flat.includes(p.trim()))) bad.push(`${file}: "${en}" is not in the program any more`);
    }
  }
  assert.equal(bad.join("\n"), "");
});

/*
 * Small readers for text that RouterOS prints. Every format here was seen on MikroTik's
 * virtual router (CHR 6.49, 7.16 and 7.25); see test/chr/.
 */
'use strict';

// "9 472" → 9472. RouterOS puts spaces between thousands.
const rosNumber = (v) => { const n = Number(String(v ?? '').replace(/\s/g, '')); return Number.isFinite(n) ? n : 0; };

// "227us", "11ms355us", "1s200ms", "12.5ms" or a bare number (ms) → milliseconds, or null.
function rosMs(v) {
  const s = String(v ?? '').trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  if (!/^(\d+(\.\d+)?(ms|us|s|m|h))+$/.test(s)) return null;
  const unit = { h: 3600000, m: 60000, s: 1000, ms: 1, us: 0.001 };
  let ms = 0;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)(ms|us|s|m|h)/g)) ms += Number(m[1]) * unit[m[2]];
  return Math.round(ms * 1000) / 1000;
}

// The totals of a ping: { sent, received, loss (%), min, avg, max (ms or null) }, or null when
// the router printed no totals. Long answers wrap ("max-rtt" can be on its own line).
function pingTotals(out) {
  const text = String(out || '');
  const pick = (re) => { const all = [...text.matchAll(re)]; return all.length ? all[all.length - 1][1] : undefined; };
  const sent = pick(/\bsent=(\d+)/g), received = pick(/\breceived=(\d+)/g);
  if (sent === undefined || received === undefined) return null;
  const rtt = (k) => { const v = pick(new RegExp(`\\b${k}-rtt=([\\d.a-z]+)`, 'g')); return v === undefined ? null : rosMs(v); };
  return { sent: Number(sent), received: Number(received), loss: Number(sent) ? Math.round((1 - Number(received) / Number(sent)) * 100) : 100, min: rtt('min'), avg: rtt('avg'), max: rtt('max') };
}

// `/tool ping` does not exist on RouterOS 6; `/ping` works on 6 and 7.
const pingCmd = (address, count = 3, more = '') => `/ping address=${address} count=${count}${more}`;

// A regex for one side of a tracked connection: "a.b.c.d", or a pool "a.b.c.x-a.b.c.y".
// Up to about RouterOS 7.20 the port is part of the address ("1.2.3.4:443"); newer versions
// print it separately, so the address can also be the whole value.
function connectionRegex(address) {
  const [from, to] = String(address).replace(/\/32$/, '').split('-');
  const dots = (s) => s.replace(/\./g, '\\.');
  if (!to) return `^${dots(from)}(:|$)`;
  const a = from.split('.'), b = to.split('.');
  if (a.slice(0, 3).join('.') !== b.slice(0, 3).join('.')) return null;
  const last = []; for (let i = Number(a[3]); i <= Number(b[3]); i++) last.push(i);
  return `^${dots(a.slice(0, 3).join('.'))}\\.(${last.join('|')})(:|$)`;
}
// "1.2.3.4:443" or "1.2.3.4" → "1.2.3.4"
const hostOf = (v) => { const s = String(v || ''); return (/^(\d+\.\d+\.\d+\.\d+)(?::\d+)?$/.exec(s) || [])[1] || s; };

module.exports = { rosNumber, rosMs, pingTotals, pingCmd, connectionRegex, hostOf };

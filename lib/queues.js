/*
 * Speed limits (/queue simple) that really hold.
 *
 * MikroTik's default firewall has FastTrack on. Traffic that goes through it skips the queues, so a
 * limit alone lets part of the traffic escape. Everything with a limit is therefore kept out of
 * FastTrack: its addresses stand in one address list, and two rules just before the FastTrack rule
 * accept the connections FastTrack would have taken. Nothing else is opened by that, and the rest of
 * the network keeps its full speed. Limits on an interface get own rules. Customers with a speed package
 * (PPPoE, hotspot) count by their addresses: "all PPP connections" would include a PPPoE internet line.
 *
 * In RouterOS a pair is always upload/download, seen from the limited device.
 */
'use strict';
const { covers } = require('./ipsec.js');

const MENU = '/queue simple', FILTER = '/ip firewall filter', LISTS = '/ip firewall address-list';
const LIST = 'xplobox-limited', TAG = 'xplobox-nofast', FAIR = 'xplobox-fair-share';
const PRIORITY = { high: 3, normal: 5, low: 7 };
const yes = (v) => v === true || v === 'true' || v === 'yes';
const isNet = (t) => /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(t), isRange = (t) => /^\d{1,3}(\.\d{1,3}){3}(-\d{1,3}(\.\d{1,3}){3}|\/\d{1,2})?$/.test(t);
const bare = (t) => String(t).replace(/\/32$/, '');
const pair = (v) => { const [up = '', down = ''] = String(v || '').split('/'); return { up, down }; };

function rateToBits(r) {
  const m = /^(\d+(?:\.\d+)?)([kKMG]?)$/.exec(String(r).trim());
  return m ? Math.round(parseFloat(m[1]) * ({ '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9 })[m[2]]) : null;
}
const bitsToRate = (b) => (b >= 1e9 && b % 1e9 === 0 ? `${b / 1e9}G` : b >= 1e6 && b % 1e6 === 0 ? `${b / 1e6}M` : b >= 1e3 && b % 1e3 === 0 ? `${b / 1e3}k` : String(b));
const limited = (v) => { const p = pair(v); return [p.up, p.down].some(x => rateToBits(x) > 0); };

// What has to stay out of FastTrack: { nets: Set, ifaces: Set }. (pure)
function wanted({ queues, extra = [] }) {
  const nets = new Set(), ifaces = new Set();
  for (const q of queues) {
    if (yes(q.disabled) || yes(q.dynamic) || !(limited(q.max_limit) || /pcq/.test(q.queue || ''))) continue;
    for (const t of String(q.target || '').split(',').map(x => x.trim()).filter(Boolean)) (isNet(t) ? nets : ifaces).add(isNet(t) ? bare(t) : t);
  }
  for (const n of extra) nets.add(bare(n));
  return { nets, ifaces };
}
// RouterOS uses the first limit that fits and no other. Does `a` take everything `b` is for? (pure)
// `some`: also when it takes only a part of it, by time, mark or destination.
function takes(a, b, some = false) {
  const top = (x) => !x.parent || x.parent === 'none', list = (x) => String(x.target || '').split(',').map(t => t.trim()).filter(Boolean);
  if (yes(a.disabled) || !top(a) || !top(b) || (!some && (a.time || a.packet_marks || (a.dst && a.comment !== FAIR)))) return false;
  return list(b).length > 0 && list(b).every(t => list(a).some(x => (isNet(t) ? isNet(x) && covers(x, t) : x === t)));
}
// The limit that leaves nothing for row i, or null. (pure)
const before = (rows, i) => (yes(rows[i].disabled) ? null : rows.slice(0, i).find(r => takes(r, rows[i])) || null);
// The addresses of people with a speed package: of their pool, or their own fixed one. (pure)
function packageNets({ profiles = [], secrets = [], pools = [] }) {
  const out = new Set(), limit = new Set(profiles.filter(p => p.rate_limit).map(p => p.name));
  const put = (where) => { if (isRange(where || '')) out.add(where); else for (const p of pools.filter(x => x.name === where)) for (const r of String(p.ranges || '').split(',').map(x => x.trim())) if (isRange(r)) out.add(r); };
  for (const p of profiles) if (limit.has(p.name)) put(p.remote_address);
  for (const s of secrets) if (limit.has(s.profile) && !yes(s.disabled) && isRange(s.remote_address || '')) out.add(s.remote_address);
  return [...out];
}

function createQueues({ rosPrint, rosPrintSafe, rosPrintWithIds, rosCounters, rosRun, rosById, rosEscape, V, badInput, conflict, toCount, hotspotNets = async () => [] }) {
  const q = (v) => `"${rosEscape(v)}"`;
  const people = async (conn) => {
    const [profiles, secrets, pools, hotspot] = await Promise.all([rosPrintSafe(conn, '/ppp profile'), rosPrintSafe(conn, '/ppp secret'), rosPrintSafe(conn, '/ip pool'), hotspotNets(conn)]);
    return [...packageNets({ profiles, secrets, pools }), ...hotspot];
  };

  async function look(conn) {
    const [filter, lists, queues, extra] = await Promise.all([
      rosPrintWithIds(conn, FILTER, { staticOnly: true }), rosPrintWithIds(conn, LISTS, { where: { list: LIST } }), rosPrint(conn, MENU), people(conn),
    ]);
    const at = filter.findIndex(r => r.chain === 'forward' && r.action === 'fasttrack-connection' && !yes(r.disabled));
    const own = filter.map((r, i) => ({ ...r, at: i })).filter(r => String(r.comment || '').startsWith(`${TAG}:`));
    return { at, fast: filter[at], own, lists: lists.filter(r => r.list === LIST), want: wanted({ queues, extra }) };
  }
  const rulesFor = (want) => [
    ...(want.nets.size ? [['src', `src-address-list=${LIST}`], ['dst', `dst-address-list=${LIST}`]] : []),
    ...[...want.ifaces].flatMap(i => [[`in:${i}`, `in-interface=${q(i)}`], [`out:${i}`, `out-interface=${q(i)}`]]),
  ].map(([id, match]) => ({ tag: `${TAG}:${id}`, match }));
  const missing = (s) => {
    if (s.at < 0) return { rules: [], nets: [] }; // no FastTrack: every limit holds already
    return {
      rules: rulesFor(s.want).filter(r => !s.own.some(o => o.comment === r.tag && o.at < s.at && !yes(o.disabled))),
      nets: [...s.want.nets].filter(n => !s.lists.some(l => bare(l.address) === n && !yes(l.disabled))),
    };
  };
  const escapes = async (conn) => { const m = missing(await look(conn)); return m.rules.length + m.nets.length > 0; };

  // Brings the exceptions in line with the limits there are now. Safe to call again and again.
  // `only`: a button changes what it says, so it adds exceptions for its own limit ({ nets, ifaces }) and not
  // for others that leak; null adds nothing. What no limit needs any more always goes.
  const NOTHING = { nets: new Set(), ifaces: new Set() };
  async function sync(conn, { only } = {}) {
    const s = await look(conn);
    // Also when the limit itself is not on the router yet: the preview of an AI plan shows every command.
    if (only) s.want = { nets: new Set([...s.want.nets, ...only.nets]), ifaces: new Set([...s.want.ifaces, ...only.ifaces]) };
    const all = missing(s), mine = rulesFor(only || NOTHING).map(r => r.tag), rules = rulesFor(s.want).map(r => r.tag);
    const m = only === undefined ? all : { nets: all.nets.filter(n => only && only.nets.has(n)), rules: all.rules.filter(r => mine.includes(r.tag)) };
    for (const n of m.nets) {
      const off = s.lists.find(l => bare(l.address) === n);
      await rosRun(conn, off ? `${LISTS} set ${off.id} disabled=no` : `${LISTS} add list=${LIST} address=${n} comment="XploBox: has a speed limit"`, 'Keep the limit out of FastTrack');
    }
    for (const r of m.rules) {
      if (s.own.some(o => o.comment === r.tag)) await rosRun(conn, `${FILTER} remove [find comment=${q(r.tag)}]`, 'Old FastTrack exception');
      await rosRun(conn, `${FILTER} add chain=forward action=accept connection-state=established,related ${r.match} comment=${q(r.tag)} place-before=${s.fast.id || s.fast.numbers}`, 'Keep the limit out of FastTrack');
    }
    for (const l of s.lists) if (l.id && !s.want.nets.has(bare(l.address))) await rosRun(conn, `${LISTS} remove ${l.id}`, 'Old address');
    for (const o of s.own) if (!rules.includes(o.comment)) await rosRun(conn, `${FILTER} remove [find comment=${q(o.comment)}]`, 'Old FastTrack exception');
    return { added: m.rules.length + m.nets.length };
  }
  // What this limit alone keeps out of FastTrack, as commands that put it back (for Undo by the router itself).
  async function again(conn, row) {
    const s = await look(conn); if (s.at < 0) return [];
    const held = (n) => s.lists.some(l => bare(l.address) === n), has = (r) => s.own.some(o => o.comment === r.tag); // only what was there
    const [queues, extra] = await Promise.all([rosPrint(conn, MENU), people(conn)]);
    const without = wanted({ queues: queues.filter(x => x.name !== row.name), extra }), alone = wanted({ queues: [{ ...row, disabled: false }] });
    const nets = [...alone.nets].filter(n => !without.nets.has(n) && held(n)), ifaces = [...alone.ifaces].filter(i => !without.ifaces.has(i));
    const rules = rulesFor({ nets: without.nets.size ? new Set() : new Set(nets), ifaces: new Set(ifaces) }).filter(has);
    return [
      ...nets.map(n => `${LISTS} add list=${LIST} address=${n} comment="XploBox: has a speed limit"`),
      ...rules.map(r => `${FILTER} add chain=forward action=accept connection-state=established,related ${r.match} comment=${q(r.tag)} place-before=${s.fast.id || s.fast.numbers}`),
    ];
  }

  async function view(conn) {
    const [rows, stats, s] = await Promise.all([rosPrintWithIds(conn, MENU), rosCounters(conn, MENU, ['bytes']), look(conn)]), m = missing(s);
    return {
      fasttrack: s.at >= 0, escapes: m.rules.length + m.nets.length > 0,
      queues: rows.map((r, i) => {
        const max = pair(r.max_limit), used = pair((stats.get(r.id) || {}).bytes), first = before(rows, i), prio = parseInt(r.priority, 10) || 8, fair = r.comment === FAIR;
        return {
          id: r.id || '', name: r.name || '', target: r.target || '', up: max.up || '0', down: max.down || '0', priority: prio <= 3 ? 'high' : prio <= 5 ? 'normal' : 'low',
          burst: limited(r.burst_limit), share: /pcq/.test(r.queue || ''), parent: r.parent && r.parent !== 'none' ? r.parent : '', time: r.time || '', comment: fair ? '' : r.comment || '',
          disabled: yes(r.disabled), dynamic: yes(r.dynamic), fair, behind: first ? first.name || '' : '', twin: !!first && (yes(first.dynamic) || takes(r, first)), upBytes: toCount(used.up), downBytes: toCount(used.down),
        };
      }),
    };
  }

  function values({ target, down, up, priority, burst, pcq, share }) {
    const targets = String(target ?? '').split(',').map(t => t.trim()).filter(Boolean);
    if (!targets.length || targets.length > 20) throw badInput('Target: 1 to 20 IP addresses, networks or interfaces');
    const tgt = targets.map(t => (/^[\d./]+$/.test(t) ? V.cidr(t, 'Target') : V.name(t, 'Target interface'))).join(',');
    if (String(down).includes('/') || String(up).includes('/')) throw badInput('Give download and upload limits separately, like 10M');
    const dn = V.rate(down, 'Download limit'), upr = V.rate(up, 'Upload limit'), d = rateToBits(dn), u = rateToBits(upr);
    if (!d || !u) throw badInput('Limits must be greater than 0');
    const prio = PRIORITY[priority || 'normal']; if (!prio) throw badInput('Priority must be high, normal or low');
    return { only: wanted({ queues: [{ target: tgt, max_limit: `${upr}/${dn}` }] }), tgt, dn, upr, d, u, prio, burst: V.bool(burst), share: V.bool(pcq) || V.bool(share) };
  }
  const burstOf = (v) => `burst-limit=${bitsToRate(v.u * 2)}/${bitsToRate(v.d * 2)} burst-threshold=${bitsToRate(Math.round(v.u * 3 / 4))}/${bitsToRate(Math.round(v.d * 3 / 4))} burst-time=8s/8s`;
  // The first limit that fits counts, so a single device has to stand before one for the whole network.
  const inFront = (rows, target) => rows.find(r => r.id && !yes(r.dynamic) && takes({ ...r, disabled: false }, { target }, true)) || null;
  // Two limits for the same device: the second one would do nothing.
  const noTwin = (rows, target) => {
    const t = rows.find(r => !yes(r.dynamic) && r.comment !== FAIR && takes(r, { target }) && takes({ target }, r));
    if (t) throw conflict(`There is a limit for this already: "${t.name}". Change that one, or remove it first.`);
  };
  // Every limit that stands behind a wider one moves in front of it.
  async function order(conn) {
    for (let n = 0; n < 50; n++) {
      const rows = await rosPrintWithIds(conn, MENU), i = rows.findIndex((r, k) => { const f = r.id && !yes(r.dynamic) && before(rows, k); return f && f.id && !yes(f.dynamic) && !takes(r, f); });
      if (i < 0) return;
      await rosRun(conn, `${MENU} move ${rows[i].id} destination=${before(rows, i).id}`, 'Put the limit first');
    }
  }

  async function add(conn, body) {
    const name = String(body.name ?? '').trim(); if (!name || /[\x00-\x1f\x7f]/.test(name)) throw badInput('Give the limit a name');
    const n = V.text(name, 'Name', 64), v = values(body); // in quotes: "Ali's PC" is a fine name
    const rows = await rosPrintWithIds(conn, MENU), next = inFront(rows, v.tgt); noTwin(rows, v.tgt);
    await rosRun(conn, `${MENU} add name=${n} target=${v.tgt} max-limit=${v.upr}/${v.dn} priority=${v.prio}/${v.prio}${v.burst ? ` ${burstOf(v)}` : ''}${v.share ? ' queue=pcq-upload-default/pcq-download-default' : ''}${next ? ` place-before=${next.id}` : ''}`, 'Add queue');
    await keep(conn, v.only, () => rosRun(conn, `${MENU} remove [find name=${n}]`));
    return { success: true, message: `Limit "${name}" added` };
  }
  // A limit that does not hold is worse than an error: without the exceptions the change is taken back.
  async function keep(conn, only, back) {
    try { await sync(conn, { only }); } catch (e) {
      let gone = true; try { await back(); await sync(conn, { only: null }); } catch { gone = false; }
      throw Object.assign(new Error(`The limit would not hold, because the router refused the rule that keeps it out of FastTrack (${e.message}). ${gone ? 'Nothing was changed.' : 'Look at the list before you try again.'}`), { status: 500 });
    }
  }
  async function row(conn, { id, name }) {
    const r = (await rosPrintWithIds(conn, MENU)).find(x => (id ? x.id === id : x.name === name));
    if (!r || (id && name !== undefined && r.name !== name)) throw conflict('This limit is not on the router any more, or it changed. Reload the list.');
    if (yes(r.dynamic)) throw badInput('The router made this limit by itself, from a speed package. Change the package instead.');
    return r;
  }
  const at = (r) => r.id || `[find name=${q(r.name)}]`;
  const oldValues = (r) => `target=${q(r.target || '')} max-limit=${r.max_limit || '0/0'} priority=${r.priority || '8/8'} queue=${r.queue || 'default-small/default-small'} burst-limit=${r.burst_limit || '0/0'} burst-threshold=${r.burst_threshold || '0/0'} burst-time=${r.burst_time || '0s/0s'}`;
  // The wider limit that row r has to pass when it gets this target, or null.
  const ahead = (rows, r, target) => { const i = rows.findIndex(x => x.id === r.id); return r.id && (!r.parent || r.parent === 'none') ? inFront(rows.slice(0, Math.max(i, 0)), target) : null; };
  async function change(conn, body) {
    const r = await row(conn, body), v = values(body);
    const rows = await rosPrintWithIds(conn, MENU), moved = bare(r.target || '') !== bare(v.tgt); if (moved) noTwin(rows.filter(x => x.id !== r.id), v.tgt);
    // What this page does not show (parent, time, own queue types) stays as it is.
    const types = v.share ? ' queue=pcq-upload-default/pcq-download-default' : /pcq/.test(r.queue || '') ? ' queue=default-small/default-small' : '';
    const burst = v.burst ? (limited(r.burst_limit) && r.max_limit === `${v.upr}/${v.dn}` ? '' : ` ${burstOf(v)}`) : limited(r.burst_limit) ? ' burst-limit=0/0 burst-threshold=0/0 burst-time=0s/0s' : '';
    await rosRun(conn, `${MENU} set ${at(r)} target=${v.tgt} max-limit=${v.upr}/${v.dn} priority=${v.prio}/${v.prio}${types}${burst}`, 'Change the limit');
    await keep(conn, yes(r.disabled) ? null : v.only, () => rosRun(conn, `${MENU} set ${at(r)} ${oldValues(r)}`));
    const first = moved && ahead(rows, r, v.tgt); if (first) await rosRun(conn, `${MENU} move ${r.id} destination=${first.id}`, 'Put the limit first');
    return { success: true, message: 'Limit changed' };
  }
  async function toggle(conn, body) {
    const r = await row(conn, body), off = V.bool(body.disabled);
    await rosRun(conn, `${MENU} ${off ? 'disable' : 'enable'} ${at(r)}`, 'Switch the limit');
    await keep(conn, off ? null : wanted({ queues: [{ ...r, disabled: false }] }), () => rosRun(conn, `${MENU} ${off ? 'enable' : 'disable'} ${at(r)}`));
    return { success: true, message: off ? 'Limit paused' : 'Limit on again' };
  }
  async function remove(conn, body) {
    const r = await row(conn, body);
    if (r.id) await rosById(conn, MENU, 'remove', r.id, { check: { prop: 'name', value: r.name }, step: 'Remove queue' }); else await rosRun(conn, `${MENU} remove ${at(r)}`, 'Remove queue');
    await sync(conn, { only: null });
    return { success: true, message: `Queue "${r.name}" removed` };
  }

  // Everybody gets the same share when the line is full. The router must be the slowest point, or the queue
  // stands at the provider: so 95 % of the speed of the line.
  async function fair(conn, { down, up, nets, line }) {
    const old = (await rosPrintWithIds(conn, MENU)).find(r => r.comment === FAIR);
    if (!down && !up) { if (old) await rosRun(conn, `${MENU} remove ${at(old)}`, 'Stop sharing'); await sync(conn, { only: null }); return { success: true, message: 'Equal sharing is off' }; }
    const d = Number(down), u = Number(up);
    if (!(d >= 1 && d <= 100000 && u >= 1 && u <= 100000)) throw badInput('Give the speed of your internet in Mbit/s, for example 100 and 20');
    if (!nets.length) throw badInput('No home network was found on this router');
    const k = (mbit) => `${Math.floor(mbit * 950)}k`, set = `target=${nets.map(n => V.cidr(n)).join(',')}${line ? ` dst=${q(line)}` : ''} max-limit=${k(u)}/${k(d)} queue=pcq-upload-default/pcq-download-default`;
    await rosRun(conn, old ? `${MENU} set ${at(old)} ${set} disabled=no` : `${MENU} add name=${FAIR} ${set} comment=${FAIR}`, 'Share the internet equally');
    await keep(conn, wanted({ queues: [{ target: nets.join(','), max_limit: '1/1' }] }), () => rosRun(conn, old ? `${MENU} set ${at(old)} ${oldValues(old)}` : `${MENU} remove [find comment=${FAIR}]`));
    return { success: true, message: 'Everybody gets an equal share now' };
  }
  // ---------- Undo (lib/opposites.js) ----------
  const plain = async (conn, b) => (await rosPrintWithIds(conn, MENU)).find(r => (b.id ? r.id === b.id : typeof b.name === 'string' && r.name === b.name) && !yes(r.dynamic)) || null;
  // By the button: the command, then the exceptions as they have to be. By the router itself: commands only.
  const withSync = (cmds, more = []) => ({ cmds: [...cmds, ...more], click: async (c) => { for (const x of cmds) await rosRun(c, x, 'Undo'); await sync(c, more.length ? {} : { only: null }); } });
  const undo = {
    add: async (conn, b) => (typeof b.name === 'string' && !await plain(conn, { name: b.name }) ? withSync([`${MENU} remove [find name=${q(b.name.trim())}]`]) : null),
    remove: async (conn, b, inPlace) => { const r = await plain(conn, b), cmds = r && r.id ? await inPlace(conn, MENU, r.id, ['name', 'target', 'dst', 'parent', 'packet_marks', 'priority', 'queue', 'limit_at', 'max_limit', 'burst_limit', 'burst_threshold', 'burst_time', 'bucket_size', 'time', 'comment']) : null; return cmds && withSync(cmds, yes(r.disabled) ? [] : await again(conn, r)); },
    change: async (conn, b) => {
      const r = await plain(conn, b); if (!r) return null;
      // Back to its old place, too: in front of the one that follows it now (without a destination: to the end).
      const rows = await rosPrintWithIds(conn, MENU), i = rows.findIndex(x => x.id === r.id), next = rows.slice(i + 1).find(x => !yes(x.dynamic)), back = typeof b.target === 'string' && ahead(rows, r, b.target.split(',').map(t => t.trim()).join(',')) ? [`${MENU} move [find name=${q(r.name)}]${next ? ` destination=[find name=${q(next.name)}]` : ''}`] : [];
      return withSync([`${MENU} set [find name=${q(r.name)}] ${oldValues(r)}`, ...back], !yes(r.disabled) && r.target !== b.target ? await again(conn, r) : []);
    },
    toggle: async (conn, b) => { const r = await plain(conn, b); return r && withSync([`${MENU} ${yes(r.disabled) ? 'disable' : 'enable'} [find name=${q(r.name)}]`], yes(r.disabled) ? [] : await again(conn, r)); },
    fair: async (conn, b) => {
      const r = (await rosPrintWithIds(conn, MENU)).find(x => x.comment === FAIR); if (!r) return withSync([`${MENU} remove [find comment=${FAIR}]`]);
      return b.down || b.up ? withSync([`${MENU} set [find comment=${FAIR}] ${oldValues(r)}`]) : withSync([`${MENU} add name=${q(r.name)} ${oldValues(r)}${r.dst ? ` dst=${q(r.dst)}` : ''} comment=${FAIR}`], await again(conn, r));
    },
  };
  return { view, add, change, toggle, remove, fair, sync, order, escapes, undo };
}

module.exports = { createQueues, wanted, takes, before, packageNets, rateToBits, bitsToRate, limited, LIST, TAG, FAIR };

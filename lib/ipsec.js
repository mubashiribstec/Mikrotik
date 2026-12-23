/*
 * Reading IPsec tunnels between two offices, and whether internet sharing (NAT) leaves their
 * traffic alone. Pure functions on rows that rosPrint returns; see test/chr/vpn.test.js for the
 * same rules on two real RouterOS.
 */
'use strict';

const yes = (v) => v === true || v === 'yes' || v === 'true';
const toInt = (ip) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
// "192.168.1.0/24" or one address → { from, to }, or null when it is not IPv4 or means "everything".
function range(cidr) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/.exec(String(cidr || '').trim());
  if (!m || m[2] === '0' || Number(m[2]) > 32 || m[1].split('.').some(x => Number(x) > 255)) return null;
  const size = 2 ** (32 - Number(m[2] ?? 32)), from = Math.floor(toInt(m[1]) / size) * size;
  return { from, to: from + size - 1 };
}
const covers = (outer, inner) => { const a = range(outer), b = range(inner); return !!(a && b && a.from <= b.from && a.to >= b.to); };
const overlaps = (x, y) => { const a = range(x), b = range(y); return !!(a && b && a.from <= b.to && b.from <= a.to); };

// Policies the owner made for a tunnel to another network (not templates, not made by a phone).
function officePolicies(rows) {
  return rows.filter(r => yes(r.tunnel) && !yes(r.template) && !/T/.test(r._flags || '') && !yes(r.dynamic) && range(r.src_address) && range(r.dst_address))
    .map(r => ({ id: r.id, src: r.src_address, dst: r.dst_address, peer: r.peer || '', comment: r.comment || '', disabled: yes(r.disabled), state: r.ph2_state || '', row: r }));
}
const officeNets = (rows) => [...new Set(officePolicies(rows).filter(p => !p.disabled).map(p => p.dst))];

// Internet sharing rules that would give tunnel traffic another sender address, so it no longer
// matches its policy and leaves unencrypted. `wan`: names of internet lines (a rule for traffic
// between home devices can't touch the tunnel).
function natProblems(nat, policies, wan) {
  const out = [];
  const used = nat.filter(r => r.chain === 'srcnat' && !yes(r.disabled) && !yes(r.dynamic));
  for (const p of policies.filter(x => !x.disabled)) {
    for (const r of used) {
      const all = !r.ipsec_policy && (!r.src_address || overlaps(r.src_address, p.src)) && (!r.dst_address || overlaps(r.dst_address, p.dst));
      // Rules with other conditions (a port, a mark, a list) are too special to judge.
      const special = Object.keys(r).some(k => /^(protocol|dst_port|src_port|dst_address_list|src_address_list|connection_mark|packet_mark|routing_mark|dst_address_type|src_address_type|in_interface|in_interface_list)$/.test(k) && r[k]);
      if (!all || special || (r.out_interface && !wan.has(r.out_interface)) || (r.out_interface_list && !/^wan$/i.test(r.out_interface_list))) continue;
      const whole = (!r.src_address || covers(r.src_address, p.src)) && (!r.dst_address || covers(r.dst_address, p.dst));
      if (r.action === 'accept' && whole && !r.out_interface) break; // tunnel traffic stops here: nothing after it matters
      if (['masquerade', 'src-nat', 'same', 'netmap'].includes(r.action) && !out.includes(r)) out.push(r);
    }
  }
  return out;
}

module.exports = { yes, range, covers, overlaps, officePolicies, officeNets, natProblems };

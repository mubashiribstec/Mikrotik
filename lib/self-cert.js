/*
 * A certificate of XploBox's own, so that phones and tablets reach it encrypted.
 *
 * Node can't write certificates, so the few parts of X.509 that are needed are put together here
 * (DER, RFC 5280). ECDSA P-256, signed with itself. No browser knows it, so each one warns once;
 * the fingerprint in Settings tells whether it is really this XploBox.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { writePrivate } = require('./safe-file.js');

const DAY = 24 * 60 * 60 * 1000;
const VALID_DAYS = 820; // Apple devices refuse more than 825

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts), n = body.length;
  const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const seq = (...p) => der(0x30, ...p), text = (tag, s) => der(tag, Buffer.from(s, 'utf8'));
const oid = (dotted) => {
  const n = dotted.split('.').map(Number), out = [n[0] * 40 + n[1]];
  for (const v of n.slice(2)) { const b = [v & 127]; for (let x = v >>> 7; x; x >>>= 7) b.unshift((x & 127) | 128); out.push(...b); }
  return der(0x06, Buffer.from(out));
};
const YES = der(0x01, Buffer.from([255]));
const extension = (id, value, critical = false) => seq(oid(id), ...(critical ? [YES] : []), der(0x04, value));
// Two digits for the year until 2049, four after that.
const time = (at) => { const t = new Date(at).toISOString().replace(/[-:T]|\.\d+/g, ''); return Number(t.slice(0, 4)) < 2050 ? text(0x17, t.slice(2)) : text(0x18, t); };
const toPem = (name, buf) => `-----BEGIN ${name}-----\n${buf.toString('base64').replace(/(.{64})/g, '$1\n').trimEnd()}\n-----END ${name}-----\n`;

const ipBytes = (ip) => {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  const [a, b] = ip.split('%')[0].split('::'), left = a ? a.split(':') : [], right = b ? b.split(':') : [];
  const all = b === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return Buffer.from(all.flatMap(h => { const v = parseInt(h, 16); return [v >> 8, v & 255]; }));
};

function createCertificate({ names = [], ips = [], now = Date.now(), days = VALID_DAYS } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const algorithm = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const who = seq(der(0x31, seq(oid('2.5.4.3'), text(0x0c, 'XploBox'))));
  const serial = crypto.randomBytes(16); serial[0] = (serial[0] & 0x7f) | 0x40; // positive, always 16 bytes
  const also = seq(...names.map(n => text(0x82, n)), ...ips.map(ip => der(0x87, ipBytes(ip))));
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, serial), algorithm, who, seq(time(now - DAY), time(now + days * DAY)), who,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(
      extension('2.5.29.19', seq(), true), // not an authority
      extension('2.5.29.15', der(0x03, Buffer.from([7, 0x80])), true), // digitalSignature
      extension('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.1'))), // for a server
      extension('2.5.29.17', also),
    )),
  );
  const signature = crypto.sign('sha256', body, privateKey);
  return { cert: toPem('CERTIFICATE', seq(body, algorithm, der(0x03, Buffer.from([0]), signature))), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

// The one in the data folder, or a new one when there is none, it is damaged or runs out within a month.
function loadCertificate(dir, { names, ips, now = Date.now() }) {
  const certFile = path.join(dir, 'page-cert.pem'), keyFile = path.join(dir, 'page-key.pem');
  try {
    const cert = fs.readFileSync(certFile, 'utf8'), key = fs.readFileSync(keyFile, 'utf8'), x = new crypto.X509Certificate(cert);
    if (x.checkPrivateKey(crypto.createPrivateKey(key)) && Date.parse(x.validTo) - now > 30 * DAY && Date.parse(x.validFrom) <= now) return { cert, key, fingerprint: x.fingerprint256, until: Date.parse(x.validTo) };
  } catch { /* none yet, or not usable */ }
  const made = createCertificate({ names, ips, now }), x = new crypto.X509Certificate(made.cert);
  writePrivate(keyFile, made.key); writePrivate(certFile, made.cert);
  return { ...made, fingerprint: x.fingerprint256, until: Date.parse(x.validTo) };
}

module.exports = { createCertificate, loadCertificate };

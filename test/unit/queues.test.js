'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { wanted, packageNets, limited, rateToBits, bitsToRate } = require('../../lib/queues.js');

test('what has to stay out of FastTrack: every limit that is on, nothing else', () => {
  const w = wanted({
    queues: [
      { name: 'tv', target: '192.168.88.21/32', max_limit: '5M/20M' },
      { name: 'two', target: '192.168.88.30/32,192.168.77.0/24', max_limit: '1M/1M' },
      { name: 'port', target: 'ether5', max_limit: '0/10M' },
      { name: 'off', target: '192.168.88.40/32', max_limit: '1M/1M', disabled: true },
      { name: 'made by a package', target: '<pppoe-x>', max_limit: '1M/1M', dynamic: true },
      { name: 'counts only', target: '192.168.88.50/32', max_limit: '0/0' },
      { name: 'equal', target: '192.168.10.0/24', max_limit: '0/0', queue: 'pcq-upload-default/pcq-download-default' },
    ],
  });
  assert.deepEqual([...w.nets], ['192.168.88.21', '192.168.88.30', '192.168.77.0/24', '192.168.10.0/24']);
  assert.deepEqual([...w.ifaces], ['ether5']);
  // Customers count by address. "all-ppp" would slow down a PPPoE internet line too.
  const pools = [{ name: 'p', ranges: '10.20.0.10-10.20.3.254,10.30.0.5' }], profiles = [{ name: 'default', remote_address: 'p' }, { name: '10M', rate_limit: '5M/10M', remote_address: 'p' }];
  assert.deepEqual(packageNets({ profiles, pools, secrets: [{ name: 'a', profile: '10M', remote_address: '10.40.0.1' }, { name: 'b', profile: 'default', remote_address: '10.40.0.2' }, { name: 'c', profile: '10M', remote_address: '10.40.0.3', disabled: true }] }), ['10.20.0.10-10.20.3.254', '10.30.0.5', '10.40.0.1']);
  assert.deepEqual(packageNets({ profiles: [profiles[0]], pools }), []);
});

test('rates are read and written the way RouterOS does', () => {
  assert.equal(rateToBits('512k'), 512000); assert.equal(rateToBits('1G'), 1e9); assert.equal(rateToBits('2000000'), 2e6); assert.equal(rateToBits('fast'), null);
  assert.equal(bitsToRate(1e7), '10M'); assert.equal(bitsToRate(7500000), '7500k');
  assert.equal(limited('0/0'), false); assert.equal(limited(''), false); assert.equal(limited('0/5M'), true);
});

// node scripts/answers.js <port> [seconds]: exit code 0 as soon as XploBox answers on this computer
// (plain or encrypted), 1 when it does not within that time. Used by the start and install scripts.
'use strict';
const port = Number(process.argv[2]), end = Date.now() + (Number(process.argv[3]) || 0) * 1000;
const ask = (kind) => new Promise(resolve => {
  require(kind).get({ host: '127.0.0.1', port, path: '/api/health', rejectUnauthorized: false, timeout: 2000 }, r => {
    let b = ''; r.on('data', d => { b += d; }); r.on('end', () => resolve(r.statusCode === 200 && /"status":"ok"/.test(b)));
  }).on('error', () => resolve(false)).on('timeout', function late() { this.destroy(); resolve(false); });
});
(async () => {
  for (;;) {
    if (await ask('http') || await ask('https')) process.exit(0);
    if (Date.now() >= end) process.exit(1);
    await new Promise(r => setTimeout(r, 300));
  }
})();

// Browser test: find a router without an IP address, connect by MAC address, fix access and
// log in with SSH again. Desktop and phone.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { chromium, devices } = require('playwright');
const { startMockRouter } = require('../mock-router.js');
const { startMockMac, useMockMac } = require('../mock-mac.js');
const { settings } = require('../../lib/mac-telnet.js');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'xplobox-e2e-mac-'));

const BUNDLED = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);
let router, mac, srv, base, browser;
before(async () => {
  router = await startMockRouter({ port: 0 }); mac = await startMockMac(router);
  useMockMac(settings, mac, { address: '127.0.0.9', netmask: '255.255.255.0' });
  srv = await require('../../server-enhanced.js').start(0, '127.0.0.1', { quiet: true });
  base = `http://127.0.0.1:${srv.address().port}`;
  browser = await chromium.launch(executablePath ? { executablePath } : {});
});
after(async () => { await browser?.close(); srv.closeAllConnections?.(); srv.close(); mac.close(); router.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

for (const [label, viewport] of [['desktop', { viewport: { width: 1280, height: 800 } }], ['phone', devices['iPhone 13']]]) {
  test(`connect by MAC address and fix access (${label})`, async () => {
    // A router nobody can reach by IP: no address in our network, SSH off.
    const c = router.config; const saved = structuredClone(c['/ip address']);
    c['/ip address'] = [{ address: '10.20.30.1/24', interface: 'bridge' }];
    const sshService = c['/ip service'].find(s => s.name === 'ssh'); Object.assign(sshService, { _flags: 'X', port: String(router.port) });
    const ctx = await browser.newContext({ ...viewport, defaultBrowserType: undefined });
    await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
    const page = await ctx.newPage(); const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    // The preview refuses the loopback address that only this test's network suggests.
    page.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED|net::|status of (409|428)/.test(m.text()) && !/access-repair\/preview$/.test(m.location().url)) errors.push(m.text().slice(0, 200)); });
    const shot = async (n) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/mac-${label}-${n}.png` }); };
    await page.route('**/api/discover*', r => r.fulfill({ json: { routers: [{ identity: 'New router', mac: mac.mac, ip: '', board: 'RB5009' }] } }));

    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Find my MikroTik' }).click();
    await page.getByText('no IP address').waitFor(); await shot('found');
    await page.getByRole('button', { name: 'Connect to New router by MAC address', exact: true }).click();
    assert.equal(await page.getByLabel(/^Host/).inputValue(), mac.mac);
    assert.equal(await page.getByLabel(/^SSH Port/).count(), 0);
    // Typing an IP goes back to SSH, typing a MAC address switches again.
    await page.getByLabel(/^Host/).fill('10.0.0.1'); await page.getByLabel(/^SSH Port/).waitFor();
    await page.getByLabel(/^Host/).fill(mac.mac.toLowerCase().replace(/:/g, '-'));
    await page.getByLabel(/^Username/).fill('admin'); await page.getByLabel(/^Password/).fill('test'); await shot('login');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();

    const main = page.locator('main.xb-main');
    await main.getByText('SSH is turned off.').waitFor({ timeout: 15000 });
    // The suggested address would be a loopback one here; use the mock's own.
    await main.getByLabel(/^Address/).fill('10.20.31.1/24');
    await main.locator('pre').getByText('10.20.31.1/24').waitFor(); await shot('fix');
    await main.getByRole('button', { name: 'Fix access' }).click();
    await main.getByText('SSH does not answer this computer yet').waitFor();
    assert.ok(!/X/.test(sshService._flags || ''), 'SSH is on');
    // Now the router is in our network: checking again proves it and offers the normal login.
    c['/ip address'].push({ address: '127.0.0.1/24', interface: 'bridge' });
    const menu = async (name) => { if (label === 'phone') await page.getByLabel('Open menu').click(); await page.locator('aside nav [role="button"]').filter({ hasText: name }).first().click(); };
    await menu(/^(Home|Dashboard)/);
    await main.getByText('Connected by MAC address: slower and not encrypted.').waitFor();
    assert.ok((await main.locator('.xb-note').boundingBox()).height < 110, 'the note stays small');
    assert.equal(await main.evaluate(m => m.scrollTop), 0, 'a new screen starts at its top');
    await page.waitForTimeout(600); await shot('home');
    await main.getByRole('button', { name: 'Fix access' }).click();
    await main.getByText("The router is 127.0.0.1 in this computer's network.").waitFor(); await shot('ready');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling');
    await page.reload(); await main.getByText('Connected by MAC address: slower').waitFor(); // still a MAC session after a reload
    await main.getByRole('button', { name: 'Fix access' }).click();
    await main.getByRole('button', { name: 'Log in with SSH' }).click();
    await page.getByLabel(/^SSH Port/).waitFor(); await page.waitForFunction(() => [...document.querySelectorAll('input')].some(i => i.value === '127.0.0.1')); // filled in a moment later
    assert.equal(await page.getByLabel(/^Host/).inputValue(), '127.0.0.1');
    assert.equal(await page.getByLabel(/^SSH Port/).inputValue(), String(router.port));
    await page.getByLabel(/^Password/).fill('test'); await page.getByRole('button', { name: 'Connect', exact: true }).click();
    const trust = page.getByRole('button', { name: 'Trust and connect' });
    await Promise.race([trust.waitFor(), main.waitFor()]); if (await trust.isVisible()) await trust.click();
    await main.waitFor();
    assert.equal(await page.getByText('Connected by MAC address').count(), 0);
    assert.deepEqual(errors, []);
    await ctx.close(); c['/ip address'] = saved; c['/ip firewall filter'] = c['/ip firewall filter'].filter(r => r.comment !== 'xplobox-repair');
  });
}

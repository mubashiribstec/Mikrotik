// Browser test: the Office VPN page, from the first look to removal, on a desktop and a phone.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { chromium, devices } = require('playwright');
const { startMockRouter, vpnRouter } = require('../mock-router.js');
Object.assign(process.env, { XPLOBOX_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-e2e-vpn-')), XPLOBOX_MONITOR_MS: '300', XPLOBOX_VPN_TEST_S: '0.6' });

const BUNDLED = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);
const routers = []; let srv, base, browser;
before(async () => {
  srv = await require('../../server-enhanced.js').start(0, '127.0.0.1', { quiet: true });
  base = `http://127.0.0.1:${srv.address().port}`; browser = await chromium.launch(executablePath ? { executablePath } : {});
});
after(async () => { await browser?.close(); srv?.closeAllConnections?.(); srv?.close(); for (const r of routers) r.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

async function open(options, { lang, setup = vpnRouter } = {}) {
  const router = await startMockRouter({ port: 0 }); routers.push(router); setup(router.config);
  const ctx = await browser.newContext({ ...options, defaultBrowserType: undefined }); await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  if (lang) await ctx.addInitScript(l => localStorage.setItem('xplobox_pref_lang', JSON.stringify(l)), lang);
  const page = await ctx.newPage(), errors = []; page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED|net::|status of 409/.test(m.text())) errors.push(m.text().slice(0, 200)); });
  const main = page.locator('main.xb-main');
  await page.goto(base, { waitUntil: 'networkidle' });
  const form = page.locator('.xb-login-form'), text = form.locator('input:not([type=checkbox]):not([type=number]):not([type=password])');
  await text.nth(0).fill('127.0.0.1'); await form.locator('input[type=number]').first().fill(String(router.port)); await text.nth(1).fill('admin'); await form.locator('input[type=password]').fill('test');
  await form.locator('input[type=password]').press('Enter');
  const trust = form.getByRole('button', { name: /Trust and connect|بھروسہ کریں اور جڑیں/ });
  await Promise.race([trust.waitFor(), main.waitFor()]); if (await trust.isVisible()) await trust.click(); await main.waitFor();
  if (options.isMobile) await page.locator('button:has(path[d="M2 4h12M2 8h12M2 12h12"])').first().click();
  await page.locator('aside nav [data-page="OfficeVpn"]').click();
  const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: false }); };
  const narrow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling');
  return { ctx, page, errors, main, router, shot, narrow };
}
const yes = async (page, name) => { await page.getByRole('alertdialog').getByRole('button', { name, exact: true }).click(); };

for (const [label, options] of [['desktop', { viewport: { width: 1280, height: 900 } }], ['phone', devices['iPhone 13']]]) {
  test(`office VPN: set up, test, switch, remove (${label})`, async () => {
    const { ctx, page, errors, main, router, shot, narrow } = await open(options), c = router.config;
    const peersOn = () => c['/ip ipsec peer'].filter(p => !/X/.test(p._flags || '')).map(p => p.name);
    await main.getByRole('button', { name: 'Set up the backup' }).waitFor(); await narrow(); await shot(`vpn-first-${label}`);

    await main.getByRole('button', { name: 'Set up the backup' }).click();
    assert.equal(await main.locator('[data-tunnel]').count(), 3);
    await main.getByRole('button', { name: 'Move three up' }).click(); await main.getByRole('button', { name: 'Leave out three' }).click(); assert.equal(await main.locator('[data-tunnel]').count(), 2);
    await main.getByRole('button', { name: '+ three' }).click();
    await main.getByLabel('IP addresses in the other office').fill('192.168.77.10, 192.168.77.1'); await main.getByLabel('Name of the other office').fill('Head office');
    await narrow(); await shot(`vpn-form-${label}`);
    const before = JSON.stringify(c['/ip route']);
    await main.getByRole('button', { name: 'Show what will change' }).click();
    const plan = page.getByRole('dialog', { name: 'What will change' }); await plan.waitFor(); assert.equal(JSON.stringify(c['/ip route']), before, 'looking changes nothing');
    assert.ok(await plan.locator('li').count() >= 4); await plan.locator('summary').first().click(); await shot(`vpn-plan-${label}`);
    assert.doesNotMatch(await plan.innerText(), /Mock-key/); await plan.getByRole('button', { name: 'Set it up' }).click();

    const box = main.locator('[data-office-vpn="1"]'); await box.waitFor(); await box.getByText('VPN works').waitFor(); await box.getByText('Next step: test all tunnels.', { exact: false }).waitFor();
    const auto = box.getByRole('switch', { name: 'Switch automatically' }); assert.equal(await auto.getAttribute('aria-checked'), 'false');
    // Without a test it asks first.
    await auto.click(); await page.getByText('Switch on without a test?').waitFor(); await yes(page, 'Cancel'); assert.equal(await auto.getAttribute('aria-checked'), 'false');
    await box.getByRole('button', { name: 'Test all tunnels' }).click(); await yes(page, 'Start the test');
    await box.getByText(/^Works \(/).nth(2).waitFor({ timeout: 25000 }); await box.getByText('Now switch automatic on.', { exact: false }).waitFor(); assert.deepEqual(peersOn(), ['one'], 'back on the first tunnel');
    await auto.click(); await main.locator('[role=switch][aria-checked=true][aria-label="Switch automatically"]').waitFor();
    await narrow(); await shot(`vpn-live-${label}`);

    await box.getByRole('button', { name: 'Use now' }).first().click(); await yes(page, 'Use it'); await box.getByText('On backup').waitFor(); assert.deepEqual(peersOn(), ['two']);
    await box.getByText('now through').first().waitFor();
    await box.getByRole('button', { name: 'Settings' }).click(); const set = page.getByRole('dialog', { name: 'Settings' });
    await set.getByLabel('Check every').selectOption('60'); await set.getByLabel('Back to the first tunnel').selectOption('03:00'); await set.getByRole('button', { name: 'Save' }).click(); await set.waitFor({ state: 'detached' });
    await box.getByText(/Every 60 s/).waitFor(); assert.equal(c['/system scheduler'].find(s => s.name === 'xplobox-vpn-1').interval, '60s');

    // The set-up must be kept or undone first; only then something bigger can start.
    await main.getByRole('button', { name: 'Keep the change' }).click(); await main.getByText('Does everything still work?').waitFor({ state: 'detached' });
    await box.getByRole('button', { name: 'Remove', exact: true }).click(); await yes(page, 'Remove'); await box.waitFor({ state: 'detached' });
    assert.equal(JSON.stringify(c['/ip route']), before, 'exactly as before'); assert.ok(!c['/system script'].length);
    assert.deepEqual(errors, []); await ctx.close();
  });
}

test('office VPN: own switching that forgets, one more tunnel, and a router without a VPN', async () => {
  const wide = { viewport: { width: 1280, height: 900 } };
  let t = await open(wide, { setup: (c) => { vpnRouter(c); c['/system scheduler'].push({ name: 'vpn-check', interval: '10s', policy: 'read,write,test', 'on-event': '/ip ipsec peer disable [find name=one]' }); } });
  await t.main.getByText('It can never switch by itself', { exact: false }).waitFor();
  await t.main.getByRole('button', { name: 'Add a tunnel' }).click(); const dlg = t.page.getByRole('dialog', { name: 'Add a tunnel' });
  await dlg.getByLabel('Name', { exact: true }).fill('four'); await dlg.getByLabel('Internet line').selectOption('ether3'); await dlg.getByLabel('Key (the same on both routers)').fill('A-long-test-key'); await dlg.getByRole('button', { name: 'Add' }).click(); await dlg.waitFor({ state: 'detached' });
  await t.main.getByText('four', { exact: true }).waitFor(); assert.match(t.router.config['/ip ipsec peer'].find(p => p.name === 'four')._flags || '', /X/); assert.deepEqual(t.errors, []); await t.ctx.close();
  t = await open(wide, { setup: () => {} });
  await t.main.getByText('No VPN to another office on this router').waitFor(); await t.main.getByRole('button', { name: 'Open Remote access' }).click(); assert.deepEqual(t.errors, []); await t.ctx.close();
});

test('office VPN in Urdu on a phone', async () => {
  const { ctx, errors, main, narrow, shot } = await open(devices['iPhone 13'], { lang: 'ur' });
  await main.getByRole('button', { name: 'بیک اپ سیٹ کریں' }).click(); await main.locator('[data-tunnel]').first().waitFor(); await narrow(); await shot('vpn-urdu');
  assert.deepEqual(errors, []); await ctx.close();
});

// Browser test: speed limits, PPPoE customers, login page with vouchers, and two routers side by side.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { chromium, devices } = require('playwright');
const { startMockRouter } = require('../mock-router.js');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-e2e-cust-')); process.env.XPLOBOX_UNDO_TEST_S = '1'; process.env.XPLOBOX_API_RATE_LIMIT = '100000';
const BUNDLED = '/opt/pw-browsers/chromium', SHOTS = process.env.SHOTS;
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);
let srv, base, browser; const routers = [];
const newRouter = async () => { const r = await startMockRouter({ port: 0 }); routers.push(r); return r; };
before(async () => {
  srv = await require('../../server-enhanced.js').start(0, '127.0.0.1', { quiet: true });
  base = `http://127.0.0.1:${srv.address().port}`; browser = await chromium.launch(executablePath ? { executablePath } : {});
});
after(async () => { await browser?.close(); srv?.closeAllConnections?.(); srv?.close(); for (const r of routers) r.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

async function open(options, router) {
  const ctx = await browser.newContext({ ...options, defaultBrowserType: undefined }); await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  const page = await ctx.newPage(), errors = [], main = page.locator('main.xb-main'); page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED|net::|status of (409|428|400)/.test(m.text())) errors.push(m.text().slice(0, 200)); });
  const go = async (id) => { if (options.isMobile) await page.locator('button:has(path[d="M2 4h12M2 8h12M2 12h12"])').first().click(); await page.locator(`aside nav [data-page="${id}"]`).click(); };
  const login = async (r) => {
    const form = page.locator('.xb-login-form'), text = form.locator('input:not([type=checkbox]):not([type=number]):not([type=password])');
    await text.nth(0).fill('127.0.0.1'); await form.locator('input[type=number]').first().fill(String(r.port)); await text.nth(1).fill('admin'); await form.locator('input[type=password]').fill('test'); await form.locator('input[type=password]').press('Enter');
    const trust = form.getByRole('button', { name: 'Trust and connect' }); await Promise.race([trust.waitFor(), main.waitFor()]); if (await trust.isVisible()) await trust.click(); await main.waitFor();
  };
  await page.goto(base, { waitUntil: 'networkidle' }); await login(router);
  const button = (name, exact = true) => main.getByRole('button', { name, exact }), form = page.getByRole('dialog');
  const shot = async (name) => { assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `no sideways scrolling: ${name}`); if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${options.isMobile ? 'phone' : 'desktop'}.png`, fullPage: false }); };
  const until = async (fn, what) => { for (let i = 0; i < 80; i++) { if (fn()) return; await page.waitForTimeout(100); } assert.fail(what); };
  return { ctx, page, errors, main, go, login, button, form, shot, until };
}

for (const options of [{ viewport: { width: 1280, height: 860 } }, devices['iPhone 13']]) {
  const label = options.isMobile ? 'phone' : 'desktop';
  test(`speed limits (${label})`, async () => {
    const r = await newRouter(), c = r.config, { ctx, main, go, button, form, shot, until, errors } = await open(options, r);
    c['/queue simple'].push({ name: 'Old TV', target: '192.168.88.21/32', 'max-limit': '5M/20M', priority: '8/8' });
    await go('Bandwidth'); await main.getByText('Some limits do not hold').waitFor(); await shot('limits-leak');
    await button('Make the limits hold').click(); await main.getByText('Some limits do not hold').waitFor({ state: 'detached' }); assert.ok(c['/ip firewall address-list'].some(x => x.address === '192.168.88.21'));
    await button('New limit').click(); await form.getByRole('button', { name: 'Set the limit' }).click(); await form.getByRole('alert').getByText('Choose a device').waitFor();
    await form.getByLabel('Device', { exact: true }).selectOption({ index: 1 }); await form.getByRole('group', { name: 'Download' }).getByRole('button', { name: '30M' }).click(); await shot('limit-form'); await form.getByRole('button', { name: 'Set the limit' }).click(); await form.waitFor({ state: 'detached' });
    assert.equal(c['/queue simple'].at(-1)['max-limit'], '5M/30M');
    await button('Change Old TV').click(); await form.getByLabel('Download', { exact: false }).first().fill('8M'); await form.getByRole('button', { name: 'Save' }).click(); await form.waitFor({ state: 'detached' }); assert.equal(c['/queue simple'][0]['max-limit'], '5M/8M');
    await button('Pause').first().click(); await main.getByText('Paused').waitFor(); await button('Resume').click(); await main.getByText('Paused').waitFor({ state: 'detached' });
    await button('Switch on').click(); await form.getByLabel(/^Download of/).fill('100'); await form.getByLabel(/^Upload of/).fill('20'); await form.getByRole('button', { name: 'Switch on' }).click(); await form.waitFor({ state: 'detached' });
    assert.equal(c['/queue simple'].at(-1)['max-limit'], '19000k/95000k'); await shot('limits'); await button('Switch off').click(); await until(() => c['/queue simple'].length === 2, 'sharing off');
    assert.deepEqual(errors, []); await ctx.close();
  });

  test(`PPPoE customers (${label})`, async () => {
    const r = await newRouter(), c = r.config, { ctx, page, main, go, button, form, shot, until, errors } = await open(options, r);
    await go('Pppoe'); await main.getByText('Set up the PPPoE server').waitFor(); const port = main.getByLabel('Port of the customers'); await port.selectOption('bridge'); await main.getByText(/same cables as your own devices/).waitFor(); await port.selectOption('ether5'); await main.getByText(/leaves your home network/).waitFor(); await shot('pppoe-start'); await button('Set it up').click(); await button('New customer').waitFor();
    await button('New package').click(); await form.getByLabel('Name', { exact: false }).fill('Home-10'); await form.getByRole('button', { name: 'Add package' }).click(); await form.waitFor({ state: 'detached' }); assert.equal(c['/ppp profile'].at(-1)['rate-limit'], '5M/10M');
    for (const [n, note] of [['Ali Khan', 'House 5'], ['Sara', 'Shop']]) { await button('New customer').click(); await form.getByLabel('Name', { exact: false }).fill(n); await form.getByLabel(/^Note/).fill(note); if (n === 'Sara') await shot('customer-form'); await form.getByRole('button', { name: 'Add customer' }).click(); await form.waitFor({ state: 'detached' }); }
    const ali = c['/ppp secret'].find(x => x.name === 'Ali Khan'); assert.equal(ali.profile, 'Home-10'); assert.ok(ali.password.length >= 10);
    c['/ppp active'].push({ name: 'Ali Khan', service: 'pppoe', address: '10.20.0.10', uptime: '1h2m', 'caller-id': 'AA:BB:CC:00:00:09' }); await main.getByText('10.20.0.10').waitFor(); await shot('customers');
    await main.getByLabel('Find a customer').fill('shop'); await main.getByText('Ali Khan').waitFor({ state: 'detached' }); await main.getByLabel('Find a customer').fill('');
    // Off with somebody online: one question, and "no" changes nothing.
    await button('Switch off').click(); const ask = page.getByRole('alertdialog').or(page.getByRole('dialog')); await ask.getByText('Ali Khan').waitFor(); await shot('pppoe-question'); await ask.getByRole('button', { name: /Cancel|No/ }).first().click(); assert.ok(!/X/.test(c['/interface pppoe-server server'][0]._flags || ''));
    await button('Pause').first().click(); await until(() => /X/.test(ali._flags || '') && !c['/ppp active'].length, 'paused and cut off'); await main.getByText('Paused').last().waitFor();
    await page.getByRole('status').getByRole('button', { name: 'Undo', exact: true }).click(); await until(() => !/X/.test(ali._flags || ''), 'undone');
    assert.deepEqual(errors, []); await ctx.close();
  });

  test(`login page and vouchers (${label})`, async () => {
    const r = await newRouter(), c = r.config, { ctx, page, main, go, button, form, shot, errors } = await open(options, r);
    await go('Hotspot'); await button('Open Guest network').waitFor(); await shot('hotspot-start');
    Object.assign(c, { '/interface bridge': [...(c['/interface bridge'] || []), { name: 'guest' }], '/ip address': [...c['/ip address'], { address: '10.10.10.1/24', interface: 'guest' }] });
    await button('Switch on').click(); await button('Switch off').waitFor(); assert.equal(c['/ip hotspot'][0].interface, 'guest');
    await button('New package').click(); await form.getByLabel('Name', { exact: false }).fill('Guest-5'); await form.getByRole('group', { name: 'Download' }).getByRole('button', { name: '5M' }).click(); await form.getByRole('button', { name: 'Add package' }).click(); await form.waitFor({ state: 'detached' });
    await button('Make vouchers').click(); await shot('voucher-form'); await form.getByLabel(/^How many/).fill('7'); await form.getByLabel(/^Data/).fill('2'); await form.getByRole('button', { name: 'Make vouchers' }).click(); await form.waitFor({ state: 'detached' });
    const codes = c['/ip hotspot user'].map(x => x.name); assert.equal(codes.length, 7); await main.getByText(codes[6]).waitFor(); await shot('vouchers');
    // Printing: only the cards, every code on it.
    await page.evaluate(() => { window.print = () => { window.printed = document.querySelector('.xb-print').outerHTML; }; }); await button('Print the newest vouchers').click(); await page.waitForFunction(() => window.printed);
    const html = await page.evaluate(() => window.printed); for (const x of codes) assert.ok(html.includes(x)); assert.match(html, /1 day · 2(\.0)? GB/); assert.match(html, /10\.10\.10\.1\/login/); await page.locator('.xb-print').waitFor({ state: 'detached' });
    await page.evaluate(h => document.body.insertAdjacentHTML('beforeend', h), html); await page.emulateMedia({ media: 'print' }); assert.equal(await page.locator('.xb-voucher').first().isVisible(), true); assert.equal(await main.isVisible(), false);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/print-${label}.png` }); await page.emulateMedia({ media: 'screen' }); assert.equal(await page.locator('.xb-voucher').first().isVisible(), false);
    await button('New user').click(); await form.getByLabel('Username').fill('owner'); await form.getByRole('button', { name: 'Auto' }).click(); await form.getByRole('button', { name: 'Create' }).click(); await form.waitFor({ state: 'detached' }); assert.ok(c['/ip hotspot user'].some(x => x.name === 'owner'));
    assert.deepEqual(errors, []); await ctx.close();
  });
}

test('two routers in one window: every screen shows and changes only its own', async () => {
  const a = await newRouter(), b = await newRouter(), { ctx, main, go, login, button, form, errors } = await open({ viewport: { width: 1280, height: 860 } }, a);
  for (const [r, n] of [[a, 'Customer A'], [b, 'Customer B']]) { r.config['/interface pppoe-server server'].push({ 'service-name': 'x', interface: 'bridge' }); r.config['/ppp secret'].push({ name: n, service: 'pppoe', profile: 'default', password: 'secret 1' }); }
  b.config._answers = { '/system identity print': '  name: Branch office\n', '/system routerboard print': '  routerboard: yes\n  model: hAP\n  serial-number: SECOND\n' };
  await go('Pppoe'); await main.getByText('Customer A').waitFor();
  await go('Routers'); await button('Add a router').click(); await login(b); await go('Pppoe'); await main.getByText('Customer B').waitFor(); assert.equal(await main.getByText('Customer A').count(), 0);
  await button('Pause').click(); await button('Resume').waitFor(); assert.match(b.config['/ppp secret'].at(-1)._flags || '', /X/); assert.ok(!/X/.test(a.config['/ppp secret'].at(-1)._flags || ''), 'the other router is not touched');
  await go('Bandwidth'); await button('New limit').click(); await form.getByLabel('Device', { exact: true }).selectOption({ index: 1 }); await form.getByRole('button', { name: 'Set the limit' }).click(); await form.waitFor({ state: 'detached' });
  assert.equal(b.config['/queue simple'].length, 1); assert.equal(a.config['/queue simple'].length, 0); assert.deepEqual(errors, []); await ctx.close();
});

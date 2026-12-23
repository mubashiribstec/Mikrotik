// Browser test: safe undo, bedtime, internet quality, data use, several routers, Urdu.
/* global API */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { chromium, devices } = require('playwright');
const { startMockRouter } = require('../mock-router.js');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-e2e-feat-')); process.env.XPLOBOX_MONITOR_MS = '300';

const BUNDLED = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);
let one, two, srv, base, browser;
before(async () => {
  one = await startMockRouter({ port: 0 }); two = await startMockRouter({ port: 0 });
  two.config._answers = { '/system identity print': '  name: Branch office\n', '/system routerboard print': '  routerboard: yes\n  model: hAP\n  serial-number: SECOND\n' };
  srv = await require('../../server-enhanced.js').start(0, '127.0.0.1', { quiet: true });
  base = `http://127.0.0.1:${srv.address().port}`; browser = await chromium.launch(executablePath ? { executablePath } : {});
});
after(async () => { await browser?.close(); srv?.closeAllConnections?.(); srv?.close(); one?.close(); two?.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

async function open(options, lang) {
  const ctx = await browser.newContext({ ...options, defaultBrowserType: undefined }); await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  if (lang) await ctx.addInitScript(l => localStorage.setItem('xplobox_pref_lang', JSON.stringify(l)), lang);
  const page = await ctx.newPage(), errors = []; page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED|net::|status of 409/.test(m.text())) errors.push(`${m.text().slice(0, 200)} ${m.location().url}`); });
  const main = page.locator('main.xb-main'), phone = options.isMobile;
  const go = async (id) => { if (phone) await page.locator('button:has(path[d="M2 4h12M2 8h12M2 12h12"])').first().click(); await page.locator(`aside nav [data-page="${id}"]`).click(); };
  const login = async (router) => {
    const form = page.locator('.xb-login-form'), text = form.locator('input:not([type=checkbox]):not([type=number]):not([type=password])');
    await text.nth(0).fill('127.0.0.1'); await form.locator('input[type=number]').first().fill(String(router.port)); await text.nth(1).fill('admin'); await form.locator('input[type=password]').fill('test');
    await form.locator('input[type=password]').press('Enter');
    const trust = form.getByRole('button', { name: /Trust and connect|بھروسہ کریں اور جڑیں/ });
    await Promise.race([trust.waitFor(), main.waitFor()]); if (await trust.isVisible()) await trust.click(); await main.waitFor();
  };
  await page.goto(base, { waitUntil: 'networkidle' });
  return { ctx, page, errors, main, go, login };
}
const noSideways = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling');

for (const [label, options] of [['desktop', { viewport: { width: 1280, height: 860 } }], ['phone', devices['iPhone 13']]]) {
  test(`safe undo, bedtime, quality, data use (${label})`, async () => {
    const { ctx, page, errors, main, go, login } = await open(options); await login(one);
    const c = one.config, sched = () => c['/system scheduler'].filter(r => r.name === 'xplobox-undo');
    const expert = async (on) => { if (options.isMobile) await page.getByLabel('Open menu').click(); await page.getByRole('tab', { name: on ? 'Expert' : 'Simple' }).click(); if (options.isMobile) await page.keyboard.press('Escape'); };

    // A route added by mistake: the banner counts down, "Undo now" takes it away again.
    await expert(true); await go('Routes');
    const before = c['/ip route'].length;
    const add = async (dst) => { await page.evaluate(async ([d]) => { await API.call(JSON.parse(localStorage.getItem('xplobox_session')).sessionId, '/api/routes/add', { method: 'POST', body: JSON.stringify({ destination: d, gateway: '192.168.88.9' }) }); }, [dst]); };
    await add('10.99.0.0/24'); await main.getByText('Does everything still work?').waitFor(); assert.equal(sched().length, 1);
    assert.match(await main.getByText('Does everything still work?').innerText(), /4:5\d|5:00/);
    await main.getByRole('button', { name: 'Undo now' }).click(); await page.getByText('The old settings are back').first().waitFor();
    assert.equal(c['/ip route'].length, before); assert.equal(sched().length, 0);
    await add('10.98.0.0/24'); await main.getByRole('button', { name: 'Keep the change' }).click(); await page.getByText('The change is kept').waitFor();
    await main.getByText('Does everything still work?').waitFor({ state: 'detached' }); assert.equal(c['/ip route'].length, before + 1); c['/ip route'].pop();

    // Safe undo off: no timer, no banner.
    await go('Settings'); const sw = main.getByRole('switch', { name: 'Safe undo for risky changes' }); await sw.click(); assert.equal(await sw.getAttribute('aria-checked'), 'false');
    await add('10.97.0.0/24'); assert.equal(sched().length, 0); c['/ip route'].pop(); await sw.press('Space'); assert.equal(await sw.getAttribute('aria-checked'), 'true');
    await expert(false);

    // Bedtime on one device.
    await go('Clients'); await main.getByRole('button', { name: 'Bedtime' }).first().click();
    const dlg = page.getByRole('dialog', { name: 'Bedtime' }); await dlg.getByLabel('Internet off at').fill('21:30'); await dlg.getByLabel('Internet on at').fill('06:45'); await dlg.getByRole('button', { name: 'Sat' }).click();
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/bed-${label}.png` });
    await dlg.getByRole('button', { name: 'Save' }).click(); await main.getByText('21:30–06:45').waitFor();
    assert.ok(c['/ip firewall filter'].some(r => /^xplobox-bed:/.test(r.comment || '')));
    await main.getByRole('button', { name: 'Bedtime' }).first().click(); await dlg.getByRole('button', { name: 'Remove bedtime' }).click(); await dlg.waitFor({ state: 'detached' });
    await main.getByText('21:30–06:45').waitFor({ state: 'detached' }); assert.ok(!c['/ip firewall filter'].some(r => /^xplobox-bed:/.test(r.comment || '')));

    // Quality: the line is there, a speed test shows a number, watching can stay on.
    await go('Quality'); await main.locator('[data-quality-line]').first().waitFor();
    await main.getByRole('button', { name: 'Test speed' }).first().click(); await page.getByRole('button', { name: 'Start the test' }).click(); await page.getByText(/: [\d.]+ Mbps$/).waitFor();
    const keep = main.getByRole('switch', { name: 'Keep watching after I log out' }); await keep.click(); await page.getByText('XploBox keeps watching after you log out').waitFor(); await main.locator('[role=switch][aria-checked=true]').waitFor(); await keep.click(); await main.locator('[role=switch][aria-checked=false]').waitFor();
    await noSideways(page);

    // Data use: start, a number per device, a limit.
    c['/ip firewall connection'].push({ protocol: 'tcp', 'src-address': '192.168.88.20:5000', 'dst-address': '142.250.1.1:443', 'reply-src-address': '142.250.1.1:443', 'orig-bytes': '1000', 'repl-bytes': '5000' });
    const flow = c['/ip firewall connection'].at(-1);
    await go('Usage'); await main.getByRole('button', { name: 'Start counting' }).click(); await main.getByRole('button', { name: 'Stop counting' }).waitFor();
    const grow = setInterval(() => { flow['repl-bytes'] = String(Number(flow['repl-bytes']) + 3000000); }, 100);
    try {
      const row = main.locator('[data-usage-row="AA:BB:CC:00:00:01"]'); await row.waitFor({ timeout: 25000 }); assert.match(await row.innerText(), /MB/);
      await row.getByRole('button', { name: 'Set limit' }).click(); await page.getByLabel('GB per month').fill('50'); await page.getByRole('radio', { name: /Pause the internet/ }).click(); await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
      await row.getByText('/ 50 GB').waitFor(); await main.getByRole('group', { name: 'Data use by day' }).focus(); await page.keyboard.press('ArrowRight'); await noSideways(page);
      await row.getByRole('button', { name: 'Change limit' }).click(); await page.getByRole('button', { name: 'Remove limit' }).click(); await row.getByRole('button', { name: 'Set limit' }).waitFor();
      await main.getByRole('button', { name: 'Stop counting' }).click(); await page.getByRole('alertdialog').getByRole('button', { name: 'Stop counting' }).click(); await main.getByRole('button', { name: 'Start counting' }).waitFor();
    } finally { clearInterval(grow); c['/ip firewall connection'].pop(); }
    assert.deepEqual(errors, []); await ctx.close();
  });
}

test('several routers in one window', async () => {
  const { ctx, page, errors, main, go, login } = await open({ viewport: { width: 1280, height: 860 } }); await login(one);
  await go('Routers'); await main.locator('[data-router]').first().waitFor(); await main.getByRole('button', { name: 'Add a router' }).click();
  await page.getByText('Go back to').click(); await main.waitFor(); // changed my mind
  await page.getByRole('button', { name: 'Change router' }).click(); await page.locator('aside').getByRole('button', { name: 'Add a router' }).click(); await login(two);
  await page.locator('aside').getByText('Branch office').waitFor(); await go('Routers'); await main.getByText('All good').nth(1).waitFor();
  assert.equal(await main.locator('[data-router]').count(), 2);
  // Changes go to the router that is open.
  const added = () => [one, two].map(r => r.config['/ip route'].filter(x => x['dst-address'] === '10.55.0.0/24').length);
  const add = () => page.evaluate(() => API.call(JSON.parse(localStorage.getItem('xplobox_session')).sessionId, '/api/routes/add', { method: 'POST', body: JSON.stringify({ destination: '10.55.0.0/24', gateway: '192.168.88.9' }) }));
  await add(); assert.deepEqual(added(), [0, 1]); await main.getByRole('button', { name: 'Keep the change' }).click(); await page.getByText('The change is kept').waitFor();
  await main.getByRole('button', { name: 'Open', exact: true }).click(); await page.locator('aside').getByText('Branch office').waitFor({ state: 'detached' });
  await add(); assert.deepEqual(added(), [1, 1]); await main.getByRole('button', { name: 'Keep the change' }).click(); await main.getByText('Does everything still work?').waitFor({ state: 'detached' });
  await page.reload(); await main.waitFor(); await go('Routers'); assert.equal(await main.locator('[data-router]').count(), 2);
  // Logging out of one leaves the other open.
  await main.getByRole('button', { name: 'Log out' }).nth(1).click(); await main.locator('[data-router]').nth(1).waitFor({ state: 'detached' });
  await add(); await page.getByTitle('Logout').click(); // a change is waiting: asked first
  const ask = page.getByRole('alertdialog', { name: 'Log out now?' }); await ask.getByRole('button', { name: 'Cancel' }).click(); await main.getByRole('button', { name: 'Keep the change' }).click(); await page.getByText('The change is kept').last().waitFor();
  await main.getByText('Does everything still work?').waitFor({ state: 'detached' }); await page.getByTitle('Logout').click(); await page.locator('.xb-login-form').waitFor(); assert.equal(await page.getByText('Go back to').count(), 0);
  assert.deepEqual(errors, []); await ctx.close();
});

test('what changed: the commands behind a real button', async () => {
  const { ctx, page, errors, main, go, login } = await open({ viewport: { width: 1280, height: 860 } }); await login(one);
  const peek = page.getByRole('region', { name: 'Commands of the last button' });
  await go('Lines'); const auto = main.getByRole('group', { name: /^Internet line for/ }).first(), line = auto.getByRole('button').nth(1); await line.click(); await page.waitForFunction(() => document.querySelector('[role=group][aria-label^="Internet line for"] button:nth-child(2)').getAttribute('aria-pressed') === 'true');
  assert.equal(await peek.count(), 0, 'off until it is switched on');
  await go('Changes'); const first = main.locator('button[aria-expanded]').first(); await first.waitFor(); assert.match(await first.innerText(), /Internet Lines · admin/); await main.getByText('/ip firewall mangle add').first().waitFor();
  await main.getByRole('switch').click(); await go('Lines'); await auto.getByRole('button', { name: 'Automatic' }).click(); await peek.waitFor(); assert.match(await peek.innerText(), /remove/);
  await peek.getByRole('button', { name: 'All changes' }).click(); await peek.waitFor({ state: 'detached' });
  await main.getByPlaceholder(/^Search, for/).fill('no such thing'); await main.getByText('Nothing matches your search.').waitFor();
  assert.deepEqual(errors, []); await ctx.close();
});

for (const [label, options] of [['desktop', { viewport: { width: 1280, height: 860 } }], ['phone', devices['iPhone 13']]]) {
  test(`every everyday screen in Urdu (${label})`, async () => {
    const { ctx, page, errors, main, go, login } = await open(options, 'ur'); await login(one);
    assert.equal(await page.evaluate(() => document.documentElement.dir), 'rtl');
    if (options.isMobile) await page.locator('button:has(path[d="M2 4h12M2 8h12M2 12h12"])').first().click();
    const ids = await page.locator('aside nav [data-page]').evaluateAll(l => l.map(e => e.dataset.page)); assert.ok(ids.length > 12);
    for (const t of await page.locator('aside nav [data-page]').allInnerTexts()) assert.match(t, /[\u0600-\u06FF]/);
    if (options.isMobile) await page.keyboard.press('Escape');
    for (const id of ids) { await go(id); await page.waitForTimeout(250); await noSideways(page); assert.ok((await main.innerText()).length > 20, id); }
    assert.deepEqual(errors, []); await ctx.close();
  });
}

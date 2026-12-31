// Browser test: settings that work at once, logins and their rights, "only look", logging out by itself,
// XploBox on a phone over the network, and the search that acts.
/* global API, Prefs */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { chromium, devices } = require('playwright');
const { startMockRouter } = require('../mock-router.js');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-e2e-set-')); process.env.XPLOBOX_API_RATE_LIMIT = '100000';
const BUNDLED = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);
let router, srv, base, browser;
before(async () => {
  router = await startMockRouter({ port: 0, anyUser: true });
  srv = await require('../../server-enhanced.js').start(0, '127.0.0.1', { quiet: true });
  base = `http://127.0.0.1:${srv.address().port}`; browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: ['--no-proxy-server'] }); // the address of this computer is not on the internet
});
after(async () => { await browser?.close(); srv?.closeAllConnections?.(); srv?.close(); router?.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

async function open({ user = 'admin', url = base, mode = 'expert', view = { viewport: { width: 1280, height: 860 } }, clock = false } = {}) {
  const ctx = await browser.newContext({ ...view, defaultBrowserType: undefined, ignoreHTTPSErrors: true, acceptDownloads: true });
  await ctx.addInitScript(m => { if (!localStorage.getItem('xplobox_mode')) localStorage.setItem('xplobox_mode', m); }, mode);
  const page = await ctx.newPage(), errors = [], main = page.locator('main.xb-main'), phone = !!view.isMobile; page.setDefaultTimeout(12000); if (clock) await page.clock.install();
  page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error' && !/status of (401|403|409|428)/.test(m.text())) errors.push(m.text().slice(0, 200)); });
  const go = async (id) => { if (phone) await page.getByRole('button', { name: /open menu/i }).click(); await page.locator(`aside nav [data-page="${id}"]`).click(); };
  await page.goto(url);
  const form = page.locator('.xb-login-form'), text = form.locator('input:not([type=checkbox]):not([type=number]):not([type=password])');
  await text.nth(0).fill('127.0.0.1'); await form.locator('input[type=number]').first().fill(String(router.port)); await text.nth(1).fill(user); await form.locator('input[type=password]').fill('test'); await form.locator('input[type=password]').press('Enter');
  const trust = form.getByRole('button', { name: 'Trust and connect' }); await Promise.race([trust.waitFor(), main.waitFor()]); if (await trust.isVisible()) await trust.click(); await main.waitFor();
  return { ctx, page, main, go, errors, part: (name) => main.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name, exact: true }).click() };
}

test('settings work at once, are found by the search, and move to another browser', async () => {
  const { ctx, page, main, go, errors, part } = await open(); await go('Settings');
  // Found with a typing error, opened and marked
  await main.getByLabel('Search settings').fill('sise of text'); await main.getByRole('button', { name: /Size of the text/ }).click(); const size = main.getByRole('radiogroup', { name: 'Size of the text' }); await size.waitFor();
  await size.getByRole('radio', { name: 'Large', exact: true }).click(); assert.equal(await page.evaluate(() => document.documentElement.dataset.size), 'large');
  await main.getByRole('radio', { name: 'Violet' }).click(); assert.equal(await page.evaluate(() => document.documentElement.dataset.accent), 'violet');
  await main.getByRole('radio', { name: 'Light', exact: true }).click(); assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
  // Menu and home
  await part('Menu and home'); await main.getByRole('group', { name: 'Screens at the top of the menu' }).getByRole('button', { name: 'Firewall' }).click();
  assert.equal(await page.locator('aside nav [data-page]').first().getAttribute('data-page'), 'Firewall'); await main.getByRole('group', { name: 'What the home screen shows' }).getByRole('button', { name: 'Most active devices' }).click();
  await page.getByRole('button', { name: 'Keep this screen at the top of the menu' }).click(); assert.deepEqual(await page.locator('aside nav [data-page]').evaluateAll(l => l.slice(0, 2).map(e => e.dataset.page)), ['Firewall', 'Settings']);
  await go('Dashboard'); await main.getByText('One-click actions').waitFor(); assert.equal(await main.getByText('Most active devices').count(), 0);
  // Undo time reaches the server
  await go('Settings'); await main.getByRole('radio', { name: '15 minutes' }).click(); const sent = page.waitForRequest(r => r.url().endsWith('/api/dns/static/add')); 
  await page.evaluate(() => API.call(JSON.parse(localStorage.getItem('xplobox_session')).sessionId, '/api/dns/static/add', { method: 'POST', body: JSON.stringify({ name: 'nas.lan', address: '192.168.88.9' }) }));
  assert.equal((await sent).headers()['x-safe-undo'], '15');
  // To a file, back to the start, and from the file again
  await go('Settings'); const down = page.waitForEvent('download'); await main.getByRole('button', { name: 'Save to a file' }).click(); const file = path.join(process.env.XPLOBOX_DATA_DIR, 'set.json'); await (await down).saveAs(file); const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([saved.settings.accent, saved.settings.textSize, saved.settings.pins, saved.settings.undoMinutes, saved.theme, saved.mode], ['violet', 'large', ['Firewall', 'Settings'], 15, 'light', 'expert']); assert.ok(!/127\.0\.0\.1|admin|session/i.test(JSON.stringify(saved)));
  await main.getByRole('button', { name: 'Reset', exact: true }).click(); await page.getByRole('alertdialog').getByRole('button', { name: 'Reset' }).click(); await page.waitForFunction(() => document.documentElement.dataset.accent === undefined || document.documentElement.dataset.accent === 'blue'); await main.waitFor();
  fs.writeFileSync(file, JSON.stringify({ ...saved, settings: { ...saved.settings, startPage: 'Nowhere', term_history: ['x'], accent: 'teal' } })); await go('Settings'); await main.getByLabel('Settings file').setInputFiles(file); await page.waitForFunction(() => document.documentElement.dataset.accent === 'teal'); await main.waitFor();
  assert.deepEqual(await page.evaluate(() => [Prefs.get('startPage', 'none'), Prefs.get('term_history', 'none'), Prefs.get('undoMinutes', 0)]), ['none', 'none', 15], 'only known settings with a sensible value');
  await go('Settings'); fs.writeFileSync(file, '{"a":1}'); await main.getByLabel('Settings file').setInputFiles(file); await page.getByText('This is not a settings file of XploBox.').first().waitFor();
  assert.deepEqual(errors, []); await ctx.close();
});

test('logins: made with limits, and what such a login sees; only look; who is logged in', async () => {
  const boss = await open(), { page, main, go } = boss; await go('Users'); await main.getByRole('button', { name: '+ Add login' }).click(); const box = page.getByRole('dialog', { name: 'New login' });
  await box.getByLabel('Name', { exact: true }).fill('front'); await box.getByLabel(/^Password/).fill('Str0ng-pass-1'); await box.getByRole('combobox').selectOption('write'); await box.getByRole('radio', { name: 'Only some things' }).click(); await box.getByRole('checkbox', { name: /^Blocking/ }).uncheck(); await box.getByLabel(/^Note/).fill('Front desk');
  await box.getByRole('button', { name: 'Add login' }).click(); const row = main.locator('[data-login=front]'); await row.waitFor(); assert.match(await row.innerText(), /with XploBox only: Devices/); assert.equal(router.config['/user'].find(u => u.name === 'front').comment, 'Front desk [xplobox devices]');

  const desk = await open({ user: 'front' }); await desk.page.locator('aside nav [data-page=Terminal]').waitFor({ state: 'detached' });
  await desk.go('DNS'); await desk.main.getByText('This login may look here, but not change anything.').waitFor(); await desk.go('Clients'); await desk.main.getByText('Johns-iPhone').first().waitFor(); assert.equal(await desk.main.getByText('This login may look here').count(), 0);
  // The search offers what is allowed, and does it
  await desk.page.keyboard.press('Control+k'); const find = desk.page.getByRole('combobox', { name: 'What do you want to do?' }); await find.fill('pause iphnoe'); await desk.page.getByRole('option', { name: /Pause the internet of:/ }).waitFor(); await find.press('Enter'); await desk.page.getByText('The internet is paused.').waitFor(); assert.ok(router.config['/ip firewall filter'].some(r => /xplobox-pause/.test(r.comment || '')));
  await desk.page.keyboard.press('Control+k'); await find.fill('block tiktok'); await desk.page.getByRole('option').first().waitFor(); assert.equal(await desk.page.getByRole('option', { name: /Block for everybody/ }).count(), 0); await desk.page.keyboard.press('Escape');

  // Switched off "only look"
  await go('Settings'); await boss.part('Security'); await main.getByRole('switch', { name: 'Only look' }).click(); await main.getByText('On: every button that changes something is refused.').waitFor(); await go('Clients'); await main.getByText('Only looking is switched on: nothing can be changed.').waitFor(); await main.getByRole('button', { name: 'Switch off' }).click(); await main.getByText('Only looking is switched on').waitFor({ state: 'detached' });
  // The other browser is listed and can be ended
  await go('Settings'); await boss.part('Security'); await main.getByText(/front · 127/).waitFor(); await main.locator('[data-who=front]').getByRole('button', { name: 'End', exact: true }).click(); await desk.page.locator('.xb-login-form').waitFor({ timeout: 25000 });
  assert.deepEqual(boss.errors, []); assert.deepEqual(desk.errors, []); await boss.ctx.close(); await desk.ctx.close();
});

test('logging out by itself: a question one minute before, then the login page', async () => {
  const { ctx, page, main, errors } = await open({ clock: true }); await page.evaluate(() => Prefs.set('autoLogout', 5)); await page.waitForTimeout(100);
  await page.clock.runFor(4 * 60000 + 5000); const ask = page.getByRole('alertdialog', { name: 'Are you still there?' }); await ask.waitFor(); await ask.getByRole('button', { name: 'Stay logged in' }).click(); await ask.waitFor({ state: 'detached' });
  await page.clock.runFor(3 * 60000); assert.equal(await ask.count(), 0, 'the click counted'); assert.ok(await main.isVisible());
  // A computer that slept: the first click after it does not count any more
  await page.clock.fastForward(20 * 60000); await page.locator('.xb-login-form').waitFor(); assert.equal(await page.evaluate(() => localStorage.getItem('xplobox_session')), null);
  assert.deepEqual(errors, []); await ctx.close();
});

test('XploBox on a phone: switched on with one click, encrypted, and only looking when that is wanted', async (t) => {
  const { ctx, page, main, go, errors, part } = await open(); await go('Settings'); await part('Phones and other devices'); await main.getByRole('switch', { name: 'Other devices may open XploBox' }).click(); await main.locator('img').first().waitFor();
  const url = (await main.locator('li b').innerText()).trim(); assert.match(url, /^https:\/\//); await main.getByRole('switch', { name: 'Other devices may only look' }).click(); await page.waitForTimeout(300);
  if (!Object.values(os.networkInterfaces()).flat().some(a => a.family === 'IPv4' && !a.internal)) return t.skip('this computer has no network');
  const phone = await open({ url, view: devices['iPhone 13'], mode: 'simple' }); await phone.go('Clients'); await phone.main.getByText('This device may only look.').first().waitFor(); assert.ok(await phone.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await phone.go('Settings'); await phone.main.getByRole('combobox', { name: 'Part of the settings' }).selectOption('devices'); await phone.main.getByText('This can only be changed on the computer XploBox runs on.').first().waitFor();
  await main.getByRole('switch', { name: 'Other devices may open XploBox' }).click(); await main.getByText('Off: only this computer can open it').waitFor(); await assert.rejects(fetch(url.replace('https', 'http')), 'closed again');
  assert.deepEqual(errors, []); await phone.ctx.close(); await ctx.close(); return undefined;
});

// Browser test: log in through the real login page, then open every screen in Simple and
// Expert mode on a desktop and a phone. Fails on any page error or console error.
// External hosts (CDNs, fonts) are blocked to prove XploBox works offline.
//   npm run test:e2e        (needs: npx playwright install chromium)
const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const fs = require('fs');
const { chromium, devices } = require('playwright');
const { startMockRouter } = require('../mock-router.js');
// Router key pins go to a throwaway folder, never the repo.
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'xplobox-e2e-'));

let router, srv, base, browser;
const BUNDLED = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);

before(async () => {
  router = await startMockRouter({ port: 0 });
  const log = console.log; console.log = () => {};
  const { start } = require('../../server-enhanced.js');
  srv = await start(0, '127.0.0.1');
  console.log = log;
  base = `http://127.0.0.1:${srv.address().port}`;
  browser = await chromium.launch(executablePath ? { executablePath } : {});
});

after(async () => {
  await browser?.close();
  srv.closeAllConnections?.(); srv.close(); router.close();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

async function newPage(viewport) {
  const ctx = await browser.newContext(viewport);
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
  // A 409 from /api/login is the expected "trust this router's key?" question on first contact.
  const expected = (m) => /status of 409/.test(m.text()) && /\/api\/login$/.test((m.location() || {}).url || '');
  page.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED|net::/.test(m.text()) && !expected(m)) errors.push(`console: ${m.text().slice(0, 200)}`); });
  return { ctx, page, errors };
}

async function uiLogin(page) {
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.getByLabel(/^Host/).fill('127.0.0.1');
  await page.getByLabel(/^SSH Port/).fill(String(router.port));
  await page.getByLabel(/^Username/).fill('admin');
  await page.getByLabel(/^Password/).fill('test');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  // First contact with the mock: the router's SSH key must be shown and trusted explicitly.
  const trust = page.getByRole('button', { name: 'Trust and connect' });
  const main = page.locator('main.xb-main');
  await Promise.race([trust.waitFor({ timeout: 15000 }), main.waitFor({ timeout: 15000 })]);
  if (await trust.isVisible()) {
    await page.getByText(/^SHA256:/).first().waitFor();
    await trust.click();
  }
  await main.waitFor({ timeout: 15000 });
}

async function walk(page, mobile, label) {
  const openMenu = async () => { if (mobile) { await page.getByLabel('Open menu').click(); await page.waitForTimeout(200); } };
  await openMenu();
  const count = await page.locator('aside nav [role="button"]').count();
  assert.ok(count > 5, `${label}: sidebar has ${count} items`);
  if (mobile) await page.keyboard.press('Escape');
  const visited = [];
  for (let i = 0; i < count; i++) {
    await openMenu();
    const item = page.locator('aside nav [role="button"]').nth(i);
    visited.push((await item.innerText()).split('\n')[0]);
    await item.click();
    await page.waitForTimeout(700);
  }
  return visited;
}

for (const [name, opts] of [['desktop', { viewport: { width: 1366, height: 860 } }], ['phone', { ...devices['iPhone 13'] }]]) {
  test(`every screen opens without errors (${name}, expert + simple)`, async () => {
    const { ctx, page, errors } = await newPage(opts);
    await uiLogin(page);
    const mobile = name === 'phone';
    // Expert mode
    await page.evaluate(() => localStorage.setItem('xplobox_mode', 'expert'));
    await page.reload({ waitUntil: 'networkidle' });
    const expert = await walk(page, mobile, 'expert');
    // Simple mode
    await page.evaluate(() => localStorage.setItem('xplobox_mode', 'simple'));
    await page.reload({ waitUntil: 'networkidle' });
    const simple = await walk(page, mobile, 'simple');
    assert.ok(expert.length > simple.length, 'simple mode shows fewer screens');
    if (mobile) {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `page scrolls sideways by ${overflow}px`);
    }
    await ctx.close();
    assert.deepEqual(errors, []);
  });
}

test('terminal: completion, help, paste confirmation, read-only mode, Stop', async () => {
  const { ctx, page, errors } = await newPage({ viewport: { width: 1366, height: 860 } });
  await uiLogin(page);
  await page.evaluate(() => localStorage.setItem('xplobox_mode', 'expert'));
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('aside nav [role="button"]', { hasText: 'Terminal' }).click();
  const box = page.getByLabel('RouterOS command'); const out = page.getByRole('log');
  const paste = (text) => box.evaluate((el, t) => { const d = new DataTransfer(); d.setData('text', t); el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); }, text);
  const ran = (c) => router.log.filter(x => x === c).length;
  await page.getByText(/^\[admin@.+\] >$/).waitFor(); // the prompt has the router's real name
  // completion fills the box and runs nothing
  await box.fill('/sys'); await box.press('Tab');
  await page.waitForFunction(() => document.querySelector('.xb-term-input input').value === '/system ');
  await box.pressSequentially('re'); await box.press('Tab');
  await page.getByRole('option', { name: /^reboot/ }).waitFor();
  await box.press('Escape');
  await box.fill('/ip dns '); await box.press('?');
  await out.getByText('What fits after /ip dns').waitFor();
  assert.equal(await box.inputValue(), '/ip dns ', '? is not typed');
  // read-only mode
  await box.fill('/ip dns set servers=4.4.4.4'); await box.press('Enter');
  await out.getByText(/Read-only mode is on/).waitFor();
  assert.equal(ran('/ip dns set servers=4.4.4.4'), 0);
  await page.getByRole('switch', { name: /Read-only mode/ }).click();
  await out.getByText(/Read-only mode is off/).waitFor();
  // several pasted lines: every line is listed, nothing runs before the click
  const lines = '/ip address print\n/ip dns set servers=5.5.5.5\n/user remove 7';
  await paste(lines);
  const dlg = page.getByRole('alertdialog');
  await dlg.waitFor();
  for (const l of lines.split('\n')) assert.ok(await dlg.getByText(l, { exact: true }).isVisible(), l);
  assert.equal(ran(lines), 0);
  await dlg.getByRole('button', { name: 'Cancel' }).click();
  await out.getByText('Cancelled. Nothing was sent.').waitFor();
  assert.equal(ran(lines), 0);
  await paste(lines);
  await dlg.getByRole('button', { name: 'Run 3 lines' }).click();
  await page.waitForTimeout(300);
  assert.equal(ran(lines), 1);
  // live output and Stop
  await box.fill('/ping 9.9.9.9'); await box.press('Enter');
  await out.getByText(/3 9\.9\.9\.9/).waitFor();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await out.getByText('Stopped.', { exact: true }).waitFor();
  // history: survives a reload, commands with secrets are not saved
  await box.fill('/ppp secret add name=q password=Hunter2'); await box.press('Enter');
  await page.waitForTimeout(300);
  assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('Hunter2'));
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('aside nav [role="button"]', { hasText: 'Terminal' }).click();
  await box.press('Control+r');
  await page.getByLabel('Search the command history').pressSequentially('9.9');
  await page.keyboard.press('Enter');
  assert.equal(await box.inputValue(), '/ping 9.9.9.9');
  // guide inserts, never runs
  await page.getByRole('button', { name: /Restart the router/ }).click();
  assert.equal(await box.inputValue(), '/system reboot');
  assert.equal(ran('/system reboot'), 0);
  if (process.env.SHOT_DIR) await page.screenshot({ path: process.env.SHOT_DIR + '/term-desktop.png' });
  await ctx.close();
  assert.deepEqual(errors, []);
});

test('terminal on a phone: the input stays on screen while suggestions are open', async () => {
  const { ctx, page, errors } = await newPage({ ...devices['iPhone 13'] });
  await uiLogin(page);
  await page.evaluate(() => localStorage.setItem('xplobox_mode', 'expert'));
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByLabel('Open menu').click();
  await page.locator('aside nav [role="button"]', { hasText: 'Terminal' }).click();
  const box = page.getByLabel('RouterOS command');
  await box.fill('/system resource print'); await box.press('Enter');
  await page.getByRole('log').getByText(/uptime/).waitFor();
  await box.fill('/ip firewall filter add '); await box.press('Tab');
  await page.getByRole('option').first().waitFor();
  const bottom = await box.evaluate(el => el.getBoundingClientRect().bottom - window.innerHeight);
  assert.ok(bottom <= 0, `input is ${bottom}px below the screen`);
  await ctx.close();
  assert.deepEqual(errors, []);
});

test('works with the CDN and font hosts blocked (all scripts are local)', async () => {
  const { ctx, page, errors } = await newPage({ viewport: { width: 1200, height: 800 } });
  const external = [];
  page.on('request', r => { if (!r.url().startsWith(base) && !r.url().startsWith('data:')) external.push(r.url()); });
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  assert.ok(await page.getByRole('button', { name: 'Connect', exact: true }).isVisible());
  assert.ok(external.every(u => /fonts\.(googleapis|gstatic)\.com/.test(u)), `unexpected external requests: ${external.join(', ')}`);
  await ctx.close();
  assert.deepEqual(errors, []);
});

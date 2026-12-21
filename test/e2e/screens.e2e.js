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

// Every screen: readable, nothing cut off, big enough to tap, everything has a name and works with the keyboard.
// What is measured: looks-probe.js.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { chromium, devices } = require('playwright');
const { startMockRouter, officeRouter } = require('../mock-router.js');
const probe = require('./looks-probe.js');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-e2e-looks-')); process.env.XPLOBOX_MONITOR_MS = '500'; process.env.XPLOBOX_API_RATE_LIMIT = '1000000';

const BUNDLED = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);
let home, office, srv, base, browser;
before(async () => {
  home = await startMockRouter({ port: 0 }); office = await startMockRouter({ port: 0 }); officeRouter(office.config);
  const app = require('../../server-enhanced.js'); app.setProgram({ expectWindow() {} }); // as XploBox.exe: the page can stop it
  srv = await app.start(0, '127.0.0.1', { quiet: true });
  base = `http://127.0.0.1:${srv.address().port}`; browser = await chromium.launch(executablePath ? { executablePath } : {});
});
after(async () => { await browser?.close(); srv?.closeAllConnections?.(); srv?.close(); home?.close(); office?.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

async function look({ router, view, theme, mode, lang = 'en' }) {
  const ctx = await browser.newContext({ ...view, defaultBrowserType: undefined }), found = []; await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  await ctx.addInitScript(([t, m, l]) => { localStorage.setItem('xplobox_theme', t); localStorage.setItem('xplobox_mode', m); localStorage.setItem('xplobox_pref_lang', JSON.stringify(l)); }, [theme, mode, lang]);
  const page = await ctx.newPage(), main = page.locator('main.xb-main'), small = view.viewport.width < 900; page.setDefaultTimeout(15000); page.on('pageerror', e => found.push(`error on the page: ${e.message}`));
  // Something that is still moving or loading looks wrong for a moment: only what stays counts.
  const see = async (screen) => { let r = await page.evaluate(probe); for (let i = 0; r.length && i < 3; i++) { await page.waitForTimeout(500); const again = await page.evaluate(probe); r = r.filter(x => again.includes(x)); } found.push(...r.map(x => `${screen}: ${x}`)); };
  await page.goto(base, { waitUntil: 'networkidle' }); await see('Login');
  const form = page.locator('.xb-login-form'), text = form.locator('input:not([type=checkbox]):not([type=number]):not([type=password])');
  await text.nth(0).fill('127.0.0.1'); await form.locator('input[type=number]').first().fill(String(router.port)); await text.nth(1).fill('admin'); await form.locator('input[type=password]').fill('test'); await form.locator('input[type=password]').press('Enter');
  const trust = form.getByRole('button', { name: /Trust and connect|بھروسہ کریں اور جڑیں/ });
  await Promise.race([trust.waitFor(), main.waitFor()]); if (await trust.isVisible()) { await see('Login, new router'); await trust.click(); } await main.waitFor();
  const menu = async () => { if (small) { await page.locator('button:has(path[d="M2 4h12M2 8h12M2 12h12"])').first().click(); await page.locator('aside nav').waitFor(); await page.waitForTimeout(250); } };
  await menu(); if (small) await see('Menu'); const ids = await page.locator('aside nav [data-page]').evaluateAll(l => l.map(e => e.dataset.page)); if (small) await page.keyboard.press('Escape');
  assert.ok(ids.length > (mode === 'expert' ? 30 : 12), `${ids.length} screens`);
  for (const id of ids) { await menu(); await page.locator(`aside nav [data-page="${id}"]`).click(); await page.waitForTimeout(300); await see(id);
    if (id === 'Settings') { // every part of it
      const parts = small ? main.getByRole('combobox', { name: /Part of the settings|سیٹنگز کا حصہ/ }) : main.locator('nav button'), n = small ? await parts.locator('option').count() : await parts.count(); assert.ok(n > 8, `${n} parts`);
      for (let i = 1; i < n; i++) { if (small) await parts.selectOption({ index: i }); else await parts.nth(i).click(); await page.waitForTimeout(250); await see(`Settings, part ${i + 1}`); }
    }
    const add = main.getByRole('button', { name: /^(\+ |Add (address|route|rule|VLAN)|New (script|backup)|New password)/ }), n = mode === 'expert' ? Math.min(await add.count(), 2) : 0; // the forms as well
    for (let i = 0; i < n; i++) if (await add.nth(i).isEnabled()) { await add.nth(i).click(); await page.waitForTimeout(150); await see(`${id}, form ${i + 1}`); if (await page.locator('form[role=dialog]').count()) await page.keyboard.press('Escape'); }
  }
  await ctx.close(); assert.deepEqual(found, []);
}

const desktop = { viewport: { width: 1366, height: 860 } }, tablet = { viewport: { width: 820, height: 1100 } }, phone = devices['iPhone 13'];
test('every screen is easy to read and to use', { concurrency: 3 }, async (t) => {
  await Promise.all([
    t.test('desktop, dark', () => look({ router: home, view: desktop, theme: 'dark', mode: 'expert' })),
    t.test('desktop, light, an office with two lines and a VPN', () => look({ router: office, view: desktop, theme: 'light', mode: 'expert' })),
    t.test('phone, light', () => look({ router: home, view: phone, theme: 'light', mode: 'expert' })),
    t.test('phone, dark, simple, an office', () => look({ router: office, view: phone, theme: 'dark', mode: 'simple' })),
    t.test('tablet, light, simple, Urdu', () => look({ router: home, view: tablet, theme: 'light', mode: 'simple', lang: 'ur' })),
  ]);
});

test('the page also appears when its text arrives slowly', async () => {
  const slow = require('http').createServer(async (req, res) => {
    const r = await fetch(base + req.url), body = Buffer.from(await r.arrayBuffer()); res.writeHead(r.status, { 'content-type': r.headers.get('content-type') });
    if (req.url !== '/') return res.end(body);
    const at = body.indexOf('</head>'); assert.ok(at > 0); res.write(body.subarray(0, at)); setTimeout(() => res.end(body.subarray(at)), 700); return undefined;
  });
  await new Promise(r => slow.listen(0, '127.0.0.1', r));
  const page = await browser.newPage(), wrong = []; page.on('pageerror', e => wrong.push(e.message));
  await page.goto(`http://127.0.0.1:${slow.address().port}/`); await page.locator('.xb-login-form').waitFor({ timeout: 8000 }).catch(() => {});
  assert.deepEqual(wrong, []); assert.ok(await page.locator('.xb-login-form').isVisible());
  await page.close(); slow.close(); slow.closeAllConnections();
});

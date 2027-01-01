// Browser test: log in through the real login page, then open every screen in Simple and
// Expert mode on a desktop and a phone. Fails on any page error or console error.
// External hosts (CDNs, fonts) are blocked to prove XploBox works offline.
//   npm run test:e2e        (needs: npx playwright install chromium)
const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const fs = require('fs');
const { chromium, devices } = require('playwright');
const { startMockRouter, officeRouter } = require('../mock-router.js');
const { startMockAi, block } = require('../mock-ai.js');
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
  const expected = (m) => /status of 428/.test(m.text()) || /status of 409/.test(m.text()) && /\/api\/login$/.test((m.location() || {}).url || '');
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

test('assistant: set up, ask, plan, edit, approve, undo, manual commands', async () => {
  const ai = await startMockAi();
  const { ctx, page, errors } = await newPage({ viewport: { width: 1366, height: 900 } });
  try {
    await uiLogin(page);
    const nav = (t) => page.locator('aside nav [role="button"]', { hasText: t }).click();
    const wrote = (re) => router.log.filter(c => re.test(c)).length;
    await nav('AI helper');
    await page.getByText('Everything else in XploBox works without it, also the built-in help.').waitFor();
    await page.getByRole('button', { name: 'Choose a service' }).click();
    await page.getByText(/improve its products/).waitFor();
    await page.getByRole('radio', { name: /OpenAI-compatible/ }).click();
    await page.getByLabel(/^Address/).fill(ai.url); await page.getByLabel(/^Model/).fill('mock-model'); await page.getByLabel(/^API key/).fill('mock-key-123456789');
    await page.getByRole('button', { name: 'Save and test' }).click();
    await page.getByText('Saved, and mock-model answered.').waitFor();
    assert.equal(await page.getByLabel(/^API key/).inputValue(), '');
    assert.ok(!(await page.content()).includes('mock-key-123456789'));
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/ai-settings.png`, fullPage: true });

    await nav('AI helper');
    const box = page.getByLabel('Message to the AI assistant');
    await page.getByRole('button', { name: 'Why is internet slow?' }).click();
    ai.queue.push('Your line is **up**. <img src=x onerror="window.pwned=1"> Try `ping`.');
    await box.press('Enter');
    await page.getByText('Your line is').waitFor();
    assert.equal(await page.evaluate(() => window.pwned), undefined);
    assert.equal(await page.locator('.xb-ai img').count(), 0);

    await page.getByRole('radio', { name: 'Make changes' }).click();
    const before = wrote(/dns static add/);
    ai.queue.push(block({ plan: { summary: 'Blocks TikTok for everyone.', operations: [{ op: 'block_service', args: { service: 'tiktok' } }, { op: 'port_forward', args: { external_port: 8080, ip: '192.168.88.20' } }] } }, 'This applies to the **whole** network.'));
    await box.fill('Block TikTok on office network'); await page.getByRole('button', { name: 'Send' }).click();
    const plan = page.getByRole('region', { name: 'Plan' });
    await plan.getByText('Nothing has been changed yet.').waitFor();
    assert.ok(!(await page.locator('.xb-ai').innerText()).includes('"operations"'));
    if (process.env.SHOT_DIR) {
      await page.screenshot({ path: `${process.env.SHOT_DIR}/ai-plan.png` });
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light')); await page.screenshot({ path: `${process.env.SHOT_DIR}/ai-plan-light.png` });
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    }
    await plan.getByRole('button', { name: 'Edit' }).click();
    await plan.getByLabel(/^external port/).fill('9443');
    await plan.getByRole('button', { name: 'Update plan' }).click();
    await plan.getByText(/Open TCP port 9443/).waitFor();
    assert.equal(wrote(/dns static add/), before, 'nothing written before Approve');
    await plan.getByRole('button', { name: 'Approve and apply' }).click();
    await plan.getByText('All 2 steps were applied and checked on the router.').waitFor();
    assert.ok(wrote(/dst-port=9443/) === 1 && wrote(/dst-port=8080/) === 0);
    if (process.env.SHOT_DIR) { await page.screenshot({ path: `${process.env.SHOT_DIR}/ai-done.png` }); }
    // one click takes the step back
    await plan.getByRole('button', { name: 'Undo', exact: true }).click();
    const undo = page.getByRole('region', { name: 'Plan' }).nth(1);
    await undo.getByText('Unblock tiktok').waitFor(); await undo.getByText('Applied', { exact: true }).first().waitFor();

    // a big plan: the risk is in the plan, and asked once, without typing anything
    ai.queue.push(block({ plan: { summary: 'Guest port.', operations: [{ op: 'guest_network_on', args: { port: 'ether8' } }] } }));
    await box.fill('Create guest Wi-Fi'); await box.press('Enter');
    const risky = page.getByRole('region', { name: 'Plan' }).nth(2); const go = risky.getByRole('button', { name: 'Approve and apply' });
    await go.waitFor(); await risky.getByText('This changes the network for everybody. Read the steps first.').waitFor(); await go.click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click(); await go.waitFor(); await risky.getByText('Not applied yet').waitFor();

    ai.queue.push(block({ manual: { commands: ['/ip route print'], why: 'To look at the routes.' } }));
    await box.fill('show routes'); await box.press('Enter');
    await page.getByText('NOT EXECUTED').waitFor();
    // a full service: clear message, the page keeps working
    ai.queue.push({ status: 429, body: {} });
    await box.fill('again'); await box.press('Enter');
    await page.getByText(/reached .* limit for now/).waitFor();
    await page.getByRole('button', { name: 'Open in Terminal' }).click();
    await page.waitForFunction(() => { const i = document.querySelector('.xb-term-input input'); return i && i.value === '/ip route print'; });
    assert.equal(wrote(/^\/ip route print$/), 0, 'only put in the box, not run');

    await nav('AI helper');
    await page.reload({ waitUntil: 'networkidle' }); await nav('AI helper');
    await page.getByText('Block TikTok on office network').waitFor(); // kept in this browser
    await page.getByRole('button', { name: 'Clear history' }).click(); await page.getByRole('button', { name: 'Undo', exact: true }).click(); await page.getByText('Block TikTok on office network').waitFor();
    await page.getByRole('button', { name: 'Clear history' }).click();
    await page.getByText('Try one of these').waitFor();
    assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(k => k.includes('ai_chat')).length), 0);
    assert.deepEqual(errors.filter(e => !/status of 429/.test(e)), []);

    // phone: the message box stays on screen under a long plan
    const ph = await newPage({ ...devices['iPhone 13'] });
    await uiLogin(ph.page);
    await ph.page.getByLabel('Open menu').click(); await ph.page.waitForTimeout(200); await ph.page.locator('aside nav [role="button"]', { hasText: 'AI helper' }).click();
    await ph.page.getByRole('radio', { name: 'Make changes' }).click();
    ai.queue.push(block({ plan: { summary: 'Blocks YouTube.', operations: [{ op: 'block_service', args: { service: 'youtube' } }] } }));
    await ph.page.getByLabel('Message to the AI assistant').fill('Block youtube'); await ph.page.getByRole('button', { name: 'Send' }).click();
    await ph.page.getByRole('button', { name: 'Approve and apply' }).waitFor();
    if (process.env.SHOT_DIR) await ph.page.screenshot({ path: `${process.env.SHOT_DIR}/ai-phone.png` });
    const b = await ph.page.getByLabel('Message to the AI assistant').boundingBox(), vh = ph.page.viewportSize();
    assert.ok(b.y >= 0 && b.y + b.height <= vh.height && b.x >= 0 && b.x + b.width <= vh.width, JSON.stringify(b));
    assert.ok(await ph.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling');
    assert.deepEqual(ph.errors, []);
    await ph.ctx.close();
  } finally { ai.close(); await ctx.close(); }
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

for (const [label, viewport] of [['desktop', { viewport: { width: 1366, height: 900 } }], ['phone', { ...devices['Pixel 7'] }]]) {
  test(`internet per PC (${label}): one click picks a line, a second click swaps with the backup`, async () => {
    const before = structuredClone(router.config);
    officeRouter(router.config);
    const { ctx, page, errors } = await newPage(viewport);
    const shot = async (name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/lines-${label}-${name}.png` }); };
    try {
      await uiLogin(page);
      if (label === 'phone') await page.getByLabel('Open menu').click();
      await page.locator('aside nav [role="button"]').filter({ hasText: 'Internet per PC' }).click();
      const row = page.locator('[data-line-row="AA:BB:CC:00:00:01"]');
      const entry = () => router.config['/ip firewall address-list'].filter(e => e.comment === 'xplobox-line:dev:AA:BB:CC:00:00:01').map(e => e.list);
      await row.getByRole('button', { name: 'Fiber' }).click();
      await row.getByText('On Fiber').waitFor();
      await row.getByRole('combobox').selectOption('ether8');
      await row.getByText('On Fiber').waitFor(); await page.waitForFunction(() => !document.querySelector('[data-line-row="AA:BB:CC:00:00:01"] select').disabled);
      assert.deepEqual(entry(), ['xplobox-via-pppoe-out1_to_ether8']);
      await shot('chosen');
      await row.getByRole('button', { name: 'ether8' }).click();
      await row.getByText('On ether8').waitFor();
      assert.deepEqual(entry(), ['xplobox-via-ether8_to_pppoe-out1'], 'main and backup swapped');
      // the line's internet dies: the screen says so
      router.config._dead = [router.config['/ip route'].find(r => r.comment === 'xplobox-line:probe:ether8')['dst-address'].replace('/32', '')];
      await row.getByText('On backup: Fiber').waitFor({ timeout: 15000 });
      await page.getByText('No internet', { exact: true }).waitFor();
      await shot('backup');
      router.config._dead = [];
      if (label === 'desktop') {
        await page.getByRole('button', { name: 'Name line ether8' }).click();
        await page.getByRole('alertdialog').getByRole('textbox').fill('Office 4G'); await page.keyboard.press('Enter');
        await row.getByRole('button', { name: 'Office 4G' }).waitFor();
        await page.locator('[data-line-row="ipsec:branch"]').scrollIntoViewIfNeeded(); await shot('vpn');
        await page.evaluate(() => { document.documentElement.setAttribute('data-theme', 'light'); document.querySelector('[data-line-row]').scrollIntoView({ block: 'center' }); }); await shot('light');
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'nothing sticks out sideways');
      await row.getByRole('button', { name: 'Automatic' }).click();
      await page.waitForFunction(() => document.querySelector('[data-line-row="AA:BB:CC:00:00:01"] button').getAttribute('aria-pressed') === 'true');
      assert.deepEqual(entry(), []);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); for (const k of Object.keys(router.config)) delete router.config[k]; Object.assign(router.config, before); }
  });
}

test('port forward: a UDP preset opens a UDP port, and one click removes it', async () => {
  const { ctx, page, errors } = await newPage({ viewport: { width: 1366, height: 900 } });
  const nat = () => router.config['/ip firewall nat'], before = [...nat()];
  let popups = 0; page.on('dialog', d => { popups++; d.accept(); });
  try {
    await uiLogin(page);
    await page.locator('aside nav [role="button"]').filter({ hasText: /Open a port|Port Forwards/ }).click();
    await page.getByRole('button', { name: 'Game Server' }).click();
    await page.getByLabel('Device', { exact: true }).selectOption('?'); await page.getByLabel(/^Device/).fill('192.168.88.20'); // not in the list: typed
    await page.getByRole('button', { name: 'Open the port' }).click();
    await page.getByText(/✓ Port forward 27015/).waitFor();
    const rule = nat().at(-1);
    assert.deepEqual([rule.protocol, rule['dst-port'], rule['to-addresses'], rule['in-interface-list']], ['udp', '27015', '192.168.88.20', 'WAN']);
    await page.getByText('27015 → 192.168.88.20:27015').locator('xpath=../..').getByRole('button').click();
    await page.getByText('27015 → 192.168.88.20:27015').waitFor({ state: 'detached' });
    assert.equal(nat().length, before.length); assert.equal(popups, 0); assert.deepEqual(errors, []);
  } finally { await ctx.close(); router.config['/ip firewall nat'] = before; }
});

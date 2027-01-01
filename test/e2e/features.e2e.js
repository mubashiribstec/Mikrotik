// Browser test: safe undo, bedtime, internet quality, data use, several routers, Urdu.
/* global API */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { chromium, devices } = require('playwright');
const { startMockRouter, wifiRouter } = require('../mock-router.js');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-e2e-feat-')); process.env.XPLOBOX_MONITOR_MS = '300'; process.env.XPLOBOX_UNDO_TEST_S = '4';

const BUNDLED = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);
let one, two, srv, base, browser;
before(async () => {
  one = await startMockRouter({ port: 0 }); two = await startMockRouter({ port: 0 });
  two.config._answers = { '/system identity print': '  name: Branch office\n', '/system routerboard print': '  routerboard: yes\n  model: hAP\n  serial-number: SECOND\n' };
  const app = require('../../server-enhanced.js'); app.setProgram({ expectWindow() {} }); // as XploBox.exe: the page can stop it
  srv = await app.start(0, '127.0.0.1', { quiet: true });
  base = `http://127.0.0.1:${srv.address().port}`; browser = await chromium.launch(executablePath ? { executablePath } : {});
});
after(async () => { await browser?.close(); srv?.closeAllConnections?.(); srv?.close(); one?.close(); two?.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

async function open(options, lang) {
  const ctx = await browser.newContext({ ...options, defaultBrowserType: undefined }); await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
  if (lang) await ctx.addInitScript(l => localStorage.setItem('xplobox_pref_lang', JSON.stringify(l)), lang);
  const page = await ctx.newPage(), errors = []; page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED|net::|status of (409|428)/.test(m.text())) errors.push(`${m.text().slice(0, 200)} ${m.location().url}`); });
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

    // A route added by mistake: no question, no bar, and one click on "Undo" takes it away again.
    await expert(true); await go('Routes');
    const before = c['/ip route'].length;
    const add = async (dst) => { await page.evaluate(async ([d]) => { await API.call(JSON.parse(localStorage.getItem('xplobox_session')).sessionId, '/api/routes/add', { method: 'POST', body: JSON.stringify({ destination: d, gateway: '192.168.88.9' }) }); }, [dst]); };
    const undo = page.getByRole('status').getByRole('button', { name: 'Undo', exact: true });
    await add('10.99.0.0/24'); await undo.waitFor(); assert.equal(sched().length, 1); assert.equal(await main.getByRole('button', { name: 'Keep the change' }).count(), 0);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/undo-${label}.png` });
    await undo.click(); await page.getByText('Undone. The old setting is back.').waitFor(); assert.equal(c['/ip route'].length, before); assert.equal(sched().length, 0);
    // It breaks the internet: the bar says so. When it works again, the change stays by itself.
    await add('10.98.0.0/24'); c._dead = ['1.1.1.1', '8.8.8.8']; await main.getByText('The internet stopped working after this change.').waitFor(); await noSideways(page);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/broke-${label}.png` });
    await main.getByRole('button', { name: 'Undo now' }).click(); await page.getByText('The old settings are back').first().waitFor(); c._dead = []; assert.equal(c['/ip route'].length, before);
    await add('10.98.0.0/24'); while (sched().length) await page.waitForTimeout(100); assert.equal(c['/ip route'].length, before + 1); c['/ip route'].pop();
    // Something risky: one question in plain words, nothing sent before the answer.
    await go('Interfaces'); const ask = page.getByRole('alertdialog', { name: 'This can cause a problem' }), off = () => /X/.test(c['/interface'][0]._flags || '');
    const cut = () => page.evaluate(() => API.call(JSON.parse(localStorage.getItem('xplobox_session')).sessionId, '/api/interfaces/toggle', { method: 'POST', body: JSON.stringify({ name: 'ether1', disable: true }) }).then(() => 'done', e => e.message));
    let answer = cut(); await ask.getByText('The internet stops for everybody.').waitFor(); await noSideways(page); if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/risk-${label}.png` });
    await ask.getByRole('button', { name: 'Cancel' }).click(); assert.equal(await answer, 'Cancelled'); assert.equal(off(), false);
    answer = cut(); await ask.getByRole('button', { name: 'Do it anyway' }).click(); assert.equal(await answer, 'done'); assert.equal(off(), true);
    await go('Changes'); await main.getByText('You can still undo').waitFor(); const back = page.getByRole('status').getByText('Undone. The old setting is back.'); await back.waitFor({ state: 'detached' }); await main.getByRole('button', { name: 'Undo', exact: true }).first().click(); await back.waitFor(); assert.equal(off(), false);

    // Safe undo off: no timer, no banner.
    await go('Settings'); const sw = main.getByRole('switch', { name: 'Take changes back that break something' }); await sw.click(); assert.equal(await sw.getAttribute('aria-checked'), 'false');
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
    await main.getByRole('button', { name: 'Test speed' }).first().click(); await page.getByText(/: [\d.]+ Mbps$/).waitFor();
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
      await main.getByRole('button', { name: 'Stop counting' }).click(); await main.getByRole('button', { name: 'Start counting' }).waitFor();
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
  await add(); assert.deepEqual(added(), [0, 1]);
  await main.getByRole('button', { name: 'Open', exact: true }).click(); await page.locator('aside').getByText('Branch office').waitFor({ state: 'detached' });
  await add(); assert.deepEqual(added(), [1, 1]);
  await page.reload(); await main.waitFor(); await go('Routers'); assert.equal(await main.locator('[data-router]').count(), 2);
  // Logging out of one leaves the other open.
  await main.getByRole('button', { name: 'Log out' }).nth(1).click(); await main.locator('[data-router]').nth(1).waitFor({ state: 'detached' });
  // A change is waiting. It did no harm, so logging out keeps it; no question.
  const waiting = () => one.config['/system scheduler'].filter(r => r.name === 'xplobox-undo').length; await add(); assert.equal(waiting(), 1);
  await page.getByTitle('Log out').click(); await page.locator('.xb-login-form').waitFor(); assert.equal(await page.getByText('Go back to').count(), 0);
  while (waiting()) await page.waitForTimeout(100); assert.equal(added()[0], 2);
  assert.deepEqual(errors, []); await ctx.close();
});

// Forms start with values of their own. Whoever only fills in what is empty must get a result, not a refusal.
test('every form does its job with the values it starts with', async () => {
  const { ctx, page, errors, main, go, login } = await open({ viewport: { width: 1366, height: 900 } }); await login(two); const c = two.config;
  await page.locator('aside').getByText('Expert', { exact: true }).click();
  const last = (menu) => (c[menu] || []).at(-1) || {}, gets = async (menu, want) => { const end = Date.now() + 5000; for (;;) { const r = last(menu); if (Object.entries(want).every(([k, v]) => String(r[k]) === v)) return; assert.ok(Date.now() < end, `${menu}: ${JSON.stringify(r)} instead of ${JSON.stringify(want)}. The page says: ${(await main.innerText()).slice(0, 1500)}`); await page.waitForTimeout(50); } };
  const button = (name) => main.getByRole('button', { name, exact: true }), keep = async () => { for (const b of await page.getByRole('button', { name: 'Dismiss' }).all()) await b.click({ timeout: 300 }).catch(() => {}); }; // the messages

  await go('IP Addresses'); await button('Add address').click(); await main.getByLabel('Address', { exact: true }).fill('192.168.50.1/24'); await main.getByLabel('Port or interface').selectOption('ether3'); await button('Add').click(); await page.getByRole('alertdialog', { name: 'Good to know first' }).getByRole('button', { name: 'Do it anyway' }).click(); await gets('/ip address', { address: '192.168.50.1/24', interface: 'ether3' }); await keep();
  await main.getByText('192.168.50.1/24', { exact: true }).waitFor(); assert.equal(await main.getByLabel('Port or interface').count(), 0, 'the form closes');
  await go('Routes'); await button('Add route').click(); await main.getByLabel('Network').fill('192.168.77.0/24'); await main.getByLabel(/^Gateway/).fill('192.168.88.2'); await button('Add').click(); await gets('/ip route', { 'dst-address': '192.168.77.0/24', gateway: '192.168.88.2', distance: '1' }); await keep();
  await go('NAT'); await button('Add rule').click(); await button('Add').click(); await page.getByText('Give a port.').waitFor();
  await main.getByLabel('Port', { exact: true }).fill('8080'); await main.getByLabel('Address of the device').fill('192.168.88.10'); await button('Add').click(); await gets('/ip firewall nat', { chain: 'dstnat', action: 'dst-nat', protocol: 'tcp', 'dst-port': '8080', 'to-addresses': '192.168.88.10' }); await keep(); await main.getByText('tcp 8080 goes to 192.168.88.10').waitFor();
  await button('Add rule').click(); await main.getByLabel('What should it do?').selectOption('masquerade'); await main.getByLabel('Internet port').selectOption('ether1'); await button('Add').click(); await gets('/ip firewall nat', { chain: 'srcnat', action: 'masquerade', 'out-interface': 'ether1' }); await keep();
  await go('VLANs'); await button('Add VLAN').click(); await main.getByLabel('On port or bridge').selectOption('ether3'); await button('Add').click(); await gets('/interface vlan', { name: 'vlan10', 'vlan-id': '10' }); await keep();
  await go('Bandwidth'); await button('New queue').click(); const limit = page.getByRole('dialog'); await limit.getByLabel(/^Target/).fill('192.168.88.21'); await limit.getByLabel(/^Name/).fill('TV'); await limit.getByRole('button', { name: 'Add queue' }).click(); await gets('/queue simple', { name: 'TV' }); await keep();
  await go('DNS'); await button('+ Add entry').click(); await main.getByPlaceholder(/hostname or domain/).fill('ads.example.com'); await button('Add').first().click(); await gets('/ip dns static', { name: 'ads.example.com' }); await keep();
  await go('NetworkHealth'); await main.getByRole('button', { name: /^Netwatch/ }).click(); await main.getByPlaceholder(/Host to monitor/).fill('192.0.2.1'); await button('Add monitor').click(); await gets('/tool netwatch', { host: '192.0.2.1' }); await keep();
  await go('Automation'); await button('Custom task').click(); await main.getByLabel(/^Task name/).fill('night'); await main.getByLabel('RouterOS script').fill('/log info night'); await main.getByLabel(/^Interval/).fill('often'); await button('Create task').click(); await main.getByText(/✗/).waitFor(); assert.equal(c['/system script'].length, 0, 'nothing is left behind');
  await main.getByLabel(/^Interval/).fill('1h'); await button('Create task').click(); await gets('/system scheduler', { name: 'night' }); await keep();
  await go('PortForward'); await main.getByLabel(/^External port/).fill('8443'); await main.getByLabel(/^Internal IP/).fill('192.168.88.10'); await button('Create port forward').click(); await gets('/ip firewall nat', { 'dst-port': '8443', 'to-addresses': '192.168.88.10' }); await keep();
  await go('VPN'); await button('Create WG interface').click(); await main.getByLabel(/^Interface name/).fill('wgtest'); await button('Create').first().click(); await gets('/interface wireguard', { name: 'wgtest', 'listen-port': '51820' }); await keep();
  await button('New peer').click(); await main.getByLabel(/^Peer name/).fill('Phone of Ali'); await main.getByLabel(/^Tunnel address/).waitFor(); await button('Create').last().click(); await main.getByLabel(/^Router's public address/).fill('vpn.example.com'); await keep();
  await button('Show QR code').click(); const qr = page.getByRole('img', { name: 'QR code' }); await qr.waitFor(); assert.match(await qr.getAttribute('src'), /^data:image/); await page.keyboard.press('Escape');
  // The phone never connected, and the screen says so. Later it is lost: switched off, on again, then removed.
  const peer = c['/interface wireguard peers'].find(p => p.comment === 'Phone of Ali'); await main.getByText('Not connected', { exact: true }).waitFor();
  const seen = async (ago, text) => { peer['last-handshake'] = ago; await go('Users'); await go('VPN'); await main.getByText(text, { exact: true }).waitFor(); }; await seen('1m2s', 'Connected'); await seen('5m', 'Not connected');
  await button('Switch off').click(); await main.getByText('Switched off', { exact: true }).waitFor(); assert.match(peer._flags || '', /X/); await button('Switch on').click(); await main.getByText('Not connected', { exact: true }).waitFor();
  await button('Remove').last().click(); await main.getByText('No WireGuard peers configured').waitFor(); assert.ok(!c['/interface wireguard peers'].includes(peer)); await keep();
  await go('Hotspot'); await button('New user').click(); const visitor = page.getByRole('dialog'); await visitor.getByLabel('Username').fill('guest1'); await visitor.getByRole('button', { name: 'Auto' }).click(); await visitor.getByRole('button', { name: 'Create' }).click(); await gets('/ip hotspot user', { name: 'guest1' }); await keep();

  await go('Clients'); const rename = page.getByRole('dialog', { name: 'Rename device' }); await button('Rename').first().click(); await rename.waitFor(); await page.keyboard.press('Escape'); await rename.waitFor({ state: 'detached' });
  await button('Rename').first().click(); await rename.getByLabel('Name', { exact: true }).fill("Sara's laptop"); await rename.getByRole('button', { name: 'Save' }).click(); await main.getByText("Sara's laptop").first().waitFor(); await keep();

  // Users: add one, then give the own account a new password without losing the connection.
  await go('Users'); await button('+ Add login').click(); const box = page.getByRole('dialog'); await box.getByLabel('Name', { exact: true }).fill('ali'); await box.getByLabel(/^Password/).fill('Str0ng-pass-1'); await box.getByRole('button', { name: 'Add login' }).click(); await gets('/user', { name: 'ali', group: 'read' }); await keep();
  await main.getByText('You', { exact: true }).waitFor(); await main.getByRole('button', { name: 'New password' }).first().click(); await box.getByLabel('New password', { exact: true }).fill('Str0ng-pass-2'); await box.getByText('The two passwords differ.').waitFor(); assert.ok(await box.getByRole('button', { name: 'Change password' }).isDisabled());
  await box.getByLabel('New password again').fill('Str0ng-pass-2'); await box.getByText(/You use this account now/).waitFor(); await box.getByRole('button', { name: 'Change password' }).click(); await page.getByText('The password of admin is changed.').waitFor(); assert.equal(c['/user'].find(u => u.name === 'admin').password, 'Str0ng-pass-2');
  assert.deepEqual(errors.filter(e => !/status of 400 .*scheduler\/add/.test(e)), []); // refused on purpose, above
  await ctx.close();
});

// The two things a family asks for most, in Simple mode on a phone: another Wi-Fi password, and the way home from outside.
test('the Wi-Fi gets a new password, and a phone gets remote access, with one button each', async () => {
  const kept = structuredClone(two.config); wifiRouter(two.config); const c = two.config; c['/interface wireguard'] = []; c['/interface wireguard peers'] = [];
  const { ctx, page, errors, main, go, login } = await open(devices['iPhone 13']); await login(two);
  try {
    await go('Wireless'); const save = main.getByRole('button', { name: 'Save', exact: true }).first(), pass = main.getByLabel('New password').first(); await pass.waitFor(); assert.equal(await save.isDisabled(), true);
    await main.getByRole('button', { name: 'Show password and QR code' }).first().click(); await main.getByText('old house 12').waitFor(); await main.getByRole('img', { name: 'QR code' }).waitFor(); await noSideways(page);
    await pass.fill('short'); assert.equal(await save.isDisabled(), true); await pass.fill('new house 34'); await save.click(); await page.getByText('The Wi-Fi has a new password').waitFor();
    assert.equal(c['/interface wifi'][0]['security.passphrase'], 'new house 34'); assert.equal(await main.getByText('old house 12').count(), 0, 'the old password is gone from the page');
    await main.getByRole('button', { name: 'Devices and signal' }).first().click(); await main.getByText(/signal$/).first().waitFor(); await noSideways(page);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/wifi.png`, fullPage: true });
    await go('VPN'); await main.getByRole('button', { name: 'Add a device' }).click(); await main.getByLabel(/^Name/).fill('Phone of Sara'); await noSideways(page); if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/vpn-add.png` }); await main.getByRole('button', { name: 'Add', exact: true }).click();
    const qr = page.getByRole('img', { name: 'QR code' }); await main.getByText('Ready. Now connect the device:').waitFor(); await noSideways(page);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/vpn.png`, fullPage: true });
    const peer = c['/interface wireguard peers'][0]; assert.equal(peer.comment, 'Phone of Sara'); const at = peer['allowed-address']; assert.match(at, /^10\.\d+\.0\.2\/32$/); assert.equal(c['/interface wireguard'].length, 1); assert.ok(c['/ip address'].some(a => a.interface === c['/interface wireguard'][0].name && a.address === at.replace('.2/32', '.1/24')));
    await qr.waitFor(); await main.getByText('Phone of Sara', { exact: true }).first().waitFor(); 
    const [file] = await Promise.all([page.waitForEvent('download'), main.getByRole('button', { name: 'Save as a file' }).click()]); assert.equal(file.suggestedFilename(), 'Phone-of-Sara.conf'); // at most 15 signs, or WireGuard for Windows refuses it
    assert.match(fs.readFileSync(await file.path(), 'utf8'), /^\[Interface\]\nPrivateKey = \S{44}\nAddress = 10\.\d+\.0\.2\/32/); assert.deepEqual(errors, []);
  } finally { await ctx.close(); for (const k of Object.keys(c)) delete c[k]; Object.assign(c, kept); }
});

test('scripts, settings history and the problem report', async () => {
  const { ctx, page, errors, main, go, login } = await open({ viewport: { width: 1280, height: 860 } }); await login(one); const c = one.config;
  await page.locator('aside').getByText('Expert', { exact: true }).click();
  // An example goes to the router, runs, and gets a time.
  await go('Scripts'); await main.getByRole('button', { name: /Count the devices/ }).click(); await main.getByRole('button', { name: 'Save on the router' }).click(); await main.getByRole('button', { name: 'Run now' }).click(); await main.getByText('Finished').waitFor();
  const own = c['/system script'].find(x => x.name === 'dhcp_status'); assert.match(own.source, /Devices with an address/);
  await main.getByLabel('When it runs by itself').selectOption('1d'); await main.getByLabel('Time').fill('04:15'); await main.getByRole('button', { name: 'Save', exact: true }).click(); await main.getByText(/^Now: every .* at 04:15/).waitFor();
  const task = () => c['/system scheduler'].find(x => x.name === 'sched-dhcp_status'); assert.equal(task()['start-time'], '04:15:00');
  await main.getByRole('button', { name: 'Edit' }).click(); await main.getByLabel('RouterOS commands').fill('/log info "changed"'); await main.getByRole('button', { name: 'Save on the router' }).click(); await main.getByText('/log info "changed"').waitFor();
  await main.getByRole('button', { name: 'Delete' }).click(); await main.getByRole('button', { name: /Count the devices/ }).waitFor(); assert.equal(task(), undefined, 'its time is gone too');

  // Two copies of the settings, and what is different.
  c._answers = { '/export': '/ip dns\nset servers=8.8.8.8\n' };
  await go('Backup'); await main.getByRole('button', { name: 'Settings history' }).click(); await main.getByLabel('Note (optional)').fill('before the change'); await main.getByRole('button', { name: 'Save a copy now' }).click(); await main.getByText('before the change').waitFor();
  c._answers['/export'] = '/ip dns\nset servers=9.9.9.9\n'; await main.getByRole('button', { name: 'Changed since then' }).first().click(); await main.getByText('set servers=9.9.9.9').waitFor(); await main.getByText('set servers=8.8.8.8').waitFor(); delete c._answers;

  await go('Settings'); await main.getByRole('button', { name: 'About and help' }).click(); await main.getByRole('button', { name: 'Make a report' }).click(); const report = main.getByLabel('Problem report'); await report.waitFor();
  assert.match(await report.innerText(), /XploBox problem report[\s\S]*RouterOS 7/); assert.doesNotMatch(await report.innerText(), /127\.0\.0\.1/);
  const [file] = await Promise.all([page.waitForEvent('download'), main.getByRole('button', { name: 'Download' }).click()]); assert.equal(file.suggestedFilename(), 'xplobox-problem.txt');

  // Stop XploBox: asks first, then says how to go on. (The answer is made up here: the real one would end this test.)
  await page.route('**/api/app/stop', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"stopping":true}' }));
  await main.getByRole('button', { name: 'Stop XploBox' }).click(); const ask = page.getByRole('alertdialog'); await ask.getByRole('button', { name: 'Cancel' }).click();
  await main.getByRole('button', { name: 'Stop XploBox' }).click(); await ask.getByRole('button', { name: 'Stop XploBox' }).click();
  await page.getByRole('heading', { name: 'XploBox was stopped' }).waitFor(); await page.getByRole('button', { name: 'Open XploBox' }).click(); await page.getByRole('heading', { name: 'XploBox was stopped' }).waitFor({ state: 'detached' });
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

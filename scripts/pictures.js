#!/usr/bin/env node
// Makes the pictures of the README from the pretend routers of the tests: npm run pictures
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.join(__dirname, '..'), OUT = process.argv[2] || path.join(ROOT, 'screenshots');
const { chromium } = require('playwright');
const { startMockRouter, officeRouter, vpnRouter, wifiRouter } = require('../test/mock-router.js');
Object.assign(process.env, { XPLOBOX_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-pictures-')), XPLOBOX_MONITOR_MS: '500', XPLOBOX_API_RATE_LIMIT: '1000000', XPLOBOX_VPN_TEST_S: '0.6' });

const BUNDLED = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);

(async () => {
  const srv = await require('../server-enhanced.js').start(0, '127.0.0.1', { quiet: true }), base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});

  async function visit(prepare, theme, mode, steps) {
    const router = await startMockRouter({ port: 0 }); prepare(router.config);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    await ctx.addInitScript(([t, m]) => { localStorage.setItem('xplobox_theme', t); localStorage.setItem('xplobox_mode', m); }, [theme, mode]);
    const page = await ctx.newPage(), main = page.locator('main.xb-main'); page.setDefaultTimeout(15000);
    const save = async (name) => { await page.mouse.move(700, 790); await page.waitForTimeout(900); while (await page.getByLabel('Dismiss').count()) await page.getByLabel('Dismiss').first().click(); await page.waitForTimeout(300); await page.screenshot({ path: path.join(OUT, `${name}.jpg`), type: 'jpeg', quality: 88 }); console.log(name); };
    const go = async (id) => { await page.locator(`aside nav [data-page="${id}"]`).click(); await page.waitForTimeout(400); };
    await page.goto(base, { waitUntil: 'networkidle' }); if (steps.login) await save(steps.login);
    await page.getByLabel(/^Host/).fill('127.0.0.1'); await page.getByLabel(/^SSH Port/).fill(String(router.port)); await page.getByLabel(/^Password/).fill('test');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    const trust = page.getByRole('button', { name: 'Trust and connect' });
    await Promise.race([trust.waitFor(), main.waitFor()]); if (await trust.isVisible()) await trust.click(); await main.waitFor();
    await steps.run({ page, main, save, go }); await ctx.close(); router.close();
  }

  const home = () => {};
  const office = (c) => { officeRouter(c); for (const [port, name] of [['ether1', 'Home DSL'], ['sfp-sfpplus1', 'Cable'], ['ether8', '4G']]) c['/interface'].find(i => i.name === port).comment = name; };
  await Promise.all([
    visit(home, 'dark', 'simple', { login: '01-login', run: async ({ save, go }) => { await go('Dashboard'); await save('02-dashboard'); await go('Clients'); await save('05-dhcp'); await go('Guest'); await save('25-guest-network'); } }),
    visit(home, 'dark', 'expert', { run: async ({ page, save, go }) => {
      await go('Firewall'); await save('03-firewall'); await go('Settings'); await save('24-settings');
      await go('Terminal'); await page.keyboard.type('/ip address print'); await page.keyboard.press('Enter'); await save('16-terminal');
    } }),
    visit(office, 'dark', 'expert', { run: async ({ save, go }) => { await go('VPN'); await save('04-vpn'); await go('WAN'); await save('06-wan'); } }),
    visit(office, 'light', 'simple', { run: async ({ main, save, go }) => {
      await go('Lines');
      for (const [mac, line, backup] of [['01', 'Fiber', 'ether8'], ['02', 'Cable', 'pppoe-out1']]) {
        const row = main.locator(`[data-line-row="AA:BB:CC:00:00:${mac}"]`);
        await row.getByRole('button', { name: line }).click(); await row.getByText(`On ${line}`).waitFor(); await row.getByRole('combobox').selectOption(backup); await row.locator('select:not([disabled])').waitFor();
      }
      await save('26-internet-per-pc');
    } }),
    visit(wifiRouter, 'light', 'simple', { run: async ({ main, save, go }) => {
      await go('Wireless'); await main.getByRole('button', { name: 'Show password and QR code' }).first().click(); await main.getByRole('img', { name: 'QR code' }).waitFor(); await save('28-wifi');
    } }),
    visit(vpnRouter, 'dark', 'simple', { run: async ({ page, main, save, go }) => {
      await go('OfficeVpn'); await main.getByRole('button', { name: 'Set up the backup' }).click();
      await main.getByLabel('IP addresses in the other office').fill('192.168.77.1'); await main.getByLabel('Name of the other office').fill('Head office');
      await main.getByRole('button', { name: 'Show what will change' }).click(); await page.getByRole('dialog').getByRole('button', { name: 'Set it up' }).click();
      const box = main.locator('[data-office-vpn="1"]'), yes = (name) => page.getByRole('alertdialog').getByRole('button', { name, exact: true }).click();
      await box.getByRole('button', { name: 'Test all tunnels' }).click(); await yes('Start the test'); await box.getByText('Now switch automatic on.', { exact: false }).waitFor({ timeout: 25000 });
      await box.getByRole('switch', { name: 'Switch automatically' }).click(); await main.locator('[role=switch][aria-checked=true][aria-label="Switch automatically"]').waitFor(); await save('27-office-vpn');
    } }),
  ]);
  await browser.close(); srv.closeAllConnections(); srv.close(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

// Browser test: built-in help, one search box, "Internet not working?", Fix all, the AI on one's own computer, "Explain with AI".
/* global API, UI */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { chromium, devices } = require('playwright');
const { startMockRouter } = require('../mock-router.js'), { startMockOllama } = require('../mock-ollama.js'), { startMockAi } = require('../mock-ai.js');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-e2e-help-')); process.env.XPLOBOX_MONITOR_MS = '300'; process.env.XPLOBOX_TEST_MEMORY_GB = '8';

const BUNDLED = '/opt/pw-browsers/chromium';
const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync(BUNDLED) && fs.statSync(BUNDLED).isFile() ? BUNDLED : undefined);
let router, own, ai, srv, base, browser;
before(async () => {
  own = await startMockOllama(); process.env.XPLOBOX_OLLAMA_URL = own.url; ai = await startMockAi(); router = await startMockRouter({ port: 0 });
  srv = await require('../../server-enhanced.js').start(0, '127.0.0.1', { quiet: true });
  base = `http://127.0.0.1:${srv.address().port}`; browser = await chromium.launch(executablePath ? { executablePath } : {});
});
after(async () => { await browser?.close(); srv?.closeAllConnections?.(); srv?.close(); router?.close(); own?.close(); ai?.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

for (const [label, options] of [['desktop', { viewport: { width: 1280, height: 860 } }], ['phone', devices['iPhone 13']]]) {
  test(`help, search, internet check, Fix all, AI (${label})`, async () => {
    const ctx = await browser.newContext({ ...options, defaultBrowserType: undefined }); await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, r => r.abort());
    const page = await ctx.newPage(), errors = []; page.setDefaultTimeout(15000);
    page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED|net::|status of (409|428)/.test(m.text())) errors.push(`${m.text().slice(0, 200)} ${m.location().url}`); });
    const main = page.locator('main.xb-main'), help = page.getByRole('dialog', { name: 'Help' }), found = page.getByRole('dialog', { name: 'Search' }), box = found.getByRole('combobox');
    const shot = async (name) => { if (process.env.SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: `${process.env.SHOTS}/help-${name}-${label}.png` }); } };
    // Nothing may be wider than the screen, also inside a card or a window with its own scrolling.
    const fits = async (what) => assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('main.xb-main *, [role=dialog] *')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > window.innerWidth + 1 && !e.closest('[role=tablist], table, pre'); }).slice(0, 3).map(e => `${e.tagName} ${e.textContent.slice(0, 40)}`)), [], what);
    const search = async (q) => { if (options.isMobile) await page.getByRole('button', { name: 'Search' }).first().click(); else await page.keyboard.press('Control+k'); await box.fill(q); };

    // Before the login: help without buttons to screens.
    await page.goto(base, { waitUntil: 'networkidle' }); await page.getByRole('button', { name: 'Help', exact: true }).click(); await help.getByLabel('Search in the help').fill('forgot password');
    await help.locator('button').filter({ hasText: /password/i }).first().click(); await help.locator('article').waitFor(); assert.equal(await help.getByText('Open this screen').count(), 0); await fits('help before the login'); await shot('login'); await help.getByRole('button', { name: 'Close' }).click();
    const form = page.locator('.xb-login-form'), text = form.locator('input:not([type=checkbox]):not([type=number]):not([type=password])');
    await text.nth(0).fill('127.0.0.1'); await form.locator('input[type=number]').first().fill(String(router.port)); await text.nth(1).fill('admin'); await form.locator('input[type=password]').fill('test'); await form.locator('input[type=password]').press('Enter');
    const trust = form.getByRole('button', { name: 'Trust and connect' }); await Promise.race([trust.waitFor(), main.waitFor()]); if (await trust.isVisible()) await trust.click(); await main.waitFor();

    // One search box: a task, a device, an error message, the keyboard.
    await search('block tiktok'); await found.getByRole('option').first().getByText('Block for everybody:').waitFor(); await found.getByRole('option').nth(1).getByText('Block a website or an app').waitFor(); await fits('search'); await shot('search');
    await box.fill('192.168.88.2'); await found.getByRole('group', { name: 'Devices' }).getByRole('option').first().waitFor();
    await box.fill('failure: already have such address'); assert.equal(await found.getByRole('group').first().getAttribute('aria-label'), 'Help', 'the explanation comes first'); await page.keyboard.press('Enter'); await help.locator('article').waitFor(); await page.keyboard.press('Escape'); await help.waitFor({ state: 'detached' });
    await search('see who uses the most data'); await page.keyboard.press('ArrowDown'); assert.equal(await found.getByRole('option').nth(1).getAttribute('aria-selected'), 'true'); await page.keyboard.press('ArrowUp'); await page.keyboard.press('Enter'); await found.waitFor({ state: 'detached' }); await main.getByText('Data use', { exact: true }).first().waitFor();

    // An error on the screen explains itself.
    await page.evaluate(() => UI.toast('failure: already have such address', 'bad')); await page.getByRole('button', { name: 'What does this mean?' }).click(); await help.locator('article').waitFor(); await fits('article'); await shot('article'); await help.getByRole('button', { name: 'Close' }).click();

    // "Internet not working?": all seven are fine; then the names fail, and one button repairs it.
    router.config._noDns = false; await search('internet not working'); await page.keyboard.press('Enter'); await main.getByText('Everything works, from your provider to your devices.').waitFor(); await fits('check');
    router.config._noDns = true; await main.getByRole('button', { name: 'Look again' }).click(); await main.getByText('This is the problem').waitFor(); await fits('problem'); await shot('problem'); const from = router.log.length;
    await main.getByRole('button', { name: /^Use the DNS servers/ }).click(); while (!router.log.slice(from).some(c => /^\/ip dns set/.test(c))) await page.waitForTimeout(50); router.config._noDns = false; await main.getByText('Everything works, from your provider to your devices.').waitFor();

    // "Fix all": the backup first, then everything that needs no question.
    router.config['/file'] = router.config['/file'].filter(f => !/\.backup$/.test(f.name)); for (const s of router.config['/ip service']) if (/^(telnet|ftp|www)$/.test(s.name)) s._flags = '';
    await search('home'); await found.getByRole('option').filter({ hasText: /^Home/ }).first().click(); const start = router.log.length; await main.getByRole('button', { name: 'Fix all' }).click(); await page.getByText('Done. The problems are fixed.').waitFor();
    const did = router.log.slice(start), saved = did.findIndex(c => /backup save/.test(c)), closed = did.findIndex(c => /^\/ip service (disable|set)/.test(c)); assert.ok(saved >= 0 && closed > saved, `backup ${saved}, services ${closed}`);

    // The AI page without a key: the question is answered from the help; Ollama is found, and one click downloads a model.
    own.state.models = []; await search('how do i use vlan'); await found.getByRole('option').last().click(); await main.getByText('From the built-in help').waitFor(); await main.getByText('Ollama is running.').waitFor(); await fits('AI page'); await shot('ai');
    await main.getByRole('button', { name: 'Download the AI and switch it on' }).click(); await page.getByText('The AI on this computer is on').first().waitFor(); assert.deepEqual(own.state.models, ['qwen3.5:4b']);

    // The warning before a change, in more words, only when asked.
    const call = (p, o) => page.evaluate(([a, b]) => API.call(JSON.parse(localStorage.getItem('xplobox_session')).sessionId, a, b).then(() => 'done', e => e.message), [p, o]);
    assert.equal(await call('/api/ai/settings', { method: 'POST', body: JSON.stringify({ provider: 'custom', model: 'm', key: 'mock-key-123456', baseUrl: ai.url }) }), 'done');
    ai.queue.push('Everybody loses the internet until you switch it on again.'); const asked = ai.calls.length, answer = call('/api/interfaces/toggle', { method: 'POST', body: JSON.stringify({ name: 'ether1', disable: true }) }), ask = page.getByRole('alertdialog', { name: 'This can cause a problem' });
    await ask.waitFor(); assert.equal(ai.calls.length, asked, 'not before a click'); await ask.getByRole('button', { name: 'Explain with AI' }).click(); await ask.getByText('Everybody loses the internet until you switch it on again.').waitFor(); await shot('explain'); await ask.getByRole('button', { name: 'Cancel' }).click(); assert.equal(await answer, 'Cancelled');
    assert.equal(await call('/api/ai/settings', { method: 'DELETE' }), 'done');
    assert.deepEqual(errors, []); await ctx.close();
  });
}

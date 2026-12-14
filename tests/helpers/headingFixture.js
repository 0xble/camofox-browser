// Paired offline adapter test. Only an ephemeral loopback listener and an
// isolated Playwright context. The parent closes stdin to end the fixture.
import { Camoufox } from 'camoufox-js';
import express from 'express';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { frameHeading } from '../../lib/frame-heading.js';
import { createInterface } from 'node:readline';

const browser = await Camoufox({ headless: true });
try {
  const page = await browser.newPage();
  const app = express();
  app.use(express.json());
  const src = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
  const start = src.indexOf("app.post('/tabs/:tabId/heading'");
  const group = new Map([['tab', { page }]]);
  vm.runInNewContext(src.slice(start, src.indexOf('\n});', start) + 5), {
    app, frameHeading, normalizeUserId: String,
    sessions: new Map([['fixture', { tabGroups: new Map([['group', group]]) }]]),
    withTabLock: (_, work) => work(), withUserLimit: (_, work) => work(),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const clicks = [];
  page.on('console', msg => { if (msg.text().startsWith('hit:')) clicks.push(msg.text().slice(4)); });
  await page.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
  app.get('/', (_, res) => res.send('<iframe title=builder src=/builder></iframe>'));
  app.get('/builder', (_, res) => res.send('<iframe title=canvas sandbox=allow-scripts src=/canvas></iframe>'));
  app.get('/canvas', (_, res) => res.send(`<section data-page=cold><h2 id=heading>Calendar</h2><p id=line>Selected time</p><button onclick=this.innerText=123>Probe</button></section><section data-page=warm><h2>Calendar</h2><p>Selected time</p></section><section data-shared=true><h2>Calendar</h2></section>
    <script>document.addEventListener('click', e => console.log('hit:' + e.target.id), true)</script>`));
  const canvas = () => page.frame({ url: base + '/canvas' });
  app.get('/tabs/tab/snapshot', async (_, res) => res.json({ snapshot: await canvas().locator('body').ariaSnapshot() }));
  await page.goto(base);
  console.log(base);
  for await (const command of createInterface({ input: process.stdin })) {
    if (command === 'reload') await page.reload();
    if (command === 'replace') {
      const builder = page.frame({ url: base + '/builder' });
      await builder.evaluate(() => { const f = document.querySelector('iframe'); f.replaceWith(f.cloneNode()); });
      await builder.frameLocator('iframe').locator('#heading').waitFor();
    }
    if (command === 'sharedFrame') await page.locator('iframe').evaluate(f => { f.dataset.shared = 'true'; });
    if (command === 'wrongWrapper') await page.frame({ url: base + '/builder' }).evaluate(() => {
      document.body.dataset.page = 'warm';
    });
    if (command === 'duplicateFrame') await page.frame({ url: base + '/builder' }).evaluate(() => new Promise(resolve => {
      const f = document.querySelector('iframe').cloneNode(); f.onload = resolve; document.body.append(f);
    }));
    await canvas().evaluate(mode => {
      const h = document.getElementById('heading');
      if (mode === 'summary') {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        h.replaceWith(details); details.append(summary); summary.append(h);
      }
      if (mode === 'duplicate') h.after(h.cloneNode(true));
      if (mode === 'clone') h.replaceWith(h.cloneNode(true));
      if (mode === 'shared') h.parentElement.dataset.shared = 'true';
      if (mode === 'other') h.parentElement.dataset.page = 'warm';
      if (mode === 'input') h.replaceChildren(Object.assign(document.createElement('input'), { type: 'password' }));
      if (mode === 'unmarked') delete h.parentElement.dataset.page;
      if (mode === 'caret') window.getSelection().collapse(h, 0);
      if (mode === 'ignored') h.onclick = () => {};
      if (mode === 'editor') h.onclick = () => {
        h.contentEditable = 'true'; h.focus(); window.getSelection().collapse(h.firstChild, 0);
      };
      if (mode === 'focusable') { h.tabIndex = -1; h.onclick = () => h.focus(); }
      if (mode === 'redirect') h.onclick = () => document.querySelector('button').focus();
    }, command);
    console.log(JSON.stringify({ clicks, active: await canvas().evaluate(() => document.activeElement.id), focus: await canvas().evaluate(() => window.getSelection().focusNode?.id) }));
  }
  server.close();
} finally {
  await browser.close();
}

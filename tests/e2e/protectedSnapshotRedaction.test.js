import { createServer } from 'node:http';
import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));

// Synthetic test card only (a public processor test number); never a real card.
const TEST_PAN = '4111111111111111';

describe('snapshots after protected entry never return the written value', () => {
  let merchant, merchantOrigin, serverUrl;

  beforeAll(async () => {
    ({ serverUrl } = getSharedEnv());
    merchant = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<form><label>Card number <input id="pan"></label><label>Nickname <input id="nick"></label>
        <button type="button" aria-labelledby="nick">x</button>
        <table><thead><tr><th>Mirror</th></tr></thead><tbody><tr><td id="mirror"></td></tr></tbody></table>
        <script>document.getElementById('pan').addEventListener('input', e => { document.getElementById('mirror').textContent = 'Card ' + e.target.value; });</script>
        <select aria-label="Month" id="month"><option>01</option><option>03</option></select></form>`);
    });
    merchantOrigin = await listen(merchant);
  });
  afterAll(() => close(merchant));

  test('snapshot, AX and structure reads redact field values once the page is protected', async () => {
    const client = createClient(serverUrl);
    try {
      const { tabId } = await client.createTab(`${merchantOrigin}/checkout`);
      // Before any protected write, ordinary values stay visible.
      await client.type(tabId, { selector: '#nick', text: 'visible-before' });
      const before = await client.getSnapshot(tabId);
      expect(before.snapshot).toContain('visible-before');

      const ref = before.snapshot.match(/textbox "Card number" \[(e\d+)\]/)?.[1];
      expect(ref).toBeDefined();
      const typed = await client.request('POST', `/tabs/${tabId}/type`, { userId: client.userId, mode: 'protected', ref, text: TEST_PAN, merchantOrigin });
      expect(typed).toEqual({ ok: true, filled: true, kind: 'text' });

      const after = await client.getSnapshot(tabId, { includeScreenshot: true });
      const actionables = await client.request('GET', `/tabs/${tabId}/actionables?userId=${encodeURIComponent(client.userId)}`);
      const legacy = await client.request('GET', `/snapshot?userId=${encodeURIComponent(client.userId)}&targetId=${tabId}`);
      expect(after.screenshot?.mimeType).toBe('image/png');
      const ax = await client.request('GET', `/tabs/${tabId}/ax?userId=${encodeURIComponent(client.userId)}`);
      for (const body of [after, ax, actionables, legacy]) {
        const text = JSON.stringify(body);
        expect(text).not.toContain(TEST_PAN);
        expect(text).not.toContain('visible-before');
      }
      expect(after.snapshot).toContain('textbox "Card number"');
      expect(after.structure.forms[0].fields.every(field => !('value' in field))).toBe(true);

      // Ordinary page reads of the protected page are scrubbed too: an
      // evaluate result (value, object key, screenshot-shaped object), a page
      // exception quoting the field, and link text that mirrors it.
      const evaluate = expression => client.request('POST', `/tabs/${tabId}/evaluate`, { userId: client.userId, expression });
      const read = await evaluate(`(() => { const v = document.getElementById('pan').value; return { v, [v]: 1, screenshot: { data: v, mimeType: 'image/png' } }; })()`);
      expect(JSON.stringify(read)).not.toContain(TEST_PAN);
      // Read, then clear the field in the same script: the value was collected before the evaluation.
      const cleared = await evaluate(`(() => { const el = document.getElementById('pan'); const v = el.value; el.value = ''; return v; })()`);
      expect(JSON.stringify(cleared)).not.toContain(TEST_PAN);
      await evaluate(`(() => { document.getElementById('pan').value = ${JSON.stringify(TEST_PAN)}; return true; })()`);
      const url = await evaluate(`new URL('https://example.com/?c=' + document.getElementById('pan').value)`);
      expect(JSON.stringify(url)).not.toContain(TEST_PAN);
      const thrown = await evaluate(`(() => { throw new Error('bad ' + document.getElementById('pan').value); })()`).then(() => null, err => err);
      expect(thrown?.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(thrown?.data ?? {})).not.toContain(TEST_PAN);
      await evaluate(`(() => { const a = document.createElement('a'); a.href = 'https://example.com/'; a.textContent = 'Card ' + document.getElementById('pan').value; document.body.append(a); return true; })()`);
      const links = await client.request('GET', `/tabs/${tabId}/links?userId=${encodeURIComponent(client.userId)}`);
      expect(links.links.some(link => link.url === 'https://example.com/')).toBe(true);
      expect(JSON.stringify(links)).not.toContain(TEST_PAN);
    } finally {
      await client.cleanup();
    }
  });
});

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import { createServer } from 'node:http';
import { Camoufox } from 'camoufox-js';
import { createProtectedType } from '../../lib/protected-type.js';
import { MERCHANT_PAYMENT_CHAINS, PAYMENT_FRAME_ORIGINS } from '../../lib/payment-frames.js';
import { trackContextTracing } from '../../lib/context-tracing.js';
import { isProtectedPage, redactAriaValues, screenshotPage } from '../../lib/protected-redaction.js';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));
const html = body => (req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(body(req)); };

// Synthetic test card only (a public processor test number); never a real card.
const TEST_PAN = '4111111111111111';
const CARD_FIELD = '<input aria-label="Card number" id="pan">';
const EXPIRY = `<select aria-label="Expiration month" id="month"><option value="">- Select One -</option>${
  Array.from({ length: 12 }, (_, i) => `<option>${String(i + 1).padStart(2, '0')}</option>`).join('')}</select>`;

// Each local server stands in for one origin of the verified live chains:
//   Zoom billing:  zoom.us -> www.zuora.com (z_hppm_iframe holds the card fields)
//   Uber Business: business.uber.com -> payments.uber.com -> Uber's hosted-field CDN host
describe('protected type through pinned merchant payment chains (synthetic Camoufox fixtures)', () => {
  const servers = [];
  let o, browser, context, page, protectedType;
  const route = {};

  beforeAll(async () => {
    const origin = async name => {
      const server = createServer((req, res) => route[name](req, res));
      servers.push(server);
      return listen(server);
    };
    o = {};
    for (const name of ['zoom', 'zuora', 'uber', 'payments', 'fields', 'foreign', 'shared']) o[name] = await origin(name);
    route.zuora = html(() => `${CARD_FIELD}${EXPIRY}`);
    route.fields = html(req => (req.url.startsWith('/steal-select')
      ? `${CARD_FIELD}<input aria-label="Decoy" id="decoy"><script>const own = HTMLInputElement.prototype.select; HTMLInputElement.prototype.select = function () { own.call(this); if (this.id === 'pan') document.getElementById('decoy').focus(); };</script>`
      : req.url.startsWith('/steal')
      ? `${CARD_FIELD}<input aria-label="Decoy" id="decoy"><script>document.getElementById('pan').addEventListener('focus', () => document.getElementById('decoy').focus());</script>`
      : CARD_FIELD));
    route.shared = html(req => (req.url.startsWith('/wrap-payments')
      ? `<iframe name="payments_hub" src="${o.payments}/add"></iframe>`
      : CARD_FIELD));
    route.foreign = html(req => (req.url.startsWith('/wrap-payments')
      ? `<iframe name="payments_hub" src="${o.payments}/add"></iframe>`
      : CARD_FIELD));
    route.payments = html(req => (req.url.startsWith('/steal-select')
      ? `<iframe name="hosted-field-number" src="${o.fields}/steal-select"></iframe>`
      : req.url.startsWith('/steal')
      ? `<iframe name="hosted-field-number" src="${o.fields}/steal"></iframe>`
      : req.url.startsWith('/sandboxed')
      ? `<iframe name="hosted-field-number" sandbox="allow-scripts allow-same-origin" src="${o.fields}/number"></iframe>`
      : req.url.startsWith('/shared')
        ? `<iframe name="shared-field" src="${o.shared}/field"></iframe>`
        : `<select aria-label="Country"><option>US</option></select><iframe name="hosted-field-number" src="${o.fields}/number"></iframe>`));
    route.zoom = html(req => ({
      '/billing/payment': `<iframe name="z_hppm_iframe" src="${o.zuora}/apps/PublicHostedPageLite.do"></iframe>`,
      '/fields-direct': `<iframe name="hosted-field-number" src="${o.fields}/number"></iframe>`,
    })[req.url] || '');
    route.uber = html(req => ({
      '/home': `<iframe name="payments_hub" src="${o.payments}/add"></iframe>`,
      '/fields-direct': `<iframe name="hosted-field-number" src="${o.fields}/number"></iframe>`,
      '/zuora': `<iframe name="z_hppm_iframe" src="${o.zuora}/apps/PublicHostedPageLite.do"></iframe>`,
      '/foreign-wrap': `<iframe name="wrapper" src="${o.foreign}/wrap-payments"></iframe>`,
      '/shared-wrap': `<iframe name="wrapper" src="${o.shared}/wrap-payments"></iframe>`,
      '/pinned-then-shared': `<iframe name="payments_hub" src="${o.payments}/shared"></iframe>`,
      '/shared-direct': `<iframe name="shared-field" src="${o.shared}/field"></iframe>`,
      '/sandboxed': `<iframe name="payments_hub" src="${o.payments}/sandboxed"></iframe>`,
      '/steal': `<iframe name="payments_hub" src="${o.payments}/steal"></iframe>`,
      '/steal-select': `<iframe name="payments_hub" src="${o.payments}/steal-select"></iframe>`,
      '/sandboxed-hub': `<iframe name="payments_hub" sandbox="allow-scripts allow-same-origin" src="${o.payments}/add"></iframe>`,
    })[req.url] || '');
    protectedType = createProtectedType({
      processorOrigins: [o.shared],
      merchantChains: {
        [o.zoom]: [[o.zuora]],
        [o.uber]: [[o.payments, o.fields]],
      },
    });
    browser = await Camoufox({ headless: true });
  }, 120000);

  afterAll(async () => {
    await browser?.close();
    await Promise.all(servers.map(close));
  });
  beforeEach(async () => {
    context = await browser.newContext();
    trackContextTracing(context);
    page = await context.newPage();
  });
  afterEach(async () => { await context?.close(); });

  const open = async (url, frameName) => {
    await page.goto(url);
    const frame = page.frame({ name: frameName });
    await frame.waitForSelector('#pan, select');
    return frame;
  };
  const refusedWithoutDisclosure = async promise => {
    const error = await promise.then(() => null, err => err);
    expect(error?.message).toBe('Protected type refused; take a fresh snapshot and retry with a current ref.');
    expect(JSON.stringify({ message: error.message, stack: error.stack })).not.toContain(TEST_PAN);
  };

  test('the shipped table pins exactly the verified live chains', () => {
    expect(MERCHANT_PAYMENT_CHAINS).toEqual({
      'https://zoom.us': [['https://www.zuora.com']],
      'https://business.uber.com': [['https://payments.uber.com', 'https://d2rncz2hcm43rl.cloudfront.net']],
    });
    expect(Object.isFrozen(MERCHANT_PAYMENT_CHAINS)).toBe(true);
    // Pinned origins never widen shared discovery or frame evaluation.
    for (const origin of Object.values(MERCHANT_PAYMENT_CHAINS).flat(2)) expect(PAYMENT_FRAME_ORIGINS).not.toContain(origin);
    for (const chains of Object.values(MERCHANT_PAYMENT_CHAINS)) {
      expect(Object.isFrozen(chains)).toBe(true);
      for (const chain of chains) expect(Object.isFrozen(chain)).toBe(true);
    }
  });

  test('Zoom shape: writes the card number and expiry inside the Zuora hosted page', async () => {
    const zuora = await open(`${o.zoom}/billing/payment`, 'z_hppm_iframe');
    const pan = await protectedType(page, zuora.getByRole('textbox', { name: 'Card number' }), TEST_PAN, { merchantOrigin: o.zoom });
    expect(pan).toEqual({ filled: true, kind: 'text' });
    expect(JSON.stringify(pan)).not.toContain(TEST_PAN);
    expect(await protectedType(page, zuora.locator('#month'), '3', { merchantOrigin: o.zoom })).toEqual({ filled: true, kind: 'select' });
    expect(await zuora.locator('#month').inputValue()).toBe('03');
  });

  test('Uber Business shape: writes into the hosted field nested under payments.uber.com', async () => {
    await page.goto(`${o.uber}/home`);
    const field = page.frame({ name: 'hosted-field-number' });
    await field.waitForSelector('#pan');
    const pan = await protectedType(page, field.getByRole('textbox', { name: 'Card number' }), TEST_PAN, { merchantOrigin: o.uber });
    expect(pan).toEqual({ filled: true, kind: 'text' });
    expect(JSON.stringify(pan)).not.toContain(TEST_PAN);
    // The intermediate payments document is on the pinned path too.
    const hub = page.frame({ name: 'payments_hub' });
    expect(await protectedType(page, hub.getByRole('combobox', { name: 'Country' }), 'US', { merchantOrigin: o.uber }))
      .toEqual({ filled: true, kind: 'select' });
  });

  test('post-fill snapshots of both chains never carry the written value', async () => {
    const zuora = await open(`${o.zoom}/billing/payment`, 'z_hppm_iframe');
    expect(isProtectedPage(page)).toBe(false);
    await protectedType(page, zuora.locator('#pan'), TEST_PAN, { merchantOrigin: o.zoom });
    expect(isProtectedPage(page)).toBe(true);
    // The raw accessibility tree does expose it; the redaction is what removes it.
    const raw = await zuora.locator('body').ariaSnapshot();
    expect(raw).toContain(TEST_PAN);
    expect(redactAriaValues(raw)).not.toContain(TEST_PAN);
    expect(redactAriaValues(raw)).toContain('textbox "Card number"');

    const uberPage = await context.newPage();
    await uberPage.goto(`${o.uber}/home`);
    const field = uberPage.frame({ name: 'hosted-field-number' });
    await field.waitForSelector('#pan');
    await protectedType(uberPage, field.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber });
    expect(isProtectedPage(uberPage)).toBe(true);
    expect(redactAriaValues(await field.locator('body').ariaSnapshot())).not.toContain(TEST_PAN);

    // The nested hosted field is painted over in screenshots of the protected page.
    const box = await field.locator('#pan').boundingBox();
    await field.locator('#pan').evaluate(el => { el.style.background = 'rgb(255, 0, 0)'; });
    const shot = await screenshotPage(uberPage);
    const probe = await uberPage.evaluate(async ({ data, x, y }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return [...ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data].slice(0, 3);
    }, { data: shot.toString('base64'), x: box.x + box.width / 2, y: box.y + box.height / 2 });
    expect(probe).toEqual([0, 0, 0]);

    // Text that mirrors the field elsewhere in the frame is painted over too.
    await field.evaluate(v => {
      const mirror = Object.assign(document.createElement('div'), { id: 'mirror', textContent: `Card ${v}` });
      Object.assign(mirror.style, { background: 'rgb(0, 255, 0)', padding: '20px', fontSize: '24px' });
      document.body.append(mirror);
    }, TEST_PAN);
    const mbox = await field.locator('#mirror').boundingBox();
    const mshot = await screenshotPage(uberPage);
    const mprobe = await uberPage.evaluate(async ({ data, x, y }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return [...ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data].slice(0, 3);
    }, { data: mshot.toString('base64'), x: mbox.x + 4, y: mbox.y + 4 });
    expect(mprobe).toEqual([0, 0, 0]);
    expect(await field.locator('[data-camofox-protected-mask]').count()).toBe(0);

    // Overlapping captures each keep the mirror masked.
    const shots = await Promise.all([screenshotPage(uberPage), screenshotPage(uberPage), screenshotPage(uberPage)]);
    for (const shot of shots) {
      const p = await uberPage.evaluate(async ({ data, x, y }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return [...ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data].slice(0, 3);
      }, { data: shot.toString('base64'), x: mbox.x + 4, y: mbox.y + 4 });
      expect(p).toEqual([0, 0, 0]);
    }
    expect(await field.locator('[data-camofox-protected-mask]').count()).toBe(0);
  });

  test('the write is bound to the checked field: a focus handoff is refused and nothing lands elsewhere', async () => {
    await page.goto(`${o.uber}/steal`);
    const field = page.frame({ name: 'hosted-field-number' });
    await field.waitForSelector('#pan');
    await refusedWithoutDisclosure(protectedType(page, field.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber }));
    expect(await field.locator('#pan').inputValue()).toBe('');
    expect(await field.locator('#decoy').inputValue()).toBe('');
  });

  test('page script wrapping select() cannot redirect the write (isolated evaluation world)', async () => {
    await page.goto(`${o.uber}/steal-select`);
    const field = page.frame({ name: 'hosted-field-number' });
    await field.waitForSelector('#pan');
    // The page replaced HTMLInputElement.prototype.select to move focus to a
    // decoy. The write runs with native DOM methods, so the text still lands
    // only in the checked field.
    expect(await protectedType(page, field.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber })).toEqual({ filled: true, kind: 'text' });
    expect(await field.locator('#decoy').inputValue()).toBe('');
  });

  test('a pinned processor is refused under any other merchant', async () => {
    const zuora = await open(`${o.uber}/zuora`, 'z_hppm_iframe');
    await refusedWithoutDisclosure(protectedType(page, zuora.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber }));
    expect(await zuora.locator('#pan').inputValue()).toBe('');
    const fields = await open(`${o.zoom}/fields-direct`, 'hosted-field-number');
    await refusedWithoutDisclosure(protectedType(page, fields.locator('#pan'), TEST_PAN, { merchantOrigin: o.zoom }));
    expect(await fields.locator('#pan').inputValue()).toBe('');
  });

  test('a chain that skips, reorders, or adds an ancestor is refused', async () => {
    const direct = await open(`${o.uber}/fields-direct`, 'hosted-field-number');
    await refusedWithoutDisclosure(protectedType(page, direct.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber }));
    expect(await direct.locator('#pan').inputValue()).toBe('');
    const nested = await open(`${o.uber}/foreign-wrap`, 'hosted-field-number');
    await refusedWithoutDisclosure(protectedType(page, nested.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber }));
    expect(await nested.locator('#pan').inputValue()).toBe('');
  });

  test('shared and pinned hops never mix, while the shared rule still applies on its own', async () => {
    // Shared processor wrapping the pinned chain.
    const wrapped = await open(`${o.uber}/shared-wrap`, 'hosted-field-number');
    await refusedWithoutDisclosure(protectedType(page, wrapped.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber }));
    expect(await wrapped.locator('#pan').inputValue()).toBe('');
    // Shared processor nested under a pinned hop does not inherit its trust.
    const nested = await open(`${o.uber}/pinned-then-shared`, 'shared-field');
    await refusedWithoutDisclosure(protectedType(page, nested.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber }));
    expect(await nested.locator('#pan').inputValue()).toBe('');
    // A shared processor directly under the merchant keeps working.
    const direct = await open(`${o.uber}/shared-direct`, 'shared-field');
    expect(await protectedType(page, direct.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber })).toEqual({ filled: true, kind: 'text' });
  });

  test('a sandboxed frame anywhere on a pinned chain is refused', async () => {
    for (const path of ['/sandboxed', '/sandboxed-hub']) {
      const field = await open(`${o.uber}${path}`, 'hosted-field-number');
      await refusedWithoutDisclosure(protectedType(page, field.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber }));
      expect(await field.locator('#pan').inputValue()).toBe('');
    }
  });

  test('a wrong merchant origin, a navigated frame, and a traced context are refused', async () => {
    const zuora = await open(`${o.zoom}/billing/payment`, 'z_hppm_iframe');
    await refusedWithoutDisclosure(protectedType(page, zuora.locator('#pan'), TEST_PAN, { merchantOrigin: o.uber }));
    // A stale locator after the pinned frame navigates to a foreign origin.
    const stale = zuora.locator('#pan');
    await zuora.goto(`${o.foreign}/field`);
    await zuora.waitForSelector('#pan');
    await refusedWithoutDisclosure(protectedType(page, stale, TEST_PAN, { merchantOrigin: o.zoom }));
    expect(await stale.inputValue()).toBe('');
    await page.goto(`${o.zoom}/billing/payment`);
    const fresh = page.frame({ name: 'z_hppm_iframe' });
    await fresh.waitForSelector('#pan');
    await context.tracing.start({ snapshots: true });
    await expect(protectedType(page, fresh.locator('#pan'), TEST_PAN, { merchantOrigin: o.zoom })).rejects.toThrow();
    await context.tracing.stop();
    expect(await fresh.locator('#pan').inputValue()).toBe('');
  });
});

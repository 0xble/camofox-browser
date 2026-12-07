import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import { createServer } from 'node:http';
import { Camoufox } from 'camoufox-js';
import { createProtectedType } from '../../lib/protected-type.js';
import { selectOption, uniqueOptionValue } from '../../lib/select-option.js';
import { trackContextTracing } from '../../lib/context-tracing.js';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));

// Synthetic test card only (a public processor test number); never a real card.
const TEST_PAN = '4111111111111111';
const EXPIRY_SELECTS = `
  <input aria-label="Card number" id="pan">
  <select aria-label="Expiration month" id="month"><option value="">Month</option>${
    Array.from({ length: 12 }, (_, i) => `<option value="${String(i + 1).padStart(2, '0')}">${String(i + 1).padStart(2, '0')} - ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][i]}</option>`).join('')}</select>
  <select aria-label="Expiration year" id="year">${[2026, 2027, 2028, 2029].map(y => `<option value="${y}">${y}</option>`).join('')}</select>`;

describe('protected type into cross-origin processor frames (synthetic Camoufox fixtures)', () => {
  let processor, merchant, foreign, browser, foreignOrigin, context, page, merchantOrigin, processorOrigin, protectedType;

  beforeAll(async () => {
    processor = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(EXPIRY_SELECTS);
    });
    processorOrigin = await listen(processor);
    foreign = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<input aria-label="Card number" id="pan">');
    });
    foreignOrigin = await listen(foreign);
    merchant = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      if (req.url === '/merchant-frame') return res.end(`<iframe name="nested-pay" src="${processorOrigin}/payframe"></iframe>`);
      if (req.url === '/sandboxed') return res.end(`<iframe name="sandboxed-shell" sandbox="allow-scripts allow-same-origin" src="/merchant-frame"></iframe>`);
      res.end(`<input aria-label="Name" id="name"><iframe name="vantiv-payframe" src="${processorOrigin}/payframe"></iframe><iframe name="shell" src="/merchant-frame"></iframe><iframe name="other" src="${foreignOrigin}/field"></iframe>`);
    });
    merchantOrigin = await listen(merchant);
    protectedType = createProtectedType({ processorOrigins: [processorOrigin] });
    browser = await Camoufox({ headless: true });
  }, 120000);

  afterAll(async () => {
    await browser?.close();
    await Promise.all([merchant, processor, foreign].filter(Boolean).map(close));
  });
  beforeEach(async () => {
    context = await browser.newContext();
    trackContextTracing(context);
    page = await context.newPage();
    await page.goto(merchantOrigin);
    await page.frame({ name: 'vantiv-payframe' }).waitForSelector('#year');
  });
  afterEach(async () => { await context?.close(); });

  const processorFrame = () => page.frame({ name: 'vantiv-payframe' });

  test('types into a processor input and sets processor selects without returning values', async () => {
    const frame = processorFrame();
    const pan = await protectedType(page, frame.getByRole('textbox', { name: 'Card number' }), TEST_PAN, { merchantOrigin });
    expect(pan).toEqual({ filled: true, kind: 'text' });
    expect(JSON.stringify(pan)).not.toContain(TEST_PAN);
    expect(await protectedType(page, frame.getByRole('combobox', { name: 'Expiration month' }), '3', { merchantOrigin }))
      .toEqual({ filled: true, kind: 'select' });
    expect(await protectedType(page, frame.getByRole('combobox', { name: 'Expiration year' }), '28', { merchantOrigin }))
      .toEqual({ filled: true, kind: 'select' });
    expect(await frame.locator('#month').inputValue()).toBe('03');
    expect(await frame.locator('#year').inputValue()).toBe('2028');
  });

  test('reaches a processor frame nested in a merchant-origin frame (Google Workspace shape)', async () => {
    const nested = page.frame({ name: 'nested-pay' });
    await nested.waitForSelector('#month');
    expect(await protectedType(page, nested.locator('#month'), '11', { merchantOrigin }))
      .toEqual({ filled: true, kind: 'select' });
    expect(await nested.locator('#month').inputValue()).toBe('11');
  });

  test('refuses a wrong merchant origin, a non-processor frame, and a traced context', async () => {
    const frame = processorFrame();
    await expect(protectedType(page, frame.locator('#pan'), TEST_PAN, { merchantOrigin: processorOrigin })).rejects.toThrow('Protected type refused');
    const merchantFrame = page.frame({ name: 'other' });
    await merchantFrame.waitForSelector('#pan');
    await expect(protectedType(page, merchantFrame.locator('#pan'), TEST_PAN, { merchantOrigin })).rejects.toThrow('Protected type refused');
    expect(await merchantFrame.locator('#pan').inputValue()).toBe('');
    await context.tracing.start({ snapshots: true });
    await expect(protectedType(page, frame.locator('#pan'), TEST_PAN, { merchantOrigin })).rejects.toThrow();
    await context.tracing.stop();
    expect(await frame.locator('#pan').inputValue()).toBe('');
  });

  test('refuses a processor frame reached through a sandboxed merchant frame', async () => {
    await page.goto(`${merchantOrigin}/sandboxed`);
    const nested = page.frame({ name: 'nested-pay' });
    await nested.waitForSelector('#pan');
    await expect(protectedType(page, nested.locator('#pan'), TEST_PAN, { merchantOrigin })).rejects.toThrow('Protected type refused');
    expect(await nested.locator('#pan').inputValue()).toBe('');
  });

  test('a protected write blocks later tracing of the context', async () => {
    await protectedType(page, processorFrame().locator('#pan'), TEST_PAN, { merchantOrigin });
    await expect(context.tracing.start({ snapshots: true })).rejects.toThrow('protected context');
  });

  test('an ambiguous or absent option is refused without changing the select', async () => {
    const frame = processorFrame();
    await expect(protectedType(page, frame.locator('#year'), '2031', { merchantOrigin })).rejects.toThrow('Protected type refused');
    expect(await frame.locator('#year').inputValue()).toBe('2026');
  });

  test('ordinary select fallback reaches a cross-origin select by normalized month', async () => {
    const frame = processorFrame();
    await selectOption(frame.locator('#month'), '7');
    expect(await frame.locator('#month').inputValue()).toBe('07');
  });
});

describe('uniqueOptionValue', () => {
  const select = options => ({ tagName: 'SELECT', options: options.map(([value, label]) => ({ value, label, text: label, disabled: false })) });
  test.each([
    ['1', [['01', 'January']], '01'],
    ['01', [['1', '1']], '1'],
    ['27', [['2027', '2027']], '2027'],
    ['2027', [['27', '27']], '27'],
    ['4', [['x', 'Apr'], ['y', 'May']], 'x'],
    ['12', [['m12', '12 - Dec']], 'm12'],
  ])('%s matches its option', (text, options, expected) => {
    expect(uniqueOptionValue(select(options), text)).toBe(expected);
  });
  test('ambiguous and missing matches return null', () => {
    expect(uniqueOptionValue(select([['1', '1'], ['01', '01']]), '1')).toBeNull();
    expect(uniqueOptionValue(select([['2026', '2026']]), '2031')).toBeNull();
  });
});

import http from 'node:http';
import { firefox } from 'playwright-core';
import { launchOptions } from 'camoufox-js';
import { createPluginEvents } from '../../lib/plugins.js';
import registerHardening from '../../plugins/local-hardening/index.js';

// Juggler serializes native input for the whole browser on one chain and,
// through beta.41, waits for TabSwitchDone before each slot's budget starts.
// A popup that hands its URL to a desktop app (Slack's ssb/redirect) stalls
// that switch, and closing it mid-switch leaves the wait pending forever, so
// mouse input in every other page times out and abandoned-tab recovery
// destroys those tabs. Keyboard input does not take this path.

const BOUND_MS = 12000;
let site;
let url;

beforeAll(async () => {
  site = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    // Slack's ssb/redirect page: hand the URL to the desktop app.
    const launch = req.url.startsWith('/launch')
      ? '<script>setTimeout(() => { location.href = "slack://open"; }, 200);</script>'
      : '';
    res.end(`<!doctype html><body style="margin:0"><input id="i">${launch}`);
  });
  await new Promise((resolve, reject) => {
    site.once('error', reject);
    site.listen(0, '127.0.0.1', resolve);
  });
  url = `http://127.0.0.1:${site.address().port}`;
});

afterAll(async () => {
  site?.closeAllConnections();
  if (site) await new Promise(resolve => site.close(resolve));
});

async function bounded(promise) {
  let timer;
  try {
    await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), BOUND_MS);
    })]);
    return 'ok';
  } catch (error) {
    return error.message.includes('timed out') ? 'timeout' : `error: ${error.message.split('\n')[0]}`;
  } finally {
    clearTimeout(timer);
  }
}

async function popupClose({ hardened, settleFirst = false }) {
  const options = await launchOptions({ headless: true, humanize: true, geoip: false, exclude_addons: ['UBO'] });
  if (hardened) {
    const events = createPluginEvents();
    registerHardening({}, { events, log: () => {} });
    await events.emitAsync('browser:launching', { options });
  }
  const browser = await firefox.launch(options);
  try {
    const context = await browser.newContext();
    const opener = await context.newPage();
    await opener.goto(url);
    // A cross-site popup gets its own content process, as OAuth popups do.
    const launchUrl = `http://localhost:${site.address().port}/launch`;
    const [popup] = await Promise.all([
      context.waitForEvent('page'),
      opener.evaluate(target => { window.open(target, '_blank'); }, launchUrl),
    ]);
    await popup.waitForLoadState('domcontentloaded').catch(() => {});
    // A click makes Juggler select the popup and wait for that tab switch.
    // Closing the popup before the switch finishes is what the server's
    // native-timeout recovery used to do.
    const pending = popup.mouse.click(20, 20).catch(() => {});
    if (settleFirst) await pending;
    else await new Promise(resolve => setTimeout(resolve, 1500));
    await popup.close({ runBeforeUnload: false });
    await pending;
    const sibling = await context.newPage();
    await sibling.goto(url);
    return {
      keyboard: await bounded(sibling.locator('#i').press('a')),
      mouse: await bounded(sibling.mouse.move(40, 40)),
    };
  } finally {
    await Promise.race([browser.close(), new Promise(resolve => setTimeout(resolve, 5000))]);
  }
}

test('closing a popup mid tab switch wedges mouse input for every page on the pinned engine', async () => {
  // Keyboard input is the control: it does not wait on the switch.
  expect(await popupClose({ hardened: false })).toEqual({ keyboard: 'ok', mouse: 'timeout' });
}, 90000);

test('closing the popup after its input settles leaves mouse input working', async () => {
  expect(await popupClose({ hardened: false, settleFirst: true })).toEqual({ keyboard: 'ok', mouse: 'ok' });
}, 90000);

test('hardened launches never stall on an external-app popup', async () => {
  expect(await popupClose({ hardened: true })).toEqual({ keyboard: 'ok', mouse: 'ok' });
}, 90000);

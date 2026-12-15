import http from 'node:http';
import { firefox } from 'playwright-core';
import { launchOptions } from 'camoufox-js';
import { createPluginEvents } from '../../lib/plugins.js';
import registerHardening from '../../plugins/local-hardening/index.js';

// Juggler serializes native input for the whole browser on one chain and,
// through beta.41, waited for TabSwitchDone before each slot's budget started.
// Any popup whose content process stalled that switch, whether busy script or
// Slack's ssb/redirect handing its URL to a desktop app, left the wait pending
// forever when it was closed mid-switch, and mouse input in every other page
// then timed out. daijro/camoufox#1093 fixed that in v159.0-beta.43, so this
// suite is the regression proof that a popup closed mid-switch no longer wedges
// mouse input. Keyboard input never took this path.

const BOUND_MS = 12000;
// daijro/camoucat v159.0-beta.43, browser/additions/juggler/TargetRegistry.js:
// kActivationSlotBudgetMs bounds the abandoned switch, not the next move.
// Closing the popup rejects its Playwright click but can leave that slot busy
// for 30 s (observed 29.7 s queued). Only the interrupted switch gets 1 slot
// before the usual input deadline. See browser/tests/playwright/patches/tab-switch-budget.py.
const ACTIVATION_SLOT_MS = 30000;
const BUSY_MS = 20000;
const POPUPS = {
  // A content process that does not yield, as a heavy SPA boot does. It
  // stalls the switch on every host. A synchronous request tells the test the
  // loop is about to run, so the click never races a fast host finishing first.
  busy: `<script>setTimeout(() => { const ping = new XMLHttpRequest(); ping.open('GET', '/loop-started', false); ping.send(); const end = Date.now() + ${BUSY_MS}; while (Date.now() < end); }, 200);</script>`,
};
let site;
let url;
let loopStarted = () => {};

beforeAll(async () => {
  site = http.createServer((req, res) => {
    if (req.url === '/loop-started') {
      loopStarted();
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body style="margin:0"><input id="i">${POPUPS[req.url.slice(1)] || ''}`);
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

async function bounded(promise, timeout = BOUND_MS) {
  let timer;
  try {
    await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), timeout);
    })]);
    return 'ok';
  } catch (error) {
    return error.message.includes('timed out') ? 'timeout' : `error: ${error.message.split('\n')[0]}`;
  } finally {
    clearTimeout(timer);
  }
}

async function popupClose({ popupPage, hardened = false, settleFirst = false }) {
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
    const launchUrl = `http://localhost:${site.address().port}/${popupPage}`;
    const busyStarted = popupPage === 'busy' && new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('busy popup never started its loop')), 10000);
      loopStarted = () => { clearTimeout(timer); resolve(); };
    });
    if (busyStarted) busyStarted.catch(() => {});
    const [popup] = await Promise.all([
      context.waitForEvent('page'),
      opener.evaluate(target => { window.open(target, '_blank'); }, launchUrl),
    ]);
    if (hardened) {
      // Slack's redirect must run before activation. A fixed delay could let
      // the click finish before the redirect or close the tab mid-click,
      // accidentally exercising the abandoned slot from the busy case.
      expect(options.firefoxUserPrefs['network.protocol-handler.external-default']).toBe(false);
      const launch = async () => {
        await popup.waitForURL(launchUrl, { waitUntil: 'domcontentloaded' });
        await popup.evaluate(() => {
          window.clicked = new Promise(resolve => addEventListener('click', event => {
            if (event.isTrusted) resolve(true);
          }));
          location.href = 'slack://open';
        });
        await popup.mouse.click(20, 20);
        expect(await popup.evaluate(() => window.clicked)).toBe(true);
      };
      expect(await bounded(launch())).toBe('ok');
      await popup.close({ runBeforeUnload: false });
    } else {
      await popup.waitForLoadState('domcontentloaded').catch(() => {});
      await busyStarted;
      // Only the busy fixture deliberately interrupts an activation.
      const pending = popup.mouse.click(20, 20).catch(() => {});
      if (settleFirst) await pending;
      else await new Promise(resolve => setTimeout(resolve, 1500));
      await popup.close({ runBeforeUnload: false });
      await pending;
    }
    const sibling = await context.newPage();
    await sibling.goto(url);
    const keyboard = await bounded(sibling.locator('#i').press('a'));
    const interrupted = popupPage === 'busy' && !settleFirst;
    let phase = 'install mousemove listener';
    const move = async () => {
      // An expired command must not count as a delivered move.
      await sibling.evaluate(() => {
        window.moved = new Promise(resolve => addEventListener('mousemove', event => {
          if (event.isTrusted && event.clientX === 40 && event.clientY === 40) resolve(true);
        }));
      });
      phase = 'mouse.move command';
      await sibling.mouse.move(40, 40);
      phase = 'DOM mousemove';
      expect(await sibling.evaluate(() => window.moved)).toBe(true);
    };
    const mouse = await bounded(move(), interrupted ? ACTIVATION_SLOT_MS + BOUND_MS : BOUND_MS);
    return { keyboard, mouse: mouse === 'ok' ? mouse : `${phase}: ${mouse}` };
  } finally {
    await Promise.race([browser.close(), new Promise(resolve => setTimeout(resolve, 5000))]);
  }
}

test('closing a popup mid tab switch leaves mouse input working', async () => {
  // Keyboard input is the control: it never waited on the switch.
  expect(await popupClose({ popupPage: 'busy' })).toEqual({ keyboard: 'ok', mouse: 'ok' });
}, 90000);

test('closing the popup after its input settles leaves mouse input working', async () => {
  expect(await popupClose({ popupPage: 'busy', settleFirst: true })).toEqual({ keyboard: 'ok', mouse: 'ok' });
}, 90000);

test('hardened launches never stall on an external-app popup', async () => {
  expect(await popupClose({ popupPage: 'launch', hardened: true })).toEqual({ keyboard: 'ok', mouse: 'ok' });
}, 90000);

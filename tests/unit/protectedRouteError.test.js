// A route error on a page holding protected input is routed exactly as on any
// other page (status, code, recovery, tab and session cleanup), while nothing
// that leaves the server carries the page text the error quoted.
import { jest } from '@jest/globals';
import fs from 'node:fs';
import vm from 'node:vm';
import * as browserErrors from '../../lib/browser-errors.js';
import { classifyError, actionFromReq } from '../../lib/request-utils.js';
import { protectedPageError } from '../../lib/protected-redaction.js';

const SECRET = '4111111111111111';
const source = fs.readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
const extract = name => source.slice(source.indexOf(`function ${name}(`), source.indexOf('\n}\n', source.indexOf(`function ${name}(`)) + 2);

function harness({ contextAlive = true, pageClosed = false } = {}) {
  const calls = [];
  const page = { isClosed: () => pageClosed, url: () => 'https://example.com/' };
  const tabState = { page, healthTracker: null, consecutiveFailures: 2 };
  const session = { context: { pages: () => { if (!contextAlive) throw new Error('closed'); return []; } } };
  const sessions = new Map([['u', session]]);
  const ctx = {
    ...browserErrors, classifyError, actionFromReq,
    failuresTotal: { labels: () => ({ inc() {} }) },
    sessions, normalizeUserId: String,
    findTab: (_s, id) => (id === 'T' ? { tabState } : null),
    findTabOwner: () => ({ tabState }),
    safePageUrl: () => 'https://example.com/', hashIdentifier: () => 'h', urlDomain: () => 'example.com',
    _countTabs: () => 1, _browserPid: () => 1,
    pluginEvents: { emit: (name, payload) => calls.push(['emit', name, payload]) },
    destroyTab: (...args) => calls.push(['destroyTab', ...args]),
    destroySession: (...args) => { calls.push(['destroySession', ...args]); return Promise.resolve(); },
    log: (...args) => calls.push(['log', ...args]),
    browserRestartsTotal: { labels: () => ({ inc() {} }) },
    proxyPool: null, CONFIG: {},
    reporter: { reportHang: (...args) => calls.push(['reportHang', ...args]) },
    classifyProxyError: () => ({ proxyError: null, proxyTlsError: false }),
    _resourceOpts: () => ({}),
    sentryCaptureException: (...args) => calls.push(['sentry', ...args]),
    safeError: error => error.message,
    StaleRefsError: class extends Error {},
  };
  vm.createContext(ctx);
  vm.runInContext(`${extract('sendError')}\n${extract('isProxyError')}\n${extract('handleRouteError')}\nthis.handleRouteError = handleRouteError;`, ctx);
  return { handle: ctx.handleRouteError, calls };
}

function run(err, shown, options) {
  const { handle, calls } = harness(options);
  const res = { status: jest.fn(() => res), json: jest.fn() };
  const req = { method: 'POST', path: '/tabs/T/evaluate', originalUrl: '/tabs/T/evaluate', route: { path: '/tabs/:tabId/evaluate' }, body: { userId: 'u' }, params: { tabId: 'T' } };
  if (shown) handle(err, req, res, {}, { shown });
  else handle(err, req, res);
  return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0], calls };
}

const effects = calls => calls.filter(c => c[0] === 'destroyTab' || c[0] === 'destroySession' || c[0] === 'reportHang' || c[0] === 'sentry').map(c => c[0]);
const text = value => JSON.stringify(value, (_k, v) => (v instanceof Error ? `${v.name} ${v.message} ${v.stack}` : v));

describe.each([
  ['page exception', () => new TypeError(`bad ${SECRET}`), {}],
  ['syntax error', () => new Error(`page.evaluate: unexpected token: '}' ${SECRET}`), {}],
  ['evaluate timeout', () => new Error(`page.evaluate: Timeout 30000ms exceeded ${SECRET}`), {}],
  ['concurrency limit', () => new Error(`User concurrency limit reached ${SECRET}`), {}],
  ['page crash', () => new Error(`Page crashed ${SECRET}`), {}],
  ['page closed on a live context', () => new Error(`Target page, context or browser has been closed ${SECRET}`), { pageClosed: true }],
  ['dead context', () => new Error(`Target page, context or browser has been closed ${SECRET}`), { contextAlive: false }],
  ['navigation race', () => new Error(`Execution context was destroyed ${SECRET}`), {}],
  ['tab busy', () => Object.assign(new Error('Tab is busy settling a previous operation.'), { code: 'tab_busy', statusCode: 503, retryable: true, recovery: 'retry' }), {}],
])('%s on a protected page', (_name, make, options) => {
  test('routes like any other page and leaks nothing', () => {
    const master = run(make(), null, options);
    const err = make();
    const guarded = run(err, protectedPageError(err), options);
    expect(guarded.status).toBe(master.status);
    const { error: _m, ...masterFields } = master.body;
    const { error: _g, ...guardedFields } = guarded.body;
    expect(guardedFields).toEqual(masterFields);
    expect(effects(guarded.calls)).toEqual(effects(master.calls));
    expect(text(guarded.body)).not.toContain(SECRET);
    for (const call of guarded.calls) expect(text(call)).not.toContain(SECRET);
  });
});

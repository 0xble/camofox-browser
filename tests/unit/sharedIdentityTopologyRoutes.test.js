import { isQuarantinedPage } from '../../lib/page-registry.js';
import { jest } from '@jest/globals';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
function route(method, path, dependencies) {
  let handler;
  const start = source.indexOf(`app.${method}('${path}'`);
  const end = source.indexOf('\n});', start) + 5;
  vm.runInNewContext(source.slice(start, end), { app: { [method]: (_path, ...args) => { handler = args.at(-1); } }, ...dependencies });
  return handler;
}
function serverFunction(name, dependencies) {
  const start = source.indexOf(`async function ${name}(`);
  const end = source.indexOf('\n}\n', start) + 2;
  return vm.runInNewContext(`(${source.slice(start, end)})`, dependencies);
}
function response() {
  const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
  return res;
}

test.each(['tab-a', null])('legacy release (%s) preserves idle sibling input instead of closing the context', async tabId => {
  const a = { isClosed: () => false, url: () => 'https://form.test/a', input: 'unsaved A' };
  const b = { isClosed: () => false, url: () => 'https://form.test/b', input: 'unsaved B' };
  const context = { pages: () => [a, b], close: jest.fn() };
  const session = { context, sharedIdentity: true, headed: true, tabGroups: new Map([
    ['a', new Map([['tab-a', { page: a }]])], ['b', new Map([['tab-b', { page: b }]])],
  ]) };
  const closeSession = jest.fn();
  const release = serverFunction('releaseIdentity', { sessions: new Map([['identity', session]]),
    isQuarantinedPage, sessionCreations: new Map(), sharedIdentityLastUrls: new Map(), identityBusy: () => false, closeSession, log: jest.fn() });
  await expect(release('identity', { tabId })).rejects.toMatchObject({ statusCode: 409, code: 'context_close_required' });
  expect(closeSession).not.toHaveBeenCalled();
  expect(context.close).not.toHaveBeenCalled();
  expect(context.pages()).toEqual([a, b]);
  expect([a.input, b.input]).toEqual(['unsaved A', 'unsaved B']);
  await expect(release('identity', { all: true })).resolves.toEqual({ ok: true, released: true });
  expect(closeSession).toHaveBeenCalledWith('identity', session, { reason: 'headed_release' });
});

test('release refuses ambiguous all plus tabId without invoking a transition', async () => {
  const releaseIdentity = jest.fn(), transitionIdentity = jest.fn();
  const handler = route('post', '/browser/identities/:userId/release', { normalizeUserId: value => value,
    authMiddleware: () => () => {}, sharedIdentities: { owns: () => true }, releaseIdentity, transitionIdentity });
  const res = response();
  await handler({ params: { userId: 'identity' }, body: { tabId: 'B', all: true } }, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(transitionIdentity).not.toHaveBeenCalled();
  expect(releaseIdentity).not.toHaveBeenCalled();
});

test('release passes an explicit all request without broadening a targeted request', async () => {
  const releaseIdentity = jest.fn(async () => ({ ok: true, released: true })), transitionIdentity = jest.fn(async (_id, _action, operation) => operation());
  const handler = route('post', '/browser/identities/:userId/release', { normalizeUserId: value => value,
    authMiddleware: () => () => {}, sharedIdentities: { owns: () => true }, releaseIdentity, transitionIdentity });
  const res = response();
  await handler({ params: { userId: 'identity' }, body: { all: true } }, res);
  expect(releaseIdentity).toHaveBeenCalledWith('identity', { tabId: null, all: true });
  expect(transitionIdentity.mock.calls[0][3]).toEqual({ coalesceKey: '[null,true]' });
});

test.each([false, true])('open propagates explicit restart acceptance (%s) without coalescing with an unaccepted restart', async allowRestart => {
  const openWindow = jest.fn(async () => ({ ok: true }));
  const transitionIdentity = jest.fn(async (_id, _action, operation) => operation());
  const handler = route('post', '/browser/identities/:userId/open', { normalizeUserId: value => value,
    CONFIG: {}, sharedIdentities: { owns: () => true }, sharedIdentityWindow: { openWindow }, transitionIdentity });
  await handler({ params: { userId: 'identity' }, body: { tabId: 'A', allowRestart } }, response());
  expect(openWindow).toHaveBeenCalledWith('identity', 'A', { allowRestart });
  expect(transitionIdentity.mock.calls[0][3]).toEqual({ coalesceKey: JSON.stringify(['A', allowRestart]) });
});

test('health reports AppKit-hidden capability independently of liveness', async () => {
  const controller = { visible: new Map(), capability: () => ({ sameContextHandoff: true, failedWindows: 0 }) };
  const sessions = new Map([['hidden', { visibility: controller }], ['legacy', { sharedIdentity: true, headed: false }]]);
  const handler = route('get', '/health', {
    cgroupMemory: () => null, memoryCapResponse: () => {},
    CONFIG: { sharedIdentityNames: ['identity'] },
    sessions, os: { platform: () => 'darwin' }, healthState: { isRecovering: false }, browser: null,
    process, _lastBrowserStopReason: null, getTotalTabCount: () => 2, userNavHealth: new Map(), FLY_MACHINE_ID: null,
  });
  const res = response(); await handler({}, res);
  expect(res.status).not.toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ ok: true, visibility: {
    mode: 'app-hidden',
    sameContextSessions: 1, restartRequiredSessions: 1, failedWindows: 0,
    handoffUnavailable: [],
  } }));
});

test('health reports strict headless identity visibility as disabled, not restart-required', async () => {
  const handler = route('get', '/health', {
    cgroupMemory: () => null, memoryCapResponse: () => {},
    CONFIG: { sharedIdentityNames: ['identity'], sharedIdentityHeadlessOnly: true },
    sessions: new Map([['identity', { sharedIdentity: true, headed: false }]]),
    os: { platform: () => 'darwin' }, healthState: { isRecovering: false }, browser: null,
    process, _lastBrowserStopReason: null, getTotalTabCount: () => 1, userNavHealth: new Map(), FLY_MACHINE_ID: null,
  });
  const res = response(); await handler({}, res);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ ok: true, visibility: expect.objectContaining({
    mode: 'disabled', sameContextSessions: 0, restartRequiredSessions: 0,
  }) }));
});

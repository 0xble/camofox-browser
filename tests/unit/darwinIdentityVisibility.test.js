import { jest, test, expect } from '@jest/globals';
import { createDarwinIdentityVisibility } from '../../lib/darwin-identity-visibility.js';
import { isQuarantinedPage } from '../../lib/page-registry.js';

test('native rescue and release work while Firefox stalls and reconcile a late focus', async () => {
  let finishBringToFront;
  const bringToFront = jest.fn(() => new Promise(resolve => { finishBringToFront = resolve; }));
  const page = { isClosed: () => false, bringToFront };
  const setHidden = jest.fn(async (_pid, hidden) => ({ hidden, active: !hidden }));
  const visibility = createDarwinIdentityVisibility('/profile', {
    rootPid: 100,
    timeoutMs: 10,
    snapshot: () => [{ pid: 200, ppid: 100, args: '/Applications/Camoufox.app/Contents/MacOS/camoufox --profile /profile' }],
    setHidden,
    readState: async () => ({ hidden: false, active: false }),
  });

  const opened = visibility.open(page);
  await expect(opened).resolves.toMatchObject({ visible: true, focused: false, targetUnconfirmed: true });
  await expect(visibility.open(page, { nativeOnly: true })).resolves.toMatchObject({ visible: true, targetUnconfirmed: true });
  await expect(visibility.newPage({ newPage: async () => page })).resolves.toBe(page);
  await expect(visibility.release()).resolves.toBe(true);
  expect(bringToFront).toHaveBeenCalledTimes(1);
  expect(setHidden.mock.calls.at(-1)[1]).toBe(true);

  finishBringToFront();
  await new Promise(resolve => setImmediate(resolve));
  expect(setHidden.mock.calls.map(call => call[1])).toEqual([false, false, false, true, true]);
});

test('timed-out page creation quarantines and closes the late page before UI registration', async () => {
  let resolvePage;
  const page = { isClosed: () => false, close: jest.fn(async () => {}) };
  const visibility = createDarwinIdentityVisibility('/profile', {
    rootPid: 100,
    timeoutMs: 10,
    snapshot: () => [{ pid: 200, ppid: 100, args: '/Applications/Camoufox.app/Contents/MacOS/camoufox --profile /profile' }],
    setHidden: jest.fn(async (_pid, hidden) => ({ hidden, active: !hidden })),
  });

  const pending = visibility.newPage({ newPage: () => new Promise(resolve => { resolvePage = resolve; }) });
  await expect(pending).rejects.toMatchObject({ code: 'request_timeout' });
  const register = visibility.shouldRegisterUIPage(page);
  resolvePage(page);
  await expect(register).resolves.toBe(false);
  await new Promise(resolve => setImmediate(resolve));
  expect(isQuarantinedPage(page)).toBe(true);
  expect(page.close).toHaveBeenCalledWith({ runBeforeUnload: false });
});

test('hidden page creation re-hides the app while Firefox is still creating the page', async () => {
  let hidden = true;
  let hiddenAtResolve;
  const page = { isClosed: () => false };
  const setHidden = jest.fn(async (_pid, requested) => {
    hidden = requested;
    return { hidden, active: !hidden };
  });
  const visibility = createDarwinIdentityVisibility('/profile', {
    rootPid: 100,
    snapshot: () => [{ pid: 200, ppid: 100, args: '/Applications/Camoufox.app/Contents/MacOS/camoufox --profile /profile' }],
    setHidden,
  });

  await visibility.attach();
  await visibility.newPage({
    newPage: () => new Promise(resolve => {
      hidden = false;
      setTimeout(() => {
        hiddenAtResolve = hidden;
        resolve(page);
      }, 125);
    }),
  });

  expect(hiddenAtResolve).toBe(true);
  expect(setHidden.mock.calls.some(([, requested]) => requested === true)).toBe(true);
});

import { jest, test, expect } from '@jest/globals';
import { createDarwinIdentityVisibility } from '../../lib/darwin-identity-visibility.js';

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

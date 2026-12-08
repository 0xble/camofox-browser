import { jest, test, expect } from '@jest/globals';
import { createDarwinIdentityVisibility } from '../../lib/darwin-identity-visibility.js';

test('keeps later visibility changes behind an in-flight timed-out handoff', async () => {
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
  await expect(opened).rejects.toMatchObject({ code: 'request_timeout' });
  const released = visibility.release();
  expect(setHidden).toHaveBeenCalledTimes(1);

  finishBringToFront();
  await expect(released).resolves.toBe(true);
  expect(setHidden).toHaveBeenCalledTimes(2);
  expect(setHidden.mock.calls[1][1]).toBe(true);
});

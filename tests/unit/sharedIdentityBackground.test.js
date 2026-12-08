import { jest, test, expect } from '@jest/globals';
import { launchWithVisibility } from '../../lib/shared-identity-background.js';

test('preserves the original launch failure when visibility close is synchronous', async () => {
  const failure = new Error('attach failed');
  const context = { once: jest.fn(), close: jest.fn(async () => { throw new Error('close failed'); }) };
  const visibility = { attach: jest.fn(async () => { throw failure; }), close: jest.fn() };

  await expect(launchWithVisibility({
    profilePath: '/private/profile',
    launch: async () => context,
    createBackgroundVisibility: () => visibility,
  })).rejects.toBe(failure);
  expect(visibility.close).toHaveBeenCalledTimes(1);
  expect(failure.profileOwnershipUnconfirmed).toBe(true);
});

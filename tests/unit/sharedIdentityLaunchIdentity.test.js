import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs/promises';
import { testMainDisplay, withWindowConfig } from '../helpers/sharedLaunchGeometry.js';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PENDING_ACTIVATION_FILE, launchSharedIdentityContext, selectBrowserExecutable } from '../../lib/shared-identity-launch.js';
import { loadConfig } from '../../lib/config.js';

const directIdentity = { locale: 'en-US', timezoneId: 'America/Los_Angeles' };
const serverSource = readFileSync(fileURLToPath(new URL('../../server.js', import.meta.url)), 'utf8');

describe('shared identity persistent launch identity', () => {
  let profile;

  beforeEach(async () => {
    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-identity-locale-'));
  });

  afterEach(async () => {
    await fs.rm(profile, { recursive: true, force: true });
  });

  async function launch({ hasProxy, headed = false, warmup = false, identity = directIdentity, userId, config, executablePath, emitAsync = async () => {} }) {
    if (warmup) await fs.writeFile(path.join(profile, PENDING_ACTIVATION_FILE), '');
    const fingerprint = [];
    const contexts = [];
    const firefox = {
      launchPersistentContext: jest.fn(async (_profile, options) => {
        contexts.push(options);
        return { close: async () => {} };
      }),
    };
    const launchOptions = jest.fn(async (options) => {
      fingerprint.push({ ...options });
      return { ...withWindowConfig(options), executablePath, fromFingerprint: true };
    });
    await launchSharedIdentityContext(profile, {
      extensions: [],
      firefox,
      launchOptions,
      discoverMainDisplay: testMainDisplay,
      os: { platform: () => 'darwin' },
      getHostOS: () => 'macos',
      userId, config: { ...config, directIdentity: identity },
      hasProxy,
      headed,
      events: { emitAsync },
    });
    return { fingerprint, contexts };
  }

  test('rejects a paired default for unmapped and ephemeral launches', async () => {
    const paired = path.join(profile, 'paired');
    const alias = path.join(profile, 'alias');
    await fs.writeFile(paired, '');
    await fs.symlink(paired, alias);
    for (const [mapped, executablePath] of [[paired, paired], [paired, alias], [alias, paired]]) {
      const config = { sharedIdentityExecutables: new Map([['id1', mapped]]) };
      await expect(launch({ config, executablePath, userId: 'id2' })).rejects.toThrow('paired');
      await expect(selectBrowserExecutable({ executablePath }, config, { emitAsync: async () => {} }))
        .rejects.toThrow('paired');
    }
  });

  test('native humanization follows the selected engine, not the cache', async () => {
    const paired = path.join(profile, 'paired');
    await fs.writeFile(paired, '');
    const config = { sharedIdentityExecutables: new Map([['id1', paired]]) };
    for (const enabled of [false, true]) {
      if (enabled) await fs.writeFile(path.join(profile, 'version.json'), '{"version":"159.0","release":"beta.47"}');
      const { fingerprint } = await launch({ config, userId: 'id1', warmup: true, headed: true });
      expect(fingerprint.map(o => o.humanize)).toEqual([enabled, enabled]);
    }
  });

  test('only mapped profiles launch the alternate copy, including activation and handoff', async () => {
    const env = jest.replaceProperty(process, 'env', {
      CAMOFOX_SHARED_IDENTITY_MAP: JSON.stringify({ home: 'id1', extra: 'id2' }),
      CAMOFOX_SHARED_IDENTITY_EXECUTABLES: JSON.stringify({ home: '/signed/browser' }),
    });
    let config;
    try { config = loadConfig(); } finally { env.restore(); }
    for (const userId of ['id1', 'id2', 'home', 'constructor']) {
      const { contexts } = await launch({ userId, config, warmup: true, headed: true });
      expect(contexts.map(option => option.headless)).toEqual([true, false]);
      for (const options of contexts) {
        expect(options.executablePath).toBe(userId === 'id1' ? '/signed/browser' : undefined);
      }
    }
  });

  test('launches the real bundle path so Gecko finds its sibling libraries', async () => {
    const executablePath = path.join(profile, 'compat');
    const actual = path.join(profile, 'browser');
    await fs.writeFile(actual, '');
    await fs.symlink(actual, executablePath);
    const paired = path.join(profile, 'paired');
    await fs.writeFile(paired, '');
    const config = { sharedIdentityExecutables: new Map([['id1', paired]]) };
    const { contexts } = await launch({ config, userId: 'id2', executablePath });
    expect(contexts[0].executablePath).toBe(await fs.realpath(actual));
  });

  test('a launch hook cannot redirect an unpaired identity to the paired executable', async () => {
    await expect(launch({
      userId: 'id2', config: { sharedIdentityExecutables: new Map([['id1', '/signed/browser']]) },
      emitAsync: async (_event, { options }) => { options.executablePath = '/signed/browser'; },
    })).rejects.toThrow('executable changed');
  });

  test.each(['[]', '{', '{"home":"relative"}', '{"unknown":"/browser"}'])(
    'rejects invalid executable selection %s instead of falling back', value => {
      const env = jest.replaceProperty(process, 'env', {
        CAMOFOX_SHARED_IDENTITY_MAP: '{"home":"id1"}', CAMOFOX_SHARED_IDENTITY_EXECUTABLES: value,
      });
      try { expect(() => loadConfig()).toThrow(); } finally { env.restore(); }
    });

  test('applies the configured direct identity to the fingerprint and the persistent context', async () => {
    const { fingerprint, contexts } = await launch({ hasProxy: false });

    expect(fingerprint[0].locale).toBe(directIdentity.locale);
    expect(fingerprint[0]).not.toHaveProperty('timezoneId');
    expect(fingerprint[0]).not.toHaveProperty('geolocation');
    expect(contexts[0]).toMatchObject({
      locale: directIdentity.locale,
      timezoneId: directIdentity.timezoneId,
    });
    expect(contexts[0]).not.toHaveProperty('geolocation');
  });

  test('leaves locale and timezone to the proxy when one is set', async () => {
    const { fingerprint, contexts } = await launch({ hasProxy: true });

    expect(fingerprint[0].locale).toBeUndefined();
    expect(contexts[0].locale).toBeUndefined();
    expect(contexts[0].timezoneId).toBeUndefined();
    expect(fingerprint[0]).not.toHaveProperty('geolocation');
    expect(contexts[0]).not.toHaveProperty('geolocation');
    // Shared persistent contexts are never proxied or GeoIP-spoofed, so the
    // ephemeral proxy path's geolocation grant must not leak onto them.
    expect(contexts[0]).not.toHaveProperty('permissions');
  });

  test('warm-up and headed launches receive the same configured identity', async () => {
    const { fingerprint, contexts } = await launch({ hasProxy: false, headed: true, warmup: true });
    expect(fingerprint.map(options => options.headless)).toEqual([true, false]);
    expect(contexts).toHaveLength(2);
    for (let index = 0; index < contexts.length; index++) {
      expect(fingerprint[index].locale).toBe(directIdentity.locale);
      expect(contexts[index]).toMatchObject(directIdentity);
      expect(contexts[index]).not.toHaveProperty('geolocation');
    }
  });

  test('leaves an unconfigured direct identity untouched', async () => {
    const { fingerprint, contexts } = await launch({ hasProxy: false, identity: null });
    expect(fingerprint[0]).not.toHaveProperty('locale');
    expect(contexts[0]).not.toHaveProperty('locale');
    expect(contexts[0]).not.toHaveProperty('timezoneId');
    expect(contexts[0]).not.toHaveProperty('geolocation');
    expect(contexts[0]).not.toHaveProperty('permissions');
  });

  test('the shared-identity opener uses the same proxy signal as ephemeral contexts', () => {
    const opener = serverSource.slice(
      serverSource.indexOf('async function createSharedIdentityContext'),
      serverSource.indexOf('async function getSession'),
    );
    expect(opener).toContain('hasProxy: !!proxyPool');
    expect(opener).toContain('config: CONFIG');
    expect(opener).not.toContain('geolocation:');
  });
});

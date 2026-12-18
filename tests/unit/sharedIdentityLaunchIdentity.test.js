import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs/promises';
import { testMainDisplay, withWindowConfig } from '../helpers/sharedLaunchGeometry.js';
import { linkSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const launchPath = jest.fn();
jest.unstable_mockModule('camoufox-js/dist/pkgman.js', () => ({ INSTALL_DIR: os.tmpdir(), launchPath }));
const { PENDING_ACTIVATION_FILE, launchSharedIdentityContext, resolveBrowserExecutable, prepareEphemeralBrowser, applyBrowserLaunchHooks } = await import('../../lib/shared-identity-launch.js');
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
    launchPath.mockReturnValue(executablePath);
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

  test('rejects aliases that resolve again during window handoff', () => {
    const env = jest.replaceProperty(process, 'env', {
      CAMOFOX_SHARED_IDENTITY_MAP: '{"home":"work","work":"id2"}',
      CAMOFOX_SHARED_IDENTITY_EXECUTABLES: '{"work":"/signed/browser"}',
    });
    try { expect(() => loadConfig()).toThrow('alias'); } finally { env.restore(); }
  });

  test('rejects chained aliases even without executable routing', () => {
    const env = jest.replaceProperty(process, 'env', { CAMOFOX_SHARED_IDENTITY_MAP: '{"home":"work","work":"id2"}' });
    try { expect(() => loadConfig()).toThrow('alias'); } finally { env.restore(); }
    const ok = jest.replaceProperty(process, 'env', { CAMOFOX_SHARED_IDENTITY_MAP: '{"home":"id1","id1":"id1","work":"id2"}' });
    try { expect(loadConfig().sharedIdentityAliases).toEqual({ home: 'id1', id1: 'id1', work: 'id2' }); } finally { ok.restore(); }
  });

  test('mapped mode prepares an external bundle from its configured symlink and keeps the shim', async () => {
    const bundle = path.join(profile, 'bundle');
    const real = path.join(profile, 'real', 'camoufox-bin');
    await fs.mkdir(path.dirname(real), { recursive: true });
    await fs.mkdir(path.join(bundle, 'fontconfig'), { recursive: true });
    await fs.writeFile(real, '', { mode: 0o755 });
    await fs.writeFile(path.join(bundle, 'properties.json'), '{}');
    await fs.writeFile(path.join(bundle, 'version.json'), '{"version":"159.0","release":"beta.43"}');
    const configured = path.join(bundle, 'camoufox-bin');
    await fs.symlink(real, configured);
    const paired = path.join(profile, 'paired');
    await fs.writeFile(paired, '');
    const config = {
      camoufoxExecutablePath: configured, camoufoxCacheDir: path.join(profile, 'cache'),
      sharedIdentityExecutables: new Map([['id1', paired]]),
    };
    const first = await prepareEphemeralBrowser(config);
    expect(first.selected).toBe(await fs.realpath(real));
    expect(first.external.resourceDir).toBe(bundle);
    expect(first.launchPath).toBe(first.external.executablePath);
    const again = await prepareEphemeralBrowser(config, first.external);
    expect(again.external).toBe(first.external);
    const unmapped = await prepareEphemeralBrowser({ ...config, sharedIdentityExecutables: new Map() }, first.external);
    expect(unmapped).toEqual({ selected: undefined, launchPath: undefined, external: first.external });
  });

  test('mapped symlinks launch the real bundle executable', async () => {
    const paired = path.join(profile, 'paired');
    const link = path.join(profile, 'alias');
    await fs.writeFile(paired, '');
    await fs.symlink(paired, link);
    const config = { sharedIdentityExecutables: new Map([['id1', link]]) };
    const { contexts } = await launch({ config, userId: 'id1' });
    expect(contexts[0].executablePath).toBe(await fs.realpath(paired));
  });

  test('checks and prepares the same file when a directory symlink precedes ..', async () => {
    const appPath = root => path.join(root, 'Browser.app', 'Contents', 'MacOS', 'browser');
    const makeApp = async root => {
      const contents = path.join(root, 'Browser.app', 'Contents');
      await fs.mkdir(path.join(contents, 'MacOS'), { recursive: true });
      await fs.mkdir(path.join(contents, 'Resources'));
      await fs.writeFile(path.join(contents, 'Resources', 'properties.json'), '{}');
      await fs.writeFile(path.join(root, 'version.json'), '{}');
      await fs.writeFile(appPath(root), '', { mode: 0o755 });
    };
    // realpath('link/..') lands in deep/ (the default app); resolve() lands in
    // profile/ (the paired app).
    await makeApp(profile);
    await makeApp(path.join(profile, 'deep'));
    await fs.mkdir(path.join(profile, 'deep', 'inner'));
    await fs.symlink(path.join(profile, 'deep', 'inner'), path.join(profile, 'link'));
    const paired = appPath(profile);
    const config = {
      // A raw string: path.join would normalize the '..' away.
      camoufoxExecutablePath: `${profile}/link/../Browser.app/Contents/MacOS/browser`,
      camoufoxCacheDir: path.join(profile, 'cache'),
      sharedIdentityExecutables: new Map([['id1', paired]]),
    };
    await expect(prepareEphemeralBrowser(config)).rejects.toThrow('paired');
    expect(await fs.readdir(path.dirname(paired))).toEqual(['browser']);
  });

  test('a retargeted external symlink is re-prepared instead of reusing the old engine', async () => {
    const bundle = path.join(profile, 'bundle');
    await fs.mkdir(path.join(bundle, 'fontconfig'), { recursive: true });
    await fs.writeFile(path.join(bundle, 'properties.json'), '{}');
    await fs.writeFile(path.join(bundle, 'version.json'), '{"version":"159.0","release":"beta.43"}');
    const engines = ['a', 'b'].map(name => path.join(profile, name, 'camoufox-bin'));
    for (const engine of engines) {
      await fs.mkdir(path.dirname(engine), { recursive: true });
      await fs.writeFile(engine, '', { mode: 0o755 });
    }
    const configured = path.join(bundle, 'camoufox-bin');
    await fs.symlink(engines[0], configured);
    const paired = path.join(profile, 'paired');
    await fs.writeFile(paired, '');
    const config = {
      camoufoxExecutablePath: configured, camoufoxCacheDir: path.join(profile, 'cache-a'),
      sharedIdentityExecutables: new Map([['id1', paired]]),
    };
    const first = await prepareEphemeralBrowser(config);
    expect(await fs.realpath(first.launchPath)).toBe(await fs.realpath(engines[0]));
    await fs.rm(configured);
    await fs.symlink(engines[1], configured);
    const restarted = await prepareEphemeralBrowser({ ...config, camoufoxCacheDir: path.join(profile, 'cache-b') }, first.external);
    expect(restarted.external).not.toBe(first.external);
    expect(restarted.selected).toBe(await fs.realpath(engines[1]));
    expect(await fs.realpath(restarted.launchPath)).toBe(await fs.realpath(engines[1]));
  });

  const makeMacApp = async root => {
    const contents = path.join(root, 'Browser.app', 'Contents');
    await fs.mkdir(path.join(contents, 'MacOS'), { recursive: true });
    await fs.mkdir(path.join(contents, 'Resources'));
    await fs.writeFile(path.join(contents, 'Resources', 'properties.json'), '{}');
    await fs.writeFile(path.join(root, 'version.json'), '{}');
    await fs.writeFile(path.join(contents, 'MacOS', 'browser'), '', { mode: 0o755 });
    return path.join(contents, 'MacOS', 'browser');
  };

  test('a retargeted macOS app symlink prepares the new bundle with an unchanged cache', async () => {
    if (os.platform() !== 'darwin') return;
    const [a, b] = await Promise.all(['a', 'b'].map(name => makeMacApp(path.join(profile, name))));
    const paired = await makeMacApp(path.join(profile, 'paired'));
    await fs.symlink(path.join(profile, 'a'), path.join(profile, 'current'));
    const config = {
      camoufoxExecutablePath: path.join(profile, 'current', 'Browser.app', 'Contents', 'MacOS', 'browser'),
      camoufoxCacheDir: path.join(profile, 'cache'),
      sharedIdentityExecutables: new Map([['id1', paired]]),
    };
    const first = await prepareEphemeralBrowser(config);
    expect(first.launchPath).toBe(await fs.realpath(a));
    await fs.rm(path.join(profile, 'current'));
    await fs.symlink(path.join(profile, 'b'), path.join(profile, 'current'));
    const restarted = await prepareEphemeralBrowser(config, first.external);
    expect(restarted.external).not.toBe(first.external);
    expect(restarted.launchPath).toBe(await fs.realpath(b));
    await expect(fs.access(path.join(path.dirname(b), 'properties.json'))).resolves.toBeUndefined();
  });

  test('a macOS app launches the checked engine, not its retargetable symlink', async () => {
    if (os.platform() !== 'darwin') return;
    const engine = await makeMacApp(path.join(profile, 'a'));
    const paired = await makeMacApp(path.join(profile, 'paired'));
    await fs.symlink(path.join(profile, 'a'), path.join(profile, 'current'));
    const config = {
      camoufoxExecutablePath: path.join(profile, 'current', 'Browser.app', 'Contents', 'MacOS', 'browser'),
      camoufoxCacheDir: path.join(profile, 'cache'),
      sharedIdentityExecutables: new Map([['id1', paired]]),
    };
    const { launchPath: checked } = await prepareEphemeralBrowser(config);
    expect(checked).toBe(await fs.realpath(engine));
    // Retarget onto the paired app between preparation and launch.
    await fs.rm(path.join(profile, 'current'));
    await fs.symlink(path.join(profile, 'paired'), path.join(profile, 'current'));
    const options = { executablePath: config.camoufoxExecutablePath };
    await applyBrowserLaunchHooks(options, { emitAsync: async () => {} }, checked);
    expect(options.executablePath).toBe(await fs.realpath(engine));
  });

  test('a symlink retargeted onto the paired app during the checks leaves it untouched', async () => {
    if (os.platform() !== 'darwin') return;
    const engine = await makeMacApp(path.join(profile, 'a'));
    const paired = await makeMacApp(path.join(profile, 'paired'));
    const current = path.join(profile, 'current');
    await fs.symlink(path.join(profile, 'a'), current);
    // The paired-executable checks iterate this map after the default resolved,
    // so retargeting here lands between resolution and preparation.
    class RetargetingMap extends Map {
      values() {
        rmSync(current);
        symlinkSync(path.join(profile, 'paired'), current);
        return super.values();
      }
    }
    const config = {
      camoufoxExecutablePath: path.join(current, 'Browser.app', 'Contents', 'MacOS', 'browser'),
      camoufoxCacheDir: path.join(profile, 'cache'),
      sharedIdentityExecutables: new RetargetingMap([['id1', paired]]),
    };
    const { launchPath } = await prepareEphemeralBrowser(config);
    expect(launchPath).toBe(await fs.realpath(engine));
    expect(await fs.readdir(path.dirname(paired))).toEqual(['browser']);
  });

  test('an app-shaped override over a non-bundle engine is refused before any write', async () => {
    if (os.platform() !== 'darwin') return;
    const engine = path.join(profile, 'flat', 'camoufox-bin');
    await fs.mkdir(path.dirname(engine), { recursive: true });
    await fs.writeFile(engine, '', { mode: 0o755 });
    const paired = await makeMacApp(path.join(profile, 'paired'));
    const current = path.join(profile, 'current');
    const macos = path.join(current, 'Browser.app', 'Contents', 'MacOS');
    await fs.mkdir(macos, { recursive: true });
    await fs.symlink(engine, path.join(macos, 'browser'));
    // Retarget the app directory onto the paired bundle during the checks.
    class RetargetingMap extends Map {
      values() {
        rmSync(current, { recursive: true });
        symlinkSync(path.join(profile, 'paired'), current);
        return super.values();
      }
    }
    const config = {
      camoufoxExecutablePath: path.join(macos, 'browser'),
      camoufoxCacheDir: path.join(profile, 'cache'),
      sharedIdentityExecutables: new RetargetingMap([['id1', paired]]),
    };
    await expect(prepareEphemeralBrowser(config)).rejects.toThrow('app bundle path');
    expect(await fs.readdir(path.dirname(paired))).toEqual(['browser']);
  });

  test('a flat override retargeted onto the paired engine during the checks links only the checked engine', async () => {
    const bundle = path.join(profile, 'bundle');
    await fs.mkdir(path.join(bundle, 'fontconfig'), { recursive: true });
    await fs.writeFile(path.join(bundle, 'properties.json'), '{}');
    await fs.writeFile(path.join(bundle, 'version.json'), '{"version":"159.0","release":"beta.43"}');
    const engine = path.join(profile, 'a', 'camoufox-bin');
    await fs.mkdir(path.dirname(engine), { recursive: true });
    await fs.writeFile(engine, '', { mode: 0o755 });
    const paired = path.join(profile, 'paired');
    await fs.writeFile(paired, '', { mode: 0o755 });
    const configured = path.join(bundle, 'camoufox-bin');
    symlinkSync(engine, configured);
    class RetargetingMap extends Map {
      values() {
        rmSync(configured);
        symlinkSync(paired, configured);
        return super.values();
      }
    }
    const cacheDir = path.join(profile, 'cache');
    const config = {
      camoufoxExecutablePath: configured, camoufoxCacheDir: cacheDir,
      sharedIdentityExecutables: new RetargetingMap([['id1', paired]]),
    };
    const result = await prepareEphemeralBrowser(config);
    const realPaired = await fs.realpath(paired);
    const links = [];
    const walk = async dir => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const file = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) links.push(file);
        else if (entry.isDirectory()) await walk(file);
      }
    };
    await walk(cacheDir);
    await walk(path.dirname(result.launchPath));
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(await fs.realpath(link)).not.toBe(realPaired);
    expect(await fs.realpath(result.launchPath)).toBe(await fs.realpath(engine));
  });

  test('a retargeted symlink onto the paired app is rejected even with a cached preparation', async () => {
    const bundle = path.join(profile, 'bundle');
    await fs.mkdir(path.join(bundle, 'fontconfig'), { recursive: true });
    await fs.writeFile(path.join(bundle, 'properties.json'), '{}');
    await fs.writeFile(path.join(bundle, 'version.json'), '{"version":"159.0","release":"beta.43"}');
    const engine = path.join(profile, 'a', 'camoufox-bin');
    await fs.mkdir(path.dirname(engine), { recursive: true });
    await fs.writeFile(engine, '', { mode: 0o755 });
    const paired = path.join(profile, 'paired');
    await fs.writeFile(paired, '', { mode: 0o755 });
    const configured = path.join(bundle, 'camoufox-bin');
    await fs.symlink(engine, configured);
    const config = {
      camoufoxExecutablePath: configured, camoufoxCacheDir: path.join(profile, 'cache'),
      sharedIdentityExecutables: new Map([['id1', paired]]),
    };
    const first = await prepareEphemeralBrowser(config);
    await fs.rm(configured);
    await fs.symlink(paired, configured);
    await expect(prepareEphemeralBrowser(config, first.external)).rejects.toThrow('paired');
  });

  test('a default replaced by a hard link to the paired engine during the checks is rejected', async () => {
    const paired = path.join(profile, 'paired');
    const executablePath = path.join(profile, 'default');
    await fs.writeFile(paired, '');
    await fs.writeFile(executablePath, '');
    class RetargetingMap extends Map {
      values() {
        rmSync(executablePath);
        linkSync(paired, executablePath);
        return super.values();
      }
    }
    const config = { sharedIdentityExecutables: new RetargetingMap([['id1', paired]]) };
    await expect(resolveBrowserExecutable(config, undefined, executablePath)).rejects.toThrow('changed after its checks');
  });

  test('a canonical app directory swapped for a symlink to the paired app during the checks writes nothing there', async () => {
    const engine = await makeMacApp(path.join(profile, 'a'));
    const paired = await makeMacApp(path.join(profile, 'paired'));
    const pairedEntries = async () => (await fs.readdir(path.dirname(paired))).sort();
    const before = await pairedEntries();
    class RetargetingMap extends Map {
      values() {
        renameSync(path.join(profile, 'a'), path.join(profile, 'a-old'));
        symlinkSync(path.join(profile, 'paired'), path.join(profile, 'a'));
        return super.values();
      }
    }
    const config = {
      camoufoxExecutablePath: engine, camoufoxCacheDir: path.join(profile, 'cache'),
      sharedIdentityExecutables: new RetargetingMap([['id1', paired]]),
    };
    await expect(prepareEphemeralBrowser(config)).rejects.toThrow('changed after its checks');
    expect(await pairedEntries()).toEqual(before);
  });

  test('an engine replaced by a hard link to the paired engine during launch hooks is not launched', async () => {
    const paired = path.join(profile, 'paired');
    const engine = path.join(profile, 'engine');
    await fs.writeFile(paired, '', { mode: 0o755 });
    await fs.writeFile(engine, '', { mode: 0o755 });
    // The default engine (no override), as an ephemeral launch selects it.
    launchPath.mockReturnValue(engine);
    const { launchPath: selected, checked } = await prepareEphemeralBrowser({ sharedIdentityExecutables: new Map([['id1', paired]]) });
    expect(selected).toBe(await fs.realpath(engine));
    const swap = async () => { await fs.rm(engine); await fs.link(paired, engine); };
    await expect(applyBrowserLaunchHooks({}, { emitAsync: swap }, selected, checked)).rejects.toThrow('changed after its checks');
    await fs.rm(engine); await fs.writeFile(engine, '', { mode: 0o755 });
    // The persistent path revalidates after hooks too, and never launches.
    await expect(launch({
      userId: 'id2', executablePath: engine, config: { sharedIdentityExecutables: new Map([['id1', paired]]) }, emitAsync: swap,
    })).rejects.toThrow('changed after its checks');
  });

  test('an engine replaced during runtime add-on preparation is not launched', async () => {
    const paired = path.join(profile, 'paired');
    const engine = path.join(profile, 'engine');
    await fs.writeFile(paired, '');
    await fs.writeFile(engine, '');
    launchPath.mockReturnValue(engine);
    const firefox = { launchPersistentContext: jest.fn() };
    await expect(launchSharedIdentityContext(profile, {
      userId: 'id2', headed: true, extensions: [], firefox,
      visibility: { addon: path.join(profile, 'addon.xpi') },
      launchOptions: async options => ({ ...withWindowConfig(options), executablePath: engine }),
      discoverMainDisplay: testMainDisplay, os: { platform: () => 'darwin' }, getHostOS: () => 'macos',
      config: { sharedIdentityExecutables: new Map([['id1', paired]]), directIdentity },
      events: { emitAsync: async () => {} },
      prepareRuntimeAddons: async () => {
        await fs.rm(engine); await fs.link(paired, engine);
        return { args: [], firefoxUserPrefs: {}, install: async () => {}, close: async () => {} };
      },
    })).rejects.toThrow('changed after its checks');
    expect(firefox.launchPersistentContext).not.toHaveBeenCalled();
  });

  test('a rejected ephemeral override leaves the paired app untouched', async () => {
    const contents = path.join(profile, 'Browser.app', 'Contents');
    const bin = path.join(contents, 'MacOS');
    const paired = path.join(bin, 'browser');
    await fs.mkdir(bin, { recursive: true });
    await fs.mkdir(path.join(contents, 'Resources'));
    await fs.writeFile(path.join(contents, 'Resources', 'properties.json'), '{}');
    await fs.writeFile(path.join(profile, 'version.json'), '{}');
    await fs.writeFile(paired, '', { mode: 0o755 });
    const config = {
      camoufoxExecutablePath: paired, camoufoxCacheDir: profile,
      sharedIdentityExecutables: new Map([['id1', paired]]),
    };
    await expect(prepareEphemeralBrowser(config)).rejects.toThrow('paired');
    expect(await fs.readdir(bin)).toEqual(['browser']);
  });

  test('rejects a paired default for unmapped and ephemeral launches', async () => {
    const paired = path.join(profile, 'paired');
    const alias = path.join(profile, 'alias');
    await fs.writeFile(paired, '');
    await fs.symlink(paired, alias);
    const hardLink = path.join(profile, 'hard-link');
    await fs.link(paired, hardLink);
    for (const [mapped, executablePath] of [[paired, paired], [paired, alias], [alias, paired], [paired, hardLink]]) {
      const config = { sharedIdentityExecutables: new Map([['id1', mapped]]) };
      await expect(launch({ config, executablePath, userId: 'id2' })).rejects.toThrow('paired');
      await expect(resolveBrowserExecutable(config, undefined, executablePath))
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

  test('native humanization reads metadata beside a Camoucat app', async () => {
    const bin = path.join(profile, 'Camoucat.app', 'Contents', 'MacOS');
    const paired = path.join(bin, 'camoucat');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(paired, '');
    const config = { sharedIdentityExecutables: new Map([['id1', paired]]) };
    for (const enabled of [false, true]) {
      if (enabled) await fs.writeFile(path.join(profile, 'version.json'), '{"version":"159.0","release":"beta.47"}');
      const { fingerprint } = await launch({ config, userId: 'id1' });
      expect(fingerprint.map(o => o.humanize)).toEqual([enabled]);
    }
  });

  test('only mapped profiles launch the alternate copy, including activation and handoff', async () => {
    const paired = path.join(profile, 'paired');
    const executablePath = path.join(profile, 'default');
    await fs.writeFile(paired, '');
    await fs.writeFile(executablePath, '');
    const env = jest.replaceProperty(process, 'env', {
      CAMOFOX_SHARED_IDENTITY_MAP: JSON.stringify({ home: 'id1', extra: 'id2' }),
      CAMOFOX_SHARED_IDENTITY_EXECUTABLES: JSON.stringify({ home: paired }),
    });
    let config;
    try { config = loadConfig(); } finally { env.restore(); }
    for (const userId of ['id1', 'id2', 'home', 'constructor']) {
      const { contexts } = await launch({ userId, config, executablePath, warmup: true, headed: true });
      expect(contexts.map(option => option.headless)).toEqual([true, false]);
      for (const options of contexts) {
        expect(options.executablePath).toBe(await fs.realpath(userId === 'id1' ? paired : executablePath));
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
    const paired = path.join(profile, 'paired');
    const executablePath = path.join(profile, 'default');
    await fs.writeFile(paired, '');
    await fs.writeFile(executablePath, '');
    await expect(launch({
      userId: 'id2', executablePath, config: { sharedIdentityExecutables: new Map([['id1', paired]]) },
      emitAsync: async (_event, { options }) => { options.executablePath = paired; },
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

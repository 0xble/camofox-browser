import { describe, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(process.cwd(), 'scripts/camoufox-mirror-assets.sh');
const REPOSITORY = 'daijro/camoucat';
const PLATFORMS = ['lin.arm64', 'lin.x86_64', 'mac.arm64', 'mac.x86_64', 'win.i686', 'win.x86_64'];

function asset(tag, name, overrides = {}) {
  return {
    name,
    state: 'uploaded',
    size: 1000,
    digest: `sha256:${'a'.repeat(64)}`,
    browser_download_url: `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}`,
    ...overrides,
  };
}

function release({ tag = 'v159.0-beta.48', prefix = 'camoucat', assets } = {}) {
  const version = tag.slice(1);
  return {
    id: 481537740,
    tag_name: tag,
    assets: assets ?? [
      ...PLATFORMS.map((platform) => asset(tag, `${prefix}-${version}-${platform}.zip`)),
      asset(tag, 'manifest.json', { size: 393 }),
    ],
  };
}

function run(releaseJson) {
  const dir = mkdtempSync(join(tmpdir(), 'mirror-assets-'));
  const file = join(dir, 'release.json');
  writeFileSync(file, JSON.stringify(releaseJson));
  const result = spawnSync(SCRIPT, [file, REPOSITORY], { encoding: 'utf8' });
  return {
    status: result.status,
    stderr: result.stderr,
    rows: result.stdout.trim() ? result.stdout.trim().split('\n').map((line) => line.split('\t')) : [],
  };
}

describe('camoufox-mirror-assets.sh', () => {
  test('selects the renamed camoucat archives and the upstream manifest', () => {
    const { status, rows } = run(release());
    expect(status).toBe(0);
    expect(rows.map(([kind, name]) => [kind, name])).toEqual([
      ...PLATFORMS.map((platform) => ['archive', `camoucat-159.0-beta.48-${platform}.zip`]),
      ['upstream-manifest', 'manifest.json'],
    ]);
    expect(rows[0]).toEqual([
      'archive',
      'camoucat-159.0-beta.48-lin.arm64.zip',
      'https://github.com/daijro/camoucat/releases/download/v159.0-beta.48/camoucat-159.0-beta.48-lin.arm64.zip',
      '1000',
      'a'.repeat(64),
    ]);
  });

  test('still selects pre-rename camoufox archives', () => {
    const { status, rows } = run(release({ tag: 'v159.0-beta.43', prefix: 'camoufox' }));
    expect(status).toBe(0);
    expect(rows.filter(([kind]) => kind === 'archive')).toHaveLength(6);
  });

  test('accepts a release without an upstream manifest', () => {
    const { status, rows } = run(release({ assets: release().assets.filter((a) => a.name !== 'manifest.json') }));
    expect(status).toBe(0);
    expect(rows.map(([kind]) => kind)).toEqual(Array(6).fill('archive'));
  });

  test.each(['lin.i686', 'mac.i686', 'win.arm64'])('rejects the unbuilt %s platform', (platform) => {
    const { status, stderr } = run(release({ assets: [...release().assets, asset('v159.0-beta.48', `camoucat-159.0-beta.48-${platform}.zip`)] }));
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/Unexpected upstream asset name/);
  });

  test.each([
    ['no browser archives', release({ assets: [asset('v159.0-beta.48', 'manifest.json')] }), /No browser archives/],
    ['an unrelated binary', release({ assets: [...release().assets, asset('v159.0-beta.48', 'fonts-bundle-v4.tar.xz')] }), /Unexpected upstream asset name/],
    ['an unsafe name', release({ assets: [...release().assets, asset('v159.0-beta.48', '../evil.zip')] }), /Unsafe upstream asset name/],
    ['an archive from another version', release({ assets: [...release().assets, asset('v159.0-beta.48', 'camoucat-159.0-beta.47-lin.arm64.zip')] }), /is not for release/],
    ['an unknown platform', release({ assets: [...release().assets, asset('v159.0-beta.48', 'camoucat-159.0-beta.48-bsd.x86_64.zip')] }), /Unexpected upstream asset name/],
    ['mixed prefixes', release({ assets: [...release().assets, asset('v159.0-beta.48', 'camoufox-159.0-beta.48-lin.arm64.zip')] }), /mixes archive prefixes/],
    ['a missing digest', release({ assets: [asset('v159.0-beta.48', 'camoucat-159.0-beta.48-lin.arm64.zip', { digest: null })] }), /no sha256 digest/],
    ['a partial upload', release({ assets: [asset('v159.0-beta.48', 'camoucat-159.0-beta.48-lin.arm64.zip', { state: 'starter' })] }), /not fully uploaded/],
    ['a zero size', release({ assets: [asset('v159.0-beta.48', 'camoucat-159.0-beta.48-lin.arm64.zip', { size: 0 })] }), /has no size/],
    ['a foreign download URL', release({ assets: [asset('v159.0-beta.48', 'camoucat-159.0-beta.48-lin.arm64.zip', { browser_download_url: 'https://example.com/camoucat-159.0-beta.48-lin.arm64.zip' })] }), /downloads from/],
    ['an oversized release', release({ assets: [asset('v159.0-beta.48', 'camoucat-159.0-beta.48-lin.arm64.zip', { size: 11 * 1024 ** 3 })] }), /10 GiB safety limit/],
    ['a newline in a name', release({ assets: [asset('v159.0-beta.48', 'camoucat-159.0-beta.48-lin.arm64.zip\n')] }), /Unsafe upstream asset name/],
    ['a newline in a digest', release({ assets: [asset('v159.0-beta.48', 'camoucat-159.0-beta.48-lin.arm64.zip', { digest: `sha256:${'a'.repeat(64)}\n` })] }), /no sha256 digest/],
    ['an unexpected tag', release({ tag: 'font-bundle-v4', assets: [asset('font-bundle-v4', 'camoucat-font-bundle-v4-lin.arm64.zip')] }), /Unexpected release tag/],
  ])('rejects %s', (_label, releaseJson, message) => {
    const { status, stderr, rows } = run(releaseJson);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(message);
    expect(rows).toEqual([]);
  });
});

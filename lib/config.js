/**
 * Centralized environment configuration for camofox-browser.
 *
 * All process.env access is centralized here for auditability.
 * flag plugin.ts or server.js for env-harvesting (env + network in same file).
 */

import { join, dirname, isAbsolute } from 'path';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import os from 'os';
import { parseSharedIdentityExtensions } from './profile-extensions.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');

const CONFIG_PATH = join(ROOT_DIR, 'camofox.config.json');

function readCamofoxConfig(configPath = CONFIG_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** @deprecated crashReporter config moved to Cloudflare Worker relay. */
function readCrashReporterConfig() {
  return {};
}

/**
 * Parse PROXY_PORTS env var into an array of port numbers.
 * Supports range ("10001-10010") or comma-separated ("10001,10002,10003").
 * Falls back to single PROXY_PORT if PROXY_PORTS is not set.
 */
function parseProxyPorts(portsEnv, singlePort) {
  if (portsEnv) {
    if (portsEnv.includes('-')) {
      const [start, end] = portsEnv.split('-').map(s => parseInt(s.trim(), 10));
      if (!isNaN(start) && !isNaN(end) && end >= start) {
        return Array.from({ length: end - start + 1 }, (_, i) => start + i);
      }
    }
    const parsed = portsEnv.split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n));
    if (parsed.length > 0) return parsed;
  }
  if (singlePort) {
    const p = parseInt(singlePort, 10);
    if (!isNaN(p)) return [p];
  }
  return [];
}

function inferProxyStrategy(explicitStrategy) {
  if (explicitStrategy) return explicitStrategy;
  return 'round_robin';
}

function parsePositiveTimeoutMs(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallback;
}

function camoufoxCacheDir(env = process.env) {
  const home = os.homedir();
  if (process.platform === 'darwin') return join(home, 'Library', 'Caches', 'camoufox');
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return join(base, 'camoufox', 'camoufox', 'Cache');
  }
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'camoufox');
}

function camoufoxExecutablePath(env = process.env) {
  return (
    env.CAMOUFOX_EXECUTABLE ||
    env.CAMOUFOX_EXECUTABLE_PATH ||
    env.CAMOFOX_EXECUTABLE_PATH ||
    ''
  ).trim();
}

function normalizeInteractiveMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return ['off', 'desktop', 'novnc', 'auto'].includes(mode) ? mode : 'off';
}

function parseSharedIdentityAliases(value) {
  if (!value) return {};
  let aliases;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') return {};
    aliases = Object.fromEntries(Object.entries(parsed)
      .filter(([alias, userId]) => typeof alias === 'string' && alias && typeof userId === 'string' && userId));
  } catch {
    return {};
  }
  // Routes normalize once and the window opener normalizes again, so a target
  // that is itself an alias for a different identity would open another profile.
  if (Object.values(aliases).some(id => Object.hasOwn(aliases, id) && aliases[id] !== id)) {
    throw new Error('Shared identity aliases must not resolve to another alias');
  }
  return aliases;
}

function sharedExecutables(value, aliases) {
  const paths = new Map();
  if (value === undefined) return paths;
  const entries = JSON.parse(value);
  if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
      new Set(Object.values(aliases)).size !== Object.keys(aliases).length) {
    throw new Error('Invalid shared identity executable mapping');
  }
  for (const [alias, executable] of Object.entries(entries)) {
    if (!Object.hasOwn(aliases, alias) || typeof executable !== 'string' || !isAbsolute(executable)) {
      throw new Error('Expected a configured shared identity and absolute executable path');
    }
    paths.set(aliases[alias], executable);
  }
  return paths;
}

const IDENTITY_COLOR = /^#[0-9a-fA-F]{6}$/;

/** Alias to brand hex from CAMOFOX_IDENTITY_COLORS. Invalid JSON or entries are dropped. */
function parseIdentityColors(value) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed)
      .filter(([alias, hex]) => typeof alias === 'string' && alias && typeof hex === 'string' && IDENTITY_COLOR.test(hex))
      .map(([alias, hex]) => [alias, hex.toLowerCase()]));
  } catch {
    return {};
  }
}
function normalizeProxyProtocol(value) {
  const protocol = String(value || 'http').trim().toLowerCase().replace(/:$/, '');
  if (!['http', 'https', 'socks4', 'socks5'].includes(protocol)) {
    throw new Error('PROXY_PROTOCOL must be http, https, socks4, or socks5');
  }
  return protocol;
}

function parseIdleMinutes(value, fallback) {
  if (value === undefined || !/^\d+$/.test(String(value))) return fallback;
  const minutes = Number(value);
  return Number.isSafeInteger(minutes) ? minutes : fallback;
}

function directBrowserIdentity(env = process.env) {
  const locale = String(env.CAMOFOX_LOCALE || '').trim();
  const timezoneId = String(env.CAMOFOX_TIMEZONE || '').trim();
  if (!locale && !timezoneId) return null;
  if (!locale || !timezoneId) {
    throw new Error('CAMOFOX_LOCALE and CAMOFOX_TIMEZONE must be set together for direct browser identity');
  }
  try {
    Intl.getCanonicalLocales(locale);
  } catch {
    throw new Error('CAMOFOX_LOCALE must be a valid BCP 47 locale');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezoneId });
  } catch {
    throw new Error('CAMOFOX_TIMEZONE must be a valid IANA timezone');
  }
  return { locale, timezoneId };
}

const FINGERPRINT_OS_VALUES = new Set(['windows', 'macos', 'linux']);

// Camoufox fingerprints follow the host OS by default. Linux fingerprints are
// rare among real visitors and some bot managers reject them, so containers
// can opt into a more common desktop OS.
function fingerprintOs(env = process.env) {
  const value = String(env.CAMOFOX_OS || '').trim().toLowerCase();
  if (!value) return null;
  if (!FINGERPRINT_OS_VALUES.has(value)) {
    throw new Error('CAMOFOX_OS must be windows, macos, or linux');
  }
  return value;
}

function loadConfig({ configPath = CONFIG_PATH } = {}) {
  const sharedIdentityAliases = parseSharedIdentityAliases(process.env.CAMOFOX_SHARED_IDENTITY_MAP);
  const identityColors = parseIdentityColors(process.env.CAMOFOX_IDENTITY_COLORS);
  const externalCamoufoxExecutable = camoufoxExecutablePath();
  const configuredSessionTimeoutMs = parseInt(process.env.SESSION_TIMEOUT_MS, 10);
  // 0 disables session expiry (sessions never expire); unset falls back to the default.
  const sessionTimeoutMs = Number.isNaN(configuredSessionTimeoutMs) ? 600000 : configuredSessionTimeoutMs;
  const configuredBrowserIdleTimeoutMs = parseInt(process.env.BROWSER_IDLE_TIMEOUT_MS, 10);
  // 0 disables idle browser shutdown; unset falls back to the default.
  const browserIdleTimeoutMs = Number.isNaN(configuredBrowserIdleTimeoutMs) ? 300000 : configuredBrowserIdleTimeoutMs;
  const headedIdleReleaseMinRaw = process.env.CAMOFOX_HEADED_IDLE_RELEASE_MIN;
  const hiddenTabIdleMinRaw = process.env.CAMOFOX_HIDDEN_TAB_IDLE_MIN;
  const hiddenSessionIdleMinRaw = process.env.CAMOFOX_HIDDEN_SESSION_IDLE_MIN;
  const headedIdleReleaseMin = parseIdleMinutes(headedIdleReleaseMinRaw, 30);
  const hiddenTabIdleMin = parseIdleMinutes(hiddenTabIdleMinRaw, 30);
  // Shared identities multiplex independent tasks; hidden abandoned pages must
  // release capacity promptly. An explicit setting (including 0) still wins.
  const sharedTabIdleMin = parseIdleMinutes(hiddenTabIdleMinRaw, 5);
  const hiddenSessionIdleMin = parseIdleMinutes(hiddenSessionIdleMinRaw, 120);
  const shutdownTimeoutMs = parsePositiveTimeoutMs(process.env.CAMOFOX_SHUTDOWN_TIMEOUT_MS, 45000);
  const fileConfig = readCamofoxConfig(configPath);
  const configuredNewPageTimeoutMs = Number(fileConfig.newPageTimeoutMs);
  const newPageTimeoutMs = Number.isFinite(configuredNewPageTimeoutMs) && configuredNewPageTimeoutMs > 0
    ? configuredNewPageTimeoutMs
    : 10000;
  const configuredSharedIdentityOpenTimeoutMs = Number(fileConfig.sharedIdentityOpenTimeoutMs);
  const sharedIdentityOpenTimeoutMs = Number.isFinite(configuredSharedIdentityOpenTimeoutMs)
    && configuredSharedIdentityOpenTimeoutMs > 0 && configuredSharedIdentityOpenTimeoutMs <= 2147483647
    ? configuredSharedIdentityOpenTimeoutMs : 60000;
  const configuredInteractiveMode = process.env.CAMOFOX_INTERACTIVE || fileConfig.interactive?.mode;
  const interactiveMode = normalizeInteractiveMode(configuredInteractiveMode);
  const directIdentity = directBrowserIdentity();
  return {
    port: parseInt(process.env.CAMOFOX_PORT || process.env.PORT || '9377', 10),
    bindHost: (process.env.CAMOFOX_BIND_HOST || '').trim(),
    nodeEnv: process.env.NODE_ENV || 'development',
    flyMachineId: process.env.FLY_MACHINE_ID || '',
    flyAppName: process.env.FLY_APP_NAME || '',
    flyApiToken: process.env.FLY_API_TOKEN || '',
    adminKey: process.env.CAMOFOX_ADMIN_KEY || '',
    apiKey: process.env.CAMOFOX_API_KEY || '',
    accessKey: (process.env.CAMOFOX_ACCESS_KEY || '').trim(),
    evaluateMaxBodySize: process.env.CAMOFOX_EVALUATE_MAX_BODY_SIZE || '1mb',
    cookiesDir: process.env.CAMOFOX_COOKIES_DIR || join(os.homedir(), '.camofox', 'cookies'),
    uploadsDir: process.env.CAMOFOX_UPLOADS_DIR || join(os.homedir(), '.camofox', 'uploads'),
    profileDir: process.env.CAMOFOX_PROFILE_DIR || join(os.homedir(), '.camofox', 'profiles'),
    tracesDir: process.env.CAMOFOX_TRACES_DIR || join(os.homedir(), '.camofox', 'traces'),
    tracesMaxBytes: parseInt(process.env.CAMOFOX_TRACES_MAX_BYTES || String(50 * 1024 * 1024), 10),
    tracesTtlHours: parseInt(process.env.CAMOFOX_TRACES_TTL_HOURS || '24', 10),
    handlerTimeoutMs: parseInt(process.env.HANDLER_TIMEOUT_MS) || 30000,
    sharedIdentityOpenTimeoutMs,
    tabLockTimeoutMs: parseInt(process.env.TAB_LOCK_TIMEOUT_MS) || 35000,
    shutdownTimeoutMs,
    newPageTimeoutMs,
    maxConcurrentPerUser: parseInt(process.env.MAX_CONCURRENT_PER_USER) || 3,
    sessionTimeoutMs,
    tabInactivityMs: parseInt(process.env.TAB_INACTIVITY_MS) || 300000,
    maxSessions: parseInt(process.env.MAX_SESSIONS) || 50,
    maxTabsPerSession: parseInt(process.env.MAX_TABS_PER_SESSION) || 10,
    maxTabsGlobal: parseInt(process.env.MAX_TABS_GLOBAL) || 50,
    navigateTimeoutMs: parseInt(process.env.NAVIGATE_TIMEOUT_MS) || 30000,
    buildrefsTimeoutMs: parseInt(process.env.BUILDREFS_TIMEOUT_MS) || 12000,
    browserIdleTimeoutMs,
    headedIdleReleaseMin,
    hiddenTabIdleMin,
    sharedTabIdleMin,
    hiddenSessionIdleMin,
    nativeMemRestartThresholdMb: parseInt(process.env.NATIVE_MEM_RESTART_THRESHOLD_MB) || 300,
    browserRssRestartThresholdMb: parseInt(process.env.BROWSER_RSS_RESTART_THRESHOLD_MB) || 1500,
    camoufoxExecutablePath: externalCamoufoxExecutable,
    camoufoxCacheDir: camoufoxCacheDir(),
    prometheusEnabled: process.env.PROMETHEUS_ENABLED === '1' || process.env.PROMETHEUS_ENABLED === 'true',
    disableDefaultAddons: process.env.CAMOFOX_DISABLE_DEFAULT_ADDONS === '1' || process.env.CAMOFOX_DISABLE_DEFAULT_ADDONS === 'true',
    interactiveMode,
    // Existing installations that never set a mode retain named-identity handoff.
    sharedIdentityHeadlessOnly: String(configuredInteractiveMode ?? '').trim().toLowerCase() === 'off',
    // Opaque native Hermes userIds. The optional map lets a local launcher use
    // a human alias while resolving it to the exact same server-visible ID.
    sharedIdentityAliases,
    // Optional brand hex per alias. Unmapped aliases keep the palette slot.
    identityColors,
    sharedIdentityExecutables: sharedExecutables(process.env.CAMOFOX_SHARED_IDENTITY_EXECUTABLES, sharedIdentityAliases),
    sharedIdentityNames: [...new Set([
      ...(Object.values(sharedIdentityAliases)),
      ...(process.env.CAMOFOX_SHARED_IDENTITIES || '').split(',').map(value => value.trim()).filter(Boolean),
    ])],
    sharedProfileDir: process.env.CAMOFOX_SHARED_PROFILE_DIR || join(os.homedir(), '.camofox', 'shared-profiles'),
    // Pinned, checksummed Firefox extensions per shared identity. Empty keeps
    // the prior behavior: no extension files are written to any profile.
    sharedIdentityExtensions: parseSharedIdentityExtensions(
      process.env.CAMOFOX_SHARED_IDENTITY_EXTENSIONS, sharedIdentityAliases,
      (level, msg, fields) => console.error(JSON.stringify({ level, msg, ...fields })),
    ),
    directIdentity,
    fingerprintOs: fingerprintOs(),
    proxy: {
    strategy: inferProxyStrategy(process.env.PROXY_STRATEGY || ''),
    protocol: normalizeProxyProtocol(process.env.PROXY_PROTOCOL),
    providerName: process.env.PROXY_PROVIDER || 'decodo',
    host: process.env.PROXY_HOST || '',
    port: process.env.PROXY_PORT || '',
    ports: parseProxyPorts(process.env.PROXY_PORTS, process.env.PROXY_PORT),
    username: process.env.PROXY_USERNAME || '',
    password: process.env.PROXY_PASSWORD || '',
    backconnectHost: process.env.PROXY_BACKCONNECT_HOST || '',
    backconnectPort: parseInt(process.env.PROXY_BACKCONNECT_PORT || '7000', 10),
    country: process.env.PROXY_COUNTRY || '',
    state: process.env.PROXY_STATE || '',
    city: process.env.PROXY_CITY || '',
    zip: process.env.PROXY_ZIP || '',
    sessionDurationMinutes: parseInt(process.env.PROXY_SESSION_DURATION_MINUTES || '10', 10),
  },
    pluginEnv: {
      ENABLE_VNC: process.env.ENABLE_VNC,
    },
    // Env vars forwarded to the server subprocess
    serverEnv: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: process.env.NODE_ENV,
      CAMOFOX_BIND_HOST: process.env.CAMOFOX_BIND_HOST,
      CAMOFOX_ADMIN_KEY: process.env.CAMOFOX_ADMIN_KEY,
      CAMOFOX_API_KEY: process.env.CAMOFOX_API_KEY,
      CAMOFOX_ACCESS_KEY: process.env.CAMOFOX_ACCESS_KEY,
      CAMOFOX_EVALUATE_MAX_BODY_SIZE: process.env.CAMOFOX_EVALUATE_MAX_BODY_SIZE,
      CAMOFOX_COOKIES_DIR: process.env.CAMOFOX_COOKIES_DIR,
      CAMOFOX_UPLOADS_DIR: process.env.CAMOFOX_UPLOADS_DIR,
      CAMOFOX_TRACES_DIR: process.env.CAMOFOX_TRACES_DIR,
      CAMOFOX_TRACES_MAX_BYTES: process.env.CAMOFOX_TRACES_MAX_BYTES,
      CAMOFOX_TRACES_TTL_HOURS: process.env.CAMOFOX_TRACES_TTL_HOURS,
      CAMOFOX_DISABLE_DEFAULT_ADDONS: process.env.CAMOFOX_DISABLE_DEFAULT_ADDONS,
      CAMOFOX_HEADED_IDLE_RELEASE_MIN: headedIdleReleaseMinRaw,
      CAMOFOX_HIDDEN_TAB_IDLE_MIN: hiddenTabIdleMinRaw,
      CAMOFOX_HIDDEN_SESSION_IDLE_MIN: hiddenSessionIdleMinRaw,
      CAMOFOX_INTERACTIVE: process.env.CAMOFOX_INTERACTIVE,
      CAMOFOX_SHARED_IDENTITY_MAP: process.env.CAMOFOX_SHARED_IDENTITY_MAP,
      CAMOFOX_SHARED_IDENTITY_EXECUTABLES: process.env.CAMOFOX_SHARED_IDENTITY_EXECUTABLES,
      CAMOFOX_IDENTITY_COLORS: process.env.CAMOFOX_IDENTITY_COLORS,
      CAMOFOX_SHARED_IDENTITY_EXTENSIONS: process.env.CAMOFOX_SHARED_IDENTITY_EXTENSIONS,
      CAMOFOX_LOCALE: process.env.CAMOFOX_LOCALE,
      CAMOFOX_TIMEZONE: process.env.CAMOFOX_TIMEZONE,
      CAMOFOX_OS: process.env.CAMOFOX_OS,
      NAVIGATE_TIMEOUT_MS: process.env.NAVIGATE_TIMEOUT_MS,
      CAMOFOX_SHUTDOWN_TIMEOUT_MS: process.env.CAMOFOX_SHUTDOWN_TIMEOUT_MS,
      CAMOUFOX_EXECUTABLE: process.env.CAMOUFOX_EXECUTABLE,
      CAMOUFOX_EXECUTABLE_PATH: process.env.CAMOUFOX_EXECUTABLE_PATH,
      CAMOFOX_EXECUTABLE_PATH: process.env.CAMOFOX_EXECUTABLE_PATH,
      PROXY_STRATEGY: process.env.PROXY_STRATEGY,
      PROXY_PROTOCOL: process.env.PROXY_PROTOCOL,
      PROXY_PROVIDER: process.env.PROXY_PROVIDER,
      PROXY_HOST: process.env.PROXY_HOST,
      PROXY_PORT: process.env.PROXY_PORT,
      PROXY_PORTS: process.env.PROXY_PORTS,
      PROXY_USERNAME: process.env.PROXY_USERNAME,
      PROXY_PASSWORD: process.env.PROXY_PASSWORD,
      PROXY_BACKCONNECT_HOST: process.env.PROXY_BACKCONNECT_HOST,
      PROXY_BACKCONNECT_PORT: process.env.PROXY_BACKCONNECT_PORT,
      PROXY_COUNTRY: process.env.PROXY_COUNTRY,
      PROXY_STATE: process.env.PROXY_STATE,
      PROXY_CITY: process.env.PROXY_CITY,
      PROXY_ZIP: process.env.PROXY_ZIP,
      PROXY_SESSION_DURATION_MINUTES: process.env.PROXY_SESSION_DURATION_MINUTES,
      ENABLE_VNC: process.env.ENABLE_VNC,
      VNC_RESOLUTION: process.env.VNC_RESOLUTION,
      VNC_PASSWORD: process.env.VNC_PASSWORD,
      VIEW_ONLY: process.env.VIEW_ONLY,
      VNC_PORT: process.env.VNC_PORT,
      NOVNC_PORT: process.env.NOVNC_PORT,
      VNC_BIND: process.env.VNC_BIND,
      VNC_RFB_BIND: process.env.VNC_RFB_BIND,
    },
    // Crash reporter (opt-in, reports sent to Cloudflare Worker relay)
    crashReportEnabled:   process.env.CAMOFOX_CRASH_REPORT_ENABLED !== 'false',
    crashReportUrl:       process.env.CAMOFOX_CRASH_REPORT_URL || '',
    crashReportRepo:      process.env.CAMOFOX_CRASH_REPORT_REPO,
    crashReportRateLimit: parseInt(process.env.CAMOFOX_CRASH_REPORT_RATE_LIMIT, 10) || 10,
    crashReporterConfig:  readCrashReporterConfig(),
    sentryDsn: process.env.SENTRY_DSN || '',
  };
}

function windowsProcessEnvironment() {
  const env = {};
  for (const key of ['COMSPEC', 'ComSpec', 'SystemRoot', 'SystemDrive', 'WINDIR', 'Path', 'PATHEXT', 'TEMP', 'TMP', 'PSModulePath']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export { loadConfig, readCamofoxConfig, directBrowserIdentity, windowsProcessEnvironment };

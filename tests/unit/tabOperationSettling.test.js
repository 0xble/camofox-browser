import { jest } from '@jest/globals';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import vm from 'node:vm';
import { applySharedTabHandoff, settleHumanReservation, humanReservationPending } from '../../lib/shared-tab-handoff.js';
import { handleTabTimeout } from '../../lib/tab-timeout.js';

const source = fs.readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
// Source-sliced fixtures must fail at the marker, not inside the VM, when
// server.js is renamed/reordered. Every slice below goes through this guard.
function countOccurrences(text, marker) {
  let count = 0, at = text.indexOf(marker);
  while (at !== -1) { count++; at = text.indexOf(marker, at + marker.length); }
  return count;
}
function sliceBetweenMarkers(text, startMarker, endMarker, { sourceName = 'server.js', endExtra = 0, uniqueEnd = false } = {}) {
  const fail = detail => { throw new Error(`sliceBetweenMarkers: ${detail} in ${sourceName}`); };
  const startCount = countOccurrences(text, startMarker);
  if (startCount === 0) fail(`start marker ${JSON.stringify(startMarker)} not found`);
  if (startCount > 1) fail(`start marker ${JSON.stringify(startMarker)} is not unique (${startCount} occurrences)`);
  if (uniqueEnd) {
    const endCount = countOccurrences(text, endMarker);
    if (endCount > 1) fail(`end marker ${JSON.stringify(endMarker)} is not unique (${endCount} occurrences)`);
  }
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker, start + startMarker.length);
  if (end === -1) {
    const anywhere = text.indexOf(endMarker);
    if (anywhere !== -1 && anywhere < start) fail(`end marker ${JSON.stringify(endMarker)} precedes start marker ${JSON.stringify(startMarker)}`);
    fail(`end marker ${JSON.stringify(endMarker)} not found after start marker ${JSON.stringify(startMarker)}`);
  }
  if (end <= start) fail(`end marker ${JSON.stringify(endMarker)} precedes start marker ${JSON.stringify(startMarker)}`);
  return text.slice(start, end + endExtra);
}
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture() {
  const owners = new Map(['A', 'B', 'other-identity'].map(id => [id, { tabState: {} }]));
  const box = {
    AsyncLocalStorage, setTimeout, clearTimeout, settleHumanReservation, humanReservationPending,
    tabLockTimeoutsTotal: { inc() {} }, refreshTabLockQueueDepth() {},
    TAB_LOCK_TIMEOUT_MS: 1000, HANDLER_TIMEOUT_MS: 10, ABANDONED_TAB_TIMEOUT_MS: 1000,
    findTabOwner: id => owners.get(id), isTabLockQueueTimeout: () => false,
    handleTimedOutTab: jest.fn(async () => ({ destroyed: false })),
    latestAgentTabId: () => null,
  };
  vm.runInNewContext(sliceBetweenMarkers(source, 'class TabLock {', 'function findTabOwner(tabId)', { uniqueEnd: true }) +
    ';globalThis.run = withTabLock; globalThis.timeout = withTimeout; globalThis.wheel = nativeWheel; globalThis.human = humanControlledTabs; globalThis.locks = tabLocks;', box);
  box.owners = owners;
  box.enableRecovery = () => {
    Object.assign(box, {
      handleTabTimeout, TAB_LIVENESS_TIMEOUT_MS: 10, MAX_CONSECUTIVE_TIMEOUTS: 3, log() {},
      destroyUnresponsiveTab: jest.fn(async (_session, id) => {
        owners.delete(id);
        box.locks.get(id)?.drain();
        box.locks.delete(id);
        return true;
      }),
    });
    vm.runInNewContext(sliceBetweenMarkers(source, 'async function handleTimedOutTab(', 'function requestTimeoutMs(', { uniqueEnd: true }), box);
    for (const owner of owners.values()) {
      owner.session = {};
      owner.tabState.page = { evaluate: jest.fn(async () => { throw new Error('unresponsive'); }) };
    }
  };
  return box;
}
const busy = { code: 'tab_busy', statusCode: 503, retryable: true, recovery: 'retry' };

test.each([false, true])('timed-out work refuses retries and handoff until it settles (reject=%s)', async rejects => {
  const f = fixture();
  const slow = deferred();
  const events = [];
  const first = f.run('A', async () => {
    await slow.promise;
    events.push(f.human.has('A') ? 'stale-human-mutation' : 'old-mutation');
  }).catch(error => error);
  await turn();
  const queued = f.run('A', async () => events.push('queued-mutation')).catch(error => error);
  expect(await first).toMatchObject({ code: 'operation_timeout', message: expect.stringContaining('Work may still be running') });
  expect(await queued).toMatchObject(busy);
  await expect(f.run('A', async () => events.push('retry-mutation'))).rejects.toMatchObject(busy);
  const handoff = () => f.run('A', async () => { f.human.add('A'); events.push('human-handoff'); }, 10, { allowHumanControl: true });
  await expect(handoff()).rejects.toMatchObject(busy);
  expect(f.locks.get('A').active).toBe(true);
  await expect(f.run('B', async () => 42)).resolves.toBe(42);
  await expect(f.run('other-identity', async () => 43)).resolves.toBe(43);
  if (rejects) slow.reject(new Error('late browser failure'));
  else slow.resolve();
  await turn();
  await handoff();
  await turn();
  expect(events).toEqual(rejects ? ['human-handoff'] : ['old-mutation', 'human-handoff']);
  expect(f.locks.get('A').active).toBe(false);
});

test('native timeout keeps the page open until the input settles', async () => {
  const f = fixture(); f.enableRecovery();
  const mouse = deferred(), continuation = jest.fn();
  const first = f.run('A', async () => {
    await f.timeout(mouse.promise, 1, 'native mouse move', 'native_input_timeout');
    continuation();
  }, 100);
  // Closing the page while Juggler switches to it wedges native input for the
  // whole browser, so the tab settles like any other timed-out work.
  await expect(first).rejects.toMatchObject({ code: 'operation_timeout', statusCode: 503, recovery: 'retry' });
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  expect(f.owners.has('A')).toBe(true);
  expect(f.locks.get('A').settling).toBe(true);
  await expect(f.run('A', async () => 42)).rejects.toMatchObject(busy);
  await expect(f.run('B', async () => 43)).resolves.toBe(43);
  mouse.resolve(); await turn();
  expect(continuation).not.toHaveBeenCalled();
  await expect(f.run('A', async () => 42)).resolves.toBe(42);
});

test('repeated retries never close a page whose native input is still settling', async () => {
  const f = fixture(); f.enableRecovery();
  const mouse = deferred();
  await expect(f.run('A', () => f.timeout(mouse.promise, 1, 'native mouse move', 'native_input_timeout'), 100))
    .rejects.toMatchObject({ code: 'operation_timeout' });
  // The page fails liveness for the same reason its input stalled, so the
  // stuck-tab streak must not reach it while that input is pending.
  for (let i = 0; i < 5; i++) await expect(f.run('A', async () => 42)).rejects.toMatchObject(busy);
  expect(f.owners.get('A').tabState.page.evaluate).not.toHaveBeenCalled();
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  expect(f.locks.get('A').settling).toBe(true);
  mouse.resolve(); await turn();
  await expect(f.run('A', async () => 42)).resolves.toBe(42);
  expect(f.locks.get('A').nativeInputSettling).toBe(false);
});

test('native input that never settles still retires at the abandoned ceiling', async () => {
  const f = fixture(); f.enableRecovery();
  f.ABANDONED_TAB_TIMEOUT_MS = 30;
  await expect(f.run('A', () => f.timeout(new Promise(() => {}), 1, 'native mouse move', 'native_input_timeout'), 100))
    .rejects.toMatchObject({ code: 'operation_timeout' });
  for (let i = 0; i < 3; i++) await expect(f.run('A', async () => 42)).rejects.toMatchObject(busy);
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(f.destroyUnresponsiveTab).toHaveBeenCalledWith(expect.anything(), 'A', 'abandoned_operation', undefined);
});

test('native timeout reports a confirmed rescue on the same tab as a human handoff', async () => {
  const f = fixture(); f.enableRecovery();
  const mouse = deferred();
  const first = f.run('A', async () => {
    f.human.add('A');
    await f.timeout(mouse.promise, 1, 'native mouse move', 'native_input_timeout');
  }, 100, { allowHumanControl: true });
  await expect(first).rejects.toMatchObject({ code: 'human_handoff_required', statusCode: 409, recovery: 'human_handoff' });
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  expect(f.owners.has('A')).toBe(true);
  mouse.resolve(); await turn();
});

test.each([
  ['vanished', f => f.owners.delete('A')],
  ['replaced', f => f.owners.set('A', { session: {}, tabState: { page: {} } })],
])('native timeout on a tab that %s without a rescue reports it destroyed, not a handoff', async (_label, change) => {
  const f = fixture(); f.enableRecovery();
  const mouse = deferred();
  const first = f.run('A', async () => {
    change(f);
    await f.timeout(mouse.promise, 1, 'native mouse move', 'native_input_timeout');
  }, 100);
  await expect(first).rejects.toMatchObject({ code: 'tab_destroyed', statusCode: 410, recovery: 'create_new_tab' });
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  mouse.resolve(); await turn();
});

test('native timeout on a page already shown to a human (identity open) becomes a handoff, not teardown', async () => {
  const f = fixture(); f.enableRecovery();
  const owner = f.owners.get('A');
  owner.session.sharedIdentity = true;
  owner.session.visibility = { isPageVisible: page => page === owner.tabState.page };
  const mouse = deferred();
  const first = f.run('A', async () => {
    await f.timeout(mouse.promise, 1, 'native mouse move', 'native_input_timeout');
  }, 100);
  await expect(first).rejects.toMatchObject({ code: 'human_handoff_required', statusCode: 409, recovery: 'human_handoff' });
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  expect(f.human.has('A')).toBe(true);
  expect(owner.tabState.handoff).toBe('human');
  mouse.resolve(); await turn();
});

test('native timeout waits for an in-flight human handoff and leaves the tab settling if that rescue fails', async () => {
  const f = fixture(); f.enableRecovery();
  const owner = f.owners.get('A');
  const visible = deferred();
  owner.tabState.page.isClosed = () => false;
  // The click is already wedged when the human rescue starts.
  const mouse = deferred();
  const first = f.run('A', async () => {
    await f.timeout(mouse.promise, 30, 'native mouse move', 'native_input_timeout');
  }, 200).catch(error => error);
  await turn();
  const handoff = applySharedTabHandoff({
    tabId: 'A', handoff: 'human', tabState: owner.tabState, humanControlledTabs: f.human,
    session: { visibility: { open: () => visible.promise, isVisible: () => false } },
  }).catch(error => error);
  expect(f.human.has('A')).toBe(true); // provisional reservation
  await new Promise(resolve => setTimeout(resolve, 60)); // native deadline passes mid-rescue
  visible.reject(new Error('native unavailable'));
  expect(await handoff).toMatchObject({ message: 'native unavailable' });
  expect(await first).toMatchObject({ code: 'operation_timeout', statusCode: 503, recovery: 'retry' });
  expect(f.human.has('A')).toBe(false);
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  expect(f.locks.get('A').settling).toBe(true);
  mouse.resolve(); await turn();
});

test('nested timeout retains the actual mouse operation after the route promise rejects', async () => {
  const f = fixture();
  const mouse = deferred();
  const first = f.run('A', async () => {
    await f.timeout(mouse.promise, 1, 'native mouse move');
    throw new Error('unreachable');
  }, 100);
  await expect(first).rejects.toThrow('native mouse move timed out');
  await expect(f.run('A', async () => 42)).rejects.toMatchObject(busy);
  mouse.resolve();
  await turn();
  await expect(f.run('A', async () => 42)).resolves.toBe(42);
});

test('outer timeout also retains nested work started by a late continuation', async () => {
  const f = fixture();
  const before = deferred(), mouse = deferred();
  const first = f.run('A', async () => {
    await before.promise;
    await f.timeout(mouse.promise, 1, 'native mouse down');
  }).catch(error => error);
  expect(await first).toMatchObject({ code: 'operation_timeout' });
  before.resolve();
  await new Promise(resolve => setTimeout(resolve, 5));
  await expect(f.run('A', async () => 42)).rejects.toMatchObject(busy);
  mouse.resolve();
  await turn();
  await expect(f.run('A', async () => 42)).resolves.toBe(42);
});

test('settling navigation remains active but never blocks another tab', async () => {
  const f = fixture();
  const navigation = deferred();
  await expect(f.run('A', () => navigation.promise, 1, { navigation: true })).rejects.toMatchObject({ code: 'operation_timeout' });
  expect(f.locks.get('A').active).toBe(true);
  await expect(f.run('B', async () => 'independent')).resolves.toBe('independent');
  navigation.resolve();
  await turn();
  await expect(f.run('A', async () => 'recovered')).resolves.toBe('recovered');
});

test('the actual handoff route cannot report human control before stale work finishes', async () => {
  const f = fixture();
  const slow = deferred(), events = [];
  const tabState = { page: { isClosed: () => false, bringToFront: async () => events.push('focused') } };
  const session = { sharedIdentity: true };
  let handler;
  Object.assign(f, {
    app: { post: (_path, fn) => { handler = fn; } }, normalizeUserId: String, CONFIG: {},
    sessions: new Map([['identity', session]]), findTab: () => ({ tabState }),
    applySharedTabHandoff, log() {},
    handleRouteError: (error, _req, res) => res.status(error.statusCode).json({ code: error.code }),
  });
  vm.runInNewContext(sliceBetweenMarkers(source, "app.post('/tabs/:tabId/handoff'", '\n});', { endExtra: 5 }), f);
  const handoff = async () => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    await handler({ params: { tabId: 'A' }, body: { userId: 'identity', handoff: 'human' } }, res);
    return res;
  };
  await expect(f.run('A', async () => { await slow.promise; events.push('old-mutation'); })).rejects.toMatchObject({ code: 'operation_timeout' });
  expect(await handoff()).toMatchObject({ statusCode: 503, body: { code: 'tab_busy' } });
  expect(f.human.has('A')).toBe(false);
  slow.resolve();
  await turn();
  expect(await handoff()).toMatchObject({ statusCode: 200, body: { handoff: 'human', focused: true } });
  await turn();
  expect(events).toEqual(['old-mutation', 'focused']);
  expect(f.human.has('A')).toBe(true);
});


test('settling refusals reach failed-liveness recovery without running a newer operation', async () => {
  const f = fixture();
  f.enableRecovery();
  const old = deferred(), newer = jest.fn();
  const original = jest.fn(() => old.promise);
  await expect(f.run('A', original, 1)).rejects.toMatchObject({ code: 'operation_timeout' });
  expect(original).toHaveBeenCalledTimes(1);
  await expect(f.run('A', newer)).rejects.toMatchObject(busy);
  await expect(f.run('A', newer)).rejects.toMatchObject({ code: 'tab_destroyed', statusCode: 410, recovery: 'create_new_tab' });
  expect(newer).not.toHaveBeenCalled();
  expect(f.destroyUnresponsiveTab).toHaveBeenCalledTimes(1);
  await expect(f.run('B', async () => 42)).resolves.toBe(42);
  old.resolve();
  await turn();
});

test('a settling refusal observed after settlement cannot count or destroy newer work', async () => {
  const f = fixture();
  f.enableRecovery();
  const old = deferred(), refusal = deferred(), newer = jest.fn();
  await expect(f.run('A', () => old.promise, 1)).rejects.toMatchObject({ code: 'operation_timeout' });
  const lock = f.locks.get('A');
  jest.spyOn(lock, 'acquire').mockImplementationOnce(() => refusal.promise);
  const retry = f.run('A', newer);
  old.resolve();
  await turn();
  expect(lock.settling).toBe(false);
  f.owners.get('A').tabState.consecutiveTimeouts = 2;
  refusal.reject(Object.assign(new Error('Previous operation was settling'), busy));
  await expect(retry).rejects.toMatchObject(busy);
  expect(f.owners.get('A').tabState.consecutiveTimeouts).toBe(2);
  expect(f.owners.get('A').tabState.page.evaluate).not.toHaveBeenCalled();
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  expect(newer).not.toHaveBeenCalled();
});

test.each(['retired', 'replaced'])('an acquired but not resumed %s lock refuses stale work', async state => {
  const f = fixture(), operation = jest.fn();
  const result = f.run('A', operation);
  const lock = f.locks.get('A');
  if (state === 'retired') lock.drain();
  else f.owners.set('A', { tabState: {}, session: {} });
  await expect(result).rejects.toMatchObject({ code: 'tab_destroyed', statusCode: 410 });
  expect(operation).not.toHaveBeenCalled();
});

test('stale detached continuation cannot release a newer lock holder a second time', async () => {
  const f = fixture();
  const old = deferred(), current = deferred();
  let detached;
  await expect(f.run('A', async () => {
    const resume = AsyncLocalStorage.snapshot();
    detached = () => resume(() => f.timeout(Promise.resolve(), 100, 'detached work'));
    await old.promise;
  }, 1)).rejects.toMatchObject({ code: 'operation_timeout' });
  const release = jest.spyOn(f.locks.get('A'), 'release');
  old.resolve();
  await turn();
  expect(release).toHaveBeenCalledTimes(1);
  const newer = f.run('A', () => current.promise, 1000);
  await turn();
  await detached();
  let overlapped = false;
  const queued = f.run('A', async () => { overlapped = true; }, 1000);
  await turn();
  try {
    expect(release).toHaveBeenCalledTimes(1);
    expect(overlapped).toBe(false);
    expect(f.locks.get('A').active).toBe(true);
  } finally {
    current.resolve();
    await Promise.all([newer, queued]);
  }
});

test('responsive settling survives repeated and concurrent retries, then releases once', async () => {
  const f = fixture();
  f.enableRecovery();
  const owner = f.owners.get('A'), probe = deferred(), old = deferred();
  owner.tabState.page.evaluate.mockImplementation(() => probe.promise);
  await expect(f.run('A', () => old.promise, 1)).rejects.toMatchObject({ code: 'operation_timeout' });
  await expect(f.run('A', jest.fn())).rejects.toMatchObject(busy);
  const retries = Array.from({ length: 4 }, () => f.run('A', jest.fn()).catch(error => error));
  await turn();
  probe.resolve(1);
  expect(await Promise.all(retries)).toEqual(expect.arrayContaining([expect.objectContaining(busy)]));
  expect(owner.tabState.page.evaluate).toHaveBeenCalledTimes(1);
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  expect(f.locks.get('A').settling).toBe(true);
  old.resolve();
  await turn();
  await expect(f.run('A', async () => 42)).resolves.toBe(42);
});

test('retiring cleanup refuses new work and preserves a replacement during page close', async () => {
  const f = fixture();
  const close = deferred(), old = deferred();
  const oldOwner = f.owners.get('A');
  const group = new Map([['A', oldOwner.tabState]]);
  const session = { tabGroups: new Map([['group', group]]) };
  oldOwner.session = session;
  Object.assign(f, {
    findTab: () => ({ tabState: group.get('A'), group, listItemId: 'group' }),
    safePageClose: () => close.promise, clearTabDownloads: async () => {}, log() {}, quarantinePage() {},
    refreshActiveTabsGauge() {}, tabsDestroyedTotal: { labels: () => ({ inc() {} }) },
    pluginEvents: { emit() {} },
  });
  vm.runInNewContext(sliceBetweenMarkers(source, 'async function destroyUnresponsiveTab(', '\n/**') + ';globalThis.destroy = destroyUnresponsiveTab;', f);
  await expect(f.run('A', () => old.promise, 1)).rejects.toMatchObject({ code: 'operation_timeout' });
  const destroying = f.destroy(session, 'A', 'test', 'identity');
  old.resolve();
  await turn();
  await expect(f.run('A', jest.fn())).rejects.toMatchObject({ code: 'tab_destroyed', statusCode: 410 });
  const replacement = { page: {} };
  group.set('A', replacement);
  f.owners.set('A', { session, tabState: replacement });
  f.locks.delete('A');
  f.human.add('A');
  const holder = deferred();
  const running = f.run('A', () => holder.promise, 1000, { allowHumanControl: true });
  await turn();
  const currentLock = f.locks.get('A');
  close.resolve();
  expect(await destroying).toBe(false);
  expect(group.get('A')).toBe(replacement);
  expect(f.locks.get('A')).toBe(currentLock);
  expect(currentLock.active).toBe(true);
  expect(f.human.has('A')).toBe(true);
  holder.resolve();
  await running;
});

test('late settlement and detached work cannot release a replacement tab lock', async () => {
  const f = fixture();
  const old = deferred(), replacement = deferred();
  let detached;
  await expect(f.run('A', async () => {
    const resume = AsyncLocalStorage.snapshot();
    detached = () => resume(() => f.timeout(Promise.resolve(), 100, 'detached'));
    await old.promise;
  }, 1)).rejects.toMatchObject({ code: 'operation_timeout' });
  const retired = f.locks.get('A');
  retired.drain();
  f.locks.delete('A');
  f.owners.set('A', { tabState: {}, session: {} });
  const running = f.run('A', () => replacement.promise, 1000);
  await turn();
  const current = f.locks.get('A');
  const release = jest.spyOn(current, 'release');
  old.resolve();
  await turn();
  await detached();
  expect(current.active).toBe(true);
  expect(release).not.toHaveBeenCalled();
  replacement.resolve();
  await running;
});

describe('sliceBetweenMarkers fixture guard', () => {
  const fixtureSource = 'START body END';

  test('missing start marker fails explicitly, naming the marker and source', () => {
    expect(() => sliceBetweenMarkers(fixtureSource, 'MISSING_START', 'END', { sourceName: 'fixture-source' }))
      .toThrow('sliceBetweenMarkers: start marker "MISSING_START" not found in fixture-source');
  });

  test('missing end marker fails explicitly, naming the marker and source', () => {
    expect(() => sliceBetweenMarkers(fixtureSource, 'START', 'MISSING_END', { sourceName: 'fixture-source' }))
      .toThrow('sliceBetweenMarkers: end marker "MISSING_END" not found after start marker "START" in fixture-source');
  });

  test('reversed markers fail explicitly instead of slicing an empty/wrong span', () => {
    expect(() => sliceBetweenMarkers('END body START', 'START', 'END', { sourceName: 'fixture-source' }))
      .toThrow('sliceBetweenMarkers: end marker "END" precedes start marker "START" in fixture-source');
  });

  test('a duplicate start marker fails explicitly where uniqueness is assumed', () => {
    expect(() => sliceBetweenMarkers('START START END', 'START', 'END', { sourceName: 'fixture-source' }))
      .toThrow('sliceBetweenMarkers: start marker "START" is not unique (2 occurrences) in fixture-source');
  });

  test('a valid span slices exactly between the markers', () => {
    expect(sliceBetweenMarkers(fixtureSource, 'START', 'END')).toBe('START body ');
  });
});

test('a stalled native wheel is fenced like a stalled click', async () => {
  const f = fixture(); f.enableRecovery();
  const wheel = deferred();
  const page = { mouse: { wheel: jest.fn(() => wheel.promise) } };
  await expect(f.run('A', () => f.wheel(page, 0, 500, 1), 100))
    .rejects.toMatchObject({ code: 'operation_timeout', statusCode: 503, recovery: 'retry' });
  expect(f.locks.get('A').nativeInputSettling).toBe(true);
  // Retries must not reach the failed-liveness close while the wheel is pending.
  for (let i = 0; i < 5; i++) await expect(f.run('A', async () => 42)).rejects.toMatchObject(busy);
  expect(f.owners.get('A').tabState.page.evaluate).not.toHaveBeenCalled();
  expect(f.destroyUnresponsiveTab).not.toHaveBeenCalled();
  wheel.resolve(); await turn();
  await expect(f.run('A', async () => 42)).resolves.toBe(42);
  expect(f.locks.get('A').nativeInputSettling).toBe(false);
  expect(page.mouse.wheel).toHaveBeenCalledWith(0, 500);
});

test('every server wheel goes through the native input fence', () => {
  const bare = source.match(/mouse\.wheel\(/g) || [];
  expect(bare).toHaveLength(1); // only inside nativeWheel
  expect(source.match(/nativeWheel\(tabState\.page,/g)).toHaveLength(3);
});

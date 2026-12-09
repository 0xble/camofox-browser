import { execFile } from 'node:child_process';
import { isQuarantinedPage, quarantinePage } from './page-registry.js';
import { withRequestDeadline } from './request-deadline.js';
import { promisify } from 'node:util';
import os from 'node:os';
import { findBrowserPid, snapshotDarwinProcesses } from './darwin-processes.js';

const VISIBILITY_OPERATION_TIMEOUT_MS = 12000;
const HIDDEN_PAGE_RECONCILE_INTERVAL_MS = 50;
const run = promisify(execFile);
const LSAPPINFO_OPTIONS = {
  timeout: 3000,
  killSignal: 'SIGKILL',
  maxBuffer: 65536,
  env: { PATH: '/usr/bin:/bin', HOME: os.homedir() },
};
const SCRIPT = `ObjC.import('AppKit');function run(argv){
  let app=$.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
  const turn=()=>$.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  for(let attempt=0;attempt<10&&(!app||app.isNil());attempt++){
    turn();app=$.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
  }
  if(!app||app.isNil()||app.terminated)throw Error('identity application is not running');
  const hidden=argv[1]==='hide';
  let activated=false;
  if(!hidden&&argv[1]!=='read'){app.unhide;try{activated=Boolean(app.activateWithOptions(0));}catch{}}
  for(let attempt=0;attempt<(hidden?30:10)&&(Boolean(app.hidden)!==hidden||(!hidden&&!Boolean(app.active)));attempt++){
    if(hidden&&!Boolean(app.hidden))app.hide;turn();
  }
  return JSON.stringify({hidden:Boolean(app.hidden),active:Boolean(app.active),activated});
}`;

function parseLsappinfoState(info, front) {
  const firstLine = String(info).trim().split('\n', 1)[0] || '';
  const asn = firstLine.match(/ASN:[^\s]+/)?.[0]?.replace(/:$/, '') || null;
  const frontAsn = String(front).trim().match(/ASN:[^\s]+/)?.[0]?.replace(/:$/, '') || null;
  return {
    asn,
    hidden: /\(hidden\)\s*$/.test(firstLine),
    active: Boolean(asn && frontAsn && asn === frontAsn),
  };
}

async function readLsappinfoState(pid, execute, signal) {
  const options = { ...LSAPPINFO_OPTIONS, ...(signal ? { signal } : {}) };
  const [{ stdout: info }, { stdout: front }] = await Promise.all([
    execute('/usr/bin/lsappinfo', ['info', `#${pid}`], options),
    execute('/usr/bin/lsappinfo', ['front'], options),
  ]);
  const result = parseLsappinfoState(info, front);
  if (!result.asn) throw new Error('identity application is not registered with Launch Services');
  return { hidden: result.hidden, active: result.active };
}

async function waitForLsappinfoHidden(pid, execute, signal) {
  const deadline = Date.now() + 1500;
  while (true) {
    const result = await readLsappinfoState(pid, execute, signal);
    if (result.hidden) return result;
    if (Date.now() >= deadline) throw new Error('identity application hide was not confirmed');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export async function setDarwinAppHidden(pid, hidden, { execute = run, readOnly = false, signal } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid identity browser pid');
  if (readOnly || hidden) {
    if (hidden && !readOnly) {
      await execute('/usr/bin/lsappinfo', ['send', 'hideRequest', '-asn', `#${pid}`], {
        ...LSAPPINFO_OPTIONS, ...(signal ? { signal } : {}),
      });
      return waitForLsappinfoHidden(pid, execute, signal);
    }
    const result = await readLsappinfoState(pid, execute, signal);
    if (typeof result.hidden !== 'boolean') throw new Error('invalid identity visibility readback');
    return result;
  }
  const { stdout } = await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCRIPT, String(pid), readOnly ? 'read' : hidden ? 'hide' : 'show'], {
    timeout: 3000, killSignal: 'SIGKILL', ...(signal ? { signal } : {}), maxBuffer: 65536, env: { PATH: '/usr/bin:/bin', HOME: os.homedir() },
  });
  const result = JSON.parse(stdout);
  if (typeof result.hidden !== 'boolean') throw new Error('invalid identity visibility readback');
  return result;
}

// Each persistent identity has its own application process. AppKit hide/unhide
// keeps its live tabs and form state while reserving visibility for explicit
// human handoff.
export function createDarwinIdentityVisibility(profilePath, { rootPid = process.pid,
  snapshot = snapshotDarwinProcesses, setHidden = setDarwinAppHidden, timeoutMs = VISIBILITY_OPERATION_TIMEOUT_MS,
  readState = pid => setDarwinAppHidden(pid, false, { readOnly: true }) } = {}) {
  const visible = new Map([[0, { windowId: 0 }]]);
  let unconfirmed = false;
  const openingPages = new Set();
  const pendingPageCreations = new Set();
  const abandonedCleanupPages = new WeakSet();
  let pending = Promise.resolve(), nativePending = Promise.resolve(), visibilityEpoch = new AbortController();
  let requestedHidden = true;
  let pendingFocus = null;

  function browserPid() {
    const processes = snapshot();
    const pid = processes && findBrowserPid(rootPid, processes, profilePath);
    if (!pid) throw new Error('no single owned identity browser process for visibility change');
    return pid;
  }

  function enqueue(work) {
    const epoch = visibilityEpoch.signal;
    const next = pending.then(() => withRequestDeadline(signal => {
      const combined = AbortSignal.any([signal, epoch]);
      combined.throwIfAborted();
      return work(combined);
    }, timeoutMs, 'identity visibility operation'));
    pending = next.catch(() => {});
    return next;
  }
  function change(hidden, signal) {
    const next = nativePending.then(() => changeNow(hidden, signal));
    nativePending = next.catch(() => {});
    return next;
  }
  async function changeNow(hidden, signal) {
    signal.throwIfAborted();
    // Resolve ownership afresh, so a stale/reused PID cannot affect another app.
    requestedHidden = hidden;
    const result = await setHidden(browserPid(), hidden, { signal });
    signal.throwIfAborted();
    if (result.hidden) visible.clear();
    else visible.set(0, { windowId: 0 });
    if (result.hidden !== hidden) throw new Error('identity application visibility change was not confirmed');
    // A matching readback confirms the native state this call just issued.
    unconfirmed = false;
    return { visible: !hidden, focused: !hidden && result.active === true };
  }
  let activeRescue = null;
  function nativeRescue(page) {
    openingPages.add(page);
    unconfirmed = true;
    if (!activeRescue) {
      // Invalidate browser-dependent work before opening a fresh visibility queue.
      // Old IPC may settle later; its signal fences every subsequent native effect.
      // Concurrent rescues coalesce onto this one instead of aborting its epoch:
      // they all want the same identity shown, and superseding would fail the
      // first caller (and roll back its handoff) even though the app is shown.
      visibilityEpoch.abort(Object.assign(new Error('Visibility superseded by native human rescue'), { code: 'request_timeout', statusCode: 503 }));
      visibilityEpoch = new AbortController();
      const epoch = visibilityEpoch.signal;
      activeRescue = withRequestDeadline(async deadlineSignal => {
        const signal = AbortSignal.any([deadlineSignal, epoch]);
        signal.throwIfAborted();
        await change(false, signal);
        // App visibility is confirmed, not this tab's placement or exclusive control.
        return { visible: true, focused: false, targetUnconfirmed: true, operationMayStillBeRunning: true };
      }, timeoutMs, 'native identity rescue');
      // New work waits for rescue, never for the abandoned Juggler promise.
      pending = activeRescue.catch(() => {});
      const clear = () => { activeRescue = null; };
      activeRescue.then(clear, clear);
    }
    const rescue = activeRescue;
    return (async () => {
      try {
        if (isQuarantinedPage(page)) throw Object.assign(new Error('Tab was destroyed'), { code: 'tab_destroyed', statusCode: 410 });
        const result = await rescue;
        if (isQuarantinedPage(page)) throw Object.assign(new Error('Tab was destroyed'), { code: 'tab_destroyed', statusCode: 410 });
        return result;
      } finally { openingPages.delete(page); }
    })();
  }
  function reconcileLateWindow() {
    enqueue(async signal => {
      if (requestedHidden) await change(true, signal);
    }).catch(() => { unconfirmed = true; });
  }

  async function createHiddenPage(context, signal) {
    let finished = false;
    const rehide = (async () => {
      while (!finished) {
        await change(true, signal);
        if (finished) break;
        await new Promise(resolve => setTimeout(resolve, HIDDEN_PAGE_RECONCILE_INTERVAL_MS));
      }
    })();
    try {
      return await context.newPage();
    } finally {
      finished = true;
      await rehide;
    }
  }

  async function closeAbandonedPage(page) {
    if (abandonedCleanupPages.has(page)) return;
    abandonedCleanupPages.add(page);
    quarantinePage(page);
    try { await page.close({ runBeforeUnload: false }); }
    catch { /* The browser may already have closed the late page. */ }
  }

  return {
    visible,
    isVisible: () => unconfirmed || visible.size > 0,
    refresh() {
      return enqueue(async signal => {
        try {
          const state = await readState(browserPid());
          signal.throwIfAborted();
          if (typeof state?.hidden !== 'boolean') throw new Error('native visibility readback unavailable');
          if (state.hidden) visible.clear();
          else visible.set(0, { windowId: 0 });
          unconfirmed = false;
        } catch (error) {
          if (!signal.aborted) unconfirmed = true;
          throw error;
        }
      });
    },
    isPageVisible: page => openingPages.has(page) || unconfirmed || visible.size > 0,
    capability: () => ({ sameContextHandoff: true, mode: 'app-hidden', scope: 'identity', failedWindows: 0 }),
    isManagedPage: () => false,
    async shouldRegisterUIPage(page) {
      for (const state of pendingPageCreations) {
        if (!state.abandoned) continue;
        const createdPage = state.page || await state.creation.catch(() => null);
        if (createdPage !== page) continue;
        void closeAbandonedPage(page);
        return false;
      }
      return !page.isClosed() && !isQuarantinedPage(page);
    },
    async attach(context) {
      await enqueue(async signal => { await change(true, signal); });
    },
    newPage(context) {
      return enqueue(async signal => {
        const wasVisible = visible.size > 0;
        unconfirmed = true;
        const state = { page: null, creation: null, abandoned: false };
        pendingPageCreations.add(state);
        const abandon = () => {
          state.abandoned = true;
          if (state.page) void closeAbandonedPage(state.page);
          reconcileLateWindow();
        };
        signal.addEventListener('abort', abandon, { once: true });
        if (signal.aborted) abandon();
        state.creation = Promise.resolve().then(() => wasVisible ? context.newPage() : createHiddenPage(context, signal));
        state.creation.then(page => { state.page = page; }, () => {});
        try {
          const page = await state.creation;
          state.page = page;
          if (signal.aborted) await closeAbandonedPage(page);
          signal.throwIfAborted();
          if (!wasVisible) await change(true, signal);
          else unconfirmed = false;
          return page;
        } finally {
          signal.removeEventListener('abort', abandon);
          pendingPageCreations.delete(state);
        }
      });
    },
    open(page, { nativeOnly = false } = {}) {
      if (nativeOnly || pendingFocus) return nativeRescue(page);
      const epoch = visibilityEpoch;
      openingPages.add(page);
      return enqueue(async signal => {
        const check = () => {
          signal.throwIfAborted();
          if (page.isClosed?.() || isQuarantinedPage(page)) throw Object.assign(new Error('Tab was destroyed'), { code: 'tab_destroyed', statusCode: 410 });
        };
        check();
        unconfirmed = true;
        const visibility = await change(false, signal);
        check();
        pendingFocus = page;
        try { await page.bringToFront(); }
        finally {
          pendingFocus = null;
          if (signal.aborted) reconcileLateWindow();
        }
        check();
        return visibility;
      }).catch(error => {
        if (error.code !== 'request_timeout' || epoch !== visibilityEpoch || isQuarantinedPage(page)) throw error;
        return nativeRescue(page);
      }).finally(() => openingPages.delete(page));
    },
    release({ keep = [] } = {}) {
      return enqueue(async signal => {
        if (keep.some(page => !page.isClosed() && !isQuarantinedPage(page))) return false;
        const wasVisible = unconfirmed || visible.size > 0;
        await change(true, signal);
        return wasVisible;
      });
    },
    close() {},
  };
}

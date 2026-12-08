import { execFile } from 'node:child_process';
import { isQuarantinedPage } from './page-registry.js';
import { withRequestDeadline } from './request-deadline.js';
import { promisify } from 'node:util';
import os from 'node:os';
import { findBrowserPid, snapshotDarwinProcesses } from './darwin-processes.js';

const VISIBILITY_OPERATION_TIMEOUT_MS = 12000;
const run = promisify(execFile);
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

export async function setDarwinAppHidden(pid, hidden, { execute = run, readOnly = false, signal } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid identity browser pid');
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
  let pending = Promise.resolve();

  function browserPid() {
    const processes = snapshot();
    const pid = processes && findBrowserPid(rootPid, processes, profilePath);
    if (!pid) throw new Error('no single owned identity browser process for visibility change');
    return pid;
  }

  // AppKit can still hide or reveal the identity while an issued Firefox
  // command is stuck. Never issue another Firefox command over the stuck one.
  let browserInFlight = false;
  let requestedHidden = true;
  function enqueue(work) {
    const next = pending.then(() => withRequestDeadline(work, timeoutMs, 'identity visibility operation'));
    pending = next.catch(() => {});
    return next;
  }

  async function browserCall(signal, work) {
    if (browserInFlight) throw Object.assign(new Error('Identity browser operation is still settling'), { statusCode: 503, code: 'tab_busy' });
    browserInFlight = true;
    try {
      return await work();
    } finally {
      browserInFlight = false;
      // Firefox may have raised a window as its late operation finished.
      // Reconcile against the latest native handoff or release in queue order.
      if (signal.aborted) {
        enqueue(async nextSignal => {
          if (requestedHidden) await change(true, nextSignal);
        }).catch(() => { unconfirmed = true; });
      }
    }
  }

  async function change(hidden, signal) {
    signal.throwIfAborted();
    requestedHidden = hidden;
    const result = await setHidden(browserPid(), hidden, { signal });
    signal.throwIfAborted();
    if (result.hidden) visible.clear();
    else visible.set(0, { windowId: 0 });
    if (result.hidden !== hidden) throw new Error('identity application visibility change was not confirmed');
    unconfirmed = false;
    return { visible: !hidden, focused: !hidden && result.active === true };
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
    async shouldRegisterUIPage(page) { return !page.isClosed(); },
    async attach(context) {
      await enqueue(async signal => { await change(true, signal); });
    },
    newPage(context) {
      return enqueue(async signal => {
        const wasVisible = visible.size > 0;
        unconfirmed = true;
        const page = await browserCall(signal, () => context.newPage());
        if (signal.aborted) await page.close().catch(() => {});
        signal.throwIfAborted();
        if (!wasVisible) await change(true, signal);
        else unconfirmed = false;
        return page;
      });
    },
    open(page, { nativeOnly = false } = {}) {
      openingPages.add(page);
      return enqueue(async signal => {
        try {
          if (isQuarantinedPage(page)) throw Object.assign(new Error('Tab was destroyed'), { code: 'tab_destroyed', statusCode: 410 });
          unconfirmed = true;
          const visibility = await change(false, signal);
          signal.throwIfAborted();
          const rescue = nativeOnly || browserInFlight;
          if (!rescue) {
            await browserCall(signal, () => page.bringToFront());
            signal.throwIfAborted();
          }
          return rescue ? { ...visibility, targetUnconfirmed: true, operationMayStillBeRunning: true } : visibility;
        } finally {
          openingPages.delete(page);
        }
      });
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

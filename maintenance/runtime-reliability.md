# Runtime reliability maintenance

Read the [root contract](../MAINTENANCE.md) first. This support file is required
on every maintenance run and is not independently enrolled or scheduled. Resolve
all recorded paths and run commands from the repository root.

## Update rule

Compare upstream session teardown, periodic cleanup, and snapshot ref handling
with each repair below. Adopt an upstream equivalent only when its recorded
regression passes against the same failure mode, then retire the local repair.

### CAMOFOX-006: runtime reliability repairs

- **Status:** Active.
- **Upstream checked:** `jo-inc/camofox-browser` master `39c82094` (2026-10-04)
  still has each original behavior. Related closed issue #7162 covers a
  shutdown-time persistence race, not the timer race below.

#### Single session teardown

- **Behavior:** `closeSession()` routes every caller through
  `lib/session-close.js` `closeSessionOnce()`, so the session-expiry timer and
  the tab reaper (which both select an idle session in the same tick) share one
  teardown. The persistence plugin checkpoints once, during
  `session:destroying`, while the context is alive. A rejected close (for
  example an aborted headed transition) can be retried. Both timers also skip
  sessions already marked `_closing`.
- **Evidence:** before the fix, every idle expiry of `hermes_51df174154` logged
  `storage state persisted` (`session_timeout`) followed 20-40 ms later by
  `failed to persist storage state ... has been closed` (129 warnings).
- **Surfaces:** `server.js` (`closeSession`, expiry and reaper timers),
  `lib/session-close.js`, `tests/unit/sessionClose.test.js`.
- **Regression:** `NODE_OPTIONS=--experimental-vm-modules npx jest tests/unit/sessionClose.test.js tests/unit/sessionDestroyingEvent.test.js plugins/persistence`.
- **Rollback:** revert the repair commit. Persisted state is unaffected.
- **Retire when:** upstream serializes concurrent session closes.

#### Bounded session close

- **Behavior:** `teardownEphemeralSession()` in `lib/session-close.js` bounds
  every step of a non-shared session close at 10 s: the `session:destroying`
  checkpoint, `tracing.stop`, and `context.close()`. When the context does not
  close in time, each page is closed with `runBeforeUnload: false` and its own
  2 s bound. The session and its tab groups are always removed from the
  registry, and timeouts log `session close step timed out` or
  `session context close unconfirmed; closed pages individually`. Rejection is
  not proof of closure: only a fulfilled close, a public close event, or a
  closed-state readback confirms disposal. Unconfirmed rejected closes use the
  same bounded page fallback and abandoned-context retries as timed-out closes.
- **Evidence:** on 2026-10-09 `hermes_51df174154` logged `session expired` at
  01:57:20Z with no `storage state persisted` after it, while its tab
  `78b10665` had a content process at 100% CPU. The `session_timeout`
  checkpoint only logged at 02:40:24Z, seconds after that process was killed,
  so the teardown was blocked inside the checkpoint (`storageState()` evaluates
  in every page) for 43 minutes, with `context.close()` unbounded behind it.
  `_closing` stopped the timers from retrying, and at 02:09Z `getSession`
  replaced the stuck session, which left its context tracked by nothing.
- **Surfaces:** `server.js` (`closeSessionNow`), `lib/session-close.js`,
  `tests/unit/sessionCloseBounded.test.js`.
- **Regression:** `NODE_OPTIONS=--experimental-vm-modules npx jest tests/unit/sessionCloseBounded.test.js`.
- **Rollback:** revert the repair commit.
- **Retire when:** upstream bounds ephemeral session teardown.

#### Idle tabs in non-shared sessions

- **Behavior:** the 60 s idle sweep also closes non-shared tabs whose agent has
  been inactive for `CAMOFOX_HIDDEN_TAB_IDLE_MIN` (default 30, `0` disables),
  even while the session stays alive through a sibling tab. It reuses the
  shared-identity rules in `lib/idle-tabs.js` (`tabClosable`): never the most
  recent tab, nor a tab with an active or queued lock, a page lease, a download
  or a human handoff. Activity is any `/tabs/:tabId` request, or a tool call
  counted since the previous sweep.
- **Surfaces:** `server.js` (activity middleware, idle sweep interval),
  `lib/idle-tabs.js`, `tests/unit/idleTabs.test.js`.
- **Regression:** `NODE_OPTIONS=--experimental-vm-modules npx jest tests/unit/idleTabs.test.js`.
- **Rollback:** set `CAMOFOX_HIDDEN_TAB_IDLE_MIN=0` to disable all idle-tab
  cleanup, or revert the repair commit.
- **Retire when:** upstream closes idle tabs inside live sessions.

#### Shared hidden/parked tabs and managed popups

- **Behavior:** a shared tab's `lastAgentActivityAt` controls eligibility, not
  whether its browser process is headed or the desktop keyboard/mouse is idle.
  The 60 s sweep and cap admission both reclaim verified hidden/parked tabs
  after five minutes by default, oldest eligible first at the cap.
  `CAMOFOX_HIDDEN_TAB_IDLE_MIN` overrides that shared default, including `0`
  to disable cleanup. Ordinary non-shared tabs retain their 30-minute default.
  The most recent tab, visible/handed-off windows, unknown visibility, active
  or queued locks, creation leases and downloads remain protected. Visibility,
  activity and transition fences are rechecked after asynchronous native reads.
  Parking refresh resolves the current Firefox window and reads its already
  bound native number; it never binds, moves or resizes a window. Managed
  popups are located against their classification-parked window at
  registration (bounded, fire-and-forget), with one bounded, per-page-deduped
  locate retry inside cleanup; a hung evaluate, timeout or ambiguity fails
  closed for that page only. Unbound,
  missing, ambiguous or non-parked native geometry fails closed.
  Managed popups use the same task registry and safety checks as their opener;
  background page events and passive tab lists do not renew agent activity.
  Visible-window release still uses the independent desktop HID policy.
- **Root cause:** both shared cleanup paths required 30 minutes of system-wide
  HID inactivity merely because a context was headed, even when its windows
  were parked. Continuous desktop use indefinitely deferred otherwise idle
  tabs and popups; the orphan reaper only handles untracked pages.
- **Surfaces:** `server.js` (`recycleIdleSharedTab`, `cleanIdleSharedSessions`),
  `lib/config.js`, `lib/shared-identity-visibility.js`,
  `tests/unit/sharedIdleVisibility.test.js`, `tests/unit/headedSharedTabRecycling.test.js`,
  `tests/unit/idleConfig.test.js`, `tests/e2e/sharedIdleTabs.test.js`.
- **Regression:** `node --test tests/unit/headedSharedTabRecycling.test.js`;
  `npm run test:unit`; `npm run test:plugins`; relevant disposable-server e2e
  suites `sharedIdleTabs`, `sharedPersistentLifecycle`, `sharedIdentityVisibility`.
  Use scratch HOME/TMPDIR and `CAMOFOX_DISABLE_DEFAULT_ADDONS=1`.
- **Rollback:** set `CAMOFOX_HIDDEN_TAB_IDLE_MIN=0` to disable idle-tab cleanup,
  or revert this repair. No native-window binding, parking uniqueness,
  exact-origin matching or identity-wide serialization changes.
- **Retire when:** upstream supplies equivalent per-page visibility/activity
  safety and these regressions pass.

#### Idle Reclamation During Context Acquisition

- **Behavior:** both idle-shutdown admission checks and the idle memory-pressure
  sweep treat the existing `sessionCreations` map as active work. An ordinary or
  shared context can be acquiring before it appears in `sessions`, so an armed
  idle timer must recheck that map before closing the browser. Failed acquisition
  releases its marker and permits normal idle reclamation again. This adds no
  identity lock or queue. Explicit administrative stop, disconnect and process
  shutdown retain their existing close authority.
- **Surfaces:** `server.js` (`scheduleBrowserIdleShutdown`, idle memory-pressure
  interval), `tests/unit/idleShutdown.test.js`.
- **Regression:** `NODE_OPTIONS=--experimental-vm-modules npx jest --runInBand --forceExit --runTestsByPath tests/unit/idleShutdown.test.js tests/unit/memoryPressure.test.js`.
  The lifecycle tests evaluate the actual server functions with deferred ordinary
  and shared acquisition. They cover old timers, both pressure thresholds,
  successful and rejected acquisition, true-idle reclamation, explicit close
  authority and passive health. The same tests also support Node's focused runner.
- **Upstream checked:** `jo-inc/camofox-browser` master
  `39c82094013480b373df6600d44c7f036f58356e` (2026-10-26) still checks only
  published sessions in both idle paths. No released equivalent was found in the
  related lifecycle work checked during preflight.
- **Rollback:** revert this repair. No persisted state or configuration changes.
- **Retire when:** upstream excludes in-flight acquisition from both idle browser
  reclamation paths and the same regressions pass.

#### Page retirement and terminal recovery

A close timeout is not evidence that a page stopped. Quarantine the object before
any asynchronous retirement work, clear its last-used reference, retire its
registered state, and reject it at registration, lock entry, focus, visibility,
handoff and restoration selection. A headed transition's final deadline fence
must precede the destructive lock drain; no later deadline may skip context close.
Session publication must also follow its final fence so pending restoration stays
retryable. Terminal shutdown/restart/disconnect/admin-stop supersedes cancellable
preparation, bounds cookie reads and pending closes, and still attempts every
owned context without letting late preparation touch a replacement. A terminal
lifecycle generation also cancels already-running open/relaunch continuations;
manager-owned unpublished contexts remain part of terminal cleanup's inventory,
and acquisitions arriving after that generation must close their exact context.

Retirement/reselection audit inventory:

| Path | Required guard |
| --- | --- |
| Single-tab and task-group DELETE | Quarantine before downloads/close; clear last-used; fence queued operations. |
| Abandoned/unresponsive and generic crash destruction | Exact ownership; missing owner is a no-op; retire before bounded close. |
| Capacity recycling | Shared safe-close boundary retires outgoing objects even on rejection or timeout. |
| Shared idle-tab close and ephemeral idle sweep | Retire/drain old lock; an unconfirmed close cannot poison identityBusy forever. |
| Late/aborted new-page cleanup | Quarantine before injected/default close; context events cannot adopt late pages. |
| Dead-page navigation replacement and snapshot eviction | Retire outgoing object before ID replacement or asynchronous close. |
| Shared delete/expiry/dead-context/headed transition | Final fence before destructive drain; quarantine registered and context pages. |
| Ephemeral teardown/fallback/abandoned-context sweep | Retire every known page; track unconfirmed context closes without page resurrection. |
| Shutdown/restart/disconnect/admin stop | Fence old preparation; bound cookies/close; still attempt all contexts and browser finalization. |
| Session publication/pending URL restoration | Fence before publication; preserve pending URL on failure; filter retired blank pages. |
| Registry replacement and popup adoption | Both registration entrypoints reject quarantine; replacement retires outgoing object; old-context events cannot adopt it. |
| Parked/legacy/app-hidden acquisition | Filter requested/last-used/context selections and recheck after asynchronous focus/visibility. |
| Manager focus and native/parked visibility | Reject quarantine before focusing/showing, including retirement while queued. |
| Human/agent handoff and release restoration | Reject retired target; filter protected/last-used/fallback selections. |
| Launch/fallback/browser self-test | Only unpublished contexts; unconfirmed launch close retains profile ownership and blocks relaunch. |

Regressions: `abandonedTab`, `retirementFences`, `unavailableIdentityRecovery`,
`sharedIdentityHidden`, `newPageRecovery`, `sessionCloseBounded`, plus the existing
page-registry, transition-deadline, expiry and handoff suites. Exercise unconfirmed
close rather than assuming a fulfilled close means the page is gone.

#### Settling timed-out tab operations

- **Behavior:** a route timeout is not browser cancellation. The existing tab
  lock stays active until its route continuation and nested `withTimeout`
  browser promises settle. Queued and new actions, including human handoff,
  receive retryable `503 tab_busy` instead of overlapping abandoned work.
  Snapshot work uses the same boundary because proxy recovery can navigate.
  Snapshot capture is refused with `409 tab_handed_off` until control returns
  to the agent. Snapshot queue/handler timeouts use the same timeout policy.
  Sibling tabs remain independent. Settling refusals feed the existing 3-timeout
  streak: a failed bounded liveness probe retires only that exact tab and returns
  `410 tab_destroyed`, `recovery=create_new_tab`. Concurrent retries do not
  duplicate probes or cleanup. Healthy, navigating, human-controlled, settled
  or replacement targets are preserved during the grace period. Every abandoned
  lock has a separate 30 s settling ceiling, measured from the route returning
  with pending browser work. No retry is required, and liveness probes cannot
  extend it. At the ceiling the exact old lock is retired before bounded page
  closure, then the tab is removed and callers must create a new tab. The old
  page is quarantined from all registration paths even when closure cannot be
  confirmed, so it cannot acquire a fresh tab ID and overlap abandoned work.
  Both parked and legacy handoff selection exclude it before opening or focusing
  a page, including requested-tab, last-used and context-page fallbacks. Download
  file cleanup cannot retain the lock or keep its identity busy. Normal settlement
  and explicit close cancel the timer. If a human handoff defers recovery past
  that ceiling, returning agent control re-arms it only for the same still-settling
  lock and page; an existing ceiling is never extended. Deferred lock release is
  one-shot, even for detached continuations or a replaced tab.
- **Unclaimed visibility rescue:** a native input timeout on a shared page that
  only may be visible (fail-closed readback) is held for a human, but no handoff
  claimed it. At the ceiling such a rescue retires like other abandoned work if
  the page is no longer visible. While it may still be shown, the page stays
  open for the person, and agent requests get `410 tab_wedged`,
  `recovery=create_new_tab`, instead of an endless `503 tab_busy` retry. The
  ceiling re-arms until the page hides or the input settles. Settled input or an
  explicit handoff in either direction clears the provisional rescue; a human
  handoff keeps the tab protected as before. Regression: the unclaimed-rescue
  cases in `abandonedTab.test.js`, from the 2026-12-07 wedge where a never-settling
  native mouse move held a shared tab at `503` until restart.
- **Upstream checked:** `jo-inc/camofox-browser` master
  `39c82094013480b373df6600d44c7f036f58356e`. PR #14623 proposes skipping the
  lock for long evaluates, not cancellation or a bounded abandoned-work lifetime.
  Preserve serialization rather than adopting overlapping page actions.
- **Surfaces:** `server.js` (`withTabLock`, `withTimeout`, snapshot),
  `lib/browser-errors.js`, `tests/unit/tabOperationSettling.test.js`,
  `tests/unit/timeoutContinuation.test.js`.
- **Regression:** `node --test tests/unit/abandonedTab.test.js` runs the
  deterministic-clock ceiling, nested timeout, stale timer, late continuation,
  bounded page-close and identity-handoff cases without a browser or dependencies.
  The Jest unit lane also runs these tests alongside
  `tests/unit/tabOperationSettling.test.js` and `tests/unit/timeoutContinuation.test.js`.
- **Rollback:** revert the repair commit. No persisted state changes.
- **Retire when:** upstream guarantees cancellation or equivalent per-tab
  settling before allowing newer work or human handoff.

#### Snapshot frame URL identity

- **Behavior:** the shared `snapshotCandidateFrames()` classifier applies the
  existing tracking/captcha patterns to the parsed hostname and pathname, plus
  the frame name. Query, fragment and userinfo text cannot hide a legitimate
  frame merely by mentioning a skipped resource. Empty, `about:blank` and
  `about:srcdoc` frames remain excluded. Malformed URLs are excluded.
- **Evidence:** a legitimate card iframe can include
  `#fonts[0][src]=https://fonts.gstatic.com/...`; matching the whole URL hides
  its controls and refs. The synthetic two-origin HTTP regression reproduces
  this omission for the font fragment and unrelated provider query/fragment
  metadata, then verifies snapshot visibility and ref-based type/click results.
- **Surfaces:** `server.js` (`snapshotCandidateFrames`, shared by ref building
  and snapshot serialization), `tests/unit/snapshotFrames.test.js`,
  `tests/e2e/snapshotFrameFilter.test.js`.
- **Regression:** `NODE_OPTIONS=--experimental-vm-modules npx jest --runInBand tests/unit/snapshotFrames.test.js`;
  `NODE_OPTIONS=--experimental-vm-modules npx jest --config jest.config.e2e.cjs --runInBand tests/e2e/snapshotFrameFilter.test.js`.
  All fixture content is synthetic and loopback-only; no payment is submitted.
- **Upstream checked:** `jo-inc/camofox-browser` master
  `39c82094013480b373df6600d44c7f036f58356e` still matches whole frame URLs.
  Merged PR #5591 establishes the captcha exclusions; preserve them rather than
  adding a provider-specific allowlist.
- **Rollback:** revert this repair. No configuration or persisted state changes.
- **Retire when:** upstream distinguishes frame URL identity from embedded
  resource metadata and the same snapshot/ref regressions pass.

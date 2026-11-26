# Shared persistent identity maintenance

Read the [root contract](../MAINTENANCE.md) first. This support file is required
on every maintenance run and is not independently enrolled or scheduled. Resolve
all recorded paths and run commands from the repository root.

## Update rule

Compare upstream identity routing, cookie restoration, and handoff behavior with this patch. Adopt changes only when the recorded unit and disposable-browser proofs preserve the shared lifecycle.

### CAMOFOX-002: shared persistent identity lifecycle

- **Status:** Active; managed installation is authorized only from the landed fork SHA.
- **Stable subject:** `Add shared persistent identity lifecycle` (`85d2f3f`).
- **Behavior:** native Hermes opaque IDs and optional local aliases resolve to one profile; normal agent sessions use parking when available and native application hiding on macOS without parking. Legacy headless sessions require explicit `allowRestart: true` on `/browser/identities/:userId/open` to discard live tab state and transition to headed with a clean-close cookie checkpoint, most-recent URL restoration, busy refusal, and stale-tab invalidation; session-only cookies restore only after a clean close; human handoff serializes with tab work and blocks agent operations. Headed windows of an identity in `CAMOFOX_SHARED_IDENTITY_MAP` show a browser-chrome indicator: a per-identity color (from `CAMOFOX_IDENTITY_COLORS` when that alias has a `#rrggbb`, otherwise `INDICATOR_PALETTE` by sorted alias) and a white alias label, applied by a generated `theme`-only WebExtension loaded as a temporary add-on for headed launches only (`lib/identity-indicator.js`). Camoufox 152 ignores `userChrome.css` even with `toolkit.legacyUserProfileCustomizations.stylesheets`, and does not activate a temporary static theme, so `browser.theme.update()` is the working mechanism. The add-on has no content scripts or web-accessible resources and is never written into the profile; headless launches are unchanged. A 2026-10-06 check on engine 152.0.4-beta.30 showed identical `innerWidth/innerHeight`, `prefers-color-scheme` and system colors with and without it. Authenticated `/browser/identities/:userId/release` checkpoints and closes legacy contexts without relaunching only when no live pages remain or `all: true` explicitly accepts losing all live tab state; busy work, downloads, and human handoffs return 409 without teardown. Headed auto-release requires both 30 minutes of HID inactivity and agent inactivity; unavailable HID readings never trigger release. Shared agent tabs default to five minutes of agent idleness, independent of HID while hidden/parked and freshly verified; visible windows, human handoffs, UI pages, the most recent tab, active/queued work, leases, and downloads stay protected. Explicit `CAMOFOX_HIDDEN_TAB_IDLE_MIN` values, including `0` disabling cleanup and cap eviction, are honored; ordinary non-shared tabs retain their 30-minute default; headless sessions idle from agent activity close after 120 minutes if not busy/downloading. Configure these independently via `CAMOFOX_HEADED_IDLE_RELEASE_MIN`, `CAMOFOX_HIDDEN_TAB_IDLE_MIN`, and `CAMOFOX_HIDDEN_SESSION_IDLE_MIN` (0 disables, invalid uses default). The macOS HID reader is isolated from route/core code and fails closed on unsupported platforms, `ioreg` errors, or malformed output. Direct sessions also pass the configured fingerprint locale into Camoufox and Playwright `locale` plus `timezoneId` into the persistent context, reading the same `CONFIG.directIdentity` as ephemeral contexts. A configured proxy (`!!proxyPool`) skips both, but shared persistent contexts are never themselves proxied or GeoIP-spoofed, so they also get no geolocation permission or coordinate.
- **Surfaces:** `server.js`, `lib/shared-identity.js`, `lib/identity-indicator.js`, `lib/shared-identity-launch.js`, `lib/darwin-identity-visibility.js`, `lib/config.js`, `lib/macos-hid-idle.js`, `lib/shared-identity-idle.js`, `lib/downloads.js`, `docs/shared-persistent-browser-spec.md`
- **Upstream issue/PR:** jo-inc/camofox-browser issue #7990 covers native headed mode; open PR #10992 proposes persistent-profile preservation across expiry and VNC handoff. Neither supplies this fork's headless-to-headed named identity transition; assess compatibility before adopting either.
- **Regression:** `npm run test:unit` (including `tests/unit/identityIndicator.test.js` and `tests/unit/sharedIdentityLaunchIdentity.test.js`) plus the disposable shared-browser acceptance harness, with a headed screenshot per mapped identity.
- **Rollback:** `git revert <CAMOFOX-002 commit>`; do not delete preserved profiles.
- **Retire when:** upstream ships equivalent lifecycle and identity-routing semantics.

### Parked-window handoffs

When a session has a visibility controller, human handoff must await that controller's `open(page)` before reporting focus or changing control ownership. Agent return must use the same targeted `release({ all: false, page })` behavior as `/release {tabId}`. Both paths recompute headed state from live visibility even on failure, retain the context and sibling tabs, and add no identity-wide lock or transition gate. Last-URL restoration must create an API parked page through `session.createPage`, rather than reuse an unowned initial UI page. Legacy show and release refuse to discard live tabs by default. `/open` requires explicit `allowRestart: true` for a destructive headless transition, while `/release` requires `all: true` for a destructive whole-context close. `all` and `tabId` cannot be combined.

Hidden-session expiry is distinct from visibility release: eligible expired
contexts snapshot cookies and recheck eligibility immediately before closing,
without parking them again or adding an identity transition gate. The final check
excludes visible windows, active or queued work, page leases, downloads, human
control, and in-progress transitions. Parked open/focus requests count as active
work without gating one another, and honor the existing closing-state refusal.
Expiry only clears locks after that check and downloads after teardown.
Regression coverage: `sharedIdentityExpiry.test.js`.

Regression coverage: `sharedTabHandoffRoutes.test.js`, the generated-add-on bridge handoff test in `sharedIdentityVisibility.test.js`, and the parked/legacy last-URL restoration test in `sharedIdentityVisibilityRoutes.test.js`.

### Single-Display macOS Handoffs

Without parking, create a headed context and hide its application before exposing
any caller tabs. Resolve the browser PID from this server's descendants and exact
profile for every native operation. AppKit hide/unhide must confirm `hidden`
state, never close or relaunch an established context, and request no OS grants.
Drive the native run loop during bounded readback, because AppKit caches the
application state until it processes updates. Sleeping does not refresh it.
The operation is identity-wide, so preserve all human-controlled sibling tabs on
release and on agent return. Failed initial hiding fails acquisition rather than
retrying headless. Failed visibility changes on live contexts retain their pages.
`CAMOFOX_PARK_DISPLAY=off` disables parking, not same-context application hiding.

Regression: `node --test tests/unit/sharedIdentityHidden.test.js`, the same tests
in the normal Jest unit suite, and `tests/e2e/sharedPersistentLifecycle.test.js`
on macOS with parking disabled. Exercise first acquisition, lazy open, repeated
release/reopen, sibling form input, native refusal, and protected human siblings.

### Headed fingerprint geometry

`shared-identity-launch.js` passes BrowserForge's camelCase `screen.maxWidth/maxHeight` bounded to main and (when present) parking displays. The applied `CAMOU_CONFIG_N` chunks after launch hooks supply `window.outerWidth/outerHeight` for xulstore and the visibility controller; never stretch the native window to a monitor. BrowserForge can return an outer window larger than its constrained screen, especially on a small virtual monitor. Fit the sampled aspect ratio through Camoufox's `window` option and regenerate, bounded to eight attempts; do not clamp only the native bounds or impose one global size. Headless/warm-up launches are unchanged. Topology refresh retains the selected size; legacy parking signatures remain small unique decrements of that size. A Camoufox window can refuse even a one-pixel resize, so headed fingerprint-sized parking binds by the same reversible motion proof as main-display handoff, keeping every physical resize request at the applied outer size. Ambiguous motion stays fail-closed. Main-display proofs retain the motion challenge and exact CGWindow binding below.

### Generated Runtime Helpers

Camoufox beta.41's per-window config-addon installation creates overlapping
visibility-controller backgrounds. Exclude generated visibility and headed
identity-indicator helpers from the Camoufox addon input. Install the complete
helper collection once per headed persistent context through Firefox's shipped
RDP addons actor before returning the context. Never install them during
headless warmup. Preserve ordinary/default addons and signed profile extensions.
The installer appends only its 3 RDP enable/no-prompt prefs to profile `user.js`
before headed launch, because Playwright applies `firefoxUserPrefs` after Firefox
has processed command-line startup. Cleanup restores the existing file's bytes,
inode, permissions, ownership and access/modification times, or removes the file
if it was absent. This restores `user.js`, not the whole profile. Firefox copies
the 3 preferences into `prefs.js` and they persist after cleanup, including
`devtools.chrome.enabled=true` for the chrome-privileged Browser Console. Later
headless launches can inherit them. A process kill or host crash before cleanup
can leave the appended `user.js` suffix, which later launches preserve as
existing content. Cleanup failure rejects the launch and closes the context.
Use a short private launch-owned Unix-listener directory, bounded framed-protocol
installation, disconnect and unlink before return, and close the actual context
on failure while preserving uncertain profile ownership. Native Windows headed
shared identities with a generated indicator or visibility helper now fail
before browser launch, replacing the previous Windows indicator path through
Camoufox's addon input. Headless launches and headed launches without generated
helpers are unchanged. No Windows runtime installer is provided. No new identity
locks, queues or create serialization. Native matching and rejected
acknowledgement rollback remain unchanged.

Regression: `runtimeAddons.test.js`, `runtimeAddonLaunch.test.js`, existing
identity/geometry/visibility suites, and the signed disposable native harness.
The latter requires 1 background throughout serial plus 2-/3-way concurrent
creation, 6 surviving pages, unique exact native bindings, screenshots, retained
inputs/PID/siblings, main placement and release. See
[installation discriminator and verification](../docs/verification/native-window-binding.md#installation-lifetime).

### Strict headless named identities

Explicit `CAMOFOX_INTERACTIVE=off` or `interactive.mode: "off"` skips native visibility and parking for named persistent profiles and refuses window open, focus, and human handoff. The bundled `auto` and omitted mode preserve the existing handoff on desktop installations. This keeps dedicated services usable without a GUI session without changing desktop behavior. Unit coverage exercises acquisition, environment precedence, and all 3 visibility entry points. Upstream `jo-inc/camofox-browser` master `31376c2` does not have this fork's named-identity path. Keep this under CAMOFOX-002 until an upstream equivalent covers both service and desktop acquisition.

### Native main-display app-hidden handoff

- AppKit `hidden=false`/`active=true` proves application state, not physical
  placement of the requested window. Prepare the existing visibility addon
  before persistent launch in show-only mode; never park/create/close windows.
  Display discovery and addon readiness are optional for agent acquisition: their
  failure leaves AppKit hiding and tab creation working, but handoff fails closed
  before unhide with no visible/focused success or ownership transfer.
- Keep prepare and attach degradation non-retryable for the affected context.
  Handoff returns HTTP 409 `handoff_unavailable` without escalating tab
  frustration or hang streaks and without destroying the session.
  `/health.visibility.handoffUnavailable` reports only `code`,
  `stage`, and `relaunchRequired`. Keep detailed causes in redacted warning logs.
  Do not retry preparation against the running context or relaunch it automatically.
  Regress with `handoffUnavailable.test.js` and `sharedIdentityHidden.test.js`.
  See [the reliability investigation](../docs/verification/handoff-reliability-follow-up.md)
  for the original failure modes and why recovery is explicit.
- Resolve the exact tab/window with the temporary title marker, then bind its
  native CG number using an out-and-back horizontal motion challenge. Never
  equate WebExtension/AppKit coordinates with CGWindow visual bounds: while
  locked, WindowServer scales desktop windows by 0.9 around the display center.
  A plain disposable AppKit window reproduces this independently of Camoufox
  fingerprinting. beta.41 also fixes native sizes to its random fingerprint and
  macOS clamps tall windows vertically, so dimensions are not identity proof.
  Require the same PID-owned native numbers across three command-scoped samples,
  exactly one native window tracking opposite horizontal moves back to its first
  position, stable candidate top/width/height, and no moving sibling. Missing,
  new, ambiguous or empty lists fail closed. Cache only that exact native number.
  Return the next challenge bounds with each native sample so successful
  1500ms readbacks fit the existing 10-second command deadline; cancellation
  and topology checks still fence every native read and subsequent window move.
- Discover NSScreen main geometry afresh, move only the resolved window with
  `browser.windows.update`, and require bound-number native main-placement proof
  before ownership transfer. Focus requires that exact window frontmost within
  its app plus final read-only AppKit active state. Inactive success remains
  `{visible:true,focused:false}`. Abort/expiry invalidates delayed native work.
- Failure keeps the identity protected from expiry with all tabs intact. Release
  still hides the application. No new dependencies, AX/Accessibility or Screen
  Recording grants, profile edits, restart, or display reconfiguration are needed.
  Already-running contexts without the addon need separately authorized normal
  context replacement; publishing source does not activate it.
- Regress with app-hidden/native visibility unit suites and the explicit macOS
  disposable-browser check
  `CAMOFOX_NATIVE_TEST_APP=/path/to/signed/Camoufox.app node --test tests/native/mainDisplayHandoff.mjs`.
  It copies that app into scratch and uses the production shared launch helper
  (random fingerprint and en-US/America/Los_Angeles unless explicitly overridden).
  It records CSS/fingerprint versus native bounds and proves retained PID,
  target/sibling unsaved inputs and off-main sibling preservation over repeated
  handoff/release, exact-window frontmost order and independent AppKit hidden
  readback after release. `focused:false` is expected while loginwindow owns a
  locked desktop; native per-app window order alone is not global focus proof.
  It never connects to the running server.
- Upstream preflight: `jo-inc/camofox-browser` master `39c8209` has no corresponding
  native visibility helper. All-state handoff/visibility/headed/persistent
  searches found related closed headed/container issue #7990 and closed
  persistent-profile PR #6525, not an equivalent native per-window proof.
  This is fork-owned CAMOFOX-002 behavior. Retire when upstream supplies the
  same preserving native-verified lifecycle. Roll back by reverting this change
  and separately replacing contexts only when authorized; live tabs stay owned.

### Sized parking proof

Sized parking cannot reuse the same three-point motion for concurrent creates:
all equal-sized native windows would pass the same direction/return test. Each
unbound parking window instead reserves a distinct second excursion and samples
`base → 48 → base → code → base`. One measured positive affine x transform must
explain all five observations of exactly one CGWindow; changing native number
sets, duplicate candidates, ignored updates, resizing, or incorrect excursion
ratios fail closed. Codes are allocated synchronously without a shared-identity
lock, queue, or serialization, and are reusable after binding by native number.
Show-only keeps the stricter existing three-point proof unchanged. All requested
parking excursions are checked against the current topology to avoid any overlap
with human main, including full-display windows; no challenge changes dimensions.

Display discovery failure is a launch degradation, not an agent-acquisition
failure: skip screen constraints and the profile geometry seed, warn, and retain
the app-hidden controller's explicit unavailable-handoff capability. Known-display
invalid applied geometry still fails before browser launch. Fitted window
regeneration sets minimum sampled screen dimensions as well as physical maxima;
the final applied config must fit its own sampled screen too.

### Bounded identity open

The open endpoint has a 60-second caller deadline (`sharedIdentityOpenTimeoutMs`
in the JSON config, positive values within Node's timer range). Never-settling
parking discovery, focus, launch, snapshot or visibility work returns explicit
503 `identity_transition_timeout` instead of retaining a caller and returning
`identity busy` for hours. The raw browser operation retains profile ownership;
there is no cancellation, implicit retry, new identity lock or queue. While it
is unresolved, later identity/tab requests fail with that same 503, idle cleanup
leaves the session untouched, and late continuations check before closing,
launching, creating or navigating a new page. Settling releases the guard.
Independent parked windows retain their concurrent behavior. Terminal/recovery
close reasons (`shutdown:*`, `admin_stop`, `browser_restart:*`,
`browser_disconnected`) bypass this block so a never-settling open cannot prevent
browser recovery. Bulk session teardown records and logs each failure, then
continues checkpointing the remaining sessions. Ordinary identity-request closes
and idle cleanup remain blocked. `unavailableIdentityRecovery.test.js` exercises
these exceptions and the preserved block using an unresolved real opener.

Upstream `39c82094013480b373df6600d44c7f036f58356e` has no named shared-identity
opener. Related issues #15183 and #14620 concern ephemeral context/page timeout
recovery, not this fork's persistent-profile ownership. Keep this bounded local
adaptation until an upstream equivalent passes `sharedIdentityDeadline.test.js`
and the existing shared-identity lifecycle suites. Revert the bounded-open
commit to roll back without deleting profiles. Exact-origin matching is unchanged.

### Changing Display Topology

Rediscover on creation, visibility commands, health checks, and failed creation. Never
use the main display for hidden parking. Invalidate native bindings when topology
changes. Without an eligible display, retain contexts and pages, create ordinary
tabs without claiming they are hidden, and refuse show/release with 409
`parking_unavailable`. Reconnection or resize updates the add-on target in place.
Existing legacy contexts are never silently replaced when a display reconnects.

A topology change (`updateDisplay`) or new fingerprint size (`setWindowSize`)
invalidates the exact native CGWindow bindings. Idle refresh is read-only: it
cannot rebuild the motion proof without moving a window, and must not infer
identity from matching dimensions, list order, or a nearby parked sibling. Thus
previously parked pages remain protected from idle cleanup/cap eviction even
after reconnection, until an explicit targeted visibility operation rebinds
them. To recover capacity, deliberately open and then release the affected tab
through `/browser/identities/:userId/open` and `/release`, both with its `tabId`;
this reuses the exact fail-closed native motion proof and retains sibling tabs
without replacing the context. Do not run this automatically during cleanup.

Managed popups are located at registration: the page-registry popup handler
calls the parking controller's bounded, fire-and-forget `locatePage`
(deadline `min(timeoutMs, 3s)`). The add-on's `windows.onCreated`
classification has already parked the popup window and established its exact
fail-closed native binding; the locate only links the Playwright page to that
window, so cleanup can apply the usual parked proof. If a page is still
unknown when cleanup reaches it, `refresh(page)` makes one bounded locate
attempt with the same deadline, deduped per page through the shared locate.
A hung `page.evaluate`, a timeout, or an ambiguous title match leaves the
page cleanup-uncertain (protected) and never blocks the sweep, cap
admission, or sibling tabs; a locate that finishes after its deadline still
binds the page for the next pass. Cleanup itself still never binds, moves,
or resizes a window, and the topology/`setWindowSize` invalidation above is
unchanged. A failed per-page refresh skips only that page; it must not prevent cleanup of
other idle tabs. The sweep guard is released in `finally` on completion/error.
Regression: `headedSharedTabRecycling.test.js`, `sharedIdleVisibility.test.js`,
and the popup-registration cases in `pageRegistry.test.js`.

`/health.visibility` reports mode, parking eligibility, same-context session count,
restart-required legacy session count, and failed-window count separately from
server liveness. A missing display alone does not fail liveness.

### Popup Lineage

`GET /tabs` exposes `openerTabId` from an observed Playwright popup event and resolves it against the same session's registry. Keep this local client-integration adaptation until upstream provides equivalent metadata, session affinity, and stale-ID handling. The registry regression suite and `tests/e2e/popupLineage.test.js` own the behavioral proof. The related upstream popup report [jo-inc/camofox-browser#7742](https://github.com/jo-inc/camofox-browser/issues/7742) concerns viewport sizing, not lineage, and is not an equivalent replacement. No upstream contribution is included in this delivery.

### Retired-opener popup accounting

A rejected late opener event is not proof that the popup page closed. Shared
contexts already account for context `page` events in `__shared_identity__`;
ordinary contexts now account for them in the unclaimed `__popups__` group.
An explicit API registration or observed live opener may claim an unclaimed
page without adding a second tab ID or download listener. Ordinary provisional
entries disappear on successful temporary-page close; a failed close retains
accounting. Provisional context sightings do not announce an API creation or a
soon-to-be-folded ID; API creation and live-opener popup events still announce
once under the final ID. Context sightings never invent an opener reference,
reuse a retired task group, or restore stale
page affinity. Keep the original session-object and closing guards: old-context
pages cannot enter a replacement session and remain its context's teardown duty.
Observe at the context boundary because failed safe close removes opener
listeners, and Playwright reports a null opener once that opener has closed.

Close-time lineage cleanup is unconditional and scoped to exact page identity in
its captured session, separately from registry removal. A context-accounted popup
claimed by a live opener keeps its own registration when that opener closes but
loses its opener reference immediately. If the opener closes before its popup
event, the surviving provisional page remains unclaimed with no invented lineage.
An unclaimed ordinary popup can itself have children: closing it removes only its
provisional entry and clears direct-child references, leaving live children
accounted for. ID reuse or later claiming cannot restore the closed affinity.
During context rotation, `preserveLockOnClose` still keeps the initiating shared
owner findable for timeout retirement; it never suppresses child-reference
cleanup. The navigation retirement fence remains unchanged.

`retiredPopupAccounting.test.js` drives actual session/destruction functions and
the registry with synthetic pages: pending/settled delayed close, rejected close,
both close deadlines expiring, popup-first/context-first order, ordinary/shared
contexts with and without visibility, replacement IDs and sessions, and explicit
claiming of provisional API pages. These are synthetic witnesses, not evidence
of historical live incidence. No identity lock, queue, origin-matching change,
or live-service change is part of this adaptation. Upstream master
`39c82094013480b373df6600d44c7f036f58356e` and popup/safePageClose issue/PR searches
have no equivalent retired-opener accounting contract; #2470 concerns force-close
and orphan reaping, while #15252 concerns closed-popup session recovery. Retire
this adaptation only when upstream passes these witnesses and the lineage suite.

### Native park verification

Camoufox spoofs `browser.windows.get` geometry, so park and create acknowledgments must be backed by native bounds (`listNativeWindows` in `lib/park-display-launcher.js`). Windows are selected by the browser's owner PID, resolved from this server's process tree and the profile path, plus layer 0 and on-screen state. Never select by `kCGWindowName`. macOS omits other processes' window titles unless the TCC-responsible process holds Screen Recording. Under launchd, the server's node binary is its own responsible process, and the managed node had no grant. A 2026-10-13 probe showed this: with responsibility disclaimed, the managed node saw 0 of 16 window titles and `CGPreflightScreenCaptureAccess` returned false. Owner PID and bounds remained available. Readback failures are retried inside the same bounded loop and then reported per window after startup, without relaunching an established context. On first launch, an exhausted native readback sends `readyError` and fails attachment, so the fallback can close and relaunch the newly attempted context before caller tabs exist. Ordinary startup window-classification failures remain isolated per window, and command polling starts.

Regression coverage: `sharedIdentityVisibilityNative.test.js` covers parsing, PID resolution, `/geometry` validation, transient retry and concurrency. The startup-poller restart test is in `sharedIdentityVisibility.test.js`.

When touching this path, rerun the real-display harness from a launchd-equivalent context, either a throwaway LaunchAgent or a responsibility-disclaimed spawn. An interactive terminal can inherit the terminal's Screen Recording grant and hide this failure.

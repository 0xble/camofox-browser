# Shared persistent Camofox browser

**Status:** implementation contract — 2026-09-10

## Outcome

Camofox remains the single loopback-authenticated browser service at `127.0.0.1:9377`. It owns a persistent browser context for an explicitly configured allowlist of native Hermes `userId` values; macOS sessions keep one headed context application-hidden, and an explicit open request shows that same context. Other hosts retain the legacy headless transition.

## Current facts

- Source baseline is `284ae081ff6683e0e2eab1d0746b9492b187dc6f` from `0xble/camofox-browser` `origin/master`.
- The service currently uses ephemeral Playwright contexts and a separate manual Camoufox process/profile. Storage-state restoration is insufficient for full Firefox profile state and can revive stale login state.
- The deployed service is loopback-only and bearer-authenticated. Its manually launched profile is `~/.local/share/camofox/state/manual-profile`; it must not be deleted, reused, or imported by this feature.

## Boundaries and authority

| Component | Owns | Must not own |
| --- | --- | --- |
| Camofox service | lifecycle lock, persistent profile/context, live tab/session mapping, cookie checkpoint/restore, explicit handoff state | another process using an identity profile |
| Thin launcher | authenticated request to open/focus or hand off a named identity | browser processes, profile locking, cookie/state files |
| Hermes | normal Camofox API calls under a named `userId` | direct Firefox process/profile access |
| Human | visible tabs and any direct interaction after a handoff | service lifecycle internals |

## Settled behavior

1. Only configured opaque Hermes `userId`s may use shared persistent mode. `CAMOFOX_SHARED_IDENTITIES` contains those opaque values. When a local launcher needs aliases, `CAMOFOX_SHARED_IDENTITY_MAP` maps each alias to one configured opaque value; both paths normalize before session/profile lookup. Other `userId`s retain existing isolated ephemeral behavior.
2. Each configured opaque identity gets a distinct profile directory below `CAMOFOX_SHARED_PROFILE_DIR`. Existing state is never copied into another identity. First creation makes a backup/marker rather than importing Chrome or the old manual profile.
3. On macOS, normal use launches a headed context on the existing identity profile, application-hidden through AppKit. The application is hidden right after launch returns, so its window can be on screen briefly before the hide is confirmed. Open and release preserve the context, live tab IDs, sibling pages, and unsaved input. Native application hiding is identity-wide and preserves any human-controlled sibling. No identity gate is added for these visibility changes. The following headless lifecycle applies only to legacy contexts on other hosts: normal agent use launches a headless persistent context. `POST /browser/identities/:userId/open` creates a headed window (or focuses an existing headed window). A headless-to-headed transition refuses with HTTP 409 `{ "error": "identity busy" }` while that identity has work in flight, clean-closes the profile with a session-cookie checkpoint, relaunches it headed, and restores the most recently used page URL except `about:blank`. Concurrent opens coalesce. An open that does not settle within `sharedIdentityOpenTimeoutMs` in the JSON config (default 60 seconds) returns HTTP 503 `{ "error": "shared identity open timed out", "code": "identity_transition_timeout" }`. That deadline ends the caller's wait only: the browser operation is not cancelled, not silently retried, and not replaced by a second profile owner or a new lock or queue. Until it settles, later requests for that identity get the same 503 instead of an indefinite 409. When it settles, the identity is released. Previous tab IDs are discarded and return 404; clients must use the returned `tabId`. Exact-origin account and extension matching is unchanged. Ending the headed session resets the next normal session launch to headless. Firefox may briefly retain a profile lock after context close; a failed relaunch is reported rather than opening a second profile owner.
4. Firefox profile state retains extensions, settings, and persistent cookies. Only session cookies are a scoped recovery layer: a snapshot is eligible solely after a clean service close, is invalidated before a subsequent context launch, and is injected with `context.addCookies()` before the first page is opened. A crash therefore cannot replay a stale session snapshot; exact crash-session recovery is intentionally not promised. Existing `storageState` is not passed to persistent-context launch.
5. A clean close replaces the session-cookie snapshot, including an empty snapshot. This makes an explicit logout durable. Persistent cookies stay in the Firefox profile and are never overlaid from a checkpoint. Expired cookies are omitted; session snapshots retain the Playwright cookie attributes accepted by `addCookies()`.
6. Shared agent tabs are eligible for separate agent-idle cleanup, including in headed identities, except the most recently used tab, leased/in-flight tabs, active downloads, UI-owned tabs, human-handed-off tabs, and pages being shown to the human. Cleanup of hidden pages depends on agent idleness and fresh per-page visibility proof, not macOS keyboard/mouse (HID) idleness. Visible pages remain protected even after HID inactivity; unknown visibility or legacy headed contexts without per-page proof fail closed. Application-hidden controllers cannot prove which tab a person selected, so all pages remain protected while the app is visible; hidden app pages and hidden windows can still be reclaimed. Pages opened from the visible Firefox UI are registered under a service-owned shared-identity group. Human handoff waits behind the current tab operation, shows that page and reports focus, and blocks later agent operations until transfer back.
7. Every 60 seconds, macOS HID inactivity at or above `CAMOFOX_HEADED_IDLE_RELEASE_MIN` (default 30) may release a headed identity if no agent request, download, or human handoff is active. Shared agent tabs idle from agent activity for `CAMOFOX_HIDDEN_TAB_IDLE_MIN` (default 5) may be closed under the protections above, keeping the most recent. Explicit environment values, including `0`, are honored; ordinary non-shared tabs retain their default of 30 minutes. Headless sessions idle from agent activity for `CAMOFOX_HIDDEN_SESSION_IDLE_MIN` (default 120) may be cleanly closed when not busy/downloading. Integer `0` disables each respective action (a hidden-tab value of `0` also disables cap eviction); invalid values use defaults. Headed auto-release additionally requires the identity to be idle from agent requests for the same period. Both `/tabs` and legacy `/tabs/open` at the configured per-session or global cap may evict only the oldest eligible idle agent tab in the requesting identity. Otherwise admission returns HTTP 429 with stable `code: "tab_limit_reached"` and `tabs` containing `tabId`, owner `sessionKey`, `ageSeconds`, `idleSeconds`, and origin only (no credentials, path, query, or fragment). Unknown times/origins are null; other identities are not exposed. Limits are unchanged.
8. The macOS HID reader invokes `ioreg -c IOHIDSystem` in an isolated child-process module and converts `HIDIdleTime` nanoseconds to seconds. Non-macOS platforms, command failures, and malformed output return no reading, so headed auto-release fails closed. Headless cleanup depends on agent activity, not HID.
9. Automatic release uses the explicit release gate and retries on later ticks when busy. A manual window close invalidates only its exact context's session and tab IDs. Profile-lock relaunch retries are bounded to 45 seconds after a confirmed clean close; uncertain ownership never retries.
10. The existing production click issue is explicitly out of scope. Console capture is deferred. No browser-engine source or engine pin changes are permitted.

## Interfaces

Existing `/tabs` calls for a named identity cause the shared context to be opened/reused. New authenticated browser endpoints expose only safe control metadata:

- `POST /browser/identities/:userId/open` — in AppKit-hidden mode, unhide the same application without relaunching, returning `restarted: false`; a confirmed unhide returns `visible: true`, and `focused` equals the native active-state readback. Activation is best-effort: an unhidden but inactive application succeeds with `focused: false`, without a retry or context restart. For a legacy context on another host, show the named profile headed; if it was headless, clean-close/relaunch with session cookies and recent URL, returning `restarted: true` and a new `tabId`. Busy identities return 409 without closing.
- `POST /browser/identities/:userId/release` — in AppKit-hidden mode, hide the identity application while preserving the requested tab (unknown IDs return 404) or, without a tab ID, the latest handoff window. The context and tabs stay alive. A human-controlled sibling remains visible. For a legacy context on another host, require explicit `all: true` to close live tabs, snapshot cookies before teardown and close without relaunching. Returns 200 `{ "ok": true, "released": true }` for a closed headed or headless identity, 200 `{ "ok": true, "released": false }` if no session, 404 `{ "error": "Shared identity not configured" }` for an unknown identity, or 409 `{ "error": "identity busy" }` when a request, download, or human handoff is active. Snapshot/close failure returns an error; a snapshot failure leaves the live session intact. For legacy non-macOS contexts only, subsequent normal use launches headless and restores clean-close session cookies and the last HTTP(S) URL.
- `POST /browser/identities/:userId/focus` — in AppKit-hidden mode, show the requested tab's window as `/open` does. On macOS in AppKit-hidden mode, unhide the requested page in place and report native focus. Without a tab ID, select the last-used page, including the latest successfully created task tab rather than the initial blank page. For legacy contexts, focus and register an existing headed tab; a headless identity returns 409 and must be shown through `/open`.
- `POST /tabs/:tabId/handoff` — set `human` or `agent`. In AppKit-hidden mode, `human` unhides the identity application and reports native active-state readback; `agent` hides the identity application while retaining human-controlled sibling visibility. A failed unhide returns an error without changing control ownership. Neither transition relaunches the context. Legacy mode still uses `bringToFront` for human handoff and leaves the window open on agent return.

Responses never contain cookies, stored state, extension data, page body, or titles/URLs beyond the existing tab API contract.

Application-hidden visibility is reconciled with a read-only AppKit refresh in the existing per-identity visibility queue before automatic tab/session cleanup, including cap eviction and the final expiry recheck. External Cmd+H or Dock actions therefore cannot leave stale service-command state authorizing destructive cleanup. A failed or unknown readback fails closed; refresh never issues hide/show. Health is not used as the cleanup safety boundary.

Each app-hidden identity serializes visibility operations with a 12-second execution deadline, allowing browser IPC plus bounded native readback. A timeout rejects and releases the queue without hiding or closing anything. Aborted continuations cannot issue a later show/hide or overwrite newer visibility state. Human handoff succeeds once unhide is confirmed, even when `focused: false`, and blocks agent operations until control is returned. A real unhide failure still errors without transferring control.

## Test boundary

The primary test boundary is Camofox's authenticated HTTP API backed by a synthetic persistent-context adapter. It verifies: profile/identity isolation; one open under concurrent requests; focus/open behavior; safe cookie persistence and restore ordering; logout-empty snapshot; keep-open cleanup protection; and handoff transitions. One local runtime smoke test uses disposable synthetic identities only; it must not touch browser-account state.

## Migration and rollback

- Migration creates new profile directories only. It preserves `state/manual-profile`, old hashed `state/profiles`, and Chrome profiles untouched.
- Deployment copies a versioned release and atomically updates only the launcher package target after source verification. A controlled service restart checkpoints active contexts first.
- Rollback repoints the launcher to the previous immutable release and restarts the LaunchAgent. New profile directories remain preserved, not deleted.

## Non-goals

- No Chrome default-browser/session changes.
- No real account login, cookie export, or secret output.
- No VNC/noVNC, console capture, engine fork, or unrelated Hermes restart.

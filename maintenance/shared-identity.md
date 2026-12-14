# Shared persistent identity maintenance

Read the [root contract](../MAINTENANCE.md) first. This support file is required
on every maintenance run and is not independently enrolled or scheduled. Resolve
all recorded paths and run commands from the repository root.

## Update rule

Compare upstream identity routing, cookie restoration, and handoff behavior with
this patch. Adopt changes only when the recorded unit and disposable-browser
proofs preserve the shared lifecycle.

### CAMOFOX-002: shared persistent identity lifecycle

- **Status:** Active; managed installation is authorized only from the landed fork SHA.
- **Stable subject:** `Add shared persistent identity lifecycle` (`85d2f3f`).
- **Behavior:** native Hermes opaque IDs and optional local aliases resolve to one persistent profile. On macOS, normal agent use launches a headed context and hides the identity application through AppKit. The same context retains tabs, forms, popups and login state for explicit human handoff. `/open`, `/focus`, and human handoff unhide and bring the requested page forward. Agent handoff and release hide the application again without relaunching. Legacy headless contexts on other hosts require explicit `allowRestart: true` before a destructive headed transition. Session-cookie checkpoints, recent URL restoration, busy refusal and stale-tab invalidation remain part of that legacy path. Headed mapped identities use the generated identity indicator. Persistent profile extensions remain pinned and checksummed.
- **Surfaces:** `server.js`, `lib/shared-identity.js`, `lib/identity-indicator.js`, `lib/shared-identity-launch.js`, `lib/darwin-identity-visibility.js`, `lib/shared-identity-background.js`, `lib/shared-identity-window.js`, `lib/config.js`, `lib/shared-identity-idle.js`, `lib/downloads.js`.
- **Regression:** `npm run test:unit`, the shared persistent lifecycle e2e suite, and a headed handoff smoke check on macOS.
- **Rollback:** revert the lifecycle change. Do not delete preserved profiles.
- **Retire when:** upstream ships equivalent lifecycle and identity-routing semantics.

### AppKit-hidden handoff

The visibility controller is identity-wide. It resolves the browser PID from the
server's descendants and the exact profile path, then confirms AppKit hidden state
on every hide or show operation. It does not move browser windows, install a
visibility extension, inspect virtual displays, or require Accessibility or Screen
Recording. A failed initial hide fails acquisition. A failed later visibility
change leaves the established context and its pages intact. Unknown native state
fails closed for cleanup. Human-controlled sibling tabs keep the identity
protected while the application is visible.

Background acquisition uses the same headed persistent context on macOS. The
launcher only uses the main display geometry as optional fingerprint input. The
`-foreground` argument is omitted so launch does not request foreground focus.
`CAMOFOX_INTERACTIVE=off` keeps named identities headless and rejects open,
focus and human handoff with `handoff_unavailable`.

If native handoff is unavailable, return HTTP 409 `handoff_unavailable` with
`retryable: false`. Keep the session intact. Do not count the failure against
the tab's frustration or hang streaks, retry setup or relaunch the browser.
Limit each `visibility.handoffUnavailable` entry in `/health` to `code`, `stage`
and `relaunchRequired`. Keep detailed causes in redacted logs. See the
[handoff investigation](handoff-reliability-follow-up.md) for the original failure modes.

### Idle cleanup and expiry

Shared agent tabs are eligible for agent-idle cleanup, except the most recently
used tab, leased or in-flight tabs, active downloads, UI-owned tabs and human
handoffs. Cleanup rechecks activity and native visibility after asynchronous
work. Unknown visibility fails closed. Hidden-session expiry snapshots cookies,
rechecks eligibility immediately before close, and removes the session only after
teardown. Ordinary non-shared sessions retain their existing idle rules.

### Bounded identity open

Identity transitions are serialized per identity. A timed-out caller receives
`identity_transition_timeout`, and the browser operation is fenced until it
settles. Concurrent same-intent opens coalesce. Destructive legacy transitions
require `allowRestart: true`, while legacy whole-context release requires
`all: true`. `all` and `tabId` cannot be combined.

### Popup lineage and tab accounting

Pages opened by the visible Firefox UI are registered in the shared identity tab
group. Popup ownership follows the observed Playwright opener page. Passive page
lists do not renew agent activity. Quarantined pages cannot be focused, handed
off or registered under a new tab ID.

### Verification

Run the focused unit suites when changing this path.

```sh
NODE_OPTIONS=--experimental-vm-modules npx jest --runInBand \
  tests/unit/handoffUnavailable.test.js \
  tests/unit/openapi.test.js \
  tests/unit/sharedIdentityWindow.test.js \
  tests/unit/sharedIdentityVisibilityRoutes.test.js \
  tests/unit/sharedIdentityRequests.test.js \
  tests/unit/sharedIdentityDeadline.test.js \
  tests/unit/sharedIdentityExpiry.test.js \
  tests/unit/sharedTabHandoffRoutes.test.js \
  tests/unit/headedSharedTabRecycling.test.js
```

# Maintenance

## Background

Maintained fork: `0xble/camofox-browser` of `jo-inc/camofox-browser` on
the canonical `master` branch. Canonical checkout: `/Users/brianle/Repos/camofox-browser`.
Accepted deployed baseline: upstream tag `v1.19.0`, commit
`4289ff52a1c564716bc323e6928706a38251d913` (moved from `v1.14.0` on 2026-12-08).
`origin` is the owned publish
remote; `upstream` is fetch-only and must never receive pushes. The upstream MIT
`LICENSE` is retained unchanged.

## Preserve

- This fork owns deployment plugins and its matching plugin configuration, not a
  Camoufox/Firefox engine fork or a Hermes configuration.
- Deployment, installation, and runtime activation are distinct stages.
- CI tests the deployed engine, not upstream's latest: `scripts/ci-install-camoufox.sh`
  installs the checksummed Camoufox build from this fork's `camoufox-backup-*`
  mirror release. Change that pin together with the deployed engine pin.
- `mirror-camoufox.yml` backs up upstream's latest release daily. Upstream
  renamed to `daijro/camoucat` (repository id 834082440) in v159.0-beta.45, so
  archives are `camoucat-*.zip` from then on. `scripts/camoufox-mirror-assets.sh`
  accepts either prefix only for the release's own version and known platforms,
  requires each asset's upstream sha256, and keeps upstream's `manifest.json` as
  `upstream-manifest.json`. Mirroring a release does not change the engine pin.
- Root `overrides` pin `glob`, `minimatch` and `hono` to exact versions, so
  Dependabot security updates for them report `security_update_not_possible`
  instead of opening a PR. Raise those pins by hand to a patched release, and on
  upstream sync keep the higher of the two pins.
- `agenthook-notify.yml` secrets are optional; the fork has no agenthook
  configuration, so notification is skipped instead of failing its callers.

## Active patches

This root is the sole enrolled and scheduled contract. Read every linked support
file on every maintenance run, including no-change runs. Each file keeps the
patch record, update rule, regression proof, rollback, and retirement condition
together. Preserve these invariants when applying the shared adoption rules below.

| Patch | Required invariant | Maintenance detail |
|---|---|---|
| CAMOFOX-001 | Supported hardening hooks and authenticated snapshots only after persistence. | [Deployment plugins](maintenance/deployment-plugins.md) |
| CAMOFOX-002 | Shared identity routing, headless-by-default profiles, explicit headed handoff with clean-close cookie restoration, and serialized human control. | [Shared identity](maintenance/shared-identity.md) and [handoff failure investigation](maintenance/handoff-reliability-follow-up.md) |
| CAMOFOX-003 | Authenticated dynamic metadata shared by the API and native launcher. | [Native launcher](maintenance/native-launcher.md) |
| CAMOFOX-004 | Working macOS native input and cancellation-safe creation without cross-task tab loss. | [Page creation recovery](maintenance/page-creation-recovery.md) |
| CAMOFOX-005 | Pinned, checksummed per-identity extensions installed into persistent profiles; human-installed extensions untouched. | [Profile extensions](maintenance/profile-extensions.md) |
| CAMOFOX-006 | Bounded session teardown checkpoints before closure. Idle tabs close in live sessions, and idle browser reclamation preserves in-flight context acquisition. | [Runtime reliability](maintenance/runtime-reliability.md) |
| CAMOFOX-007 | Inline bytes share the existing upload route without changing legacy paths, global parser limits, or replaying ambiguous attachments. | [Inline upload compatibility](maintenance/inline-uploads.md) |

## Update

### 2026-09-16 upstream reconciliation

- Upstream default branch: `master`, checked at
  `79d425be2674` (server version `1.16.0`). The prior fork was
  `7d6de5d`; the prior installed release was `166c992`.
- Preserve CAMOFOX-001 through CAMOFOX-004. Merge upstream HTTP navigation
  status reporting with the existing cancellation fence, and retain shared
  keep-open exclusions alongside upstream's disabled-session-timeout support.
- Retain the fork's existing bounded CI layout and Node checkpoint-test lane.
  Dependency overrides now match upstream, including `fast-uri` 3.1.7.
- Read upstream `AGENTS.md` and `CONTRIBUTING.md` at the fetched revision.
  Related upstream persistent-profile PR #6525 is closed. Reliability PR #9538
  is open and proposes active-session memory restarts and faster crashed-tab
  cleanup, not a released equivalent of our shared-profile lifecycle. Do not
  import its session destruction into keep-open identities.
- At that reconciliation, Camoufox `v152.0.4-beta.30` was the engine baseline
  (superseded by the candidate pin below). Engine issues #719 (unresponsive
  Juggler pipe) and #762 (content process memory crash) are related reports,
  not confirmed local root causes.
- Source synchronization does not prove installation. Deploy a separately
  verified immutable release from the landed fork and retain profile backups.

On every maintenance run, fetch `origin` and `upstream` separately, resolve the
live upstream default branch (currently `master`), and reconcile the maintained
`master` with its latest tip while preserving the registered deployment patches.
The deployed `v1.19.0` baseline is historical provenance, not a source-sync pin.
Review linked upstream issues/PRs and replacement behavior; update this register
before publishing any patch change or retirement. Run the patch regressions and
repository test/build gates, then publish only to `origin` and read back its SHA.
Resolve conflicts with a recorded patch in the fork PR, keeping upstream behavior plus the patch's intent and adding or keeping its regression test. Fix failing gates and retry under the normal reviewed path, never weakening a test or gate. If a stage still
fails after a fix, record the exact failing stage, refs, and recovery action;
never silently defer sync. After landing, deploy the landed release through the
deployment path with its profile backups and rollback, and verify the live
runtime. Escalate to Brian only when a patch's intent cannot be preserved, the same fix fails twice, rollback fires twice, or the change crosses money, credentials, production-customer systems, or routing outside this contract.

### Camoufox engine pin: v159.0-beta.43

- CI, Docker and build defaults pin `159.0` / `beta.43`; keep `camoufox-js`
  at `0.11.5`. Do not substitute v156: its property set is incompatible.
- CI uses the `camoufox-backup-454829964` mirror of
  [upstream v159.0-beta.43](https://github.com/daijro/camoufox/releases/tag/v159.0-beta.43),
  the latest non-prerelease. The official release's `digest` for
  `camoufox-159.0-beta.43-lin.x86_64.zip` is
  `sha256:9315ff337b730b697a17298b37575945036a2607b888759e900bc31f7f910cb2`;
  the mirror asset has the same digest.
- The macOS arm64 archive digest is
  `sha256:7a9e73d261912566ba29170fdaf9d8d98be6b15e228727b3f72ad7a69ef89bdc`.
  This is a source/CI candidate, not evidence that the live engine was replaced.
- v159.0-beta.43 carries daijro/camoufox#1093: Juggler no longer waits for
  `TabSwitchDone` on a process-global chain before a native input slot's budget
  starts, so a popup closed mid-switch no longer wedges every later mouse event
  in the browser. `tests/e2e/popupInputWedge.test.js` is the regression proof.
  The 2026-12-07 trigger was Slack's `ssb/redirect` external-protocol popup
  stalling a switch past the native budget and then being closed mid-switch.
- Both native launch paths enable humanization on macOS only when the selected
  engine metadata is at least `158.0.1-beta.41`; older or unknown engines keep
  it disabled with one warning. A missing patch component (`159.0`) counts as 0.
  Other platforms retain humanization. See
  [macOS input evidence](maintenance/page-creation-recovery.md).
- Deployment is separate: the launcher `~/.local/share/camofox/launch.py` guards
  `engines/159.0-beta.43` and its matching `version.json`
  (`{'version': '159.0', 'release': 'beta.43'}`) through the
  `~/Library/Caches/camoufox` symlink, which the live server and tests share.
  Its owner moves the pin, the symlink and the release selection together at one
  restart. This repository does not edit it.
- Regress with `tests/e2e/nativeHumanize.test.js`: real trusted clicks on twelve
  cold pages per top-edge/mid-page target, macOS fingerprint even on Linux CI,
  and one 8 s bound covering both the native click and its page handler.

## Verify

Inspect the fork-only diff and retain the verification evidence above. MCP
packaging verification must install the actual tarball under an explicit temporary
npm prefix, preserving the installed-bin and protocol assertions without changing
an ancestor project. Immediately before `Updated` or `Already current`, fetch
upstream again and require
`git rev-list --left-right --count upstream/<live-default>...master` to report zero
on the left (upstream-only), with the exact fetched upstream SHA recorded. If it
moved, reconcile and reverify or report `Blocked`. Require published `origin/master`
to equal the verified maintained SHA. Source-sync success proves no installation
or live-service activation; those stages need their own evidence and rollback.

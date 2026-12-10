# Bug Fix: BMAD Copilot setup guidance

- **Slug**: bmad-setup-is-not
- **Fixed**: 2026-12-10
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

The canvas inspects the host Copilot CLI's BMAD marketplace and plugin inventory and requests a coordinator for the documented setup path. A deterministic plan and current-inventory checks constrain each reviewed stage; actual execution remains subject to coordinator behavior, human review and native permissions.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/bmad-copilot.mjs` | added | Inspects bounded, read-only CLI inventory and reports missing, disabled, conflicting, other-source and unavailable states. |
| `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/bmad-provider.mjs` | modified | Discovers metadata from verified enabled plugins in the default Copilot home location. |
| `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/server.mjs` | modified | Exposes host inventory through the authenticated provider endpoint. |
| `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/extension.mjs` | modified | Awaits the host inventory for the coordinator capability action. |
| `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/initiatives.mjs` | modified | Persists the setup intent and supplies the coordinator with the official sequence and existing approval and reconciliation requirements. |
| `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/public/chief-of-staff.js` | modified | Shows host plugin state and requests setup when project skills exist but plugins are missing or unavailable. |
| `apps/copilot-canvas/tests/bmad-provider.test.mjs` | modified | Covers host inventory, conflicts and unavailable inspection. |
| `apps/copilot-canvas/tests/chief-of-staff.test.mjs` | modified | Covers the setup request and plugin-state display. |
| `apps/copilot-canvas/tests/initiatives.test.mjs` | modified | Covers persisted setup intent and coordinator instructions. |
| `apps/copilot-canvas/CHANGELOG.md` | modified | Notes the user-visible inventory. |
| `apps/website/src/content/docs/docs/copilot-app/index.mdx` | modified | Documents the inventory and reviewed setup request. |

## Tests Added or Updated

- BMAD provider tests cover missing, enabled, disabled, conflicting, other-source and unavailable inventory without treating inspection failures as missing.
- Chief of Staff tests cover requesting the Copilot setup intent and displaying a partially installed plugin set.
- Initiative tests cover persisted setup intent, the documented installation commands, reviewed decisions and uncertain-result reconciliation instructions.

## Local Verification

- Focused Node test run for `bmad-provider.test.mjs`, `chief-of-staff.test.mjs` and `initiatives.test.mjs` using VS Code's embedded Node runtime and `--test-skip-pattern=rejects.skills.that.resolve.outside` → 67 passed, 2 skipped; the POSIX symlink test was excluded after an unfiltered run failed with Windows `EPERM`.
- Updated Chief of Staff test file → 11 passed.
- Final inventory and setup-routing focused tests → passed; the final inventory assertions were rerun after editing and passed.
- JavaScript `--check` for changed runtime files and `git diff --check` → passed.
- Read-only real Copilot CLI inspection via the adapter → marketplace registered, both required plugins enabled in the inspected host configuration.
- Continuation: focused provider, Chief of Staff and initiative tests → 72 passed, 2 skipped; focused provider and team tests after resolver changes → 36 passed, 1 skipped. The POSIX symlink and permission cases are not supported by this Windows environment.
- A broader run → 99 passed, 4 skipped, 6 failed during cleanup of Git-containing Windows fixtures with `EPERM`; these failures did not establish that the covered extension scenarios passed. Test-created temporary directories remain under `.bmad-validation-temp`.
- `npx tsc --noEmit -p ./`, documentation consistency test, and `npm run clips:capture` → not run: npm/npx and project dependencies are unavailable. No actual installation, host permission denial, BMAD project setup, or interactive end-to-end decision flow was performed.

## Deviations from Assessment

- Added `bmad-copilot.mjs` and modified `server.mjs` to inspect and expose the host inventory; updated the canvas changelog for the user-visible change.
- Plugin skills are discovered from the default Copilot home only; a nondefault installation may need host-specific discovery. Existing installed files remain the source of skill metadata.
- A host-aware plan and server-side checks constrain the existing approval/dispatch protocol. A coordinator still executes approved work under native permissions; the canvas does not itself run installation commands. Live end-to-end verification of installation, approval, denial and project setup remains outstanding.

## Follow-ups

- Run the repository's TypeScript, documentation consistency and capture checks when the required tools and dependencies are available; rerun the six Windows fixture-cleanup failures in a suitable environment.
- Exercise the full setup and native permission flow in a disposable consuming project, then run `/speckit-bug-test slug=bmad-setup-is-not`.

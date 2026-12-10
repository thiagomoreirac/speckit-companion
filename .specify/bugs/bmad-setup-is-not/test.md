# Bug Verification: BMAD Copilot setup guidance

- **Slug**: bmad-setup-is-not
- **Tested**: 2026-12-10
- **Assessment**: ./assessment.md
- **Fix**: ./fix.md
- **Result**: partial

## Summary

Automated checks exercise setup planning, plugin discovery and reviewed coordinator routing, but the original interactive reproduction and real installation were not performed. Verification is inconclusive; the combined regression run also encountered temporary-directory cleanup failures.

## Checks Performed

The Node commands below used VS Code's `C:\Users\thiag\AppData\Local\Programs\Microsoft VS Code\Code.exe` with `ELECTRON_RUN_AS_NODE=1` and an isolated temporary directory under this bug folder.

| Check | Command / Action | Result | Notes |
|-------|------------------|--------|-------|
| Original reproduction | Open Chief of Staff in a project requiring setup and execute the reviewed installation and project setup | not-run | No disposable consuming project and separate host installation were provisioned; real installation is consequential and network-dependent. |
| Automated setup and regressions | `Code.exe --test --test-skip-pattern=rejects.skills.that.resolve.outside apps\copilot-canvas\tests\bmad-provider.test.mjs apps\copilot-canvas\tests\chief-of-staff.test.mjs apps\copilot-canvas\tests\initiatives.test.mjs apps\copilot-canvas\tests\team-member.test.mjs apps\copilot-canvas\tests\team-plan.test.mjs` | fail, exit 1 | 84 passed, 2 failed during cleanup with `ENOTEMPTY`, 2 skipped for POSIX permissions. The Windows symlink case was excluded. |
| Uncertain allocation retry | `Code.exe --test --test-name-pattern=keeps.an.uncertain.allocation.visible apps\copilot-canvas\tests\initiatives.test.mjs` | pass, exit 0 | The previously failing test passed in isolation. |
| Team approval retry | `Code.exe --test --test-name-pattern=requires.coordinator-applied.approval apps\copilot-canvas\tests\team-plan.test.mjs` | pass, exit 0 | The previously failing test passed in isolation. |
| Canvas actions | `Code.exe --test --test-name-pattern=Companion.canvas.input.actions apps\copilot-canvas\tests\extension.test.mjs` | fail, exit 1 | The initial invocation omitted the required SDK stub; all five cases failed to import `@github/copilot-sdk`. |
| Canvas actions with SDK stub | `Code.exe --test --import ./apps/copilot-canvas/tests/sdk-stub/register.mjs --test-name-pattern=Companion.canvas.input.actions apps\copilot-canvas\tests\extension.test.mjs` | pass, exit 0 | Five cases passed, including coordinator ownership and setup preview. |
| Syntax and whitespace | `Code.exe --check` on the six changed runtime JavaScript files; `git --no-pager diff --check` | pass, exit 0 | No JavaScript syntax or tracked-diff whitespace errors. |
| Type-check and documentation consistency | `npx tsc --noEmit -p ./`; `npx jest apps/vscode/tests/integration/docs-consistency.test.ts` | not-run | `npx`, npm and project dependencies are unavailable. |
| Capture regeneration | `npm run clips:capture` | not-run | npm and project dependencies are unavailable; capture was not attempted. |
| Full regression suite | `npm run test:all` | not-run | npm and project dependencies are unavailable; the full suite is also beyond the targeted verification. |

## Output Excerpts

- Combined run: `tests 88`, `pass 84`, `fail 2`, `skipped 2`; both failures were `ENOTEMPTY` from `rmSync` during fixture cleanup.
- Isolated reruns: each previously failing case passed with exit 0.
- Canvas actions with the SDK stub: `tests 5`, `pass 5`, `fail 0`.

## Residual Risks

- Actual marketplace registration, plugin installation, native permission denial, coordinator execution, fresh-session skill loading and project configuration were not exercised end-to-end.
- Nondefault Copilot home locations and Windows symlink behavior remain unverified. The earlier fix report also records six broader extension test failures during Windows fixture cleanup.
- The original reporter's environment and exact failure remain unknown; passing mocked setup tests does not establish that the reported scenario is fixed.

## Recommendation

Hold verification until the reviewed setup is exercised end-to-end in a disposable consuming project and an appropriately isolated Copilot installation, and the remaining regression and tooling checks can run.

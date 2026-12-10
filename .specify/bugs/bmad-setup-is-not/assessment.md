# Bug Assessment: BMAD setup does not guide Copilot plugin installation

- **Slug**: bmad-setup-is-not
- **Created**: 2026-12-10
- **Source**: pasted text from `.speckit-companion/process-create/bugs-bmad-setup-is-not-0cfbfff994cf9942.md`
- **Verdict**: valid
- **Severity**: medium

## Report (verbatim or summarized)

> bmad setup is not working properly. it should automatically do anything needed to install in github copilot bmad
> copilot plugin marketplace add bmad-code-org/bmad-plugins
> copilot plugin install bmad-core-tools@bmad
> copilot plugin install bmad-method@bmad
>
> and setup bmad with instruction.

## Symptom

The reported BMAD setup experience does not complete the expected Copilot plugin installation and guided project setup. The current canvas initiates an assessment instead of providing a deterministic installation flow for the reported Copilot plugins.

## Reproduction

1. Open Chief of Staff in a project where BMAD setup is reported missing or incomplete.
2. Confirm and select **Request setup assessment**.
3. Observe that the canvas requests a coordinator assessment, rather than directly performing the three reported Copilot plugin installation commands.

[NEEDS CLARIFICATION: The original environment, observed errors, installed plugin state, and exact point where the reported setup stopped were not provided.]

## Suspected Code Paths

- `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/public/chief-of-staff.js:58` — the setup action creates an assessment initiative and explicitly requests review before changes.
- `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/initiatives.mjs:897` — the coordinator is instructed to discover an installation path and seek a reviewed decision for each side-effecting stage, but is not given a specific Copilot plugin installation workflow.
- `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/bmad-provider.mjs:181` — discovery scans project and home skills and module metadata, and explicitly warns that plugin installations may not be visible.
- `apps/copilot-canvas/tests/chief-of-staff.test.mjs:181` — the existing test intentionally expects an assessment without starting installation.
- `apps/copilot-canvas/tests/initiatives.test.mjs:729` — tests enforce approval and safe reconciliation for setup stages.
- `apps/website/src/content/docs/docs/copilot-app/index.mdx:40` — the user-facing reference documents the plugin-discovery limitation and reviewed setup behavior.

## Root Cause Hypothesis

**Confidence: high** for the capability gap; **low** for the specific failure in the original environment. The implemented setup path delegates install discovery to a coordinator and does not encode or verify a Copilot marketplace/plugin installation path. The provider scanner may also fail to observe a successful plugin-managed installation, so even an installed plugin cannot necessarily be reflected as ready. The report does not include execution logs, so a failed command or specific environmental cause is not established.

## Proposed Remediation

**Preferred**: Add a provider-specific Copilot setup adapter that inspects supported host and marketplace/plugin state, determines which required stages are missing, and guides the coordinator through marketplace registration, required plugin installation, and BMAD's own project setup instructions. Verify the reported commands against current official provider and Copilot documentation at implementation time rather than assuming fixed identifiers or copying provider skills. Preserve existing project configuration and offer the provider's actual setup questions through the established decision flow.

Record each consequential stage and its exact scope, side effects, result, and verification; respect native permissions and existing reviewed setup authorization. Reconcile uncertain outcomes before retrying and refresh discovery using supported plugin metadata or host APIs rather than inferring success from a command request. Keep host installation separate from repository-specific BMAD setup, including newly installed skills requiring a fresh session.

**Files likely to change**:
- `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/bmad-provider.mjs`
- `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/initiatives.mjs`
- `apps/copilot-canvas/com.github.copilot/extensions/speckit-companion/public/chief-of-staff.js`
- `apps/copilot-canvas/tests/bmad-provider.test.mjs`
- `apps/copilot-canvas/tests/chief-of-staff.test.mjs`
- `apps/copilot-canvas/tests/initiatives.test.mjs`
- `apps/website/src/content/docs/docs/copilot-app/index.mdx`

**Tests to add or update**:
- Cover missing, partially installed, and already installed marketplace/plugins; verify only necessary stages are offered and that successful host installation can be discovered.
- Cover setup approval, native permission denial, command failure, uncertain delivery, reconciliation and safe retry without claiming an unverified installation succeeded.
- Cover project-specific setup questions, existing configuration preservation, and capability availability in a fresh session.

## Risks & Considerations

- Marketplace registration and plugin installation affect host-level state beyond the selected repository; do not bypass native consent or reuse a project review as permission for unrelated changes.
- Plugin IDs, CLI support, installation locations, and active-session skill refresh are unverified and may vary by host or provider version.
- The requested automatic flow must not silently overwrite configuration, install optional modules, rerun uncertain stages, or misreport health.
- The existing assessment-only behavior and setup authorization are intentional and covered by tests; update those contracts deliberately rather than removing safeguards.

## Open Questions

- [NEEDS CLARIFICATION: What exact setup error or stalled step occurred, and what were the Copilot and plugin installation states?]

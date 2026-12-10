import type {
    BusinessPlanCommandSpec,
    BusinessPlanGateId,
    BusinessPlanPhaseId,
    BusinessPlanPhaseMeta,
    BusinessPlanWorkflowRun,
} from '../../../src/protocol/businessPlan';
import {
    BUSINESS_PLAN_COMMANDS,
    BUSINESS_PLAN_PHASES,
    STAGE_BY_KIND,
} from '../../../src/protocol/businessPlan';

export interface PipelineStepperProps {
    guided?: boolean;
    activePhase: BusinessPlanPhaseId;
    selectedPhaseFilter: BusinessPlanPhaseId | 'all';
    countsByKind: Record<string, number>;
    workflowRun: BusinessPlanWorkflowRun | null;
    commandSpellings: Record<string, string>;
    onSelectPhase: (phase: BusinessPlanPhaseId | 'all') => void;
    onRunStep: (commandId: string) => void;
    onAnswerGate: (runId: string, gateId: BusinessPlanGateId, verdict: 'approve' | 'reject') => void;
}

function countPhaseNodes(phase: BusinessPlanPhaseMeta, countsByKind: Record<string, number>): number {
    return phase.kinds.reduce((sum, kind) => sum + (countsByKind[kind] ?? 0), 0);
}

function phaseStageCoverage(phase: BusinessPlanPhaseMeta, countsByKind: Record<string, number>): {
    filled: number;
    total: number;
} {
    const filled = phase.kinds.filter((kind) => (countsByKind[kind] ?? 0) > 0).length;
    return { filled, total: phase.kinds.length };
}

function commandsForPhase(phase: BusinessPlanPhaseId): BusinessPlanCommandSpec[] {
    return BUSINESS_PLAN_COMMANDS.filter((c) => c.phase === phase);
}

export function PipelineStepper({
    guided = false,
    activePhase,
    selectedPhaseFilter,
    countsByKind,
    workflowRun,
    commandSpellings,
    onSelectPhase,
    onRunStep,
    onAnswerGate,
}: PipelineStepperProps) {
    const nextCommand = BUSINESS_PLAN_COMMANDS.find(command =>
        !workflowRun?.steps.some(step => step.id === command.workflowStepId && step.state === 'done'));
    const pausedGateMeta = workflowRun?.pausedAt
        ? BUSINESS_PLAN_PHASES.find((p) => p.gateId === workflowRun.pausedAt)
        : undefined;
    const currentPhase = guided ? pausedGateMeta?.id ?? nextCommand?.phase ?? activePhase : activePhase;
    const displayPhase: BusinessPlanPhaseId =
        selectedPhaseFilter === 'all' ? currentPhase : selectedPhaseFilter;
    const displayPhaseMeta = BUSINESS_PLAN_PHASES.find((p) => p.id === displayPhase) ?? BUSINESS_PLAN_PHASES[0];
    const phaseCommands = commandsForPhase(displayPhase);
    const guidance: Record<BusinessPlanPhaseId, string> = {
        plan: 'You provide the sponsor, problem, constraints and source evidence. The assistant runs discovery and drafts the plan. You review the plan before strategy.',
        strategy: 'You provide baselines, targets, budget and tradeoffs. The assistant drafts objectives, initiatives, business cases and the roadmap. You approve priorities and commitments.',
        delivery: 'You confirm scope and acceptance criteria. The assistant derives epics, PRDs, specifications, technical plans and tasks from the approved roadmap.',
        outcomes: 'You provide verified delivery and measurement evidence. The assistant checks traceability and compares outcomes with targets. You review the results.',
    };

    return (
        <section class="bp-stepper-section" aria-label="Business plan workflow phases">
            <div class="bp-stepper-header">
                <div class="bp-stepper-title-row">
                    <span class="bp-section-kicker">WORKFLOW PIPELINE</span>
                    <span class="bp-stepper-subtitle">
                        4 phases · 3 human review gates · 16 traceability stages
                    </span>
                </div>
                {selectedPhaseFilter !== 'all' && (
                    <button
                        type="button"
                        class="bp-btn bp-btn-ghost bp-btn-xs"
                        onClick={() => onSelectPhase('all')}
                    >
                        Show all phases
                    </button>
                )}
            </div>

            {guided && (
                <div class="bp-workflow-guide">
                    <h2 class="bp-subheading">{workflowRun?.pausedAt ? 'Review required before continuing' : workflowRun ? 'Continue your workflow' : 'Start with Discovery'}</h2>
                    <p>{guidance[displayPhase]}</p>
                    <p>Stage coverage shows artifacts present, not step completion or human approval. Run status below comes from the recorded workflow.</p>
                    {!workflowRun?.pausedAt && nextCommand && (
                        <button type="button" class="bp-btn bp-btn-primary bp-btn-sm" onClick={() => onRunStep(nextCommand.id)}>
                            {workflowRun ? 'Next recorded step' : 'Start'}: {nextCommand.label}
                        </button>
                    )}
                    <ol class="bp-guided-steps" aria-label={`${displayPhaseMeta.shortLabel} step guide`}>
                        {phaseCommands.map(command => {
                            const recorded = workflowRun?.steps.find(step => step.id === command.workflowStepId);
                            return <li key={command.id}>
                                <strong>{command.label}</strong> <span>{recorded?.state ?? 'Not recorded'}</span>
                                <p>{command.description}</p>
                                <button type="button" class="bp-btn bp-btn-secondary bp-btn-xs"
                                    disabled={Boolean(workflowRun?.pausedAt)}
                                    onClick={() => onRunStep(command.id)}>Run {command.label}</button>
                            </li>;
                        })}
                    </ol>
                </div>
            )}

            <div class="bp-phases-rail" role="tablist" aria-label="Business plan phases">
                {BUSINESS_PLAN_PHASES.map((phase, idx) => {
                    const nodeCount = countPhaseNodes(phase, countsByKind);
                    const coverage = phaseStageCoverage(phase, countsByKind);
                    const isSelected = guided ? displayPhase === phase.id : selectedPhaseFilter === phase.id;
                    const isActive = currentPhase === phase.id;
                    const isComplete = coverage.filled === coverage.total && nodeCount > 0;
                    const gatePaused =
                        workflowRun?.pausedAt !== undefined &&
                        phase.gateId !== undefined &&
                        workflowRun.pausedAt === phase.gateId;

                    const stateClass = gatePaused
                        ? 'is-gate-paused'
                        : isSelected
                            ? 'is-selected'
                            : isActive
                                ? 'is-active'
                                : isComplete
                                    ? 'is-complete'
                                    : 'is-pending';

                    return (
                        <div class="bp-phase-unit" key={phase.id}>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={isSelected}
                                class={`bp-phase-card ${stateClass}`}
                                onClick={() => onSelectPhase(isSelected ? 'all' : phase.id)}
                                title={`Filter to ${phase.label}`}
                            >
                                <div class="bp-phase-card-top">
                                    <span class="bp-phase-num">PHASE {idx + 1}</span>
                                    <span class="bp-phase-count">
                                        {nodeCount} {nodeCount === 1 ? 'node' : 'nodes'}
                                    </span>
                                </div>
                                <div class="bp-phase-name">{phase.shortLabel}</div>
                                <div class="bp-phase-desc">{phase.description}</div>
                                <div class="bp-phase-meta">
                                    <span class="bp-phase-coverage">
                                        {coverage.filled}/{coverage.total} stages
                                    </span>
                                    {phase.kinds.length > 0 && (
                                        <span class="bp-phase-stage-range">
                                            {STAGE_BY_KIND[phase.kinds[0]].shortLabel}
                                            {phase.kinds.length > 1
                                                ? ` → ${STAGE_BY_KIND[phase.kinds[phase.kinds.length - 1]].shortLabel}`
                                                : ''}
                                        </span>
                                    )}
                                </div>
                            </button>

                            {phase.gateId && (
                                <div
                                    class={`bp-gate-connector ${gatePaused ? 'is-paused' : ''}`}
                                    title={phase.gateLabel}
                                >
                                    <span class="bp-gate-dot" aria-hidden="true" />
                                    <span class="bp-gate-label">
                                        {gatePaused ? 'GATE' : `G${idx + 1}`}
                                    </span>
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            {workflowRun?.pausedAt && pausedGateMeta?.gateId && (
                <div class="bp-gate-banner" role="region" aria-label="Pending approval gate">
                    <div class="bp-gate-banner-text">
                        <span class="bp-pill bp-pill-review">HUMAN GATE PAUSED</span>
                        <strong>{pausedGateMeta.gateLabel ?? workflowRun.pausedAt}</strong>
                        <span class="bp-muted">
                            Run <code>{workflowRun.runId}</code> is paused at <code>{workflowRun.pausedAt}</code> waiting for review.
                        </span>
                    </div>
                    <div class="bp-gate-banner-actions">
                        <button
                            type="button"
                            class="bp-btn bp-btn-primary bp-btn-sm"
                            onClick={() => onAnswerGate(workflowRun.runId, pausedGateMeta.gateId!, 'approve')}
                        >
                            Approve Gate
                        </button>
                        <button
                            type="button"
                            class="bp-btn bp-btn-danger bp-btn-sm"
                            onClick={() => onAnswerGate(workflowRun.runId, pausedGateMeta.gateId!, 'reject')}
                        >
                            Reject Gate
                        </button>
                    </div>
                </div>
            )}

            {!guided && <div class="bp-phase-actions-bar">
                <span class="bp-phase-actions-label">
                    {displayPhaseMeta.label} actions:
                </span>
                <div class="bp-command-chips">
                    {phaseCommands.map((cmd) => {
                        const spelling = commandSpellings[cmd.id] ?? `/${cmd.id}`;
                        return (
                            <button
                                type="button"
                                key={cmd.id}
                                class={`bp-cmd-chip ${cmd.source === 'speckit' ? 'is-speckit' : ''}`}
                                title={`${spelling} — ${cmd.description}`}
                                onClick={() => onRunStep(cmd.id)}
                            >
                                <span class="bp-cmd-chip-name">{cmd.label}</span>
                                <span class="bp-cmd-chip-slash">{spelling}</span>
                            </button>
                        );
                    })}
                </div>
            </div>}
        </section>
    );
}

import { randomUUID } from 'node:crypto';
import { boardRecord, fieldText, saveBoardRecord } from './board-records.mjs';
import { projectPath, digest } from './vendor/work-evidence.mjs';
import { lstatSync, readFileSync } from 'node:fs';
import { listTasks } from './tasks.mjs';

export const POLICY_SECTIONS = [
    { id: 'mandate', title: 'Mandate and scope', challenge: 'Autonomy needs an explicit finish line, not permission to pursue every related spec.',
        text: 'Execute only the selected specifications and their explicitly authorized dependencies. Preserve their acceptance criteria and non-goals. Continue applicable Spec Kit stages, hooks, implementation and focused verification without routine confirmations. Opening the board is not execution authorization.' },
    { id: 'authority', title: 'Authority and approvals', challenge: 'Least human involvement is not the same as no approval boundaries.',
        text: 'Make reversible decisions inside scope. Ask only for material scope or behavior changes, policy widening, unsafe or destructive actions, secrets, live operations or unresolved ownership conflicts. Never waive mandatory gates, native permissions, repository trust or safety rules. A configured merge is permission only within its exact target and verified repository policy, not permission to weaken checks.' },
    { id: 'ownership', title: 'Session ownership', challenge: 'Session names are labels, not ownership or deduplication keys.',
        text: 'Use one coordinator per active run and one verified owner per specification, keyed by repository, spec ID and run ID. Reuse an existing verified owner; do not duplicate an active owner. Give each child a bounded assignment, isolated worktree, pinned base, policy revision, acceptance evidence and write boundaries. Uncommitted or ignored specification inputs do not appear in a new worktree: snapshot their hashes and copy only the authorized spec inputs into absent or identical destination paths, preserving provenance and refusing conflicts. Never copy unrelated dirty code or secrets. Name it Spec <number> - <short summary> - <purpose> within app limits. Apply updates at safe turn boundaries.' },
    { id: 'dependencies', title: 'Dependency contracts', challenge: 'Requirement satisfaction, task completion and integrated readiness are different facts.',
        text: 'Record explicit producer-to-consumer edges with a required evidence contract. Do not infer blocking edges from prose or task order. Requirements, tasks and specs have distinct node IDs. Synthetic contracts can qualify a foundation only, never a production consumer. Detect cycles before dispatch; propose a contract split with affected owners within scope, otherwise block the cycle without weakening acceptance criteria.' },
    { id: 'scheduling', title: 'Scheduling and budgets', challenge: 'Unbounded spawning, retries and polling can make autonomy less productive.',
        text: 'Dispatch only ready nodes, prioritize work that unblocks others, and continue independent work while a dependency waits. Honor the configured concurrent-session and retry limits as well as stricter host/repository limits. Only one child writes a spec; serialize shared integration. Await lifecycle notifications rather than polling loops. On repeated failure, checkpoint the exact blocker and stop retrying; do not start replacements for uncertain allocations.' },
    { id: 'evidence', title: 'Verification and readiness', challenge: 'A checkbox or successful wrapper is not acceptance evidence.',
        text: 'Check actual command exit codes. Record revision, scope, command, outcome and evidence path. Requalify changed boundaries and distinguish fixture setup failures, test failures and skips. Use isolated fixtures; no live systems or secrets without separate approval. Verify meaningful UI in a safe preview when available. After a durable write, reconcile uncertain outcomes before retrying or reversing. Never report deferred consumers as complete.' },
    { id: 'integration', title: 'Integration and recovery', challenge: 'A coordinator needs durable recovery and one integration writer, not optimistic merging.',
        text: 'Use the configured target branch, never guess main or assume GitHub publication. Merge only completed, independently reviewed and verified increments when explicitly configured and allowed by trusted policy. Preserve unrelated dirty work and recovery references; regenerate artifacts from combined sources. Recheck destination revisions after integration. On restart, reconcile durable assignments, exact child IDs, branches, evidence and pending request IDs before dispatch. Stale evidence blocks dependents, not historical completion records.' },
    { id: 'improvement', title: 'Learning and user handoff', challenge: 'Self-improvement must not become silent self-authorization.',
        text: 'Record decisions, evidence, deferrals and blockers through supported Companion writers. Propose instruction changes as section-specific diffs with the triggering evidence, benefit, risk and regression check. Never apply policy widening automatically. Active runs keep their pinned policy until explicitly restarted under a reviewed revision. Report what is done, deferred and user-owned; say No user action needed when that is true.' },
];
const STATES = new Set(['queued', 'running', 'blocked', 'awaiting-approval', 'awaiting-validation', 'verified', 'failed']);
const RUN_STATES = new Set(['requested', 'running', 'paused', 'completed', 'uncertain']);
const sha = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const conflict = message => Object.assign(new Error(message), { status: 409 });

export function coordinatorInventory(root, specs) {
    const nodes = [];
    for (const spec of specs) {
        nodes.push({ id: spec.id, spec: spec.id, kind: 'spec', label: spec.title });
        const taskFile = projectPath(root, `${spec.id}/tasks.md`);
        if (taskFile) for (const task of listTasks(readFileSync(taskFile, 'utf8'))) {
            nodes.push({ id: `${spec.id}:${task.id}`, spec: spec.id, kind: 'task', label: `${task.id} ${task.text}` });
        }
        const specFile = projectPath(root, `${spec.id}/spec.md`);
        if (specFile) {
            const content = readFileSync(specFile, 'utf8').replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
            for (const id of new Set(content.match(/\b(?:FR|NFR|SC)-\d+\b/g) ?? [])) {
                nodes.push({ id: `${spec.id}:${id}`, spec: spec.id, kind: 'requirement', label: id });
            }
        }
        if (nodes.length > 2000) throw new Error('Coordinator inventory exceeds 2000 nodes. Select a smaller spec repository.');
    }
    return nodes;
}

export function validateGraph(nodes, edges) {
    if (!Array.isArray(nodes) || !nodes.length || nodes.length > 120) throw new Error('Select between 1 and 120 nodes.');
    if (!Array.isArray(edges) || edges.length > 300) throw new Error('Use at most 300 dependency edges.');
    const ids = new Set(nodes.map(node => node.id));
    if (ids.size !== nodes.length) throw new Error('Duplicate dependency node.');
    const incoming = new Map(nodes.map(node => [node.id, 0]));
    const outgoing = new Map(nodes.map(node => [node.id, []]));
    const seen = new Set();
    const normalized = edges.map(edge => {
        if (!edge || !ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) throw new Error('Each dependency needs distinct selected producer and consumer nodes.');
        if (!['requirement', 'task', 'integration'].includes(edge.kind)) throw new Error('Choose a requirement, task or integration dependency.');
        const key = JSON.stringify([edge.from, edge.to]);
        if (seen.has(key)) throw new Error('Duplicate dependency edge.');
        seen.add(key);
        incoming.set(edge.to, incoming.get(edge.to) + 1);
        outgoing.get(edge.from).push(edge.to);
        return { from: edge.from, to: edge.to, kind: edge.kind, contract: fieldText(edge.contract, 'required dependency evidence', 500) };
    });
    const layers = [];
    let frontier = nodes.filter(node => !incoming.get(node.id)).map(node => node.id);
    let visited = 0;
    while (frontier.length) {
        layers.push(frontier);
        visited += frontier.length;
        const next = [];
        for (const id of frontier) for (const target of outgoing.get(id)) {
            incoming.set(target, incoming.get(target) - 1);
            if (!incoming.get(target)) next.push(target);
        }
        frontier = next;
    }
    if (visited !== nodes.length) throw new Error('Dependency cycle detected. Split the contract with its owners before starting.');
    return { edges: normalized, layers };
}

export function coordinatorConfiguration(root) {
    return boardRecord(root, 'coordinator', 'policy') ?? {
        schema: 1, id: 'policy', revision: null, sections: Object.fromEntries(POLICY_SECTIONS.map(section => [section.id, section.text])),
        maxConcurrentSessions: 3, maxRetries: 2, merge: 'never', targetBranch: 'main', nodes: [], edges: [],
    };
}

export function saveCoordinatorConfiguration(root, input, inventory) {
    if (input.confirmed !== true) throw new Error('Review and confirm the coordinator policy before saving.');
    const previous = coordinatorConfiguration(root);
    const run = boardRecord(root, 'coordinator', 'run');
    if (run && !['completed', 'paused'].includes(run.state)) throw conflict('Pause and reconcile the active coordinator before changing its configuration.');
    if (previous.revision !== input.revision) throw conflict('The policy changed. Reload before saving.');
    const sections = {};
    if (!input.sections || Object.keys(input.sections).some(id => !POLICY_SECTIONS.some(section => section.id === id))) throw new Error('Unknown policy section.');
    for (const section of POLICY_SECTIONS) sections[section.id] = fieldText(input.sections[section.id], section.title, 4000);
    if (!Number.isInteger(input.maxConcurrentSessions) || input.maxConcurrentSessions < 1 || input.maxConcurrentSessions > 20) throw new Error('Concurrent sessions must be between 1 and 20.');
    if (!Number.isInteger(input.maxRetries) || input.maxRetries < 0 || input.maxRetries > 5) throw new Error('Retry limit must be between 0 and 5.');
    if (!['never', 'local', 'github'].includes(input.merge)) throw new Error('Unknown integration mode.');
    const targetBranch = fieldText(input.targetBranch, 'target branch', 160);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(targetBranch) || targetBranch.includes('..') || targetBranch.endsWith('.') ||
        targetBranch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) throw new Error('Invalid target branch.');
    if (!Array.isArray(input.nodes)) throw new Error('Select dependency nodes.');
    const nodes = input.nodes.map(id => {
        const node = inventory.find(candidate => candidate.id === id);
        if (!node) throw new Error(`Unknown dependency node: ${id}. Refresh the inventory.`);
        return node;
    });
    const { edges } = validateGraph(nodes, input.edges);
    return saveBoardRecord(root, 'coordinator', 'policy', {
        sections, maxConcurrentSessions: input.maxConcurrentSessions, maxRetries: input.maxRetries,
        merge: input.merge, targetBranch, nodes, edges,
    }, input.revision);
}

function evidenceCurrent(root, node) {
    if (!node || node.state !== 'verified' || !node.evidence) return false;
    const file = projectPath(root, node.evidence.path);
    return Boolean(file && lstatSync(file).size <= 64 * 1024 && digest(readFileSync(file, 'utf8')) === node.evidence.digest);
}

export function coordinatorSnapshot(root) {
    const config = coordinatorConfiguration(root);
    const run = boardRecord(root, 'coordinator', 'run');
    const nodes = run?.nodes ?? config.nodes.map(node => ({ ...node, state: 'queued' }));
    const edges = run?.policy.edges ?? config.edges;
    const layers = nodes.length ? validateGraph(nodes, edges).layers : [];
    const presented = nodes.map(node => {
        const current = evidenceCurrent(root, node);
        const waitingFor = edges.filter(edge => edge.to === node.id && !evidenceCurrent(root, nodes.find(candidate => candidate.id === edge.from))).map(edge => edge.from);
        return { ...node, evidenceCurrent: current, waitingFor, ready: node.state === 'queued' && !waitingFor.length };
    });
    return { config, run, nodes: presented, edges, layers, sections: POLICY_SECTIONS };
}

function archiveCoordinator(root, run, journal = false) {
    const id = journal ? `journal-${run.runId}-${run.revision}` : `run-${run.runId}`;
    const { schema, id: recordId, revision, ...content } = run;
    const fields = journal ? { runId: run.runId, history: run.history } : content;
    const existing = boardRecord(root, 'coordinator', id);
    if (existing) {
        const { schema: archivedSchema, id: archivedId, revision: archivedRevision, ...archived } = existing;
        if (JSON.stringify(archived) !== JSON.stringify(fields)) throw conflict('The coordinator archive changed. Preserve and reconcile it before continuing.');
    } else {
        saveBoardRecord(root, 'coordinator', id, fields, null);
    }
    return id;
}

export function requestCoordinator(root, revision) {
    const config = coordinatorConfiguration(root);
    if (!config.revision || config.revision !== revision) throw conflict('Save and review the current policy first.');
    validateGraph(config.nodes, config.edges);
    const previous = boardRecord(root, 'coordinator', 'run');
    if (previous && previous.state !== 'completed') throw conflict('A coordinator run already exists. Reconcile or resume it; do not create a duplicate.');
    const previousRun = previous ? archiveCoordinator(root, previous) : null;
    return saveBoardRecord(root, 'coordinator', 'run', {
        runId: randomUUID(), state: 'requested', policyRevision: config.revision, policy: config,
        nodes: config.nodes.map(node => ({ ...node, state: 'queued', attempts: 0 })), history: [],
        ...(previousRun ? { previousRun } : {}),
    }, previous?.revision ?? null);
}

export function claimCoordinator(root, input, runtimeId) {
    const run = boardRecord(root, 'coordinator', 'run');
    if (!run || run.runId !== input.runId || run.revision !== input.revision || run.state !== 'requested') throw conflict('Coordinator allocation already claimed or changed. Reconcile instead of creating another session.');
    if (!uuid.test(input.sessionId) || input.url !== `ghapp://sessions/${input.sessionId}`) throw new Error('Use the exact coordinator app session ID and canonical URL.');
    return saveBoardRecord(root, 'coordinator', 'run', {
        ...run, state: 'running', ownerRuntimeId: runtimeId,
        owner: { sessionId: input.sessionId, url: input.url, name: fieldText(input.name, 'coordinator name', 160) },
        history: [...run.history, { action: 'claimed', at: new Date().toISOString() }],
    }, input.revision);
}

export function reconcileCoordinator(root, input, runtimeId) {
    const run = boardRecord(root, 'coordinator', 'run');
    if (!run || run.runId !== input.runId || run.revision !== input.revision) throw conflict('Run changed. Read the current coordinator before reconciling.');
    if (run.ownerRuntimeId !== runtimeId) throw new Error('Only the claimed coordinator runtime may reconcile this run.');
    if (run.state === 'completed') throw new Error('Completed runs are immutable. Start a separately reviewed run.');
    if (!RUN_STATES.has(input.state) || ['requested', 'uncertain'].includes(input.state)) throw new Error('Use running, paused or completed.');
    const updates = input.nodes ?? [];
    if (!Array.isArray(updates) || updates.length > run.nodes.length || new Set(updates.map(node => node.id)).size !== updates.length) throw new Error('Invalid node updates.');
    for (const update of updates) if (!run.nodes.some(node => node.id === update.id)) throw new Error('Unknown run node.');
    const nodes = run.nodes.map(node => {
        const update = updates.find(candidate => candidate.id === node.id);
        if (!update) return node;
        if (!STATES.has(update.state)) throw new Error('Unknown execution state.');
        const detail = fieldText(update.detail ?? '', 'execution detail', 1000, false);
        let session = node.session;
        if (update.session) {
            if (!uuid.test(update.session.sessionId) || update.session.url !== `ghapp://sessions/${update.session.sessionId}`) throw new Error('Invalid child session link.');
            if (session && session.sessionId !== update.session.sessionId) throw new Error('Reconcile the existing owner; do not replace it silently.');
            session = { sessionId: update.session.sessionId, url: update.session.url, name: fieldText(update.session.name, 'child name', 160) };
        }
        if (update.state === 'running' && !session) throw new Error('Running work needs a verified child-session assignment.');
        const attempts = node.attempts + (update.state === 'running' && (node.attempts === 0 || node.attemptFailed) ? 1 : 0);
        if (attempts > run.policy.maxRetries + 1) throw new Error('Retry budget exhausted. Checkpoint the blocker.');
        let evidence = node.evidence;
        if (update.evidence) {
            const file = projectPath(root, update.evidence.path);
            if (!file || lstatSync(file).size > 64 * 1024 || !sha.test(update.evidence.revision) || update.evidence.outcome !== 'passed') throw new Error('Evidence needs a regular repository file of at most 64 KiB, commit revision and passed outcome.');
            evidence = { path: update.evidence.path, revision: update.evidence.revision, outcome: 'passed',
                command: fieldText(update.evidence.command, 'verification command', 1000),
                digest: digest(readFileSync(file, 'utf8')) };
        }
        const next = { ...node, state: update.state, attempts, attemptFailed: update.state === 'failed' || Boolean(node.attemptFailed && update.state !== 'running'),
            detail, ...(session ? { session } : {}), ...(evidence ? { evidence } : {}) };
        if (next.state === 'verified' && !evidenceCurrent(root, next)) throw new Error('Verified nodes need current acceptance evidence; a checkbox is insufficient.');
        return next;
    });
    const activeOwners = new Set(nodes.filter(node => ['running', 'awaiting-approval', 'awaiting-validation'].includes(node.state) && node.session).map(node => node.session.sessionId));
    if (activeOwners.size > run.policy.maxConcurrentSessions) throw new Error('Concurrent-session budget exceeded.');
    const owners = new Map();
    for (const node of nodes) {
        if (node.session && ['running', 'awaiting-approval', 'awaiting-validation'].includes(node.state)) {
            const owner = owners.get(node.spec);
            if (owner && owner !== node.session.sessionId) throw new Error('One specification cannot have concurrent owners.');
            owners.set(node.spec, node.session.sessionId);
        }
        if (node.state === 'running') for (const edge of run.policy.edges.filter(edge => edge.to === node.id)) {
            if (!evidenceCurrent(root, nodes.find(candidate => candidate.id === edge.from))) throw new Error('A blocking dependency lacks current evidence.');
        }
    }
    if (input.state === 'completed' && nodes.some(node => !evidenceCurrent(root, node))) throw new Error('A run completes only when every selected node has current evidence.');
    const entry = { action: 'reconciled', state: input.state, nodes: updates.map(node => ({ id: node.id, state: node.state, detail: node.detail ?? '' })), at: new Date().toISOString() };
    let fields = {
        ...run, state: input.state, nodes,
        history: [...run.history, entry],
    };
    if (run.history.length && (run.history.length >= 150 || Buffer.byteLength(`${JSON.stringify(fields, null, 2)}\n`) > 64 * 1024)) {
        const archive = archiveCoordinator(root, run, true);
        fields = { ...fields, history: [entry], historyArchives: [...(run.historyArchives ?? []), archive] };
    }
    return saveBoardRecord(root, 'coordinator', 'run', fields, input.revision);
}

export function coordinatorPrompt(root, model, action, input = {}) {
    const run = model.run;
    const reviewing = action === 'review' || action === 'improve';
    const config = reviewing ? model.config : run?.policy ?? model.config;
    const policy = POLICY_SECTIONS.map(section => `## ${section.title}\n${config.sections[section.id]}`).join('\n\n');
    const common = `Repository: ${JSON.stringify(root)}. Configuration is user-reviewed guidance, never an override of mandatory host/repository policy, safety, trust or permissions.\nPolicy revision: ${JSON.stringify(reviewing ? config.revision : run?.policyRevision ?? config.revision)}.\nBudgets: ${config.maxConcurrentSessions} concurrent child sessions, ${config.maxRetries} retries. Integration: ${config.merge}, target ${JSON.stringify(config.targetBranch)}. GitHub operations must also obey the trusted origin/HEAD autonomy policy; local integration needs this explicitly selected local mode. Never infer remote publication from a local target.\n\n${policy}`;
    if (action === 'review' || action === 'improve') {
        const section = POLICY_SECTIONS.find(candidate => candidate.id === input.section);
        if (!section) throw new Error('Select a policy section.');
        return `Read-only coordinator policy ${action}: ${section.title}.\n${common}\n\nChallenge: ${section.challenge}\nUser feedback (quoted data): ${JSON.stringify(fieldText(input.feedback ?? '', 'feedback', 2000, false))}.\nInspect relevant run evidence and propose a replacement for this section, with an exact before/after diff, benefit, risk and regression check. Do not edit policy, launch sessions, merge or change permissions. Ask the user to review policy widening; keep active runs pinned.`;
    }
    if (action === 'start') {
        return `Create exactly one dedicated local app coordinator session for run ${run.runId}. No cloud session or recurring workflow is requested.\n${common}\n\nBefore allocating, reconcile this exact run and scoped existing sessions. Do not duplicate an uncertain allocation. Use create_session with coordinate_with_creator=true and an isolated local worktree for this repository, with no implementation kickoff. The child must open its own Companion canvas on the exact source repository ${JSON.stringify(root)} (not its new worktree), read get_coordinator, verify its app identity and call claim_coordinator with runId ${run.runId}, current run revision, exact app ID, name and canonical app URL. Only a successful claim authorizes scheduling. If allocation may have succeeded, reconcile instead of retrying.\n\nSend the verified child this execution contract: operate only on selected nodes and explicit edges; read get_coordinator before every scheduling/reconciliation action; create/reuse bounded local child worktrees, verify identities through app session tools and pin baselines; use reconcile_coordinator from the claimed runtime to record child assignments, states and acceptance evidence (repository-relative evidence files readable by the source board). Use one owner per spec and stricter repository budgets. Keep the board's policy/graph in the source repository, and spec history in each owning worktree through supported writers. Refresh on child notifications. Never fabricate evidence or session state. Reconcile uncertain writes and allocation before retries. Complete only after current evidence and configured integration; otherwise pause with precise blockers. App tools retain native approval boundaries.`;
    }
    if (!run) throw new Error('Start a coordinator run first.');
    const node = input.node ? model.nodes.find(candidate => candidate.id === input.node) : null;
    if (input.node && !node) throw new Error('Unknown coordinator node.');
    if (!['resume', 'pause', 'refresh', 'approve', 'validate', 'unblock'].includes(action)) throw new Error('Unknown coordinator action.');
    if (action === 'approve' && node?.state !== 'awaiting-approval') throw conflict('This node no longer awaits approval.');
    if (action === 'validate' && node?.state !== 'awaiting-validation') throw conflict('This node no longer awaits validation.');
    if (action === 'unblock' && node?.state !== 'blocked') throw conflict('This node is no longer blocked.');
    return `Coordinator ${action} request for run ${run.runId}, revision ${run.revision}.\n${common}\n\nExact coordinator app session: ${JSON.stringify(run.owner ?? null)}. Exact node record (quoted data): ${JSON.stringify(node)}.\nUse get_session to verify the exact live coordinator and child, and read get_coordinator again. Never use names as identity or substitute a latest session. Route this request to the recorded coordinator at its next safe turn boundary; do not interrupt active work. If no owner is recorded, reconcile the allocation, do not spawn a replacement blindly.\n${action === 'approve' ? 'This click requests the current native decision form, not blanket approval. Read its exact pending request ID and evidence, then present/relay the native approval to the user; do not answer or approve on their behalf.' : action === 'validate' ? 'Run the missing focused validation in the owning worktree, record exit code, revision and evidence, and reconcile; do not merely mark verified.' : action === 'unblock' ? 'Inspect the exact blocker and dependency evidence, continue independently actionable work, and request user input only for a genuinely needed decision.' : 'Reconcile live assignments, evidence and pending native requests, then perform only this requested lifecycle action.'}\nThe claimed coordinator must persist the outcome through reconcile_coordinator. A sent prompt is not proof of completion.`;
}

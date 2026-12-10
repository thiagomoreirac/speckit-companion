import { randomUUID } from 'node:crypto';
import { boardRecord, fieldText, saveBoardRecord } from './board-records.mjs';
import { projectPath, digest } from './vendor/work-evidence.mjs';
import { lstatSync, readFileSync } from 'node:fs';
import { listTasks } from './tasks.mjs';

export const POLICY_SECTIONS = [
    { id: 'mandate', title: 'Mandate and scope', challenge: 'Autonomy needs an explicit finish line, not permission to pursue every related spec.',
        text: 'Execute only the selected specifications and their explicitly authorized dependencies. Preserve their acceptance criteria and non-goals. Continue applicable Spec Kit stages, hooks, implementation and focused verification without routine confirmations. Opening the board is not execution authorization.' },
    { id: 'authority', title: 'Authority and approvals', challenge: 'Least human involvement is not the same as no approval boundaries.',
        text: 'Make reversible decisions inside scope without routine confirmations, including design and implementation choices established by specifications and tests. Ask only for material scope or behavior changes, policy widening, unsafe or destructive actions, secrets, live operations or unresolved ownership conflicts. Never waive mandatory gates, native permissions, repository trust or safety rules. When reviewed local integration is enabled, commits and merges of verified slices within the configured target are standing authorization; do not request approval again for each slice. Local integration does not authorize pushing, deploying, accessing secrets or operating live systems. A configured merge is permission only within its exact target and verified repository policy, not permission to weaken checks.' },
    { id: 'ownership', title: 'Session ownership', challenge: 'Session names are labels, not ownership or deduplication keys.',
        text: 'Use one coordinator per active run and one verified owner per specification, keyed by repository, spec ID and run ID. Reuse an existing verified owner; do not duplicate an active owner. Give each child a bounded assignment, isolated worktree, pinned base, policy revision, acceptance evidence and write boundaries. The coordinator is the sole integration writer to the target worktree; children implement in their own worktrees rather than sharing main. Uncommitted or ignored specification inputs do not appear in a new worktree: snapshot their hashes and copy only the authorized spec inputs into absent or identical destination paths, preserving provenance and refusing conflicts. Never exchange uncommitted implementation files between worktrees or copy unrelated dirty code or secrets. Name it Spec <number> - <short summary> - <purpose> within app limits. Apply updates at safe turn boundaries.' },
    { id: 'dependencies', title: 'Dependency contracts', challenge: 'Requirement satisfaction, task completion and integrated readiness are different facts.',
        text: 'Record explicit producer-to-consumer edges with a required evidence contract at the smallest meaningful task or implementation-slice boundary. Do not turn a task-level dependency into a requirement that the entire producer specification finish, or infer blocking edges from prose or task order. Requirements, tasks and specs have distinct node IDs. Synthetic contracts can qualify a foundation only, never a production consumer. Detect cycles before dispatch; coordinate a contract split with affected owners within scope, otherwise block the cycle without bypassing requirements or weakening acceptance criteria.' },
    { id: 'scheduling', title: 'Scheduling and budgets', challenge: 'Unbounded spawning, retries and polling can make autonomy less productive.',
        text: 'Dispatch only ready nodes, prioritize verified implementation slices that unblock consumers, and continue independent tasks while a dependency waits. Honor explicit blocking edges; where the approved contract is unnecessarily specification-wide, coordinate a task-level split before dispatch rather than bypassing the gate. A producer specification may remain in progress after a coherent slice is integrated; mark only the demonstrated dependency satisfied, not the entire producer or consumer. Honor the configured concurrent-session and retry limits as well as stricter host/repository limits. Only one child writes a spec; serialize integration writes and destination verification under the coordinator. Await lifecycle notifications rather than polling loops. On repeated failure, checkpoint the exact blocker and stop retrying; do not start replacements for uncertain allocations.' },
    { id: 'evidence', title: 'Verification and readiness', challenge: 'A checkbox or successful wrapper is not acceptance evidence.',
        text: 'Check actual command exit codes. Record revision, scope, command, outcome and evidence path, plus the producer commit, integrated target revision and affected consumers for each exchanged slice. Verify the combined target after each integration and the affected consumer after it incorporates that exact revision. If the target advances during verification, recheck affected behavior against the new revision before claiming readiness. Requalify changed boundaries and distinguish fixture setup failures, test failures and skips. Use isolated fixtures; no live systems or secrets without separate approval. Verify meaningful UI in a safe preview when available. After a durable write, reconcile uncertain outcomes before retrying or reversing. Never report deferred consumers as complete.' },
    { id: 'integration', title: 'Integration and recovery', challenge: 'A coordinator needs durable recovery and one integration writer, not optimistic merging.',
        text: 'Use the configured target branch and never assume GitHub publication. When reviewed local integration is enabled, discover its actual worktree with git worktree list --porcelain and verify the checked-out branch; for target main, require refs/heads/main rather than assuming the current directory is its worktree. If no matching worktree exists, report that prerequisite instead of switching an unrelated worktree or using a different target. Treat the target worktree as the integration hub, not a shared implementation workspace. Integrate coherent, independently usable slices that are completed, independently reviewed and tested without waiting for the entire specification to finish; never integrate arbitrary unfinished code. Commit the slice on its owning branch, merge it into the target worktree, verify the combined result, then have affected consumers merge that exact verified target revision into their own branches at safe turn boundaries. The coordinator serializes integration writes and destination verification; continue authorized independent work without routine confirmations. Preserve unrelated uncommitted work and recovery references; do not reset, discard or automatically stash another owner\'s changes. Resolve conflicts autonomously when specifications and tests establish the intended behavior; ask only when resolution requires a material product decision or unsafe action. Compare base, local and incoming content before declaring a merge blocked, and regenerate artifacts from combined reviewed sources rather than picking either generated side. On restart, reconcile durable assignments, exact child IDs, branches, evidence and pending request IDs before dispatch. Stale evidence blocks dependents, not historical completion records.' },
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
            nodes.push({ id: `${spec.id}:${task.id}`, spec: spec.id, kind: 'task', label: `${task.id} ${task.text}`, checked: task.checked });
        }
        const specFile = projectPath(root, `${spec.id}/spec.md`);
        if (specFile) {
            const content = readFileSync(specFile, 'utf8').replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
            const labels = new Map();
            for (const line of content.split(/\r?\n/)) {
                const match = line.match(/^\s*(?:[-*+]\s+)?\*{0,2}((?:FR|NFR|SC)-\d+)\*{0,2}\s*[:—-]\s*(.+)$/);
                if (match) labels.set(match[1], `${match[1]} ${match[2]}`);
            }
            for (const id of new Set(content.match(/\b(?:FR|NFR|SC)-\d+\b/g) ?? [])) {
                nodes.push({ id: `${spec.id}:${id}`, spec: spec.id, kind: 'requirement', label: labels.get(id) ?? id });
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
    if (previous.revision !== input.revision) throw conflict('The policy changed. Reload before saving.');
    const sections = {};
    if (!input.sections || Object.keys(input.sections).some(id => !POLICY_SECTIONS.some(section => section.id === id))) throw new Error('Unknown policy section.');
    for (const section of POLICY_SECTIONS) sections[section.id] = fieldText(input.sections[section.id], section.title, 4000, false);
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
    if (!Array.isArray(input.edges)) throw new Error('Provide dependency edges.');
    if (!nodes.length && input.edges.length) throw new Error('Select dependency nodes before adding edges.');
    const edges = nodes.length ? validateGraph(nodes, input.edges).edges : [];
    return saveBoardRecord(root, 'coordinator', 'policy', {
        sections, maxConcurrentSessions: input.maxConcurrentSessions, maxRetries: input.maxRetries,
        merge: input.merge, targetBranch, nodes, edges,
    }, input.revision);
}

export function coordinatorGraph(model, inventory) {
    const scoped = new Set((model.run?.policy.nodes ?? model.config.nodes).map(node => node.spec));
    const reported = new Map(model.nodes.map(node => [node.id, node]));
    const nodes = inventory.filter(node => scoped.has(node.spec)).map(node => reported.has(node.id)
        ? { ...reported.get(node.id), label: node.label }
        : { ...node, state: 'untracked', waitingFor: [], ready: false });
    const found = new Set(nodes.map(node => node.id));
    for (const node of model.nodes) if (!found.has(node.id) && scoped.has(node.spec)) nodes.push(node);
    const ids = new Set(nodes.map(node => node.id));
    const edges = model.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)).map(edge => ({ ...edge, source: 'coordinator' }));
    const seen = new Set(edges.map(edge => JSON.stringify([edge.from, edge.to])));
    for (const node of nodes.filter(node => node.kind === 'task' || node.kind === 'requirement')) {
        const pattern = node.kind === 'task'
            ? /\bdepends?\s+on\s+((?:T\d+)(?:\s*(?:,|and|&)\s*T\d+)*)/i
            : /\bdepends?\s+on\s+((?:(?:FR|NFR|SC)-\d+)(?:\s*(?:,|and|&)\s*(?:FR|NFR|SC)-\d+)*)/i;
        const match = node.label.match(pattern);
        const idsPattern = node.kind === 'task' ? /T\d+/gi : /(?:FR|NFR|SC)-\d+/gi;
        for (const id of match?.[1].match(idsPattern) ?? []) {
            const from = `${node.spec}:${id.toUpperCase()}`;
            const key = JSON.stringify([from, node.id]);
            if (!ids.has(from) || from === node.id || seen.has(key)) continue;
            seen.add(key);
            const source = node.kind === 'task' ? 'tasks.md' : 'spec.md';
            edges.push({ from, to: node.id, kind: node.kind, contract: `Declared in ${source}; not a coordinator dispatch gate.`, source });
        }
    }
    const incoming = new Map(nodes.map(node => [node.id, 0]));
    const outgoing = new Map(nodes.map(node => [node.id, []]));
    for (const edge of edges) {
        incoming.set(edge.to, incoming.get(edge.to) + 1);
        outgoing.get(edge.from).push(edge.to);
    }
    const layers = [];
    let frontier = nodes.filter(node => !incoming.get(node.id)).map(node => node.id);
    while (frontier.length) {
        layers.push(frontier);
        const next = [];
        for (const id of frontier) for (const target of outgoing.get(id)) {
            incoming.set(target, incoming.get(target) - 1);
            if (!incoming.get(target)) next.push(target);
        }
        frontier = next;
    }
    const cyclic = nodes.filter(node => incoming.get(node.id) > 0).map(node => node.id);
    if (cyclic.length) layers.push(cyclic);
    return { nodes, edges, layers, cyclic };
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

export function changeCoordinatorScope(root, input, inventory) {
    if (input.confirmed !== true) throw new Error('Explicitly confirm the specification scope change.');
    if (!Array.isArray(input.specs) || !input.specs.length || input.specs.length > 120 || new Set(input.specs).size !== input.specs.length) throw new Error('Choose between 1 and 120 distinct specifications for the scope.');
    const selected = new Set(input.specs);
    for (const id of selected) if (!inventory.some(node => node.kind === 'spec' && node.id === id)) throw new Error(`Unknown specification: ${id}. Reload the scope.`);
    const run = boardRecord(root, 'coordinator', 'run');
    const active = run && run.state !== 'completed';
    const config = coordinatorConfiguration(root);
    const policy = active ? run.policy : config;
    if (active && (run.runId !== input.runId || run.revision !== input.revision)) throw conflict('Run changed. Reload before changing scope.');
    if (!active && input.revision !== config.revision) throw conflict('Policy changed. Reload before changing scope.');
    const previous = active ? [...run.nodes, ...(run.excludedNodes ?? [])] : [];
    const chosen = inventory.filter(node => selected.has(node.spec) && (node.kind === 'spec' || policy.nodes.some(item => item.id === node.id) || previous.some(item => item.id === node.id)));
    for (const node of policy.nodes) if (selected.has(node.spec) && !chosen.some(item => item.id === node.id)) chosen.push(node);
    const ids = new Set(chosen.map(node => node.id));
    const edges = policy.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to));
    validateGraph(chosen, edges);
    if (!active) return saveCoordinatorConfiguration(root, { ...config, nodes: chosen.map(node => node.id), edges, confirmed: true }, inventory);
    const removed = run.nodes.filter(node => !ids.has(node.id));
    if (removed.some(node => node.session && !['verified', 'failed'].includes(node.state))) {
        throw new Error('Reconcile assigned work to verified or failed before removing its specification; scope changes never stop child sessions.');
    }
    const nodes = chosen.map(node => previous.find(item => item.id === node.id) ?? { ...node, state: 'queued', attempts: 0 });
    const entry = { action: 'scope-changed', from: [...new Set(run.nodes.map(node => node.spec))], to: input.specs,
        removedEdges: policy.edges.filter(edge => !ids.has(edge.from) || !ids.has(edge.to)), at: new Date().toISOString() };
    let fields = { ...run, nodes, excludedNodes: [...(run.excludedNodes ?? []), ...removed].filter(node => !ids.has(node.id)),
        policy: { ...policy, nodes: chosen, edges }, history: [...run.history, entry] };
    if (run.history.length && (run.history.length >= 150 || Buffer.byteLength(`${JSON.stringify(fields, null, 2)}\n`) > 64 * 1024)) {
        const archive = archiveCoordinator(root, run, true);
        fields = { ...fields, history: [entry], historyArchives: [...(run.historyArchives ?? []), archive] };
    }
    return saveBoardRecord(root, 'coordinator', 'run', fields, input.revision);
}

export function repinCoordinator(root, input, runtimeId) {
    const run = boardRecord(root, 'coordinator', 'run');
    const config = coordinatorConfiguration(root);
    if (!run || run.runId !== input.runId || run.revision !== input.revision) throw conflict('Run changed. Read the current coordinator before re-pinning.');
    if (run.ownerRuntimeId !== runtimeId) throw new Error('Only the claimed coordinator runtime may re-pin this run.');
    if (run.state !== 'paused') throw conflict('Pause and reconcile the coordinator before re-pinning.');
    if (!config.revision || config.revision !== input.policyRevision) throw conflict('Policy changed. Review the current revision before re-pinning.');
    if (config.revision === run.policyRevision) throw new Error('The run already uses this policy revision.');
    const scopedIds = new Set(run.policy.nodes.map(node => node.id));
    const scopedEdges = config.edges.filter(edge => scopedIds.has(edge.from) && scopedIds.has(edge.to));
    if (JSON.stringify(scopedEdges) !== JSON.stringify(run.policy.edges)) {
        throw new Error('The dependency graph changed. Preserve and finish this run before starting a separately reviewed run.');
    }
    const activeOwners = new Set(run.nodes.filter(node => ['running', 'awaiting-approval', 'awaiting-validation'].includes(node.state) && node.session).map(node => node.session.sessionId));
    if (activeOwners.size > config.maxConcurrentSessions || run.nodes.some(node => node.attempts > config.maxRetries + 1)) {
        throw new Error('The reviewed budgets conflict with existing assignments or attempts. Reconcile them before re-pinning.');
    }
    const entry = { action: 'repinned', from: run.policyRevision, to: config.revision, at: new Date().toISOString() };
    let fields = { ...run, policyRevision: config.revision, policy: { ...config, nodes: run.policy.nodes, edges: run.policy.edges }, history: [...run.history, entry] };
    if (run.history.length && (run.history.length >= 150 || Buffer.byteLength(`${JSON.stringify(fields, null, 2)}\n`) > 64 * 1024)) {
        const archive = archiveCoordinator(root, run, true);
        fields = { ...fields, history: [entry], historyArchives: [...(run.historyArchives ?? []), archive] };
    }
    return saveBoardRecord(root, 'coordinator', 'run', fields, input.revision);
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
    const reviewing = action === 'review' || action === 'improve' || action === 'repin';
    const config = reviewing ? model.config : run?.policy ?? model.config;
    const policy = POLICY_SECTIONS.map(section => `## ${section.title}\n${config.sections[section.id]}`).join('\n\n');
    const common = `Repository: ${JSON.stringify(root)}. Configuration is user-reviewed guidance, never an override of mandatory host/repository policy, safety, trust or permissions.\nPolicy revision: ${JSON.stringify(reviewing ? config.revision : run?.policyRevision ?? config.revision)}.\nBudgets: ${config.maxConcurrentSessions} concurrent child sessions, ${config.maxRetries} retries. Integration: ${config.merge}, target ${JSON.stringify(config.targetBranch)}. GitHub operations must also obey the trusted origin/HEAD autonomy policy; local integration needs this explicitly selected local mode. Never infer remote publication from a local target.\n\n${policy}`;
    if (action === 'review' || action === 'improve') {
        const section = POLICY_SECTIONS.find(candidate => candidate.id === input.section);
        if (!section) throw new Error('Select a policy section.');
        const draft = fieldText(input.draft ?? config.sections[section.id], 'draft instructions', 4000, false);
        return `Read-only coordinator policy ${action}: ${section.title}.\n${common}\n\nChallenge: ${section.challenge}\nCurrent section draft (quoted data): ${JSON.stringify(draft)}.\nUser feedback (quoted data): ${JSON.stringify(fieldText(input.feedback ?? '', 'feedback', 2000, false))}.\nInspect relevant run evidence and propose a replacement for this section, with an exact before/after diff, benefit, risk and regression check. Do not edit policy, launch sessions, merge or change permissions. Ask the user to review policy widening; keep active runs pinned.`;
    }
    if (action === 'start') {
        return `Create exactly one dedicated local app coordinator session for run ${run.runId}. No cloud session or recurring workflow is requested.\n${common}\n\nBefore allocating, reconcile this exact run and scoped existing sessions. Do not duplicate an uncertain allocation. Use create_session with coordinate_with_creator=true and an isolated local worktree for this repository, with no implementation kickoff. The child must open its own Companion canvas on the exact source repository ${JSON.stringify(root)} (not its new worktree), read get_coordinator, verify its app identity and call claim_coordinator with runId ${run.runId}, current run revision, exact app ID, name and canonical app URL. Only a successful claim authorizes scheduling. If allocation may have succeeded, reconcile instead of retrying.\n\nSend the verified child this execution contract: operate only on selected nodes and explicit edges; read get_coordinator before every scheduling/reconciliation action; create/reuse bounded local child worktrees, verify identities through app session tools and pin baselines; use reconcile_coordinator from the claimed runtime to record child assignments, states and acceptance evidence (repository-relative evidence files readable by the source board). Use one owner per spec and stricter repository budgets. Keep the board's policy/graph in the source repository, and spec history in each owning worktree through supported writers. Refresh on child notifications. Never fabricate evidence or session state. Reconcile uncertain writes and allocation before retries. Complete only after current evidence and configured integration; otherwise pause with precise blockers. App tools retain native approval boundaries.`;
    }
    if (!run) throw new Error('Start a coordinator run first.');
    const node = input.node ? model.nodes.find(candidate => candidate.id === input.node) : null;
    if (input.node && !node) throw new Error('Unknown coordinator node.');
    if (!['resume', 'pause', 'refresh', 'approve', 'validate', 'unblock', 'repin'].includes(action)) throw new Error('Unknown coordinator action.');
    if (action === 'repin') {
        if (run.state !== 'paused' || !model.config.revision || run.policyRevision === model.config.revision) throw conflict('Pause the run and save a different reviewed policy before re-pinning.');
        return `Coordinator re-pin request for run ${run.runId}, revision ${run.revision}.\n${common}\n\nExact coordinator app session: ${JSON.stringify(run.owner ?? null)}. Reconcile live assignments, child identities, evidence and pending requests before proceeding. If you are the recorded owner, handle this request yourself; otherwise route it to the recorded owner without interrupting active work. Do not create a replacement. The claimed coordinator must read get_coordinator and call repin_coordinator with the exact current run and reviewed policy revisions. It stays paused after re-pinning; resume separately only after reconciliation. A sent prompt is not proof of completion.`;
    }
    if (action === 'approve' && node?.state !== 'awaiting-approval') throw conflict('This node no longer awaits approval.');
    if (action === 'validate' && node?.state !== 'awaiting-validation') throw conflict('This node no longer awaits validation.');
    if (action === 'unblock' && node?.state !== 'blocked') throw conflict('This node is no longer blocked.');
    return `Coordinator ${action} request for run ${run.runId}, revision ${run.revision}.\n${common}\n\nExact coordinator app session: ${JSON.stringify(run.owner ?? null)}. Exact node record (quoted data): ${JSON.stringify(node)}.\nUse get_session to verify the exact live coordinator and child, and read get_coordinator again. Never use names as identity or substitute a latest session. If you are the recorded coordinator, handle the request yourself; otherwise route it to the recorded coordinator at its next safe turn boundary without interrupting active work. If no owner is recorded, reconcile the allocation, do not spawn a replacement blindly.\n${action === 'approve' ? 'This click requests the current native decision form, not blanket approval. Read its exact pending request ID and evidence, then present/relay the native approval to the user; do not answer or approve on their behalf.' : action === 'validate' ? 'Run the missing focused validation in the owning worktree, record exit code, revision and evidence, and reconcile; do not merely mark verified.' : action === 'unblock' ? 'Inspect the exact blocker and dependency evidence, continue independently actionable work, and request user input only for a genuinely needed decision.' : 'Reconcile live assignments, evidence and pending native requests, then perform only this requested lifecycle action.'}\nThe claimed coordinator must persist the outcome through reconcile_coordinator. A sent prompt is not proof of completion.`;
}

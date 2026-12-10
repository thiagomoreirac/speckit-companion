import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acknowledgeInitiativeDecision, answerInitiativeDecision, beginInitiativeDecision, claimInitiative, createInitiative, getInitiative, getInitiativeHistory, initiativePrompt, listInitiatives, publishInitiativeDecision, publishSetupDecision, queueDispatch, reauthorizeSetupDispatch, reconcileInitiativeDecision, recordInitiativeDecisionDelivery, referenceInitiativeArtifact, reopenInitiative, retireStaleInitiativeDecision, retryDispatch, updateDispatch, updateInitiative } from '../com.github.copilot/extensions/speckit-companion/initiatives.mjs';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';
import { saveBoardRecord } from '../com.github.copilot/extensions/speckit-companion/board-records.mjs';
import { proposeInitiativeTeam, reconcileTeamInstruction, recordTeamInstructionDelivery, updateInitiativeTeam } from '../com.github.copilot/extensions/speckit-companion/initiatives.mjs';
import { orchestrationProviders } from '../com.github.copilot/extensions/speckit-companion/orchestration.mjs';
import { copilotSetupPlan } from '../com.github.copilot/extensions/speckit-companion/bmad-copilot.mjs';

const coordinator = { sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Coordinator', url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' };
const child = { sessionId: '11234567-89ab-cdef-0123-456789abcdef', name: 'Specialist', url: 'ghapp://sessions/11234567-89ab-cdef-0123-456789abcdef' };
const ref = row => ({ id: row.id, revision: row.revision });
const create = root => createInitiative(root, { provider: 'bmad', title: 'Deliver outcome', goal: 'Build the requested change' });
const claim = (root, row) => claimInitiative(root, { ...ref(row), owner: coordinator }, 'runtime-1');
const deliveredAnswer = (root, input) => {
    const row = answerInitiativeDecision(root, input);
    const decision = row.decisions.find(item => item.id === input.decisionId);
    return recordInitiativeDecisionDelivery(root, { ...ref(row), decisionId: decision.id, answerId: decision.answer.id, status: 'sent' });
};

it('routes only reviewed current Spec Kit actions through the initiative coordinator', async () => {
    const root = mkdtempSync(join(tmpdir(), 'initiative-speckit-'));
    const spec = join(root, 'specs', '001-example');
    const skill = join(root, '.github', 'skills', 'speckit-plan');
    mkdirSync(spec, { recursive: true });
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(spec, 'spec.md'), '# Example\n');
    writeFileSync(join(skill, 'SKILL.md'), 'Plan');
    const sent = [];
    let block = false, release, entered;
    const ready = new Promise(resolve => { entered = resolve; });
    const board = await createSpecServer({ root, inspectCopilot: async () => ({ state: 'unavailable', reason: 'test' }), send: async prompt => { sent.push(prompt); return true; },
        discoverChildren: async () => {
            if (!block) return { children: [] };
            entered();
            return new Promise(resolve => { release = resolve; });
        },
    });
    const base = `http://127.0.0.1:${board.port}`;
    const headers = { 'content-type': 'application/json', 'x-speckit-token': board.token };
    const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify({ expectedRoot: root, ...body }) });
    try {
        const inventory = await (await fetch(`${base}/api/orchestration/capabilities`, { headers })).json();
        const target = inventory.specKit.specs.find(item => item.id === 'specs/001-example');
        assert.deepEqual((await board.getOrchestrationCapabilities()).specKit, inventory.specKit);
        assert.ok(target.commands.includes('plan'));
        assert.ok(!target.commands.includes('tasks'));
        assert.ok(!target.commands.includes('taskstoissues'));
        assert.ok(!target.commands.includes('mark-complete'));
        const created = await (await post('/api/initiatives/create', { provider: 'bmad', title: 'X', goal: 'Y', confirmed: true })).json();
        const row = board.claimInitiative({ ...ref(created.initiative), owner: coordinator }, 'runtime');
        const action = { ...ref(row), action: 'spec-kit', specId: target.id, specPath: target.path,
            specRevision: target.revision, commandId: 'plan', confirmed: true };
        const before = sent.length;
        assert.notEqual((await post('/api/initiatives/action', { ...action, confirmed: false })).status, 200);
        assert.equal((await post('/api/initiatives/action', { ...action, commandId: 'taskstoissues' })).status, 409);
        assert.equal(sent.length, before);
        assert.equal((await post('/api/initiatives/action', action)).status, 200);
        assert.match(sent.at(-1), /existing Companion run_step/);
        assert.match(sent.at(-1), /other files, configuration, commands and hooks are not pinned/i);
        block = true;
        const pending = post('/api/initiatives/action', action);
        await ready;
        writeFileSync(join(spec, 'spec.md'), '# Changed\n');
        release({ children: [] });
        assert.equal((await pending).status, 409);
        assert.equal(sent.length, before + 1);
        writeFileSync(join(spec, 'spec.md'), '# Example\n');
        writeFileSync(join(spec, '.spec-context.json'), JSON.stringify({ workflow: 'missing', history: [] }));
        const unavailable = await (await fetch(`${base}/api/orchestration/capabilities`, { headers })).json();
        assert.ok(!unavailable.specKit.specs.some(item => item.id === target.id));
        assert.match(unavailable.specKit.issues[0].message, /workflow recorded for this spec is unavailable/);
        mkdirSync(join(root, '.vscode'), { recursive: true });
        writeFileSync(join(root, '.vscode', 'settings.json'), JSON.stringify({
            'speckit.customWorkflows': [{ name: 'missing', 'step-plan': 'custom.plan' }],
        }));
        const configured = await (await fetch(`${base}/api/orchestration/capabilities`, { headers })).json();
        const custom = configured.specKit.specs.find(item => item.id === target.id);
        assert.ok(custom.commands.includes('plan'));
        assert.ok(!custom.commands.includes('tasks'));
    } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
});

describe('durable initiative records', () => {
    it('binds team dispatches to an acknowledged proposal and snapshots future instructions', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-team-'));
        try {
            const module = join(root, '.agents', 'skills', 'bmod-example');
            const skill = join(root, '.agents', 'skills', 'bmad-analyst');
            mkdirSync(module, { recursive: true });
            mkdirSync(skill, { recursive: true });
            writeFileSync(join(module, 'bmod.toml'), '[bmod]\ncode = "example"\nversion = "1"\nskills = ["bmad-analyst"]\n');
            writeFileSync(join(module, 'roster.toml'), '[[members]]\ncode = "analyst"\nskill = "bmad-analyst"\n');
            writeFileSync(join(skill, 'SKILL.md'), '---\nname: bmad-analyst\n---\n');
            const member = orchestrationProviders(root, { userHome: null })[0].modules[0].agents[0].identity;
            let row = claim(root, create(root));
            const original = row;
            row = updateInitiativeTeam(root, { ...ref(row), action: 'add', member });
            assert.throws(() => updateInitiativeTeam(root, { ...ref(original), action: 'add', member }), /changed/);
            row = updateInitiativeTeam(root, { ...ref(row), action: 'instruction', member, scope: 'future', text: 'Cite sources' });
            assert.throws(() => proposeInitiativeTeam(root, { ...ref(row), summary: 'Plan',
                assignments: [{ member, capability: 'bmad-analyst', summary: 'Research' }] }, 'other'), /claimed coordinator/);
            row = proposeInitiativeTeam(root, { ...ref(row), summary: 'Plan',
                assignments: [{ member, capability: 'bmad-analyst', summary: 'Research' }] }, 'runtime-1');
            assert.match(row.teamProposal.assignments[0].moduleRevision, /^[a-f0-9]{64}$/);
            assert.throws(() => queueDispatch(root, { ...ref(row), member, capability: 'bmad-analyst', summary: 'Research' }, 'runtime-1'), /approval/);
            const decision = row.decisions.at(-1);
            row = deliveredAnswer(root, { ...ref(row), decisionId: decision.id, value: 'approve' });
            const answerId = row.decisions.at(-1).answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId: decision.id, answerId }, 'runtime-1');
            row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId: decision.id, answerId, outcome: 'Approved' }, 'runtime-1');
            assert.throws(() => queueDispatch(root, { ...ref(row), member, capability: 'bmad-analyst', summary: 'Other' }, 'runtime-1'), /changed since approval/);
            row = queueDispatch(root, { ...ref(row), member, capability: 'bmad-analyst', summary: 'Research' }, 'runtime-1');
            assert.equal(row.dispatches.at(-1).instructions[0].text, 'Cite sources');
            assert.throws(() => queueDispatch(root, { ...ref(row), member, capability: 'bmad-analyst', summary: 'Research' }, 'runtime-1'), /already has a dispatch/);
            writeFileSync(join(skill, 'SKILL.md'), '---\nname: bmad-analyst\n---\nChanged\n');
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId: row.dispatches.at(-1).id, state: 'allocated', session: child }, 'runtime-1'), /changed since approval/);
            writeFileSync(join(skill, 'SKILL.md'), '---\nname: bmad-analyst\n---\n');
            const moduleFile = join(module, 'bmod.toml');
            const moduleMetadata = readFileSync(moduleFile, 'utf8');
            writeFileSync(moduleFile, moduleMetadata.replace('version = "1"', 'version = "2"'));
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId: row.dispatches.at(-1).id,
                state: 'allocated', session: child }, 'runtime-1'), /changed since approval/);
            writeFileSync(moduleFile, moduleMetadata);
            const dispatchId = row.dispatches.at(-1).id;
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1');
            row = updateInitiativeTeam(root, { ...ref(row), action: 'instruction', member, scope: 'assignment', dispatchId, text: 'Be concise' });
            const instructionId = row.instructions.at(-1).id;
            row = recordTeamInstructionDelivery(root, { ...ref(row), instructionId, state: 'uncertain' });
            assert.throws(() => updateInitiativeTeam(root, { ...ref(row), action: 'instruction', member, scope: 'assignment', dispatchId, text: 'Be concise' }), /reconcile/i);
            assert.throws(() => reconcileTeamInstruction(root, { ...ref(row), instructionId, state: 'acknowledged', outcome: 'Applied' }, 'runtime-1'), /evidence path/);
            writeFileSync(join(root, 'reconciliation.txt'), 'Checked the specialist session');
            row = reconcileTeamInstruction(root, { ...ref(row), instructionId, state: 'acknowledged', outcome: 'Applied', path: 'reconciliation.txt' }, 'runtime-1');
            assert.equal(row.instructions.at(-1).state, 'acknowledged');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('preserves unknown fields when an initiative is claimed and updated', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-unknown-'));
        try {
            const initial = create(root);
            const extended = saveBoardRecord(root, 'initiatives', initial.id,
                { ...initial, extensionData: { retained: true } }, initial.revision);
            const owned = claim(root, extended);
            const updated = updateInitiative(root, { ...ref(owned), state: 'paused' }, 'runtime-1');
            assert.deepEqual(getInitiative(root, updated.id).extensionData, { retained: true });
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reconstructs multiple initiatives and permits exactly one revision-checked owner', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-'));
        try {
            const first = create(root), second = create(root);
            const owned = claim(root, first);
            assert.throws(() => claim(root, first), /already claimed|changed/);
            assert.throws(() => updateInitiative(root, { ...ref(owned), state: 'paused' }, 'runtime-2'), /Only the claimed/);
            assert.throws(() => updateInitiative(root, { ...ref(first), state: 'paused' }, 'runtime-1'), /changed/);
            const paused = updateInitiative(root, { ...ref(owned), state: 'paused', route: ['research', 'implementation'] }, 'runtime-1');
            assert.deepEqual(getInitiative(root, paused.id).route, ['research', 'implementation']);
            assert.deepEqual(new Set(listInitiatives(root).map(row => row.id)), new Set([first.id, second.id]));
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reports an interrupted or active record lock without breaking it', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-lock-'));
        try {
            const row = create(root);
            const lock = join(root, '.speckit-companion', 'initiatives',
                `.${createHash('sha256').update(row.id.toLowerCase()).digest('hex')}.lock`);
            writeFileSync(lock, 'existing lock');
            assert.throws(() => claim(root, row), error => error.message.includes(lock) && /interrupted write/.test(error.message));
            assert.equal(getInitiative(root, row.id).state, 'requested');
            assert.equal(readFileSync(lock, 'utf8'), 'existing lock');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('preserves a Copilot setup request and directs the coordinator through reviewed stages', () => {
        const root = mkdtempSync(join(tmpdir(), 'bmad-setup-'));
        try {
            const row = createInitiative(root, { provider: 'bmad', title: 'Setup', goal: 'Set up BMAD', setupKind: 'bmad-copilot' });
            assert.equal(getInitiative(root, row.id).setupKind, 'bmad-copilot');
            const prompt = initiativePrompt(root, row, 'start');
            assert.match(prompt, /copilot plugin marketplace list --json/);
            assert.match(prompt, /copilot plugin install bmad-core-tools@bmad/);
            assert.match(prompt, /copilot plugin install bmad-method@bmad/);
            assert.match(prompt, /acknowledged exact setup decision/);
            assert.match(prompt, /reconcile before retrying/i);
            assert.match(prompt, /fresh session/);
            assert.throws(() => createInitiative(root, { provider: 'other', title: 'Setup', goal: 'Setup', setupKind: 'bmad-copilot' }), /Invalid provider setup/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('routes a question only to a claimed coordinator without treating it as approval', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-question-'));
        try {
            const requested = create(root);
            assert.throws(() => initiativePrompt(root, requested, 'ask', { question: 'Status?' }), /active coordinator/);
            const row = claim(root, requested);
            assert.throws(() => initiativePrompt(root, row, 'ask', { question: ' ' }), /question/);
            const prompt = initiativePrompt(root, row, 'ask', { question: 'What is blocked?' });
            assert.match(prompt, /What is blocked\?/);
            assert.match(prompt, /do not treat the question as an approval/);
            assert.match(prompt, /only to the recorded owner/);
            assert.throws(() => initiativePrompt(root, requested, 'health'), /active coordinator/);
            assert.match(initiativePrompt(root, row, 'health'), /do not install, upgrade, repair/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('requires exact assignments and current evidence before verification and completion', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-'));
        try {
            let row = claim(root, create(root));
            row = queueDispatch(root, { ...ref(row), capability: 'bmad-specialist', summary: 'Inspect the change' }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated' }, 'runtime-1'), /session identity/);
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'running' }, 'runtime-1');
            assert.throws(() => updateInitiative(root, { ...ref(row), state: 'completed' }, 'runtime-1'), /current evidence/);
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'verified' }, 'runtime-1'), /current evidence/);
            writeFileSync(join(root, 'evidence.txt'), 'passed');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'verified', evidence: {
                path: 'evidence.txt', revision: 'a'.repeat(40), command: 'test command', outcome: 'passed',
            } }, 'runtime-1');
            writeFileSync(join(root, 'evidence.txt'), 'changed');
            assert.equal(getInitiative(root, row.id).dispatches[0].evidenceCurrent, false);
            assert.throws(() => updateInitiative(root, { ...ref(row), state: 'completed' }, 'runtime-1'), /current evidence/);
            writeFileSync(join(root, 'evidence.txt'), 'passed');
            row = updateInitiative(root, { ...ref(row), state: 'completed' }, 'runtime-1');
            assert.throws(() => queueDispatch(root, { ...ref(row), capability: 'bmad', summary: 'Another action' }, 'runtime-1'), /immutable/);
            assert.equal(getInitiative(root, row.id).completionCurrent, true);
            assert.throws(() => reopenInitiative(root, ref(row), 'runtime-1'), /stale or unavailable/);
            writeFileSync(join(root, 'evidence.txt'), 'changed again');
            assert.equal(getInitiative(root, row.id).completionCurrent, false);
            assert.throws(() => reopenInitiative(root, ref(row), 'runtime-2'), /Only the claimed/);
            row = reopenInitiative(root, ref(row), 'runtime-1');
            assert.equal(row.state, 'running');
            assert.equal(row.history.at(-1).action, 'reopened');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('detects changed binary evidence even when UTF-8 decoding would hide the change', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-binary-evidence-'));
        try {
            let row = claim(root, create(root));
            row = queueDispatch(root, { ...ref(row), capability: 'bmad', summary: 'Verify output' }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'running' }, 'runtime-1');
            writeFileSync(join(root, 'evidence.bin'), Buffer.from([0x80]));
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'verified', evidence: {
                path: 'evidence.bin', revision: 'a'.repeat(40), command: 'verify', outcome: 'passed',
            } }, 'runtime-1');
            assert.equal(getInitiative(root, row.id).dispatches[0].evidenceCurrent, true);
            writeFileSync(join(root, 'evidence.bin'), Buffer.from([0x81]));
            assert.equal(getInitiative(root, row.id).dispatches[0].evidenceCurrent, false);
            assert.throws(() => updateInitiative(root, { ...ref(row), state: 'completed' }, 'runtime-1'), /current evidence/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('records a reported runtime-only specialist without inventing an app link', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-runtime-child-'));
        try {
            let row = claim(root, create(root));
            row = queueDispatch(root, { ...ref(row), capability: 'bmad', summary: 'Set up provider' }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            const runtime = { kind: 'runtime', sessionId: 'runtime-child', name: 'Setup specialist' };
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: runtime }, 'runtime-1');
            assert.deepEqual(getInitiative(root, row.id).dispatches[0].session, runtime);
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'running',
                session: { ...runtime, sessionId: 'other' } }, 'runtime-1'), /cannot silently replace/);
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'running',
                session: { sessionId: 'runtime-child', name: 'Setup specialist' } }, 'runtime-1'), /exact app session ID/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('keeps uncertain allocations from being silently retried or replaced', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-'));
        try {
            let row = claim(root, create(root));
            row = queueDispatch(root, { ...ref(row), capability: 'bmad', summary: 'Do work' }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'uncertain' }, 'runtime-1');
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: coordinator }, 'runtime-1'), /Invalid dispatch transition/);
            assert.throws(() => retryDispatch(root, { ...ref(row), dispatchId }, 'runtime-1'), /reconciled failed/);
            assert.throws(() => updateInitiative(root, { ...ref(row), state: 'stopped' }, 'runtime-1'), /uncertain/);
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'failed' }, 'runtime-1'), /recorded reconciliation/);
            writeFileSync(join(root, 'reconciliation.txt'), 'The child exited before performing its action.');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'failed',
                reconciliation: { path: 'reconciliation.txt', summary: 'Inspected the exact child session and its output.' } }, 'runtime-1');
            writeFileSync(join(root, 'reconciliation.txt'), 'Updated inspection.');
            assert.throws(() => retryDispatch(root, { ...ref(row), dispatchId }, 'runtime-1'), /reconciliation evidence changed/i);
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'failed',
                reconciliation: { path: 'reconciliation.txt', summary: 'Rechecked the exact child session.' } }, 'runtime-1');
            row = retryDispatch(root, { ...ref(row), dispatchId }, 'runtime-1');
            assert.equal(row.dispatches[1].attempt, 2);
            assert.equal(row.dispatches[0].replacedBy, row.dispatches[1].id);
            assert.throws(() => retryDispatch(root, { ...ref(row), dispatchId }, 'runtime-1'), /reconciled failed/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('requires reconciliation before failing and retrying an assigned dispatch', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-failed-assignment-'));
        try {
            let row = claim(root, create(root));
            row = queueDispatch(root, { ...ref(row), capability: 'bmad-build', summary: 'Build' }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'failed', session: child }, 'runtime-1'), /Record the assigned session/);
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'running' }, 'runtime-1');
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'failed' }, 'runtime-1'), /recorded reconciliation/);
            writeFileSync(join(root, 'inspection.txt'), 'The assigned session stopped; its partial output was inspected.');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'failed',
                reconciliation: { path: 'inspection.txt', summary: 'Inspected the failed session.' } }, 'runtime-1');
            row = retryDispatch(root, { ...ref(row), dispatchId }, 'runtime-1');
            assert.equal(row.dispatches[1].attempt, 2);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reopens stale verification as a new action without erasing its history', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-revalidate-'));
        try {
            let row = claim(root, create(root));
            row = queueDispatch(root, { ...ref(row), capability: 'bmad', summary: 'Verify' }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'running' }, 'runtime-1');
            writeFileSync(join(root, 'evidence.txt'), 'passed');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'verified', evidence: {
                path: 'evidence.txt', revision: 'a'.repeat(40), command: 'test', outcome: 'passed',
            } }, 'runtime-1');
            writeFileSync(join(root, 'evidence.txt'), 'stale');
            row = retryDispatch(root, { ...ref(row), dispatchId }, 'runtime-1');
            assert.equal(row.dispatches[1].state, 'queued');
            assert.equal(row.dispatches[1].retryOf, dispatchId);
            assert.equal(row.dispatches[0].state, 'verified');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('blocks affected work until a revision-checked human answer is applied by its owner', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-'));
        try {
            let row = claim(root, create(root));
            row = queueDispatch(root, { ...ref(row), capability: 'bmad', summary: 'Plan work' }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            const request = { ...ref(row), key: 'scope', question: 'Choose scope', context: 'This affects delivery.',
                dispatchId, options: [{ value: 'small', label: 'Small' }, { value: 'large', label: 'Large' }] };
            row = publishInitiativeDecision(root, request, 'runtime-1');
            const decisionId = row.decisions[0].id;
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1'), /human decision/);
            assert.throws(() => answerInitiativeDecision(root, { ...request, decisionId, value: 'small' }), /changed/);
            assert.throws(() => answerInitiativeDecision(root, { ...ref(row), decisionId, value: 'other' }), /available/);
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'small' });
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1'), /human decision/);
            const answerId = row.decisions[0].answer.id;
            assert.throws(() => acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Applied' }, 'other'), /Only the claimed/);
            assert.throws(() => acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Applied' }, 'runtime-1'), /Begin applying/);
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            assert.throws(() => beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1'), /already being applied/);
            row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Selected the smaller scope' }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1');
            assert.equal(row.dispatches[0].state, 'allocated');
            assert.equal(getInitiative(root, row.id).decisions[0].status, 'acknowledged');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('serves creation and human answers only through the authenticated repository inbox', async () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-api-'));
        const skills = join(root, '.agents', 'skills', 'bmod-method');
        mkdirSync(skills, { recursive: true });
        writeFileSync(join(skills, 'bmod.toml'), '[bmod]\ncode = "method"\nversion = "1"\nskills = []\n');
        const board = await createSpecServer({ root, send: async () => false });
        const base = `http://127.0.0.1:${board.port}`;
        const post = (path, body, authenticated = true) => fetch(`${base}${path}`, {
            method: 'POST', headers: { 'content-type': 'application/json', ...(authenticated ? { 'x-speckit-token': board.token } : {}) },
            body: JSON.stringify({ expectedRoot: root, ...body }),
        });
        try {
            const inventoryResponse = await fetch(`${base}/api/orchestration/capabilities`, { headers: { 'x-speckit-token': board.token } });
            assert.equal(inventoryResponse.status, 200);
            assert.equal((await inventoryResponse.json()).businessPlan.count, 0);
            assert.notEqual((await post('/api/initiatives/create', { provider: 'bmad', title: 'X', goal: 'Y', confirmed: true }, false)).status, 200);
            assert.notEqual((await post('/api/initiatives/create', { provider: 'unknown', title: 'X', goal: 'Y', confirmed: true })).status, 200);
            const created = await (await post('/api/initiatives/create', { provider: 'bmad', title: 'X', goal: 'Y', confirmed: true })).json();
            assert.equal(created.sent, false);
            assert.equal(created.initiative.state, 'requested');
            let row = board.claimInitiative({ ...ref(created.initiative), owner: coordinator }, 'runtime-1');
            row = board.publishInitiativeDecision({ ...ref(row), key: 'scope', question: 'Choose scope', context: 'Scope affects delivery.',
                options: [{ value: 'small', label: 'Small' }, { value: 'large', label: 'Large' }] }, 'runtime-1');
            const decisionId = row.decisions[0].id;
            const inbox = await (await fetch(`${base}/api/decisions`, { headers: { 'x-speckit-token': board.token } })).json();
            assert.equal(inbox.initiativeDecisions[0].id, decisionId);
            assert.notEqual((await post('/api/initiatives/answer', { ...ref(row), decisionId, value: 'small', confirmed: true }, false)).status, 200);
            assert.notEqual((await post('/api/initiatives/answer', { ...ref(row), decisionId, value: 'small' })).status, 200);
            const answered = await (await post('/api/initiatives/answer', { ...ref(row), decisionId, value: 'small', confirmed: true })).json();
            assert.equal(answered.sent, false);
            assert.equal(getInitiative(root, row.id).decisions[0].status, 'answered');
            assert.equal((await post('/api/initiatives/answer', { ...ref(row), decisionId, value: 'large', confirmed: true })).status, 409);
        } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('sends to a discovered owner runtime and preserves answers when delivery fails', async () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-owner-delivery-'));
        const sent = [];
        let visible = true, fail = false;
        const board = await createSpecServer({
            root,
            discoverChildren: async () => ({ children: visible ? [{ sessionId: 'runtime-1' }] : [], note: null }),
            send: async (prompt, target) => {
                sent.push({ prompt, target });
                if (fail) throw new Error('Peer messaging unavailable');
                return true;
            },
        });
        const base = `http://127.0.0.1:${board.port}`;
        const post = (path, body) => fetch(`${base}${path}`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-speckit-token': board.token },
            body: JSON.stringify({ expectedRoot: root, ...body }),
        });
        try {
            let row = claim(root, create(root));
            let response = await (await post('/api/initiatives/action', { ...ref(row), action: 'ask', question: 'Status?' })).json();
            assert.equal(response.route, 'coordinator');
            assert.equal(sent.at(-1).target, 'runtime-1');
            assert.match(sent.at(-1).prompt, /sent directly to the claimed coordinator runtime/);
            visible = false;
            response = await (await post('/api/initiatives/action', { ...ref(row), action: 'ask', question: 'Status?' })).json();
            assert.equal(response.route, 'session-relay');
            assert.equal(sent.at(-1).target, null);
            assert.match(sent.at(-1).prompt, /only to the recorded owner/);
            visible = true;
            row = publishInitiativeDecision(root, { ...ref(row), key: 'scope', question: 'Scope?', context: 'Scope matters.',
                options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }, 'runtime-1');
            fail = true;
            response = await (await post('/api/initiatives/answer', { ...ref(row), decisionId: row.decisions[0].id, value: 'a', confirmed: true })).json();
            assert.equal(response.sent, false);
            assert.match(response.deliveryError, /Peer messaging unavailable/);
            assert.equal(response.initiative.decisions[0].status, 'answered');
            assert.equal(getInitiative(root, row.id).decisions[0].status, 'answered');
            assert.equal(getInitiative(root, row.id).decisions[0].answer.delivery.status, 'uncertain');
            assert.equal(sent.at(-1).target, 'runtime-1');
        } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('requires reconciliation of an answer whose delivery was interrupted across reloads', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-delivery-recovery-'));
        try {
            writeFileSync(join(root, 'inspection.txt'), 'No application found');
            let row = claim(root, create(root));
            row = publishInitiativeDecision(root, { ...ref(row), key: 'scope', question: 'Choose scope', context: 'Scope matters.',
                options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }, 'runtime-1');
            const decisionId = row.decisions[0].id;
            row = answerInitiativeDecision(root, { ...ref(row), decisionId, value: 'a' });
            const answerId = row.decisions[0].answer.id;
            row = getInitiative(root, row.id);
            assert.throws(() => beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1'), /delivery is uncertain/);
            row = reconcileInitiativeDecision(root, { ...ref(row), decisionId, answerId, resolution: 'not-applied',
                path: 'inspection.txt', summary: 'Inspected application side effects.' }, 'runtime-1');
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            assert.equal(row.decisions[0].status, 'applying');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('keeps an uncertain allocation visible if session delivery throws', async () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-allocation-failure-'));
        const board = await createSpecServer({ root, send: async () => { throw new Error('Delivery interrupted'); } });
        try {
            const response = await fetch(`http://127.0.0.1:${board.port}/api/initiatives/create`, {
                method: 'POST', headers: { 'content-type': 'application/json', 'x-speckit-token': board.token },
                body: JSON.stringify({ expectedRoot: root, provider: 'bmad', title: 'X', goal: 'Y', confirmed: true }),
            });
            const result = await response.json();
            assert.equal(result.sent, false);
            assert.match(result.deliveryError, /Delivery interrupted/);
            assert.equal(result.initiative.state, 'requested');
            assert.equal(getInitiative(root, result.initiative.id).state, 'requested');
        } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('records a managed coordinator allocation before allowing its runtime to claim', async () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-managed-allocation-'));
        const messages = [];
        let requested;
        const board = await createSpecServer({
            root,
            canCreateManagedSession: async () => true,
            createManagedSession: async (prompt, cwd) => {
                requested = { prompt, cwd };
                return { sessionId: 'managed-runtime' };
            },
            send: async (prompt, target) => { messages.push({ prompt, target }); return true; },
        });
        try {
            const response = await fetch(`http://127.0.0.1:${board.port}/api/initiatives/create`, {
                method: 'POST', headers: { 'content-type': 'application/json', 'x-speckit-token': board.token },
                body: JSON.stringify({ expectedRoot: root, provider: 'bmad', title: 'X', goal: 'Y', confirmed: true }),
            });
            const result = await response.json();
            assert.equal(result.initiative.allocation.runtimeId, 'managed-runtime');
            assert.equal(requested.cwd, root);
            assert.match(requested.prompt, /not an instruction to create another coordinator/);
            assert.equal(messages[0].target, 'managed-runtime');
            assert.equal(result.prompt, messages[0].prompt);
            assert.equal(result.targetSessionId, 'managed-runtime');
            assert.throws(() => board.claimInitiative(ref(result.initiative), 'other-runtime'), /recorded allocated runtime/);
            const claimed = board.claimInitiative(ref(result.initiative), 'managed-runtime');
            assert.equal(claimed.ownerRuntimeId, 'managed-runtime');
            assert.equal(claimed.owner.url, null);
            assert.throws(() => board.claimInitiative(ref(result.initiative), 'managed-runtime'), /already claimed|changed/);
        } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('uses the existing relay when the host policy does not permit managed sessions', async () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-policy-relay-'));
        let creates = 0, deliveries = 0;
        const board = await createSpecServer({ root, canCreateManagedSession: async () => false,
            createManagedSession: async () => { creates++; },
            send: async () => { deliveries++; return true; } });
        try {
            const response = await fetch(`http://127.0.0.1:${board.port}/api/initiatives/create`, {
                method: 'POST', headers: { 'content-type': 'application/json', 'x-speckit-token': board.token },
                body: JSON.stringify({ expectedRoot: root, provider: 'bmad', title: 'X', goal: 'Y', confirmed: true, managedAllocation: true }),
            });
            const result = await response.json();
            assert.equal(creates, 0);
            assert.equal(deliveries, 1);
            assert.equal(result.route, 'session-relay');
            assert.equal(result.initiative.allocation, undefined);
        } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('does not silently retry a managed allocation when session creation fails', async () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-managed-failure-'));
        let creates = 0;
        const board = await createSpecServer({ root, canCreateManagedSession: async () => true,
            createManagedSession: async () => { creates++; throw new Error('Result unavailable'); } });
        try {
            const response = await fetch(`http://127.0.0.1:${board.port}/api/initiatives/create`, {
                method: 'POST', headers: { 'content-type': 'application/json', 'x-speckit-token': board.token },
                body: JSON.stringify({ expectedRoot: root, provider: 'bmad', title: 'X', goal: 'Y', confirmed: true }),
            });

            it('recovers a lost managed receipt only with its one-time bootstrap proof', async () => {
                const root = mkdtempSync(join(tmpdir(), 'initiatives-managed-recovery-'));
                let board, release, entered, bootstrap;
                const ready = new Promise(resolve => { entered = resolve; });
                board = await createSpecServer({ root, canCreateManagedSession: async () => true,
                    createManagedSession: async prompt => {
                        bootstrap = prompt;
                        entered();
                        return new Promise(resolve => { release = resolve; });
                    }, send: async () => true });
                try {
                    const pending = fetch(`http://127.0.0.1:${board.port}/api/initiatives/create`, {
                        method: 'POST', headers: { 'content-type': 'application/json', 'x-speckit-token': board.token },
                        body: JSON.stringify({ expectedRoot: root, provider: 'bmad', title: 'X', goal: 'Y', confirmed: true }),
                    });

                    it('can recover the same allocated runtime after creation returns uncertain', async () => {
                        const root = mkdtempSync(join(tmpdir(), 'initiatives-managed-interrupted-'));
                        let bootstrap;
                        const board = await createSpecServer({ root, canCreateManagedSession: async () => true,
                            createManagedSession: async prompt => { bootstrap = prompt; throw new Error('Connection interrupted'); } });
                        try {
                            const response = await fetch(`http://127.0.0.1:${board.port}/api/initiatives/create`, {
                                method: 'POST', headers: { 'content-type': 'application/json', 'x-speckit-token': board.token },
                                body: JSON.stringify({ expectedRoot: root, provider: 'bmad', title: 'X', goal: 'Y', confirmed: true }),
                            });
                            const result = await response.json();
                            assert.match(result.deliveryError, /uncertain/);
                            const proof = bootstrap.match(/one-time allocation proof "([a-f0-9]{64})"/)?.[1];
                            const row = getInitiative(root, result.initiative.id);
                            const recovered = board.recoverInitiativeAllocation({ ...ref(row), proof }, 'managed-runtime');
                            assert.equal(board.claimInitiative(ref(recovered), 'managed-runtime').ownerRuntimeId, 'managed-runtime');
                        } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
                    });
                    await ready;
                    const row = listInitiatives(root)[0];
                    const proof = bootstrap.match(/one-time allocation proof "([a-f0-9]{64})"/)?.[1];
                    assert.ok(proof);
                    assert.ok(!JSON.stringify(row).includes(proof));
                    assert.throws(() => board.recoverInitiativeAllocation({ ...ref(row), proof: '0'.repeat(64) }, 'other-runtime'), /proof does not match/);
                    const recovered = board.recoverInitiativeAllocation({ ...ref(row), proof }, 'managed-runtime');
                    assert.equal(recovered.allocation.runtimeId, 'managed-runtime');
                    assert.equal(recovered.allocation.proofHash, undefined);
                    assert.throws(() => board.recoverInitiativeAllocation({ ...ref(row), proof }, 'other-runtime'), /changed/);
                    assert.throws(() => board.claimInitiative(ref(recovered), 'other-runtime'), /recorded allocated runtime/);
                    const claimed = board.claimInitiative(ref(recovered), 'managed-runtime');
                    release({ sessionId: 'managed-runtime' });
                    const result = await (await pending).json();
                    assert.equal(result.initiative.ownerRuntimeId, claimed.ownerRuntimeId);
                    assert.equal(result.initiative.state, 'running');
                } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
            });
            const result = await response.json();
            assert.match(result.deliveryError, /allocation is uncertain/);
            const saved = getInitiative(root, result.initiative.id);
            assert.equal(saved.allocation.status, 'requested');
            assert.throws(() => board.claimInitiative(ref(saved), 'unknown-runtime'), /recorded allocated runtime/);
            assert.equal(creates, 1);
        } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('does not deliver an action if the initiative changes during peer discovery', async () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-discovery-race-'));
        let block = false, release, entered;
        const ready = new Promise(resolve => { entered = resolve; });
        const sent = [];
        const board = await createSpecServer({
            root,
            discoverChildren: async () => {
                if (!block) return { children: [], note: null };
                entered();
                return new Promise(resolve => { release = resolve; });
            },
            send: async (...args) => { sent.push(args); return true; },
        });
        try {
            const row = claim(root, create(root));
            block = true;
            const pending = fetch(`http://127.0.0.1:${board.port}/api/initiatives/action`, {
                method: 'POST', headers: { 'content-type': 'application/json', 'x-speckit-token': board.token },
                body: JSON.stringify({ expectedRoot: root, ...ref(row), action: 'ask', question: 'Status?' }),
            });
            await ready;
            updateInitiative(root, { ...ref(row), state: 'paused' }, 'runtime-1');
            release({ children: [{ sessionId: 'runtime-1' }], note: null });
            assert.equal((await pending).status, 409);
            assert.equal(sent.length, 0);
        } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('reconciles an interrupted decision application without silently replaying it', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-decision-recovery-'));
        try {
            writeFileSync(join(root, 'source.txt'), 'original');
            writeFileSync(join(root, 'inspection.txt'), 'No side effects found.');
            let row = claim(root, create(root));
            row = publishInitiativeDecision(root, { ...ref(row), key: 'scope', question: 'Choose scope', context: 'Scope matters.',
                sources: ['source.txt'], options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }, 'runtime-1');
            const decisionId = row.decisions[0].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'a' });
            const answerId = row.decisions[0].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            const reconcile = { ...ref(row), decisionId, answerId, resolution: 'not-applied', path: 'inspection.txt', summary: 'Inspected side effects.' };
            assert.throws(() => reconcileInitiativeDecision(root, reconcile, 'other'), /Only the claimed/);
            assert.throws(() => reconcileInitiativeDecision(root, { ...reconcile, path: 'missing.txt' }, 'runtime-1'), /regular repository file/);
            writeFileSync(join(root, 'source.txt'), 'changed');
            row = reconcileInitiativeDecision(root, reconcile, 'runtime-1');
            assert.equal(row.decisions[0].status, 'stale');
            assert.equal(row.decisions[0].reconciliation.resolution, 'not-applied');
            assert.throws(() => beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1'), /changed|already/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('records an already applied answer only with an outcome and reconciliation evidence', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-decision-applied-'));
        try {
            writeFileSync(join(root, 'inspection.txt'), 'The approved change is present.');
            let row = claim(root, create(root));
            row = publishInitiativeDecision(root, { ...ref(row), key: 'scope', question: 'Choose scope', context: 'Scope matters.',
                options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }, 'runtime-1');
            const decisionId = row.decisions[0].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'a' });
            const answerId = row.decisions[0].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            const reconciliation = { ...ref(row), decisionId, answerId, resolution: 'applied', path: 'inspection.txt', summary: 'Inspected output.' };
            assert.throws(() => reconcileInitiativeDecision(root, reconciliation, 'runtime-1'), /applied decision outcome/);
            row = reconcileInitiativeDecision(root, { ...reconciliation, outcome: 'Approved scope applied.' }, 'runtime-1');
            assert.equal(row.decisions[0].status, 'acknowledged');
            assert.equal(row.history.at(-1).action, 'decision-reconciled');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('requires current reconciliation evidence before retrying an unapplied answer', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-decision-retry-'));
        try {
            writeFileSync(join(root, 'inspection.txt'), 'No side effects.');
            let row = claim(root, create(root));
            row = publishInitiativeDecision(root, { ...ref(row), key: 'scope', question: 'Choose scope', context: 'Scope matters.',
                options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }, 'runtime-1');
            const decisionId = row.decisions[0].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'a' });
            const answerId = row.decisions[0].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            const inspection = { decisionId, answerId, resolution: 'not-applied', path: 'inspection.txt', summary: 'Inspected side effects.' };
            row = reconcileInitiativeDecision(root, { ...ref(row), ...inspection }, 'runtime-1');
            assert.equal(getInitiative(root, row.id).decisions[0].reconciliationCurrent, true);
            writeFileSync(join(root, 'inspection.txt'), 'Rechecked; no side effects.');
            assert.equal(getInitiative(root, row.id).decisions[0].reconciliationCurrent, false);
            assert.throws(() => beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1'), /reconciliation evidence changed/i);
            row = reconcileInitiativeDecision(root, { ...ref(row), ...inspection }, 'runtime-1');
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            assert.equal(row.decisions[0].status, 'applying');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('links canonical artifacts and reports external input drift without overwriting them', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-artifacts-'));
        try {
            let row = claim(root, create(root));
            writeFileSync(join(root, 'plan.md'), 'business plan');
            writeFileSync(join(root, 'source.md'), 'original');
            row = referenceInitiativeArtifact(root, { ...ref(row), path: 'plan.md', system: 'business-plan', role: 'derived', inputs: ['source.md'] }, 'runtime-1');
            assert.equal(getInitiative(root, row.id).artifacts[0].inputs[0].state, 'current');
            writeFileSync(join(root, 'source.md'), 'changed');
            assert.equal(getInitiative(root, row.id).artifacts[0].inputs[0].state, 'changed');
            assert.throws(() => referenceInitiativeArtifact(root, { ...ref(row), path: 'plan.md', system: 'bmad', role: 'derived', inputs: [] }, 'runtime-1'), /different recorded owner/);
            assert.throws(() => referenceInitiativeArtifact(root, { ...ref(row), path: '../outside', system: 'bmad', role: 'source', inputs: [] }, 'runtime-1'), /regular repository file/);
            rmSync(join(root, 'plan.md'));
            assert.equal(getInitiative(root, row.id).artifacts[0].state, 'unavailable');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('keeps stale decisions blocking until a fresh decision is answered', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-stale-'));
        try {
            let row = claim(root, create(root));
            writeFileSync(join(root, 'scope.md'), 'before');
            const request = { ...ref(row), key: 'scope', question: 'Choose scope', context: 'Scope changed.',
                sources: ['scope.md'], options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] };
            row = publishInitiativeDecision(root, request, 'runtime-1');
            const decisionId = row.decisions[0].id;
            writeFileSync(join(root, 'scope.md'), 'after');
            assert.throws(() => answerInitiativeDecision(root, { ...ref(row), decisionId, value: 'yes' }), /source changed/);
            row = retireStaleInitiativeDecision(root, { ...ref(row), decisionId }, 'runtime-1');
            assert.throws(() => queueDispatch(root, { ...ref(row), capability: 'bmad', summary: 'Work' }, 'runtime-1'), /decision/);
            row = publishInitiativeDecision(root, { ...request, ...ref(row), key: 'scope-revised', supersedes: decisionId }, 'runtime-1');
            assert.equal(row.decisions[0].status, 'superseded');
            assert.equal(row.decisions[1].status, 'pending');
            const replacementId = row.decisions[1].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId: replacementId, value: 'yes' });
            const answerId = row.decisions[1].answer.id;
            writeFileSync(join(root, 'scope.md'), 'changed again');
            assert.throws(() => beginInitiativeDecision(root, { ...ref(row), decisionId: replacementId, answerId }, 'runtime-1'), /source changed/);
            row = retireStaleInitiativeDecision(root, { ...ref(row), decisionId: replacementId }, 'runtime-1');
            assert.equal(row.decisions[1].status, 'stale');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('requires a current canonical Copilot plan and approved preview before setup can start', () => {
        const root = mkdtempSync(join(tmpdir(), 'copilot-setup-approval-'));
        try {
            const missing = { state: 'observed', marketplace: 'missing', plugins: [
                { name: 'bmad-core-tools', state: 'missing' }, { name: 'bmad-method', state: 'missing' },
            ] };
            const registered = { ...missing, marketplace: 'registered' };
            let current = missing;
            const inspect = () => ({ ...current, plan: copilotSetupPlan(current) });
            let row = claim(root, createInitiative(root, { provider: 'bmad', title: 'Setup', goal: 'Set up BMAD', setupKind: 'bmad-copilot' }));
            const plan = copilotSetupPlan(current);
            const preview = { ...plan, key: 'marketplace', capability: 'bmad', summary: 'Register marketplace' };
            assert.throws(() => publishSetupDecision(root, { ...ref(row), ...preview, command: 'different command' }, 'runtime-1', inspect), /plan changed/);
            row = publishSetupDecision(root, { ...ref(row), ...preview }, 'runtime-1', inspect);
            const decisionId = row.decisions[0].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'approve' });
            const answerId = row.decisions[0].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Approved.' }, 'runtime-1');
            const dispatch = { capability: 'bmad', category: 'setup', stage: plan.stage, summary: preview.summary, setupDecisionId: decisionId };
            current = registered;
            assert.throws(() => queueDispatch(root, { ...ref(row), ...dispatch }, 'runtime-1', inspect), /plan changed/);
            current = missing;
            row = queueDispatch(root, { ...ref(row), ...dispatch }, 'runtime-1', inspect);
            current = registered;
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId: row.dispatches[0].id,
                state: 'allocated', session: child }, 'runtime-1', inspect), /plan changed/);
            assert.equal(getInitiative(root, row.id).dispatches[0].state, 'queued');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('never dispatches rejected Copilot setup and requires a specific project setup preview', () => {
        const root = mkdtempSync(join(tmpdir(), 'copilot-setup-reject-'));
        try {
            const snapshot = { state: 'observed', marketplace: 'registered', plugins: [
                { name: 'bmad-core-tools', state: 'enabled' }, { name: 'bmad-method', state: 'enabled' },
            ] };
            const inspect = () => ({ ...snapshot, plan: copilotSetupPlan(snapshot) });
            let row = claim(root, createInitiative(root, { provider: 'bmad', title: 'Setup', goal: 'Set up BMAD', setupKind: 'bmad-copilot' }));
            const plan = copilotSetupPlan(snapshot);
            const preview = { ...plan, key: 'project', capability: 'bmad', summary: 'Set up this project',
                effects: 'Create project configuration after reviewing its settings.', affected: ['_bmad/config.toml'] };
            row = publishSetupDecision(root, { ...ref(row), ...preview }, 'runtime-1', inspect);
            const decisionId = row.decisions[0].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'reject' });
            const answerId = row.decisions[0].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Declined.' }, 'runtime-1');
            assert.throws(() => queueDispatch(root, { ...ref(row), capability: 'bmad', category: 'setup',
                stage: plan.stage, summary: preview.summary, setupDecisionId: decisionId }, 'runtime-1', inspect), /approval/);
            assert.equal(getInitiative(root, row.id).dispatches.length, 0);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('requires renewed review when an acknowledged setup decision changes across a retry', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-setup-decision-'));
        try {
            writeFileSync(join(root, 'setup-plan.md'), 'original');
            let row = claim(root, create(root));
            const request = { key: 'setup', capability: 'bmad', stage: 'install', summary: 'Install provider',
                scope: 'project', command: 'installer', effects: 'Add files', affected: ['.agents/skills'], sources: ['setup-plan.md'] };
            const dispatch = { capability: 'bmad', category: 'setup', stage: 'install', summary: 'Install provider' };
            assert.throws(() => queueDispatch(root, { ...ref(row), ...dispatch }, 'runtime-1'), /approval/);
            row = publishSetupDecision(root, { ...ref(row), ...request }, 'runtime-1');
            const decisionId = row.decisions[0].id;
            assert.match(row.decisions[0].context, /installer/);
            assert.throws(() => queueDispatch(root, { ...ref(row), ...dispatch, setupDecisionId: decisionId }, 'runtime-1'), /decision/);
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'approve' });
            const answerId = row.decisions[0].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Approved setup.' }, 'runtime-1');
            assert.throws(() => queueDispatch(root, { ...ref(row), ...dispatch, stage: 'repair', setupDecisionId: decisionId }, 'runtime-1'), /does not match/);
            row = queueDispatch(root, { ...ref(row), ...dispatch, setupDecisionId: decisionId }, 'runtime-1');
            const original = row.dispatches[0].id;
            assert.throws(() => queueDispatch(root, { ...ref(row), ...dispatch, setupDecisionId: decisionId }, 'runtime-1'), /already has a dispatch/);
            row = updateDispatch(root, { ...ref(row), dispatchId: original, state: 'failed' }, 'runtime-1');
            row = retryDispatch(root, { ...ref(row), dispatchId: original }, 'runtime-1');
            const retry = row.dispatches[1].id;
            writeFileSync(join(root, 'setup-plan.md'), 'changed');
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId: retry, state: 'allocated', session: child }, 'runtime-1'), /source changed/);
            row = retireStaleInitiativeDecision(root, { ...ref(row), decisionId }, 'runtime-1');
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId: retry, state: 'allocated', session: child }, 'runtime-1'), /approval/);
            row = publishSetupDecision(root, { ...ref(row), ...request, key: 'setup-updated', supersedes: decisionId }, 'runtime-1');
            const replacement = row.decisions[1].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId: replacement, value: 'approve' });
            const replacementAnswer = row.decisions[1].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId: replacement, answerId: replacementAnswer }, 'runtime-1');
            row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId: replacement, answerId: replacementAnswer, outcome: 'Reviewed updated plan.' }, 'runtime-1');
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId: retry, state: 'allocated', session: child }, 'runtime-1'), /approval/);
            assert.throws(() => queueDispatch(root, { ...ref(row), ...dispatch, setupDecisionId: replacement }, 'runtime-1'), /stage already has a dispatch/);
            row = reauthorizeSetupDispatch(root, { ...ref(row), dispatchId: retry, setupDecisionId: replacement }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId: retry, state: 'allocated', session: child }, 'runtime-1');
            assert.equal(row.dispatches[1].state, 'allocated');
            writeFileSync(join(root, 'setup-plan.md'), 'changed again');
            assert.throws(() => updateDispatch(root, { ...ref(row), dispatchId: retry, state: 'running' }, 'runtime-1'), /source changed/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('never treats a rejected setup preview as authorization', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-setup-reject-'));
        try {
            let row = claim(root, create(root));
            const preview = { key: 'install', capability: 'bmad', stage: 'install', summary: 'Install provider',
                scope: 'project', command: 'installer', effects: 'Add files', affected: ['.agents/skills'] };
            row = publishSetupDecision(root, { ...ref(row), ...preview }, 'runtime-1');
            const decisionId = row.decisions[0].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'reject' });
            const answerId = row.decisions[0].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Do not install.' }, 'runtime-1');
            assert.throws(() => queueDispatch(root, { ...ref(row), capability: 'bmad', category: 'setup',
                stage: 'install', summary: 'Install provider', setupDecisionId: decisionId }, 'runtime-1'), /approval/);
            assert.equal(getInitiative(root, row.id).dispatches.length, 0);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('does not reauthorize a queued stage using a changed command or scope', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-setup-preview-'));
        try {
            let row = claim(root, create(root));
            const preview = { key: 'first', capability: 'bmad', stage: 'install', summary: 'Install provider',
                scope: 'project', command: 'installer', effects: 'Add files', affected: ['.agents/skills'] };
            const approve = (decisionId) => {
                row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'approve' });
                const answerId = row.decisions.find(item => item.id === decisionId).answer.id;
                row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
                row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Approved.' }, 'runtime-1');
            };
            row = publishSetupDecision(root, { ...ref(row), ...preview }, 'runtime-1');
            const initial = row.decisions[0].id;
            approve(initial);
            row = queueDispatch(root, { ...ref(row), capability: preview.capability, category: 'setup',
                stage: preview.stage, summary: preview.summary, setupDecisionId: initial }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            row = publishSetupDecision(root, { ...ref(row), ...preview, key: 'changed', command: 'different-installer' }, 'runtime-1');
            const changed = row.decisions[1].id;
            approve(changed);
            assert.throws(() => reauthorizeSetupDispatch(root, { ...ref(row), dispatchId, setupDecisionId: changed }, 'runtime-1'), /same setup stage/);
            assert.equal(getInitiative(root, row.id).dispatches[0].setupDecisionId, initial);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('can attach a preview to an unassigned legacy stage but not one already started', () => {
        for (const state of ['queued', 'failed']) {
            const root = mkdtempSync(join(tmpdir(), 'initiative-legacy-setup-'));
            try {
                let row = claim(root, create(root));
                const legacy = { id: '21234567-89ab-cdef-0123-456789abcdef', capability: 'bmad', category: 'setup', stage: 'install',
                    summary: 'Install provider', state, attempt: 1, ...(state === 'failed' ? { session: child } : {}) };
                row = saveBoardRecord(root, 'initiatives', row.id, { ...row, dispatches: [legacy] }, row.revision);
                row = publishSetupDecision(root, { ...ref(row), key: 'preview', capability: 'bmad', stage: 'install',
                    summary: 'Install provider', scope: 'project', command: 'installer', effects: 'Add files',
                    affected: ['.agents/skills'] }, 'runtime-1');
                const decisionId = row.decisions[0].id;
                row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'approve' });
                const answerId = row.decisions[0].answer.id;
                row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
                row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Approved.' }, 'runtime-1');
                if (state === 'failed') {
                    assert.throws(() => reauthorizeSetupDispatch(root, { ...ref(row), dispatchId: legacy.id, setupDecisionId: decisionId }, 'runtime-1'), /manual reconciliation/);
                } else {
                    row = reauthorizeSetupDispatch(root, { ...ref(row), dispatchId: legacy.id, setupDecisionId: decisionId }, 'runtime-1');
                    row = updateDispatch(root, { ...ref(row), dispatchId: legacy.id, state: 'allocated', session: child }, 'runtime-1');
                    assert.equal(row.dispatches[0].state, 'allocated');
                }
            } finally { rmSync(root, { recursive: true, force: true }); }
        }
    });

    it('never retries a setup command just because its verification evidence went stale', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-setup-stale-output-'));
        try {
            writeFileSync(join(root, 'setup-output.md'), 'installed');
            let row = claim(root, create(root));
            const preview = { key: 'install', capability: 'bmad', stage: 'install', summary: 'Install provider',
                scope: 'project', command: 'installer', effects: 'Add files', affected: ['.agents/skills'] };
            row = publishSetupDecision(root, { ...ref(row), ...preview }, 'runtime-1');
            const decisionId = row.decisions[0].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'approve' });
            const answerId = row.decisions[0].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Approved.' }, 'runtime-1');
            row = queueDispatch(root, { ...ref(row), capability: preview.capability, category: 'setup',
                stage: preview.stage, summary: preview.summary, setupDecisionId: decisionId }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'running' }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'verified', evidence: {
                path: 'setup-output.md', revision: 'a'.repeat(40), command: 'verify installed files', outcome: 'passed',
            } }, 'runtime-1');
            writeFileSync(join(root, 'setup-output.md'), 'changed externally');
            assert.throws(() => retryDispatch(root, { ...ref(row), dispatchId }, 'runtime-1'), /must be reconciled.*not rerun/i);
            assert.equal(getInitiative(root, row.id).dispatches.length, 1);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('treats a completed initiative as stale when an acknowledged decision source changes', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiative-completion-decision-'));
        try {
            writeFileSync(join(root, 'scope.md'), 'reviewed');
            writeFileSync(join(root, 'evidence.txt'), 'passed');
            let row = claim(root, create(root));
            row = publishInitiativeDecision(root, { ...ref(row), key: 'scope', question: 'Scope?', context: 'Review.',
                sources: ['scope.md'], options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] }, 'runtime-1');
            const decisionId = row.decisions[0].id;
            row = deliveredAnswer(root, { ...ref(row), decisionId, value: 'yes' });
            const answerId = row.decisions[0].answer.id;
            row = beginInitiativeDecision(root, { ...ref(row), decisionId, answerId }, 'runtime-1');
            row = acknowledgeInitiativeDecision(root, { ...ref(row), decisionId, answerId, outcome: 'Applied.' }, 'runtime-1');
            row = queueDispatch(root, { ...ref(row), capability: 'bmad', summary: 'Verify' }, 'runtime-1');
            const dispatchId = row.dispatches[0].id;
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'allocated', session: child }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'running' }, 'runtime-1');
            row = updateDispatch(root, { ...ref(row), dispatchId, state: 'verified', evidence: {
                path: 'evidence.txt', revision: 'a'.repeat(40), command: 'verify', outcome: 'passed',
            } }, 'runtime-1');
            writeFileSync(join(root, 'scope.md'), 'changed');
            assert.throws(() => queueDispatch(root, { ...ref(row), capability: 'bmad', summary: 'More work' }, 'runtime-1'), /source changed/);
            assert.throws(() => updateInitiative(root, { ...ref(row), state: 'completed' }, 'runtime-1'), /source changed/);
            writeFileSync(join(root, 'scope.md'), 'reviewed');
            row = updateInitiative(root, { ...ref(row), state: 'completed' }, 'runtime-1');
            writeFileSync(join(root, 'scope.md'), 'changed');
            assert.equal(getInitiative(root, row.id).completionCurrent, false);
            assert.equal(reopenInitiative(root, ref(row), 'runtime-1').state, 'running');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('archives history without losing it when the live record reaches its journal limit', () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-history-'));
        try {
            let row = claim(root, create(root));
            for (let i = 0; i < 151; i++) {
                row = updateInitiative(root, { ...ref(row), state: 'running', detail: `Update ${i}` }, 'runtime-1');
            }
            assert.equal(row.historyArchives.length, 1);
            assert.equal(getInitiativeHistory(root, row.id, row.historyArchives[0]).history.length, 150);
            assert.throws(() => getInitiativeHistory(root, row.id, 'other'), /Unknown/);
            assert.equal(listInitiatives(root).length, 1);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('archives large history in bounded chunks and continues accepting updates', async () => {
        const root = mkdtempSync(join(tmpdir(), 'initiatives-history-large-'));
        try {
            let row = claim(root, create(root));
            const detail = 'x'.repeat(2000);
            for (let i = 0; i < 80; i++) {
                row = updateInitiative(root, { ...ref(row), state: 'running', detail }, 'runtime-1');
            }
            const server = await createSpecServer({ root });
            try {
                const base = `http://127.0.0.1:${server.port}`;
                const headers = { 'x-speckit-token': server.token };
                const list = async () => {
                    const response = await fetch(`${base}/api/initiatives`, { headers });
                    assert.equal(response.status, 200);
                    return (await response.json()).initiatives[0];
                };
                const archives = async ids => Promise.all(ids.map(async id => {
                    const response = await fetch(`${base}/api/initiatives/history?id=${encodeURIComponent(row.id)}&archive=${encodeURIComponent(id)}`, { headers });
                    assert.equal(response.status, 200);
                    return (await response.json()).archive;
                }));

                let visible = await list();
                assert.ok(visible.historyArchives.length > 1);
                let archived = await archives(visible.historyArchives);
                assert.equal(archived.reduce((count, archive) => count + archive.history.length, visible.history.length), 82);
                for (const id of visible.historyArchives) {
                    assert.ok(statSync(join(root, '.speckit-companion', 'initiative-history', `${id}.json`)).size <= 64 * 1024);
                }
                row = updateInitiative(root, { ...ref(row), state: 'running', detail }, 'runtime-1');
                visible = await list();
                archived = await archives(visible.historyArchives);
                assert.equal(archived.reduce((count, archive) => count + archive.history.length, visible.history.length), 83);
            } finally { await server.close(); }
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('keeps the initiatives API available when recorded evidence becomes unreadable', async t => {
        if (process.platform === 'win32') { t.skip('POSIX file permissions are required'); return; }
        const root = mkdtempSync(join(tmpdir(), 'initiatives-unreadable-evidence-'));
        const evidencePath = join(root, 'evidence.md');
        writeFileSync(evidencePath, 'Private evidence');
        saveBoardRecord(root, 'initiatives', 'initiative-1', {
            title: 'Example', goal: 'Check evidence', provider: 'bmad', state: 'running', history: [],
            dispatches: [{ id: 'dispatch-1', state: 'verified', evidence: { path: 'evidence.md', digest: 'a'.repeat(64) } }],
        }, null);
        try {
            chmodSync(evidencePath, 0);
            const check = async () => {
                const server = await createSpecServer({ root });
                try {
                    const response = await fetch(`http://127.0.0.1:${server.port}/api/initiatives`,
                        { headers: { 'x-speckit-token': server.token } });
                    const body = await response.json();
                    assert.equal(response.status, 200);
                    assert.equal(body.initiatives[0].dispatches[0].evidenceCurrent, false);
                } finally { await server.close(); }
            };
            if (process.getuid?.() === 0) {
                chmodSync(root, 0o755);
                const serverUrl = new URL('../com.github.copilot/extensions/speckit-companion/server.mjs', import.meta.url).href;
                const script = `import { createSpecServer } from ${JSON.stringify(serverUrl)}; const server = await createSpecServer({ root: process.argv[1] }); try { const response = await fetch(\`http://127.0.0.1:\${server.port}/api/initiatives\`, { headers: { 'x-speckit-token': server.token } }); const body = await response.json(); if (response.status !== 200 || body.initiatives[0].dispatches[0].evidenceCurrent !== false) process.exitCode = 1; } finally { await server.close(); }`;
                const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, root],
                    { uid: 65534, encoding: 'utf8' });
                assert.equal(result.status, 0, result.stderr || result.stdout);
            } else {
                await check();
            }
        } finally {
            chmodSync(evidencePath, 0o600);
            rmSync(root, { recursive: true, force: true });
        }
    });
});

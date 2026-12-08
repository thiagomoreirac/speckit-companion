import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { coordinatorConfiguration, coordinatorInventory, saveCoordinatorConfiguration, validateGraph, requestCoordinator, claimCoordinator, reconcileCoordinator, coordinatorSnapshot, coordinatorPrompt } from '../com.github.copilot/extensions/speckit-companion/coordinator.mjs';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';
import { boardRecord } from '../com.github.copilot/extensions/speckit-companion/board-records.mjs';

const ownerId = '11111111-1111-4111-8111-111111111111';
const childId = '22222222-2222-4222-8222-222222222222';
const session = { sessionId: childId, name: 'Spec 001 - Foundation - Implement', url: `ghapp://sessions/${childId}` };
const specs = [{ id: 'specs/001-base', title: 'Foundation' }, { id: 'specs/002-consumer', title: 'Consumer' }];
const edge = { from: specs[0].id, to: specs[1].id, kind: 'integration', contract: 'Foundation acceptance and integrated API contract pass on the pinned revision.' };

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'coordinator-'));
    for (const spec of specs) {
        mkdirSync(join(root, spec.id), { recursive: true });
        writeFileSync(join(root, spec.id, 'spec.md'), `# ${spec.title}\n\n**FR-001**: Save records.\n`);
        writeFileSync(join(root, spec.id, 'tasks.md'), '# Tasks\n\n- [x] T001 Implement records.\n');
    }
    const inventory = coordinatorInventory(root, specs);
    const input = { ...coordinatorConfiguration(root), nodes: specs.map(spec => spec.id), edges: [edge], confirmed: true };
    const save = extra => saveCoordinatorConfiguration(root, { ...input, ...extra }, inventory);
    const evidence = { path: 'acceptance.txt', command: 'npm test -- api-contract', revision: 'a'.repeat(40), outcome: 'passed' };
    writeFileSync(join(root, evidence.path), 'api contract passed, exit code 0\n');
    return { root, inventory, input, save, evidence, close: () => rmSync(root, { recursive: true, force: true }) };
}
function claimed(f) {
    const config = f.save();
    const requested = requestCoordinator(f.root, config.revision);
    return claimCoordinator(f.root, { runId: requested.runId, revision: requested.revision,
        sessionId: ownerId, name: 'Multi-spec coordinator', url: `ghapp://sessions/${ownerId}` }, 'owner-runtime');
}
function update(f, run, nodes, state = 'running', runtime = 'owner-runtime') {
    return reconcileCoordinator(f.root, { runId: run.runId, revision: run.revision, state, nodes }, runtime);
}
function call(board, path, body, token = board.token) {
    return new Promise((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port: board.port, path, method: body ? 'POST' : 'GET',
            headers: { 'x-speckit-token': token, 'content-type': 'application/json' } }, res => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end(body ? JSON.stringify(body) : undefined);
    });
}

describe('multi-spec coordinator contracts', () => {
    it('keeps requirement and task identities scoped to specs and does not infer completion or edges', () => {
        const f = fixture();
        try {
            assert.equal(f.inventory.length, 6);
            assert.ok(f.inventory.some(node => node.id === 'specs/001-base:FR-001'));
            assert.ok(f.inventory.some(node => node.id === 'specs/002-consumer:FR-001'));
            f.save();
            const view = coordinatorSnapshot(f.root);
            assert.equal(view.nodes[0].state, 'queued');
            assert.equal(view.nodes[1].ready, false);
            assert.deepEqual(validateGraph(view.nodes, [edge]).layers, [[specs[0].id], [specs[1].id]]);
            assert.throws(() => validateGraph(view.nodes, [edge, { ...edge, from: edge.to, to: edge.from }]), /cycle/);
            assert.throws(() => validateGraph(view.nodes, [edge, edge]), /Duplicate/);
            assert.throws(() => validateGraph(view.nodes, [{ ...edge, from: 'unknown' }]), /selected/);
        } finally { f.close(); }
    });

    describe('coordinator canvas interactions', () => {
        let browser;
        before(async () => {
            const { chromium } = await import('playwright-core');
            for (const options of [{ channel: 'chrome' }, { channel: 'msedge' }, {}]) {
                try {
                    browser = await chromium.launch({ headless: true, timeout: 15000, ...options });
                    break;
                }
                catch (error) { if (!/executable|distribution|browser.*not found/i.test(error.message)) throw error; }
            }
        }, { timeout: 60000 });
        after(async () => {
            await browser?.close();
        }, { timeout: 180000 });
        it('selects specifications and starts a reviewed coordinator scope', { timeout: 60000 }, async t => {
            if (!browser) { t.skip('No installed Chromium browser is available.'); return; }
            const f = fixture(), sent = [];
            const board = await createSpecServer({ root: f.root, send: async prompt => { sent.push(prompt); return true; } });
            const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
            page.setDefaultTimeout(10000);
            page.setDefaultNavigationTimeout(30000);
            try {
                await page.goto(board.url);
                await page.waitForFunction(() => Boolean(document.querySelector('#repository-root')?.value));
                assert.equal(await page.locator('#new-spec-toggle').evaluate(node => node.closest('.board-tools')?.contains(document.querySelector('[data-filter="active"]'))), true);
                await page.locator('#coordinator-launch-toggle').click();
                await page.getByText('Choose specifications', { exact: true }).waitFor();
                assert.equal(await page.locator('.coordinator-spec-card').count(), 2);
                assert.match(await page.locator('.coordinator-spec-card').first().textContent(), /Specify:.*Plan:.*Tasks:.*Implement:/);
                await page.locator('.coordinator-spec-card').first().locator('input').check();
                await page.locator('.coordinator-spec-card').last().locator('input').check();
                await page.locator('.coordinator-scope .coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save selected scope' }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Scope saved'));
                assert.equal(board.getCoordinator().config.nodes.length, 2);
                await page.getByRole('button', { name: 'Start coordinator session', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Request sent'));
                assert.equal(board.getCoordinator().run.policy.nodes.length, 2);
                assert.match(sent[0], /coordinator/i);
                assert.equal(await page.locator('.coordinator-spec-card input:disabled').count(), 2);
            } finally {
                await page.close();
                await board.close();
                f.close();
            }
        });
        it('configures a DAG, opens child actions and preserves drafts at desktop and narrow widths', { timeout: 60000 }, async t => {
            if (!browser) { t.skip('No installed Chromium browser is available.'); return; }
            const f = fixture(), sent = [];
            const board = await createSpecServer({ root: f.root, send: async prompt => { sent.push(prompt); return true; } });
            try {
                const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
                page.setDefaultTimeout(10000);
                page.setDefaultNavigationTimeout(30000);
                const errors = [];
                page.on('pageerror', error => errors.push(error.message));
                await page.goto(board.url);
                await page.waitForFunction(() => Boolean(document.querySelector('#repository-root')?.value));
                await page.locator('#board-tools-toggle').click();
                await page.locator('#coordinator-toggle').click();
                await page.locator('.coordinator-node-picker label').filter({ hasText: 'spec: Foundation' }).locator('input').check();
                await page.locator('.coordinator-node-picker label').filter({ hasText: 'spec: Consumer' }).locator('input').check();
                await page.locator('#coordinator-from').selectOption(edge.from);
                await page.locator('#coordinator-to').selectOption(edge.to);
                await page.locator('#coordinator-edge-kind').selectOption('integration');
                await page.locator('#coordinator-contract').fill(edge.contract);
                await page.getByRole('button', { name: 'Add dependency', exact: true }).click();
                await page.locator('.coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save reviewed policy and graph', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Reviewed policy saved'));
                await page.locator('.coordinator-policy-section summary').first().click();
                const feedback = page.locator('#coordinator-feedback-mandate');
                await feedback.fill('Avoid routine confirmations; preserve mandatory gates.');
                await page.getByRole('button', { name: 'Refresh records', exact: true }).click();
                assert.equal(await feedback.inputValue(), 'Avoid routine confirmations; preserve mandatory gates.');
                await page.locator('.coordinator-policy-section summary').first().click();
                await page.getByRole('button', { name: 'Propose instructions', exact: true }).first().click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Request sent'));
                assert.match(sent.at(-1), /Avoid routine confirmations; preserve mandatory gates/);
                assert.equal(await feedback.inputValue(), 'Avoid routine confirmations; preserve mandatory gates.');
                await page.getByRole('button', { name: 'Execution graph', exact: true }).click();
                await page.getByRole('button', { name: 'Configure policy', exact: true }).click();
                assert.equal(await feedback.inputValue(), 'Avoid routine confirmations; preserve mandatory gates.');
                await page.getByRole('button', { name: 'Execution graph', exact: true }).click();
                assert.equal(await page.locator('.coordinator-node').count(), 2);
                assert.equal(await page.locator('.coordinator-edge-integration').count(), 1);
                await page.getByRole('button', { name: 'Start coordinator session', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Request sent'));
                const requested = board.getCoordinator().run;
                let run = board.claimCoordinator({ runId: requested.runId, revision: requested.revision, sessionId: ownerId,
                    name: 'Coordinator', url: `ghapp://sessions/${ownerId}` }, 'ui-runtime');
                run = board.reconcileCoordinator({ runId: run.runId, revision: run.revision, state: 'running',
                    nodes: [{ id: edge.from, state: 'awaiting-validation', session, detail: '<img src=x onerror=alert(1)>' }] }, 'ui-runtime');
                await page.locator('.coordinator-node[data-state="awaiting-validation"]').waitFor();
                await page.locator('.coordinator-node[data-state="awaiting-validation"]').click();
                await page.getByRole('button', { name: 'Run validation', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Request sent'));
                assert.match(sent.at(-1), /Run the missing focused validation/);
                assert.equal(await page.locator('.coordinator-node-detail img').count(), 0);
                for (const width of [1280, 480]) {
                    await page.setViewportSize({ width, height: 860 });
                    const bounds = await page.locator('.coordinator-execution').evaluate(element => ({
                        width: element.getBoundingClientRect().width, scroll: element.scrollWidth,
                    }));
                    assert.ok(bounds.scroll <= bounds.width + 1, `Coordinator overflows at ${width}px`);
                }
                run = board.reconcileCoordinator({ runId: run.runId, revision: run.revision, state: 'paused', nodes: [] }, 'ui-runtime');
                await page.getByRole('button', { name: 'Configure policy', exact: true }).click();
                await page.locator('.coordinator-policy-section summary').first().click();
                const textarea = page.locator('#coordinator-policy-mandate');
                await textarea.fill('Retain this unsaved policy draft.');
                await page.getByRole('button', { name: 'Refresh records', exact: true }).click();
                assert.equal(await textarea.inputValue(), 'Retain this unsaved policy draft.');
                await page.getByRole('button', { name: 'Configure policy', exact: true }).click();
                assert.equal(await textarea.inputValue(), 'Retain this unsaved policy draft.');
                assert.deepEqual(errors, []);
            } finally {
                await Promise.all(browser.contexts().map(context => context.close()));
                await board.close();
                f.close();
            }
        });
    });

    it('requires reviewed policy, rejects stale writes and pins the claimed run before dispatch', () => {
        const f = fixture();
        try {
            assert.throws(() => f.save({ confirmed: false }), /confirm/);
            const run = claimed(f);
            assert.throws(() => requestCoordinator(f.root, run.policyRevision), /already exists/);
            assert.throws(() => claimCoordinator(f.root, { ...run, revision: run.revision }, 'other-runtime'), /already claimed/);
            assert.throws(() => update(f, run, [], 'running', 'other-runtime'), /claimed coordinator/);
            assert.throws(() => update(f, { ...run, revision: 'stale' }, []), /Run changed/);
            assert.throws(() => f.save({ revision: run.policyRevision }), /Pause/);
            const paused = update(f, run, [], 'paused');
            const config = f.save({ revision: run.policyRevision, maxRetries: 0 });
            assert.notEqual(config.revision, paused.policyRevision);
            assert.equal(coordinatorSnapshot(f.root).run.policy.maxRetries, 2);
            assert.throws(() => f.save(), /policy changed/);
        } finally { f.close(); }
    });

    it('blocks consumers without current evidence and invalidates readiness when evidence changes', () => {
        const f = fixture();
        try {
            let run = claimed(f);
            assert.throws(() => update(f, run, [{ id: edge.to, state: 'running', session }]), /blocking dependency/);
            assert.throws(() => update(f, run, [{ id: edge.from, state: 'verified' }]), /current acceptance evidence/);
            run = update(f, run, [{ id: edge.from, state: 'verified', evidence: f.evidence }]);
            assert.equal(coordinatorSnapshot(f.root).nodes.find(node => node.id === edge.to).ready, true);
            writeFileSync(join(f.root, f.evidence.path), 'changed output\n');
            assert.equal(coordinatorSnapshot(f.root).nodes.find(node => node.id === edge.to).ready, false);
            assert.throws(() => update(f, run, [], 'completed'), /every selected node/);
            assert.throws(() => update(f, run, [{ id: edge.to, state: 'running', session }]), /blocking dependency/);
            run = update(f, run, specs.map(spec => ({ id: spec.id, state: 'verified', evidence: f.evidence })), 'completed');
            assert.equal(run.state, 'completed');
            assert.throws(() => update(f, run, [], 'running'), /immutable/);
        } finally { f.close(); }
    });

    it('enforces single-spec ownership, concurrency and retry limits', () => {
        const f = fixture();
        try {
            f.input.nodes = ['specs/001-base', 'specs/001-base:T001'];
            f.input.edges = [];
            f.input.maxConcurrentSessions = 1;
            f.input.maxRetries = 0;
            let run = claimed(f);
            const other = { ...session, sessionId: ownerId, url: `ghapp://sessions/${ownerId}` };
            assert.throws(() => update(f, run, [{ id: run.nodes[0].id, state: 'running', session }, { id: run.nodes[1].id, state: 'running', session: other }]), /budget|concurrent owners/);
            run = update(f, run, [{ id: run.nodes[0].id, state: 'running', session }]);
            assert.throws(() => update(f, run, [{ id: run.nodes[0].id, state: 'running', session: other }]), /replace/);
            run = update(f, run, [{ id: run.nodes[0].id, state: 'failed', detail: 'Contract failed.' }]);
            assert.throws(() => update(f, run, [{ id: run.nodes[0].id, state: 'running', session }]), /Retry budget/);
        } finally { f.close(); }
    });

    it('preserves long journals and completed runs when a new run starts', () => {
        const f = fixture();
        try {
            let run = claimed(f), entries = run.history.length;
            for (let i = 0; i < 160; i++) {
                run = update(f, run, [], 'paused');
                entries++;
            }
            assert.ok(run.historyArchives.length >= 1);
            for (let i = 0; i < 70; i++) {
                run = update(f, run, [{ id: edge.from, state: 'blocked', detail: 'x'.repeat(1000) }], 'paused');
                entries++;
            }
            assert.ok(run.historyArchives.length >= 2);
            const archivedEntries = run.historyArchives.reduce((sum, id) => sum + boardRecord(f.root, 'coordinator', id).history.length, 0);
            assert.equal(archivedEntries + run.history.length, entries);
            run = update(f, run, specs.map(spec => ({ id: spec.id, state: 'verified', evidence: f.evidence })), 'completed');
            const next = requestCoordinator(f.root, run.policyRevision);
            const archived = boardRecord(f.root, 'coordinator', next.previousRun);
            assert.equal(archived.runId, run.runId);
            assert.equal(archived.state, 'completed');
            assert.deepEqual(archived.historyArchives, run.historyArchives);
            assert.notEqual(next.runId, run.runId);
            assert.ok(next.nodes.every(node => node.state === 'queued'));
        } finally { f.close(); }
    });

    it('keeps improvement read-only and requires fresh node states for native decision requests', () => {
        const f = fixture();
        try {
            let run = claimed(f);
            const model = coordinatorSnapshot(f.root);
            const proposal = coordinatorPrompt(f.root, model, 'improve', { section: 'authority', feedback: 'Avoid routine questions.' });
            assert.match(proposal, /Do not edit policy, launch sessions, merge or change permissions/);
            assert.throws(() => coordinatorPrompt(f.root, model, 'approve', { node: edge.from }), /no longer awaits/);
            run = update(f, run, [{ id: edge.from, state: 'awaiting-approval', detail: 'Behavior choice needed.' }]);
            const prompt = coordinatorPrompt(f.root, coordinatorSnapshot(f.root), 'approve', { node: edge.from });
            assert.match(prompt, /not blanket approval/);
            assert.match(prompt, /do not answer or approve on their behalf/);
            assert.equal(coordinatorSnapshot(f.root).run.revision, run.revision);
        } finally { f.close(); }
    });

    it('guards HTTP scope and records allocation before sending, without duplicating failed delivery', async () => {
        const f = fixture();
        const prompts = [];
        const board = await createSpecServer({ root: f.root, send: async prompt => { prompts.push(prompt); throw new Error('Delivery unknown'); } });
        try {
            assert.equal((await call(board, '/api/coordinator', null, 'wrong')).status, 403);
            const model = (await call(board, '/api/coordinator')).body;
            const save = { ...f.input, expectedRoot: f.root };
            assert.equal((await call(board, '/api/coordinator/save', { ...save, expectedRoot: join(f.root, 'other') })).status, 400);
            const config = (await call(board, '/api/coordinator/save', save)).body;
            assert.equal(config.nodes.length, 2);
            const start = { expectedRoot: f.root, action: 'start', revision: config.revision };
            assert.equal((await call(board, '/api/coordinator/action', start)).status, 400);
            assert.equal(prompts.length, 1);
            assert.match(prompts[0], /Create exactly one dedicated local app coordinator/);
            const requested = (await call(board, '/api/coordinator')).body.run;
            assert.equal(requested.state, 'requested');
            const retry = await call(board, '/api/coordinator/action', { ...start, revision: requested.revision });
            assert.equal(retry.status, 409);
            assert.equal(prompts.length, 1);
            assert.equal(model.inventory.length, 6);
            assert.equal(readFileSync(join(f.root, 'specs/001-base/tasks.md'), 'utf8').includes('[x]'), true);
        } finally { await board.close(); f.close(); }
    });
});

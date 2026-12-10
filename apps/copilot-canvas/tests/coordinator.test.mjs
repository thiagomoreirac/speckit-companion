import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { coordinatorConfiguration, coordinatorInventory, coordinatorGraph, saveCoordinatorConfiguration, validateGraph, requestCoordinator, claimCoordinator, changeCoordinatorScope, reconcileCoordinator, repinCoordinator, coordinatorSnapshot, coordinatorPrompt } from '../com.github.copilot/extensions/speckit-companion/coordinator.mjs';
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
    it('adds specifications to the same run as queued work without creating dependencies', () => {
        const f = fixture();
        try {
            const config = changeCoordinatorScope(f.root, { revision: null, specs: [specs[0].id], confirmed: true }, f.inventory);
            let run = requestCoordinator(f.root, config.revision);
            run = claimCoordinator(f.root, { runId: run.runId, revision: run.revision, sessionId: ownerId,
                name: 'Coordinator', url: `ghapp://sessions/${ownerId}` }, 'owner-runtime');
            const input = { runId: run.runId, revision: run.revision, specs: specs.map(spec => spec.id), confirmed: true };
            const next = changeCoordinatorScope(f.root, input, f.inventory);
            assert.equal(next.runId, run.runId);
            assert.equal(next.nodes.find(node => node.id === specs[1].id).state, 'queued');
            assert.equal(next.policy.edges.length, 0);
            assert.deepEqual(coordinatorConfiguration(f.root).nodes.map(node => node.id), [specs[0].id]);
            assert.throws(() => changeCoordinatorScope(f.root, { ...input, revision: next.revision, specs: [] }, f.inventory), /distinct specifications/);
            assert.throws(() => changeCoordinatorScope(f.root, { ...input, revision: next.revision, specs: ['unknown'] }, f.inventory), /Unknown specification/);
            const reviewed = f.save({ revision: config.revision, nodes: [specs[0].id], edges: [], maxRetries: 1 });
            const paused = update(f, next, [], 'paused');
            const repinned = repinCoordinator(f.root, { runId: paused.runId, revision: paused.revision, policyRevision: reviewed.revision }, 'owner-runtime');
            assert.deepEqual(repinned.policy.nodes, next.policy.nodes);
            assert.equal(repinned.policy.maxRetries, 1);
        } finally { f.close(); }
    });
    it('changes live scope explicitly while preserving ownership, assignments, attempts and history', () => {
        const f = fixture();
        try {
            let run = claimed(f);
            run = update(f, run, [{ id: specs[0].id, state: 'running', session }]);
            const input = { runId: run.runId, revision: run.revision, specs: [specs[1].id], confirmed: true };
            assert.throws(() => changeCoordinatorScope(f.root, { ...input, confirmed: false }, f.inventory), /confirm/);
            assert.throws(() => changeCoordinatorScope(f.root, input, f.inventory), /Reconcile assigned work/);
            run = update(f, run, [{ id: specs[0].id, state: 'failed' }]);
            const before = run;
            run = changeCoordinatorScope(f.root, { ...input, revision: run.revision }, f.inventory);
            assert.equal(run.runId, before.runId);
            assert.deepEqual(run.owner, before.owner);
            assert.equal(run.ownerRuntimeId, before.ownerRuntimeId);
            assert.equal(run.policyRevision, before.policyRevision);
            assert.deepEqual(run.policy.sections, before.policy.sections);
            assert.equal(run.nodes.length, 1);
            assert.equal(run.policy.edges.length, 0);
            assert.equal(run.history.at(-1).action, 'scope-changed');
            assert.deepEqual(run.excludedNodes[0], before.nodes[0]);
            assert.throws(() => changeCoordinatorScope(f.root, input, f.inventory), /Run changed/);
            run = changeCoordinatorScope(f.root, { ...input, revision: run.revision, specs: specs.map(spec => spec.id) }, f.inventory);
            assert.deepEqual(run.nodes.find(node => node.id === specs[0].id), before.nodes[0]);
            assert.equal(run.excludedNodes.length, 0);
        } finally { f.close(); }
    });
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

    it('shows scoped requirements and tasks with declared task dependencies without turning them into gates', () => {
        const f = fixture();
        try {
            writeFileSync(join(f.root, specs[0].id, 'tasks.md'), '# Tasks\n\n- [x] T001 Foundation.\n- [ ] T002 Consumer (depends on T001).\n');
            writeFileSync(join(f.root, specs[0].id, 'spec.md'), '# Foundation\n\n- **FR-001**: Save records.\n- **FR-002**: Show records (depends on FR-001).\n');
            const inventory = coordinatorInventory(f.root, specs);
            f.save();
            const model = coordinatorSnapshot(f.root);
            const graph = coordinatorGraph(model, inventory);
            assert.equal(graph.nodes.length, 8);
            assert.ok(graph.nodes.some(node => node.id === 'specs/002-consumer:FR-001' && node.state === 'untracked'));
            assert.ok(graph.edges.some(item => item.from === 'specs/001-base:T001' && item.to === 'specs/001-base:T002' && item.source === 'tasks.md'));
            assert.ok(graph.edges.some(item => item.from === 'specs/001-base:FR-001' && item.to === 'specs/001-base:FR-002' && item.source === 'spec.md'));
            assert.deepEqual(model.edges, [edge]);
            assert.equal(graph.edges.filter(item => item.source === 'coordinator').length, 1);
        } finally { f.close(); }
    });

    describe('coordinator canvas interactions', () => {
        let browser;
        before(async () => {
            const { chromium } = await import('playwright-core');
            const channels = process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge'];
            for (const options of [...channels.map(channel => ({ channel })), {}]) {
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
        it('prepares local main integration for review without changing saved authority or a pinned run', { timeout: 60000 }, async t => {
            if (!browser) { t.skip('No installed Chromium browser is available.'); return; }
            const f = fixture(), sent = [];
            f.input.sections = { ...f.input.sections, integration: 'Keep the consumer compatibility checks.' };
            const run = claimed(f);
            const board = await createSpecServer({ root: f.root, send: async prompt => { sent.push(prompt); return true; } });
            const page = await browser.newPage();
            try {
                await page.goto(board.url);
                await page.waitForFunction(() => Boolean(document.querySelector('#repository-root')?.value));
                await page.locator('#board-tools-toggle').click();
                await page.locator('#coordinator-toggle').click();
                await page.getByRole('button', { name: 'Configure policy', exact: true }).click();
                const integration = page.locator('.coordinator-policy-section').filter({ has: page.locator('#coordinator-policy-integration') });
                await integration.locator('summary').click();
                assert.equal(await integration.locator('input[type=checkbox]:checked').count(), 0);
                assert.equal(await page.locator('#coordinator-policy-integration').inputValue(), 'Keep the consumer compatibility checks.');
                await page.locator('#coordinator-branch').fill('custom-target');
                await page.locator('.coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Use recommended local main integration', exact: true }).click();
                assert.equal(await page.locator('.coordinator-confirm input').isChecked(), false);
                assert.equal(await page.locator('#coordinator-merge').inputValue(), 'local');
                assert.equal(await page.locator('#coordinator-branch').inputValue(), 'main');
                assert.equal(await integration.locator('input[type=checkbox]:not(:checked)').count(), 0);
                assert.equal(await page.locator('#coordinator-policy-integration').inputValue(), 'Keep the consumer compatibility checks.');
                assert.equal(board.getCoordinator().config.merge, 'never');
                assert.deepEqual(board.getCoordinator().run, run);
                await integration.getByRole('button', { name: 'Improve instructions', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('unsaved edits were retained'));
                assert.match(sent.at(-1), /git worktree list --porcelain/);
                assert.match(sent.at(-1), /without waiting for the entire specification/);
                assert.match(sent.at(-1), /Keep the consumer compatibility checks/);
                await page.locator('.coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save reviewed policy and graph', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Reviewed policy saved'));
                const saved = board.getCoordinator().config;
                assert.equal(saved.merge, 'local');
                assert.equal(saved.targetBranch, 'main');
                assert.match(saved.sections.integration, /Keep the consumer compatibility checks/);
                assert.deepEqual(board.getCoordinator().run, run);
            } finally { await page.close(); await board.close(); f.close(); }
        });
        it('discards policy and live scope drafts only after successfully reloading saved records', { timeout: 60000 }, async t => {
            if (!browser) { t.skip('No installed Chromium browser is available.'); return; }
            const f = fixture();
            let run = claimed(f);
            run = changeCoordinatorScope(f.root, { runId: run.runId, revision: run.revision,
                confirmed: true, specs: [specs[0].id] }, f.inventory);
            const board = await createSpecServer({ root: f.root });
            const page = await browser.newPage();
            const discard = () => Promise.all([
                page.waitForResponse(response => new URL(response.url()).pathname === '/api/coordinator'),
                page.getByRole('button', { name: 'Discard edits and reload', exact: true }).click(),
            ]);
            try {
                await page.goto(board.url);
                await page.waitForFunction(() => Boolean(document.querySelector('#repository-root')?.value));
                await page.locator('#board-tools-toggle').click();
                await page.locator('#coordinator-toggle').click();
                await page.getByRole('button', { name: 'Scope', exact: true }).click();
                const consumer = page.locator('.coordinator-spec-card').filter({ hasText: specs[1].id }).locator('input');
                await consumer.check();
                await discard();
                await page.getByText('Unsaved edits discarded. Saved records reloaded.', { exact: true }).waitFor();
                assert.equal(await consumer.isChecked(), false);
                assert.equal(await page.locator('.coordinator-spec-card').filter({ hasText: specs[0].id }).locator('input').isChecked(), true);
                await page.getByRole('button', { name: 'Configure policy', exact: true }).click();
                await page.locator('.coordinator-policy-section summary').first().click();
                await page.locator('#coordinator-policy-mandate').fill('Discard this unsaved policy draft.');
                await page.getByRole('button', { name: 'Use recommended local main integration', exact: true }).click();
                await page.route('**/api/coordinator', route => route.fulfill({
                    status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Cannot reload saved records.' }),
                }));
                await discard();
                await page.getByText('Cannot reload saved records.', { exact: true }).waitFor();
                assert.equal(await page.locator('#coordinator-policy-mandate').inputValue(), 'Discard this unsaved policy draft.');
                assert.equal(await page.locator('#coordinator-merge').inputValue(), 'local');
                await page.getByRole('button', { name: 'Execution graph', exact: true }).click();
                assert.match(await page.locator('.coordinator-status').textContent(), /Save your policy edits/);
                await page.unroute('**/api/coordinator');
                await discard();
                await page.getByText('Unsaved edits discarded. Saved records reloaded.', { exact: true }).waitFor();
                assert.equal(await page.locator('#coordinator-policy-mandate').inputValue(), '');
                assert.equal(await page.locator('#coordinator-merge').inputValue(), 'never');
                await page.getByRole('button', { name: 'Execution graph', exact: true }).click();
                assert.equal(await page.getByRole('button', { name: 'Execution graph', exact: true }).getAttribute('aria-pressed'), 'true');
                assert.equal(board.getCoordinator().config.revision, run.policyRevision);
                assert.deepEqual(board.getCoordinator().run, run);
            } finally { await page.close(); await board.close(); f.close(); }
        });
        it('filters large session lists and keeps open-only sessions collapsed', { timeout: 60000 }, async t => {
            if (!browser) { t.skip('No installed Chromium browser is available.'); return; }
            const f = fixture();
            const sessions = Array.from({ length: 20 }, (_, i) => ({
                sessionId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
                name: `Worker ${i}`, activity: i % 2 ? 'idle' : 'busy',
                ...(i < 10 ? { cwd: f.root } : { url: `ghapp://sessions/00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }),
            }));
            const board = await createSpecServer({ root: f.root, coordinatedSessions: sessions,
                discoverChildren: async () => ({ children: sessions.slice(0, 10) }) });
            const page = await browser.newPage();
            try {
                await page.goto(board.url);
                await page.locator('#coordinated-session-search').waitFor();
                assert.equal(await page.locator('#coordinated-session optgroup').count(), 2);
                assert.equal(await page.locator('#coordinated-open-group').getAttribute('open'), null);
                assert.equal(await page.locator('#coordinated-open-only').isVisible(), false);
                await page.locator('#coordinated-session-search').fill('Worker 1');
                assert.equal(await page.locator('#coordinated-session option').count(), 2);
                await page.locator('#coordinated-open-summary').click();
                assert.equal(await page.locator('#coordinated-open-only li').count(), 10);
                await page.locator('#coordinated-session-search').fill('Worker 19');
                assert.equal(await page.locator('#coordinated-open-only li').count(), 1);
                await page.locator('#repository-children-summary').waitFor();
                assert.equal(await page.locator('#repository-children').getAttribute('open'), null);
                await page.locator('#repository-children-summary').click();
                await page.locator('#repository-children-search').fill('Worker 9');
                assert.equal(await page.locator('#repository-children-list button').count(), 1);
                assert.equal(await page.locator('#repository-children-list button').textContent(), 'Worker 9');
            } finally { await page.close(); await board.close(); f.close(); }
        });
        it('groups compact task and requirement graphs by specification and reveals full node details', { timeout: 60000 }, async t => {
            if (!browser) { t.skip('No installed Chromium browser is available.'); return; }
            const f = fixture();
            writeFileSync(join(f.root, specs[0].id, 'tasks.md'), '# Tasks\n\n- [ ] T001 Build foundation records.\n- [ ] T002 Display foundation records (depends on T001).\n');
            f.save();
            const board = await createSpecServer({ root: f.root });
            const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
            try {
                await page.goto(board.url);
                await page.waitForFunction(() => Boolean(document.querySelector('#repository-root')?.value));
                await page.locator('#coordinator-launch-toggle').click();
                const foundation = page.getByRole('region', { name: 'Specification: Foundation' });
                const consumer = page.getByRole('region', { name: 'Specification: Consumer' });
                await foundation.waitFor();
                assert.equal(await foundation.locator('.coordinator-node').count(), 4);
                assert.equal(await consumer.locator('.coordinator-node').count(), 3);
                assert.equal(await page.locator('.coordinator-edge-task').count(), 1);
                assert.equal(await page.locator('.coordinator-edge-integration').count(), 1);
                const task = foundation.getByRole('button', { name: /task: T002 Display foundation records/ });
                assert.equal(await task.locator('strong').textContent(), 'T002');
                const bounds = await task.boundingBox();
                assert.equal(bounds.width, 160);
                assert.equal(bounds.height, 60);
                await task.click();
                assert.match(await page.locator('.coordinator-node-detail').textContent(), /T002 Display foundation records \(depends on T001\)/);
                assert.equal(await page.locator('.coordinator-node[aria-pressed="true"]').evaluate(node => node === document.activeElement), true);
                assert.equal(await consumer.getByRole('button', { name: /task: T001 Implement records/ }).count(), 1);
            } finally { await page.close(); await board.close(); f.close(); }
        });
        it('saves policy without a scope and explains missing confirmation beside the button', { timeout: 60000 }, async t => {
            if (!browser) { t.skip('No installed Chromium browser is available.'); return; }
            const f = fixture();
            const board = await createSpecServer({ root: f.root });
            const page = await browser.newPage();
            try {
                await page.goto(board.url);
                await page.waitForFunction(() => Boolean(document.querySelector('#repository-root')?.value));
                await page.locator('#board-tools-toggle').click();
                await page.locator('#coordinator-toggle').click();
                await page.locator('.coordinator-policy-section summary').first().click();
                await page.locator('#coordinator-policy-mandate').fill('Keep policy editable before selecting a scope.');
                await page.getByRole('button', { name: 'Save reviewed policy and graph' }).click();
                assert.match(await page.locator('.coordinator-save-status').textContent(), /Confirm/);
                await page.locator('.coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save reviewed policy and graph' }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Reviewed policy saved'));
                assert.equal(board.getCoordinator().config.nodes.length, 0);
                assert.match(board.getCoordinator().config.sections.mandate, /Keep policy editable/);
                assert.throws(() => requestCoordinator(f.root, board.getCoordinator().config.revision), /Select between/);
            } finally { await page.close(); await board.close(); f.close(); }
        });
        it('selects specifications and starts a reviewed coordinator scope', { timeout: 60000 }, async t => {
            if (!browser) { t.skip('No installed Chromium browser is available.'); return; }
            const f = fixture(), sent = [];
            mkdirSync(join(f.root, '.specify'), { recursive: true });
            const board = await createSpecServer({ root: f.root, saveRoot: () => {}, saveCoordinatedSessions: () => {},
                send: async prompt => { sent.push(prompt); return true; } });
            const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
            page.setDefaultTimeout(10000);
            page.setDefaultNavigationTimeout(30000);
            try {
                await page.goto(board.url);
                await page.waitForFunction(() => Boolean(document.querySelector('#repository-root')?.value));
                assert.equal(await page.locator('#new-spec-toggle').evaluate(node => node.closest('.board-tools')?.contains(document.querySelector('[data-filter="active"]'))), true);
                await page.locator('#coordinator-launch-toggle').click();
                await page.getByRole('button', { name: 'Scope', exact: true }).click();
                await page.getByText('Choose specifications', { exact: true }).waitFor();
                assert.equal(await page.locator('.coordinator-spec-card').count(), 2);
                assert.equal(await page.locator('.coordinator-phase, .coordinator-run').count(), 0);
                assert.equal(await page.getByRole('button', { name: 'Scope', exact: true }).getAttribute('aria-pressed'), 'true');
                await page.locator('.coordinator-spec-card').first().locator('input').check();
                await page.locator('.coordinator-spec-card').last().locator('input').check();
                await page.locator('.coordinator-scope .coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save selected scope' }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Scope saved'));
                assert.equal(board.getCoordinator().config.nodes.length, 2);
                await page.getByRole('button', { name: 'Execution graph', exact: true }).click();
                await page.getByRole('button', { name: 'Start coordinator session', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Request sent'));
                assert.equal(board.getCoordinator().run.policy.nodes.length, 2);
                assert.match(sent[0], /coordinator/i);
                const requested = board.getCoordinator().run;
                board.claimCoordinator({ runId: requested.runId, revision: requested.revision, sessionId: ownerId,
                    name: 'Coordinator', url: `ghapp://sessions/${ownerId}` }, 'ui-runtime');
                await page.waitForFunction(id => document.querySelector('#coordinated-session').value === id, ownerId);
                await page.getByRole('button', { name: 'Scope', exact: true }).click();
                assert.equal(await page.locator('.coordinator-spec-card input:disabled').count(), 0);
                await page.locator('.coordinator-spec-card input').last().uncheck();
                await page.locator('.coordinator-scope .coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save selected scope' }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('current coordinator run'));
                assert.equal(board.getCoordinator().run.runId, requested.runId);
                assert.equal(board.getCoordinator().run.nodes.length, 1);
                assert.equal(sent.length, 1);
            } finally {
                await page.close();
                await board.close();
                f.close();
            }
        });
        it('preserves the DAG while editing policy, opens child actions and retains drafts at desktop and narrow widths', { timeout: 60000 }, async t => {
            if (!browser) { t.skip('No installed Chromium browser is available.'); return; }
            const f = fixture(), sent = [];
            f.save();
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
                await page.getByRole('button', { name: 'Scope', exact: true }).click();
                await page.locator('.coordinator-spec-card input').first().check();
                await page.locator('.coordinator-spec-card input').last().check();
                await page.locator('.coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save selected scope' }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Scope saved'));
                await page.getByRole('button', { name: 'Configure policy', exact: true }).click();
                assert.equal(await page.locator('.coordinator-node-picker').count(), 0);
                assert.equal(await page.getByText('Dependency contracts', { exact: true }).count(), 0);
                assert.equal(await page.locator('#coordinator-from, #coordinator-to, #coordinator-contract').count(), 0);
                await page.locator('.coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save reviewed policy and graph', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Reviewed policy saved'));
                assert.deepEqual(board.getCoordinator().config.edges, [edge]);
                assert.equal(board.getCoordinator().config.sections.dependencies, f.input.sections.dependencies);
                await page.locator('.coordinator-policy-section summary').first().click();
                const feedback = page.locator('#coordinator-policy-mandate');
                const policyOption = page.locator('.coordinator-policy-section').first().locator('input[type=checkbox]').first();
                await policyOption.uncheck();
                await feedback.fill('Avoid routine confirmations; preserve mandatory gates.');
                await page.getByRole('button', { name: 'Improve instructions', exact: true }).first().click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Request sent'));
                assert.match(sent.at(-1), /Avoid routine confirmations; preserve mandatory gates/);
                assert.equal(await feedback.inputValue(), 'Avoid routine confirmations; preserve mandatory gates.');
                await page.getByRole('button', { name: 'Review saved section', exact: true }).first().click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('unsaved edits were retained'));
                await page.locator('.coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save reviewed policy and graph', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Reviewed policy saved'));
                assert.doesNotMatch(board.getCoordinator().config.sections.mandate, /Execute only the selected/);
                assert.match(board.getCoordinator().config.sections.mandate, /Avoid routine confirmations/);
                await page.getByRole('button', { name: 'Execution graph', exact: true }).click();
                await page.getByRole('button', { name: 'Configure policy', exact: true }).click();
                assert.equal(await feedback.inputValue(), 'Avoid routine confirmations; preserve mandatory gates.');
                await page.getByRole('button', { name: 'Execution graph', exact: true }).click();
                assert.equal(await page.locator('.coordinator-node').count(), 6);
                assert.equal(await page.locator('.coordinator-edge-integration').count(), 1);
                assert.equal(await page.locator('.coordinator-legend-item').count(), 3);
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
                await page.getByRole('button', { name: 'Refresh records', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-run')?.textContent.includes(' - paused'));
                await page.getByRole('button', { name: 'Configure policy', exact: true }).click();
                await page.locator('.coordinator-policy-section summary').first().click();
                const textarea = page.locator('#coordinator-policy-mandate');
                await textarea.fill('Retain this unsaved policy draft.');
                await page.getByRole('button', { name: 'Review saved section', exact: true }).first().click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('unsaved edits were retained'));
                assert.match(sent.at(-1), /Read-only coordinator policy review/);
                assert.doesNotMatch(sent.at(-1), /Retain this unsaved policy draft/);
                await page.getByRole('button', { name: 'Refresh records', exact: true }).click();
                assert.equal(await textarea.inputValue(), 'Retain this unsaved policy draft.');
                await page.getByRole('button', { name: 'Configure policy', exact: true }).click();
                assert.equal(await textarea.inputValue(), 'Retain this unsaved policy draft.');
                await page.locator('.coordinator-confirm input').check();
                await page.getByRole('button', { name: 'Save reviewed policy and graph', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Reviewed policy saved'));
                await page.getByRole('button', { name: 'Execution graph', exact: true }).click();
                await page.getByRole('button', { name: 'Restart / re-pin policy', exact: true }).click();
                await page.waitForFunction(() => document.querySelector('.coordinator-status').textContent.includes('Request sent'));
                assert.match(sent.at(-1), /call repin_coordinator/);
                assert.deepEqual(errors, []);
            } finally {
                await Promise.all(browser.contexts().map(context => context.close()));
                await board.close();
                f.close();
            }
        });
    });

    it('re-pins a paused run only for its owner and preserves its history and assignments', () => {
        const f = fixture();
        try {
            let run = claimed(f);
            run = update(f, run, [{ id: edge.from, state: 'running', session }], 'paused');
            const config = f.save({ revision: run.policyRevision, maxRetries: 1 });
            const input = { runId: run.runId, revision: run.revision, policyRevision: config.revision };
            assert.throws(() => repinCoordinator(f.root, input, 'other-runtime'), /claimed coordinator/);
            assert.throws(() => repinCoordinator(f.root, { ...input, policyRevision: 'stale' }, 'owner-runtime'), /Policy changed/);
            assert.throws(() => repinCoordinator(f.root, { ...input, revision: 'stale' }, 'owner-runtime'), /Run changed/);
            const next = repinCoordinator(f.root, input, 'owner-runtime');
            assert.equal(next.state, 'paused');
            assert.equal(next.policyRevision, config.revision);
            assert.deepEqual(next.nodes, run.nodes);
            assert.equal(next.owner.sessionId, ownerId);
            assert.equal(next.history.at(-1).action, 'repinned');
            assert.throws(() => repinCoordinator(f.root, { ...input, revision: next.revision }, 'owner-runtime'), /already uses/);
            const changed = f.save({ revision: config.revision, edges: [] });
            assert.throws(() => repinCoordinator(f.root, { ...input, revision: next.revision, policyRevision: changed.revision }, 'owner-runtime'), /dependency graph changed/);
            run = update(f, next, [], 'running');
            assert.throws(() => repinCoordinator(f.root, { ...input, revision: run.revision, policyRevision: changed.revision }, 'owner-runtime'), /Pause/);
        } finally { f.close(); }
    });

    it('sends policy reviews from a selected source repository without allocating work', async () => {
        const f = fixture(), prompts = [];
        const board = await createSpecServer({ root: f.root, workingDirectory: tmpdir(), manual: true, send: async prompt => { prompts.push(prompt); return true; } });
        try {
            const model = (await call(board, '/api/coordinator')).body;
            const body = { expectedRoot: model.root, action: 'improve', revision: model.config.revision, policyRevision: model.config.revision, section: 'mandate', feedback: 'Clarify the scope.' };
            const result = await call(board, '/api/coordinator/action', body);
            assert.equal(result.status, 200, JSON.stringify(result.body));
            assert.match(prompts[0], /Clarify the scope/);
            assert.equal(board.getCoordinator().run, null);
            assert.equal((await call(board, '/api/coordinator/action', { ...body, policyRevision: 'stale' })).status, 409);
            assert.equal((await call(board, '/api/coordinator/action', { ...body, revision: 'stale' })).status, 200);
        } finally { await board.close(); f.close(); }
    });

    it('sends resume and reconcile from the coordinator workspace without allocating another run', async () => {
        const f = fixture(), prompts = [];
        let run = claimed(f);
        run = update(f, run, [], 'paused');
        const board = await createSpecServer({ root: f.root, workingDirectory: tmpdir(), manual: true, send: async prompt => { prompts.push(prompt); return true; } });
        try {
            for (const action of ['resume', 'refresh']) {
                const result = await call(board, '/api/coordinator/action', { expectedRoot: f.root, action, revision: run.revision });
                assert.equal(result.status, 200, JSON.stringify(result.body));
                assert.match(prompts.at(-1), /If you are the recorded coordinator, handle the request yourself/);
                assert.equal(board.getCoordinator().run.runId, run.runId);
            }
            assert.equal((await call(board, '/api/coordinator/action', { expectedRoot: f.root, action: 'resume', revision: 'stale' })).status, 409);
        } finally { await board.close(); f.close(); }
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
            const config = f.save({ revision: run.policyRevision, maxRetries: 0 });
            assert.notEqual(config.revision, run.policyRevision);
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

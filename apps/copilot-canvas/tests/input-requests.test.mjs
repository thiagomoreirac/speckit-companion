import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';

const spec = 'specs/001-roster';
const request = { spec, runId: 'specify-001-roster', key: 'offline', kind: 'clarification', title: 'Offline support',
    question: 'Should edits work offline?', explanation: 'This changes the storage requirements.',
    options: [{ value: 'yes', label: 'Support offline edits', description: 'Needs synchronization.' }, { value: 'no', label: 'Online only' }], recommended: 'no' };

async function fixture(send = async () => true) {
    const root = mkdtempSync(join(tmpdir(), 'canvas-input-'));
    mkdirSync(join(root, spec), { recursive: true });
    writeFileSync(join(root, spec, 'spec.md'), '# Roster\n\nEdit members.\n');
    writeFileSync(join(root, spec, 'plan.md'), '# Plan\n\nUse the existing store.\n');
    writeFileSync(join(root, spec, '.spec-context.json'), JSON.stringify({ status: 'specified', history: [{ kind: 'complete', step: 'specify', by: 'extension' }], retained: 'keep' }));
    let board = await createSpecServer({ root, sessionId: 'owner', instanceId: 'roster-board', send });
    const post = async (row, changes = {}, action = 'answer') => {
        const response = await fetch(`${board.url.split('/?')[0]}/api/input-request/${action}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-speckit-token': board.token },
            body: JSON.stringify({ expectedRoot: board.snapshot.root, spec, id: row.id, version: row.version, confirmed: true, choice: 'no', ...changes }),
        });
        return { status: response.status, body: await response.json() };
    };
    return { root, get board() { return board; }, post,
        async reopen() { await board.close(); board = await createSpecServer({ root, sessionId: 'owner', send }); },
        async close() { await board.close(); rmSync(root, { recursive: true, force: true }); } };
}

describe('durable Companion input', () => {
    it('survives reopening, sends one scoped continuation, and confirms actual application separately', async () => {
        const prompts = [];
        const f = await fixture(async prompt => { prompts.push(prompt); return true; });
        try {
            const row = await f.board.publishInput(request);
            assert.equal((await f.board.publishInput(request)).id, row.id);
            assert.equal(f.board.inputInbox().items.length, 1);
            await assert.rejects(f.board.run(spec, 'plan'), /Needs your input/);
            await f.reopen();
            assert.equal(f.board.inputInbox().items[0].id, row.id);
            const results = await Promise.all([f.post(row), f.post(row)]);
            assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
            assert.equal(prompts.length, 1);
            assert.match(prompts[0], /read_input_request/);
            assert.match(prompts[0], /does not approve tools/);
            const sent = f.board.inputDetail(spec, row.id);
            assert.equal(sent.status, 'sent');
            assert.equal(sent.answer.by, 'you');
            assert.equal(sent.answer.choice, 'no');
            assert.equal(sent.evidence[0].content, '# Roster\n\nEdit members.\n');
            await assert.rejects(f.board.acknowledgeInput({ spec, id: row.id, answerId: 'wrong', outcome: 'Applied' }), /does not belong/);
            writeFileSync(join(f.root, spec, 'spec.md'), '# Roster\n\nOnline edits only.\n');
            const acknowledged = await f.board.acknowledgeInput({ spec, id: row.id, answerId: sent.answer.id, outcome: 'Updated the spec to online-only edits.' });
            assert.equal(acknowledged.status, 'resumed');
            await f.reopen();
            assert.equal(f.board.inputDetail(spec, row.id).status, 'resumed');
            const ctx = JSON.parse(readFileSync(join(f.root, spec, '.spec-context.json'), 'utf8'));
            assert.equal(ctx.retained, 'keep');
            assert.equal(ctx.status, 'specified');
            assert.equal(ctx.history.length, 1);
        } finally { await f.close(); }
    });

    describe('canvas-first request interaction', () => {
        it('answers and reviews beside evidence, preserves answers across reloads, and rejects stale submissions in narrow and wide layouts', async t => {
            const { chromium } = await import('playwright-core');
            let browser;
            try { browser = await chromium.launch({ channel: 'chrome', headless: true }); }
            catch { t.skip('Chrome is not available'); return; }
            const f = await fixture();
            try {
                for (const [width, colorScheme] of [[480, 'light'], [1280, 'dark']]) {
                    const row = await f.board.publishInput({ ...request, key: `offline-${width}`, title: `Offline support ${width}`,
                        question: '<img src=x onerror=alert(1)> Should edits work offline?' });
                    const page = await browser.newPage({ viewport: { width, height: 860 }, colorScheme });
                    const errors = [];
                    page.on('pageerror', error => errors.push(error.message));
                    await page.goto(f.board.url);
                    await page.getByRole('button', { name: /Needs your input \(/ }).waitFor();
                    await page.click('#input-toggle');
                    await page.click('#coordinator-launch-toggle');
                    await page.locator('#coordinator-panel').waitFor({ state: 'visible' });
                    assert.equal(await page.locator('#input-panel').isHidden(), true);
                    await page.click('#input-toggle');
                    assert.equal(await page.locator('#coordinator-panel').isHidden(), true);
                    await page.getByRole('button', { name: new RegExp(`Offline support ${width}`) }).click();
                    await page.getByRole('radio', { name: 'Something else' }).check();
                    await page.getByLabel('Your answer or requested changes', { exact: true }).fill('Read-only access offline.');
                    await page.click('#input-panel button[type=submit]');
                    await page.getByText('Answer sent; waiting for the command to resume', { exact: true }).last().waitFor();
                    assert.equal(await page.locator('#input-panel img').count(), 0);
                    await page.reload();
                    await page.click('#input-toggle');
                    await page.getByRole('button', { name: new RegExp(`Offline support ${width}`) }).click();
                    await page.getByText('Read-only access offline.', { exact: false }).waitFor();
                    const sent = f.board.inputDetail(spec, row.id);
                    await f.board.acknowledgeInput({ spec, id: row.id, answerId: sent.answer.id, outcome: 'Applied offline access requirement.' });
                    await page.getByText('Applied offline access requirement.', { exact: false }).waitFor();
                    const review = await f.board.publishInput({ ...request, kind: 'review-plan', recommended: undefined,
                        key: `review-${width}`, title: `Review plan ${width}` });
                    await page.getByRole('button', { name: new RegExp(`Review plan ${width}`) }).click();
                    await page.getByRole('radio', { name: 'Approve and continue', exact: true }).waitFor();
                    assert.equal(await page.getByText('# Plan\n\nUse the existing store.', { exact: true }).count(), 1);
                    await page.getByRole('radio', { name: 'Approve and continue', exact: true }).check();
                    writeFileSync(join(f.root, spec, 'plan.md'), `# Plan\n\nChanged ${width}.\n`);
                    await page.getByText(/The document changed/).waitFor();
                    assert.equal(f.board.inputDetail(spec, review.id).status, 'stale');
                    await page.getByRole('button', { name: 'Request fresh review', exact: true }).click();
                    await page.getByText('Fresh review requested; waiting for the command.', { exact: true }).waitFor();
                    assert.equal(f.board.inputDetail(spec, review.id).answer, undefined);
                    assert.equal(await page.locator('#input-panel').evaluate(node => node.scrollWidth <= node.clientWidth), true);
                    assert.deepEqual(errors, []);
                    writeFileSync(join(f.root, spec, 'plan.md'), '# Plan\n\nUse the existing store.\n');
                    await page.close();
                }
            } finally { await browser.close(); await f.close(); }
        });
    });

    it('pins both plan and spec revisions, rejects stale approvals, and supersedes without erasing history', async () => {
        const f = await fixture();
        try {
            const review = { ...request, key: 'review', kind: 'review-plan', recommended: undefined };
            const row = await f.board.publishInput(review);
            assert.equal(row.documents.length, 2);
            assert.deepEqual(row.options.map(option => option.value), ['approve', 'revise']);
            writeFileSync(join(f.root, spec, 'spec.md'), '# Changed scope\n');
            assert.equal((await f.post(row, { choice: 'approve' })).status, 409);
            assert.equal(f.board.inputDetail(spec, row.id).status, 'stale');
            assert.deepEqual(f.board.inputDetail(spec, row.id).evidence, []);
            const renewals = await Promise.all([f.post(row, {}, 'refresh'), f.post(row, {}, 'refresh')]);
            assert.deepEqual(renewals.map(result => result.status).sort(), [200, 409]);
            assert.equal(f.board.inputDetail(spec, row.id).refresh.status, 'sent');
            assert.equal(f.board.inputDetail(spec, row.id).answer, undefined);
            const fresh = await f.board.publishInput(review);
            assert.notEqual(fresh.id, row.id);
            assert.equal(f.board.inputInbox().items[0].supersededBy, fresh.id);
            assert.equal((await f.post(fresh, { choice: 'approve' })).status, 200);
        } finally { await f.close(); }
    });

    it('binds workflow-engine reviews to their paused run and sends only that gate for resumption', async () => {
        const prompts = [];
        const f = await fixture(async prompt => { prompts.push(prompt); return true; });
        try {
            const contextFile = join(f.root, spec, '.spec-context.json');
            const context = JSON.parse(readFileSync(contextFile, 'utf8'));
            context.request = 'Build a shared roster';
            writeFileSync(contextFile, JSON.stringify(context));
            const folder = join(f.root, '.specify', 'workflows', 'runs', 'run-1');
            mkdirSync(folder, { recursive: true });
            const stateFile = join(folder, 'state.json');
            const state = { run_id: 'run-1', workflow_id: 'speckit-companion', status: 'paused',
                current_step_id: 'review-spec', inputs: { spec: context.request }, step_results: {
                    'review-spec': { type: 'gate', status: 'paused', output: { options: ['approve', 'reject'] } },
                } };
            const save = value => writeFileSync(stateFile, JSON.stringify(value));
            save(state);
            writeFileSync(join(folder, 'workflow.yml'), 'steps: [{id: review-spec, type: gate}]');
            const [gate] = f.board.inputWorkflowGates(spec);
            assert.equal(gate.step, 'review-spec');
            const engineGate = { run: gate.run, step: gate.step, version: gate.version };
            await assert.rejects(f.board.publishInput({ ...request, kind: 'review-spec', key: 'engine-spec', recommended: undefined, engineGate }), /workflow/);
            const row = await f.board.publishInput({ ...request, runId: gate.run, kind: 'review-spec', key: 'engine-spec', recommended: undefined, engineGate });
            assert.equal((await f.post(row, { choice: 'approve' })).status, 200);
            assert.match(prompts[0], /specify workflow resume.*--input review_spec=approve/);
            assert.match(prompts[0], /list_workflow_review_gates/);
            assert.equal(f.board.inputDetail(spec, row.id).status, 'sent');
            save({ ...state, status: 'running' });
            const answer = f.board.inputDetail(spec, row.id).answer;
            await f.board.acknowledgeInput({ spec, id: row.id, answerId: answer.id, outcome: 'Resumed review-spec.' });
            assert.equal(f.board.inputDetail(spec, row.id).status, 'resumed');

            save({ ...state, current_step_id: 'review-plan', step_results: {
                'review-plan': { type: 'gate', status: 'paused', output: { options: ['approve', 'reject'] } },
            } });
            const [plan] = f.board.inputWorkflowGates(spec);
            const planRow = await f.board.publishInput({ ...request, runId: plan.run, kind: 'review-plan', key: 'engine-plan', recommended: undefined,
                engineGate: { run: plan.run, step: plan.step, version: plan.version } });
            save({ ...state, status: 'completed' });
            assert.equal((await f.post(planRow, { choice: 'approve' })).status, 409);
            assert.equal(f.board.inputDetail(spec, planRow.id).status, 'stale');
            assert.equal(prompts.length, 1);
            save({ ...state, current_step_id: 'review-plan', step_results: {
                'review-plan': { type: 'gate', status: 'paused', output: { options: ['approve', 'reject'] } },
            } });
            const [restored] = f.board.inputWorkflowGates(spec);
            assert.equal(restored.version, plan.version);
            assert.equal((await f.post(planRow, { choice: 'revise', note: 'Add a rollback plan.' })).status, 200);
            assert.match(prompts[1], /--input review_plan=approve/);
            assert.match(prompts[1], /If changes were requested, do not resume/);
            await f.board.acknowledgeInput({ spec, id: planRow.id,
                answerId: f.board.inputDetail(spec, planRow.id).answer.id, outcome: 'Updated the plan for another review.' });
        } finally { await f.close(); }
    });

    it('retains failed deliveries, retries only known non-delivery, and never retries uncertain delivery', async () => {
        let accepted = false;
        let count = 0;
        const f = await fixture(async () => { count++; return accepted; });
        try {
            const row = await f.board.publishInput(request);
            const first = await f.post(row, { choice: 'custom', note: 'Support read-only offline access.' });
            assert.equal(first.body.status, 'blocked');
            accepted = true;
            const retry = await f.post(row);
            assert.equal(retry.body.answer.id, first.body.answer.id);
            assert.equal(retry.body.status, 'sent');
            assert.equal(count, 2);
        } finally { await f.close(); }
        const uncertain = await fixture(async () => { throw new Error('Connection dropped'); });
        try {
            const row = await uncertain.board.publishInput(request);
            assert.equal((await uncertain.post(row)).body.status, 'uncertain');
            await uncertain.reopen();
            assert.equal((await uncertain.post(row)).status, 409);
            assert.match(uncertain.board.inputDetail(spec, row.id).error, /Check the owning session/);
        } finally { await uncertain.close(); }
    });

    it('refuses native approvals, invalid answers, unauthorized API calls, and corrupt stores', async () => {
        const f = await fixture();
        try {
            await assert.rejects(f.board.publishInput({ ...request, kind: 'permission' }), /Only Companion/);
            await assert.rejects(f.board.publishInput({ ...request, options: [{ value: 'same', label: 'A' }, { value: 'same', label: 'B' }] }), /unique/);
            const row = await f.board.publishInput(request);
            assert.equal((await f.post(row, { choice: 'invented' })).status, 400);
            assert.equal((await f.post(row, { choice: 'custom' })).status, 400);
            assert.equal((await f.post(row, { expectedRoot: 'another-repository' })).status, 400);
            const unauthorized = await fetch(`${f.board.url.split('/?')[0]}/api/input-requests`);
            assert.equal(unauthorized.status, 403);
            const file = join(f.root, spec, '.spec-context.json');
            writeFileSync(file, '{broken');
            await assert.rejects(f.board.publishInput(request));
            assert.equal(readFileSync(file, 'utf8'), '{broken');
            assert.equal(f.board.inputInbox().errors.length, 1);
        } finally { await f.close(); }
    });

    it('routes a bound response to its exact owner and refuses answers in an unrelated session', async () => {
        const f = await fixture();
        const targets = [];
        let other;
        try {
            const row = await f.board.publishInput(request);
            mkdirSync(join(f.root, '.specify'));
            other = await createSpecServer({ root: f.root, sessionId: 'unrelated', saveRoot: () => {},
                send: async (_prompt, target) => { targets.push(target); return true; } });
            assert.equal(other.inputDetail(spec, row.id).actionable, false);
            const post = async () => {
                const response = await fetch(`${other.url.split('/?')[0]}/api/input-request/answer`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-speckit-token': other.token },
                    body: JSON.stringify({ expectedRoot: other.snapshot.root, spec, id: row.id, version: row.version, confirmed: true, choice: 'yes' }),
                });
                return response.status;
            };
            assert.equal(await post(), 409);
            assert.deepEqual(targets, []);
            other.bindSession({ sessionId: 'owner', cwd: f.root, name: 'Owner' });
            await assert.rejects(other.publishInput(request), /owning session/);
            assert.equal(await post(), 200);
            assert.deepEqual(targets, ['owner']);
            await assert.rejects(other.acknowledgeInput({ spec, id: row.id, answerId: other.inputDetail(spec, row.id).answer.id, outcome: 'Applied' }), /Only the owning/);
        } finally { await other?.close(); await f.close(); }
    });
});

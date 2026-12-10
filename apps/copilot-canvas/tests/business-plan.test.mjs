import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBusinessPlanHost } from '../com.github.copilot/extensions/speckit-companion/business-plan.mjs';
import { orchestrationCapabilities } from '../com.github.copilot/extensions/speckit-companion/orchestration.mjs';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';

it('normalizes Windows graph paths before pinning their repository content', () => {
    const root = mkdtempSync(join(tmpdir(), 'canvas-business-plan-path-'));
    try {
        mkdirSync(join(root, 'business-plans', 'example'), { recursive: true });
        writeFileSync(join(root, 'business-plans', 'example', 'traceability.json'), '{}');
        const plans = [{ filePath: 'business-plans\\example\\traceability.json' }, { filePath: '..\\outside.json' }];
        const { businessPlan } = orchestrationCapabilities(root, { plans });
        assert.equal(businessPlan.targets.length, 1);
        assert.equal(businessPlan.targets[0].path, 'business-plans/example/traceability.json');
        assert.match(businessPlan.targets[0].revision, /^[a-f0-9]{64}$/);
        assert.match(businessPlan.targetIssues[0].message, /inside this repository/);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

it('projects Spec Kit and Business Plan through one capability inventory without taking artifact ownership', () => {
    const root = mkdtempSync(join(tmpdir(), 'canvas-orchestration-inventory-'));
    try {
        const specKit = { specs: [{ id: 'specs/001-demo', commands: ['speckit.plan'] }], issues: [] };
        const businessPlan = { plans: [], commands: [{ id: 'speckit.business-plan.discovery' }] };
        const inventory = orchestrationCapabilities(root, businessPlan, specKit);
        assert.equal(inventory.specKit, specKit);
        assert.equal(inventory.businessPlan.commands, businessPlan.commands);
        assert.deepEqual(inventory.businessPlan.targets, []);
        assert.deepEqual(inventory.packages.map(packageInfo => packageInfo.kind), ['extension', 'preset', 'workflow', 'bundle']);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

it('requests a reviewed Business Plan action through the initiative owner without changing its graph', async () => {
    const root = mkdtempSync(join(tmpdir(), 'canvas-business-plan-initiative-'));
    const host = createBusinessPlanHost({ send: async () => ({ sent: false }) });
    await host.run(root, { type: 'createDemoPlan' });
    const sent = [];
    const board = await createSpecServer({ root, send: async prompt => { sent.push(prompt); return true; } });
    const base = `http://127.0.0.1:${board.port}`;
    const headers = { 'content-type': 'application/json', 'x-speckit-token': board.token };
    const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify({ expectedRoot: root, ...body }) });
    try {
        const inventory = await (await fetch(`${base}/api/orchestration/capabilities`, { headers })).json();
        const target = inventory.businessPlan.targets[0];
        const command = inventory.businessPlan.commands.find(item => item.id === 'speckit.business-plan.discovery');
        assert.ok(target && command);
        const graphFile = join(root, target.path);
        const original = readFileSync(graphFile, 'utf8');
        const created = await (await post('/api/initiatives/create', { provider: 'bmad', title: 'Business', goal: 'Review business case', confirmed: true })).json();
        const row = board.claimInitiative({ id: created.initiative.id, revision: created.initiative.revision,
            owner: { sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Owner', url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' } }, 'runtime');
        const action = { id: row.id, revision: row.revision, action: 'business-plan', commandId: command.id, graphPath: target.path, graphRevision: target.revision, confirmed: true };
        const sentBeforeAction = sent.length;
        const unauthorized = await fetch(`${base}/api/initiatives/action`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...action, expectedRoot: root }),
        });
        assert.notEqual(unauthorized.status, 200);
        assert.notEqual((await post('/api/initiatives/action', { ...action, expectedRoot: `${root}-other` })).status, 200);
        assert.notEqual((await post('/api/initiatives/action', { ...action, confirmed: false })).status, 200);
        assert.equal(sent.length, sentBeforeAction);
        assert.equal((await post('/api/initiatives/action', action)).status, 200);
        assert.match(sent.at(-1), /existing Business Plan entry point/);
        assert.match(sent.at(-1), /installed, enabled capability/);
        assert.equal(readFileSync(graphFile, 'utf8'), original);
        writeFileSync(graphFile, `${original}\n`);
        assert.equal((await post('/api/initiatives/action', action)).status, 409);
        assert.equal((await post('/api/initiatives/action', { ...action, commandId: 'unknown' })).status, 409);
    } finally { await board.close(); rmSync(root, { recursive: true, force: true }); }
});

describe('Business Plan canvas host', () => {
    let root;
    let sent;
    let host;

    before(() => {
        root = mkdtempSync(join(tmpdir(), 'canvas-business-plan-'));
        sent = [];
        host = createBusinessPlanHost({
            send: async (label, prompt) => {
                sent.push({ label, prompt });
                return { sent: true };
            },
        });
    });

    after(() => rmSync(root, { recursive: true, force: true }));

    it('creates the consuming-project demo plan, validates all 8 checks, and updates node approvals', async () => {
        const [initial] = await host.run(root, { type: 'ready' });
        assert.equal(initial.type, 'state');
        assert.equal(initial.payload.plans.length, 0);
        assert.equal(initial.payload.activePlanPath, null);
        assert.equal(initial.payload.graph, null);

        const created = await host.run(root, { type: 'createDemoPlan' });
        const stateMsg = created.find(m => m.type === 'state');
        assert.ok(stateMsg);
        assert.equal(stateMsg.payload.plans.length, 1);
        assert.equal(stateMsg.payload.activePlanPath, 'examples/consuming-project/traceability.json');
        assert.equal(stateMsg.payload.validation.passed, true);
        assert.equal(stateMsg.payload.validation.checks.length, 8);
        assert.ok(stateMsg.payload.graph.nodes.length >= 16);

        const targetNode = stateMsg.payload.graph.nodes.find(n => n.kind === 'business-case');
        assert.ok(targetNode);

        const updated = await host.run(root, {
            type: 'updateNodeApproval',
            filePath: stateMsg.payload.activePlanPath,
            nodeId: targetNode.id,
            status: 'approved',
            owner: 'finance-lead',
            reference: 'APR-2026-01',
        });
        const updatedState = updated.find(m => m.type === 'state');
        const reloadedNode = updatedState.payload.graph.nodes.find(n => n.id === targetNode.id);
        assert.equal(reloadedNode.approval.status, 'approved');
        assert.equal(reloadedNode.approval.owner, 'finance-lead');
        assert.equal(reloadedNode.approval.reference, 'APR-2026-01');

        const persisted = JSON.parse(readFileSync(join(root, 'examples/consuming-project/traceability.json'), 'utf8'));
        const persistedNode = persisted.nodes.find(n => n.id === targetNode.id);
        assert.equal(persistedNode.approval.status, 'approved');
    });

    it('creates a new starter plan and prompts when title is omitted', async () => {
        const promptMessages = await host.run(root, { type: 'createNewPlan' });
        assert.deepEqual(promptMessages, [{ type: 'createPlanPrompt' }]);

        const created = await host.run(root, {
            type: 'createNewPlan',
            title: 'Enterprise Launch 2026',
            summary: 'B2B launch traceability graph',
        });
        const stateMsg = created.find(m => m.type === 'state');
        assert.equal(stateMsg.payload.activePlanPath, 'business-plans/enterprise-launch-2026/traceability.json');
        assert.equal(stateMsg.payload.plans.find(p => p.filePath === stateMsg.payload.activePlanPath).summary, 'B2B launch traceability graph');
    });

    it('opens in-root source files and rejects path traversal', async () => {
        const viewer = await host.run(root, {
            type: 'openSource',
            filePath: 'examples/consuming-project/traceability.json',
        });
        assert.equal(viewer[0].type, 'fileViewer');
        assert.match(viewer[0].content, /business-case/);

        const outside = join(tmpdir(), 'outside-bp-test.json');
        writeFileSync(outside, '{"secret":true}');
        try {
            const blocked = await host.run(root, { type: 'openSource', filePath: '../outside-bp-test.json' });
            assert.equal(blocked[0].type, 'notice');
            assert.equal(blocked[0].tone, 'error');
        } finally {
            rmSync(outside, { force: true });
        }
    });

    it('keeps workflow runs scoped to the selected workspace revision', async () => {
        const project = mkdtempSync(join(tmpdir(), 'canvas-bp-revisions-'));
        try {
            const a = 'business-plans/revision-a/traceability.json';
            const b = 'business-plans/revision-b/traceability.json';
            await host.run(project, { type: 'createNewPlan', title: 'Revision A' });
            await host.run(project, { type: 'createNewPlan', title: 'Revision B' });
            for (const [id, graph] of [['run-a', a], ['unscoped', null]]) {
                const directory = join(project, '.specify', 'workflows', 'runs', id);
                mkdirSync(directory, { recursive: true });
                writeFileSync(join(directory, 'state.json'), JSON.stringify({
                    run_id: id, workflow_id: 'business-plan', status: 'paused', steps: { 'review-plan': { status: 'paused' } },
                }));
                if (graph) writeFileSync(join(directory, 'inputs.json'), JSON.stringify({ graph }));
            }
            const [selectedB] = await host.run(project, { type: 'selectPlan', filePath: b });
            assert.equal(selectedB.payload.plans.length, 2);
            assert.equal(selectedB.payload.workflowRun, null);
            const [selectedA] = await host.run(project, { type: 'selectPlan', filePath: a });
            assert.equal(selectedA.payload.workflowRun.runId, 'run-a');
        } finally {
            rmSync(project, { recursive: true, force: true });
        }
    });

    it('dispatches workflow and catalog commands through the session sender', async () => {
        const stepResult = await host.run(root, {
            type: 'runStep',
            commandId: 'speckit.business-plan.discovery',
            graphPath: 'examples/consuming-project/traceability.json',
        });
        assert.equal(stepResult[0].type, 'notice');
        assert.equal(stepResult[0].tone, 'done');
        assert.match(sent.at(-1).prompt, /\/speckit\.business-plan\.discovery/);

        await host.run(root, {
            type: 'registerCatalog',
            source: 'https://github.com/thiagomoreirac/speckit-catalog',
            ref: 'main',
        });
        assert.match(sent.at(-1).prompt, /specify extension catalog add/);
        assert.match(sent.at(-1).prompt, /specify bundle catalog add/);

        await host.run(root, { type: 'installBundle', version: '0.1.0' });
        assert.match(sent.at(-1).prompt, /specify bundle install business-plan --version 0\.1\.0/);
    });

    it('exposes bundle workflow intake choices and scaffolds starter graphs via createFromIntake', async () => {
        const plainRoot = mkdtempSync(join(tmpdir(), 'canvas-bp-plain-'));
        const bundleRoot = mkdtempSync(join(tmpdir(), 'canvas-bp-bundle-'));
        try {
            const plain = host.intakeChoices(plainRoot);
            assert.equal(plain.installed, false);
            assert.equal(plain.default, 'work');

            mkdirSync(join(bundleRoot, '.specify', 'extensions'), { recursive: true });
            mkdirSync(join(bundleRoot, '.specify', 'workflows'), { recursive: true });
            writeFileSync(join(bundleRoot, '.specify', 'bundle-records.json'), JSON.stringify({
                bundles: { 'business-plan': { version: '0.1.0' } },
            }));
            writeFileSync(join(bundleRoot, '.specify', 'extensions', '.registry'), JSON.stringify({
                extensions: { 'business-plan': { version: '0.1.0', enabled: true } },
            }));
            writeFileSync(join(bundleRoot, '.specify', 'workflows', 'business-plan.yml'), 'id: business-plan\nversion: "0.1.0"\n');

            const choices = host.intakeChoices(bundleRoot);
            assert.equal(choices.installed, true);
            assert.equal(choices.bundleVersion, '0.1.0');
            assert.equal(choices.default, 'workflow');
            assert.deepEqual(choices.choices.map(c => c.id), ['workflow', 'discovery', 'plan', 'work']);
            assert.equal(choices.choices.every(c => c.available), true);
            assert.equal(choices.workflow.phases.length, 3);

            const wf = await host.createFromIntake(bundleRoot, {
                title: 'Q3 Self-Serve Growth',
                brief: 'Reduce activation drop-off across self-serve trials.',
                owner: 'VP Product',
                criteria: 'Lift day-7 activation by 15% without hurting support volume.',
                workflow: 'workflow',
                draft: true,
            });
            assert.equal(wf.graphPath, 'business-plans/q3-self-serve-growth/traceability.json');
            assert.equal(wf.sent, true);
            assert.match(wf.prompt, /specify workflow run business-plan/);
            assert.match(wf.prompt, /--input draft=true/);
            assert.match(wf.prompt, /VP Product/);
            const saved = JSON.parse(readFileSync(join(bundleRoot, wf.graphPath), 'utf8'));
            assert.equal(saved.nodes[0].approval.owner, 'VP Product');
            assert.equal(saved.nodes[0].approval.status, 'pending');
            assert.equal(saved.nodes[0].approval.reference, 'TBD');

            await assert.rejects(
                () => host.createFromIntake(bundleRoot, {
                    title: 'Duplicate',
                    brief: 'Should not overwrite existing graph.',
                    graphPath: wf.graphPath,
                    workflow: 'graph-only',
                }),
                /already exists/,
            );

            const disc = await host.createFromIntake(bundleRoot, {
                title: 'Partner Channel',
                brief: 'Assess reseller channel economics.',
                workflow: 'discovery',
            });
            assert.match(disc.prompt, /\/speckit\.business-plan\.discovery/);

            const graphOnly = await host.createFromIntake(bundleRoot, {
                title: 'Graph Only Plan',
                brief: 'Seed graph without chat dispatch.',
                workflow: 'graph-only',
            });
            assert.equal(graphOnly.sent, false);
            assert.equal(graphOnly.prompt, null);
            assert.equal(graphOnly.graphPath, 'business-plans/graph-only-plan/traceability.json');
        } finally {
            rmSync(plainRoot, { recursive: true, force: true });
            rmSync(bundleRoot, { recursive: true, force: true });
        }
    });
});

describe('Business Plan HTTP routes on board server', () => {
    let root;
    let server;

    before(async () => {
        root = mkdtempSync(join(tmpdir(), 'canvas-bp-server-'));
        server = await createSpecServer({
            root,
            send: async () => true,
        });
    });

    after(async () => {
        await server.close();
        rmSync(root, { recursive: true, force: true });
    });

    it('serves the business plan iframe assets and JSON endpoints', async () => {
        const base = `http://127.0.0.1:${server.port}`;
        const token = server.token;

        for (const asset of ['/business-plan', '/business-plan.js', '/business-plan.css', '/business-plan-bridge.js', '/business-plan-canvas.css']) {
            const res = await fetch(`${base}${asset}?token=${encodeURIComponent(token)}`);
            assert.equal(res.status, 200, `${asset} should return 200`);
        }

        const summaryBefore = await fetch(`${base}/api/business-plans?token=${encodeURIComponent(token)}`).then(r => r.json());
        assert.equal(summaryBefore.plans.length, 0);

        const created = await fetch(`${base}/api/business-plan?token=${encodeURIComponent(token)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'createDemoPlan', expectedRoot: root }),
        }).then(r => r.json());
        assert.ok(created.messages.some(m => m.type === 'state' && m.payload.plans.length === 1));

        const summaryAfter = await fetch(`${base}/api/business-plans?token=${encodeURIComponent(token)}`).then(r => r.json());
        assert.equal(summaryAfter.plans.length, 1);
        assert.equal(summaryAfter.validation.passed, true);
        assert.equal(summaryAfter.validation.passedChecks, 8);
        assert.equal(summaryAfter.validation.totalChecks, 8);

        mkdirSync(join(root, '.specify', 'extensions'), { recursive: true });
        mkdirSync(join(root, '.specify', 'workflows'), { recursive: true });
        writeFileSync(join(root, '.specify', 'bundle-records.json'), JSON.stringify({
            bundles: { 'business-plan': { version: '0.1.0' } },
        }));
        writeFileSync(join(root, '.specify', 'workflows', 'business-plan.yml'), 'id: business-plan\nversion: "0.1.0"\n');

        const snap = await fetch(`${base}/api/snapshot?token=${encodeURIComponent(token)}`).then(r => r.json());
        assert.equal(snap.businessPlan.installed, true);
        assert.equal(snap.businessPlan.default, 'workflow');

        const intake = await fetch(`${base}/api/business-plan/create?token=${encodeURIComponent(token)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                expectedRoot: root,
                title: 'API Intake Plan',
                brief: 'Launch self-serve onboarding tier.',
                workflow: 'graph-only',
            }),
        }).then(r => r.json());
        assert.equal(intake.graphPath, 'business-plans/api-intake-plan/traceability.json');
        assert.equal(intake.sent, false);
    });
});

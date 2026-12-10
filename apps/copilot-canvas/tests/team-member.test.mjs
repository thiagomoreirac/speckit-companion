import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createChiefOfStaffPage } from '../com.github.copilot/extensions/speckit-companion/public/chief-of-staff.js';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const el = (tag, attributes = {}, ...children) => ({
    tag, ...attributes, children,
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
});
const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
    node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
const identity = { provider: 'bmad', scope: 'project', modulePath: '.agents/skills/bmod-core/bmod.toml', id: 'analyst' };

async function workspace(overrides = {}, actionResult = null) {
    const panel = el('div'), calls = [];
    const member = { identity, name: 'Mary', title: 'Analyst', status: 'active',
        capability: { id: 'bmad-analyst', revision: 'r' } };
    const initiative = { id: 'initiative', revision: 'r1', title: 'Market', goal: 'Learn', state: 'running',
        provider: 'bmad', teamWorkspace: true, owner: { name: 'Owner' }, team: [member],
        dispatches: [{ id: 'd1', member: identity, capability: 'bmad-analyst', summary: 'Research',
            state: 'running', session: { sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Specialist',
                url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' } }], ...overrides };
    const page = createChiefOfStaffPage({ panel, el, root: () => '/project', api: async (path, body) => {
        calls.push({ path, body });
        if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
            provider: 'bmad', status: 'unverified', note: '', modules: [{ agents: [{ identity, available: true, capability: member.capability }] }],
            issues: [], capabilities: [],
        }] };
        if (path === '/api/initiatives') return { root: '/project', initiatives: [initiative] };
        if (path === '/api/orchestration/capabilities') return { root: '/project', packages: [], businessPlan: { count: 0 } };
        if (path.startsWith('/api/initiatives/evidence?')) return { root: '/project', evidence: { path: 'reports/research.md', text: 'Evidence contents', current: true } };
        return actionResult ?? { initiative, sent: true, route: 'coordinator' };
    } });
    await page.open();
    return { panel, nodes: flatten(panel), calls, initiative };
}

describe('team member details', () => {
    it('opens a member with role, provider and assignment details', async () => {
        const { nodes } = await workspace();
        const details = nodes.find(node => node?.tag === 'details' && flatten(node).includes('Mary · Analyst'));
        assert.ok(details);
        const text = flatten(details).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /bmad/);
        assert.match(text, /Research/);
        assert.match(text, /running/);
    });

    it('shows the reported session link and exact evidence source', async () => {
        const { nodes } = await workspace({ dispatches: [{ id: 'd1', member: identity, summary: 'Research',
            capability: 'bmad-analyst', state: 'verified', evidenceCurrent: true,
            session: { sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Specialist',
                url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' },
            evidence: { path: 'reports/research.md' } }] });
        const details = nodes.find(node => node?.tag === 'details' && flatten(node).includes('Mary · Analyst'));
        const detailNodes = flatten(details);
        assert.ok(detailNodes.some(node => node?.tag === 'a' && node.href === 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef'));
        assert.ok(detailNodes.includes('reports/research.md'));
        const evidence = detailNodes.find(node => node?.tag === 'button' && node.children.includes('Open evidence'));
        await evidence.onclick();
        assert.ok(flatten(details).includes('Evidence contents'));
    });

    it('offers only a supported Companion-owned setting', async () => {
        const { nodes } = await workspace();
        const details = nodes.find(node => node?.tag === 'details' && flatten(node).includes('Mary · Analyst'));
        const labels = flatten(details).filter(node => node?.tag === 'label').map(node => flatten(node).filter(value => typeof value === 'string').join(' '));
        assert.ok(labels.some(label => /working guidance/i.test(label)));
        assert.ok(!labels.some(label => /model|temperature|provider settings/i.test(label)));
    });

    it('shows the effective setting, source and initiative scope', async () => {
        const member = { identity, name: 'Mary', title: 'Analyst', status: 'active',
            capability: { id: 'bmad-analyst', revision: 'r' },
            preference: { key: 'workingGuidance', value: 'Use citations', scope: 'initiative', source: 'user', revision: 'pref-1' } };
        const { nodes } = await workspace({ team: [member] });
        const details = nodes.find(node => node?.tag === 'details' && flatten(node).includes('Mary · Analyst'));
        const detailNodes = flatten(details);
        assert.ok(detailNodes.some(node => node?.value === 'Use citations'));
        const text = detailNodes.filter(value => typeof value === 'string').join(' ');
        assert.match(text, /initiative/i);
        assert.match(text, /user/i);
    });

    it('saves a preference without changing the provider installation', async () => {
        const root = mkdtempSync(join(tmpdir(), 'team-member-setting-'));
        const module = join(root, '.agents', 'skills', 'bmod-core');
        const skill = join(root, '.agents', 'skills', 'bmad-analyst');
        mkdirSync(module, { recursive: true }); mkdirSync(skill, { recursive: true });
        const roster = '[[members]]\ncode = "analyst"\nskill = "bmad-analyst"\n';
        writeFileSync(join(module, 'bmod.toml'), '[bmod]\ncode = "core"\nversion = "1"\nskills = ["bmad-analyst"]\n');
        writeFileSync(join(module, 'roster.toml'), roster);
        writeFileSync(join(skill, 'SKILL.md'), '---\nname: bmad-analyst\n---\n');
        const server = await createSpecServer({ root, send: async () => true });
        try {
            const base = `http://127.0.0.1:${server.port}`;
            const headers = { 'content-type': 'application/json', 'x-speckit-token': server.token };
            const post = (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify({ expectedRoot: root, ...body }) });
            let row = (await (await post('/api/initiatives/create', { provider: 'bmad', title: 'Market',
                goal: 'Learn', confirmed: true })).json()).initiative;
            row = server.claimInitiative({ id: row.id, revision: row.revision, owner: {
                sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Owner',
                url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' } }, 'runtime');
            const member = (await (await fetch(`${base}/api/orchestration/providers`, { headers })).json()).providers[0].modules[0].agents[0].identity;
            row = (await (await post('/api/initiatives/team', { id: row.id, revision: row.revision, action: 'add', member })).json()).initiative;
            const response = await post('/api/initiatives/team', { id: row.id, revision: row.revision, action: 'preference',
                member, key: 'workingGuidance', value: 'Use citations' });
            assert.equal(response.status, 200);
            assert.equal(readFileSync(join(module, 'roster.toml'), 'utf8'), roster);
            const reloaded = await (await fetch(`${base}/api/initiatives`, { headers })).json();
            assert.equal(reloaded.initiatives[0].team[0].preference.value, 'Use citations');
        } finally { await server.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('sends an assignment instruction for the selected member and dispatch', async () => {
        const { nodes, calls } = await workspace();
        const details = nodes.find(node => node?.tag === 'details' && flatten(node).includes('Mary · Analyst'));
        const inner = flatten(details);
        inner.find(node => node?.tag === 'textarea' && node.name === 'instruction').value = 'Cite sources';
        inner.find(node => node?.tag === 'select' && node.name === 'scope').value = 'assignment:d1';
        await inner.find(node => node?.tag === 'button' && node.children.includes('Save instruction')).onclick();
        const call = calls.find(item => item.path === '/api/initiatives/team' && item.body?.action === 'instruction');
        assert.deepEqual(call.body, { id: 'initiative', revision: 'r1', action: 'instruction', member: identity,
            scope: 'assignment', dispatchId: 'd1', text: 'Cite sources' });
    });

    it('reports an acknowledgement that arrives before the delivery receipt is saved', async () => {
        const { panel, nodes } = await workspace({}, {
            initiative: { instructions: [{ state: 'acknowledged' }] }, sent: true, route: 'coordinator',
        });
        const details = nodes.find(node => node?.tag === 'details' && flatten(node).includes('Mary · Analyst'));
        const inner = flatten(details);
        inner.find(node => node?.tag === 'textarea' && node.name === 'instruction').value = 'Cite sources';
        inner.find(node => node?.tag === 'select' && node.name === 'scope').value = 'assignment:d1';
        await inner.find(node => node?.tag === 'button' && node.children.includes('Save instruction')).onclick();
        const status = flatten(panel).find(node => node?.role === 'status');
        assert.equal(status.textContent, 'The coordinator acknowledged the instruction.');
    });

    it('saves future guidance without targeting an active assignment', async () => {
        const { nodes, calls } = await workspace();
        const details = nodes.find(node => node?.tag === 'details' && flatten(node).includes('Mary · Analyst'));
        const inner = flatten(details);
        inner.find(node => node?.tag === 'textarea' && node.name === 'instruction').value = 'Cite sources';
        inner.find(node => node?.tag === 'select' && node.name === 'scope').value = 'future';
        await inner.find(node => node?.tag === 'button' && node.children.includes('Save instruction')).onclick();
        const call = calls.find(item => item.path === '/api/initiatives/team' && item.body?.action === 'instruction');
        assert.equal(call.body.scope, 'future');
        assert.equal(call.body.dispatchId, undefined);
    });

    it('shows instruction delivery and application states separately', async () => {
        const states = ['saved', 'requested', 'delivered', 'acknowledged', 'failed', 'uncertain'];
        const { nodes } = await workspace({ instructions: states.map(state => ({
            id: state, member: identity, text: `Instruction ${state}`, scope: 'assignment', dispatchId: 'd1', state,
        })) });
        const details = nodes.find(node => node?.tag === 'details' && flatten(node).includes('Mary · Analyst'));
        const text = flatten(details).filter(value => typeof value === 'string').join(' ').toLowerCase();
        for (const state of states) assert.match(text, new RegExp(state));
        assert.match(text, /reconcil/);
    });

    it('routes assignment instructions only through the claimed coordinator', async () => {
        const root = mkdtempSync(join(tmpdir(), 'team-member-route-'));
        const module = join(root, '.agents', 'skills', 'bmod-core');
        const skill = join(root, '.agents', 'skills', 'bmad-analyst');
        mkdirSync(module, { recursive: true }); mkdirSync(skill, { recursive: true });
        writeFileSync(join(module, 'bmod.toml'), '[bmod]\ncode = "core"\nversion = "1"\nskills = ["bmad-analyst"]\n');
        writeFileSync(join(module, 'roster.toml'), '[[members]]\ncode = "analyst"\nskill = "bmad-analyst"\n');
        writeFileSync(join(skill, 'SKILL.md'), '---\nname: bmad-analyst\n---\n');
        const sent = [];
        let server, initiativeId, acknowledgeNextInstruction = false;
        server = await createSpecServer({ root, discoverChildren: async () => ({ children: [{ sessionId: 'runtime' }] }),
            send: async (prompt, target) => {
                sent.push({ prompt, target });
                if (acknowledgeNextInstruction) {
                    acknowledgeNextInstruction = false;
                    const current = server.getInitiative(initiativeId).initiative;
                    const instruction = current.instructions.at(-1);
                    writeFileSync(join(root, 'instruction-receipt.md'), 'Coordinator confirmed receipt');
                    server.reconcileTeamInstruction({ id: current.id, revision: current.revision,
                        instructionId: instruction.id, state: 'acknowledged', outcome: 'Received', path: 'instruction-receipt.md' }, 'runtime');
                }
                return true;
            } });
        try {
            const base = `http://127.0.0.1:${server.port}`;
            const headers = { 'content-type': 'application/json', 'x-speckit-token': server.token };
            const post = (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify({ expectedRoot: root, ...body }) });
            let row = (await (await post('/api/initiatives/create', { provider: 'bmad', title: 'Market',
                goal: 'Learn', confirmed: true, teamWorkspace: true })).json()).initiative;
            row = server.claimInitiative({ id: row.id, revision: row.revision, owner: {
                sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Owner',
                url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' } }, 'runtime');
            const member = (await (await fetch(`${base}/api/orchestration/providers`, { headers })).json()).providers[0].modules[0].agents[0].identity;
            row = server.proposeInitiativeTeam({ id: row.id, revision: row.revision, summary: 'Plan',
                assignments: [{ member, capability: 'bmad-analyst', summary: 'Research' }] }, 'runtime');
            const decisionId = row.decisions.at(-1).id;
            row = (await (await post('/api/initiatives/answer', { id: row.id, revision: row.revision, decisionId, value: 'approve', confirmed: true })).json()).initiative;
            const answerId = row.decisions.at(-1).answer.id;
            row = server.beginInitiativeDecision({ id: row.id, revision: row.revision, decisionId, answerId }, 'runtime');
            row = server.acknowledgeInitiativeDecision({ id: row.id, revision: row.revision, decisionId, answerId, outcome: 'Approved' }, 'runtime');
            row = server.queueInitiativeDispatch({ id: row.id, revision: row.revision, member, capability: 'bmad-analyst', summary: 'Research' }, 'runtime');
            const dispatchId = row.dispatches.at(-1).id;
            row = server.updateInitiativeDispatch({ id: row.id, revision: row.revision, dispatchId, state: 'allocated',
                session: { kind: 'runtime', sessionId: 'specialist', name: 'Mary' } }, 'runtime');
            sent.length = 0;
            const response = await post('/api/initiatives/team', { id: row.id, revision: row.revision,
                action: 'instruction', member, scope: 'assignment', dispatchId, text: 'Cite sources' });
            const result = await response.json();
            assert.equal(result.initiative.instructions.at(-1).state, 'delivered');
            assert.equal(sent.length, 1);
            assert.equal(sent[0].target, 'runtime');
            assert.match(sent[0].prompt, /notification receipt is not evidence/i);
            row = result.initiative;
            row = server.updateInitiativeDispatch({ id: row.id, revision: row.revision, dispatchId, state: 'running' }, 'runtime');
            initiativeId = row.id;
            acknowledgeNextInstruction = true;
            const acknowledgedResponse = await post('/api/initiatives/team', { id: row.id, revision: row.revision,
                action: 'instruction', member, scope: 'assignment', dispatchId, text: 'Confirm receipt' });
            const acknowledged = await acknowledgedResponse.json();
            assert.equal(acknowledged.deliveryError, undefined);
            assert.equal(acknowledged.initiative.instructions.at(-1).state, 'acknowledged');
            assert.equal(acknowledged.initiative.instructions.at(-1).outcome, 'Received');
            row = acknowledged.initiative;
            const removal = await post('/api/initiatives/team', { id: row.id, revision: row.revision,
                action: 'remove', member, confirmed: true });
            assert.equal(removal.status, 200);
            row = (await removal.json()).initiative;
            assert.equal(row.dispatches.at(-1).state, 'running');
            assert.equal(row.team[0].status, 'removed');
            writeFileSync(join(root, 'evidence.md'), 'Observed evidence');
            row = server.updateInitiativeDispatch({ id: row.id, revision: row.revision, dispatchId, state: 'verified',
                evidence: { path: 'evidence.md', revision: 'a'.repeat(40), outcome: 'passed', command: 'check' } }, 'runtime');
            const evidence = await (await fetch(`${base}/api/initiatives/evidence?id=${row.id}&dispatchId=${dispatchId}`, { headers })).json();
            assert.equal(evidence.evidence.text, 'Observed evidence');
            assert.equal(evidence.evidence.current, true);
            writeFileSync(join(root, 'evidence.md'), 'Changed evidence');
            const changed = await (await fetch(`${base}/api/initiatives/evidence?id=${row.id}&dispatchId=${dispatchId}`, { headers })).json();
            assert.equal(changed.evidence.current, false);
            row = server.referenceInitiativeArtifact({ id: row.id, revision: row.revision, path: 'evidence.md',
                system: 'spec-kit', role: 'source', inputs: [] }, 'runtime');
            const artifactUrl = `${base}/api/initiatives/artifact?id=${row.id}&path=evidence.md`;
            assert.notEqual((await fetch(artifactUrl)).status, 200);
            const artifact = await (await fetch(artifactUrl, { headers })).json();
            assert.equal(artifact.artifact.text, 'Changed evidence');
            assert.equal(artifact.artifact.system, 'spec-kit');
            assert.equal(artifact.artifact.state, 'current');
            assert.notEqual((await fetch(`${base}/api/initiatives/artifact?id=${row.id}&path=unlisted.md`, { headers })).status, 200);
        } finally { await server.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('renders hostile member metadata and instructions as text', async () => {
        const hostile = '<img src=x onerror=alert(1)>';
        const { nodes } = await workspace({ team: [{ identity, name: hostile, title: 'Analyst', status: 'active',
            capability: { id: 'bmad-analyst', revision: 'r' } }],
        instructions: [{ id: 'i1', member: identity, text: hostile, state: 'saved', scope: 'future' }] });
        const details = nodes.find(node => node?.tag === 'details' && flatten(node).includes(`${hostile} · Analyst`));
        const detailNodes = flatten(details);
        assert.ok(detailNodes.includes(hostile));
        assert.ok(!detailNodes.some(node => node?.tag === 'img' || node?.innerHTML));
    });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createChiefOfStaffPage } from '../com.github.copilot/extensions/speckit-companion/public/chief-of-staff.js';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const el = (tag, attributes = {}, ...children) => ({
    tag, ...attributes, children,
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
});
const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
    node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];

describe('team outcome and plan', () => {
    it('submits a plain-language outcome without a provider command', async () => {
        const panel = el('div'), calls = [];
        const page = createChiefOfStaffPage({ panel, el, root: () => '/project', api: async (path, body) => {
            calls.push({ path, body });
            if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [], capabilities: [],
            }] };
            if (path === '/api/initiatives') return { root: '/project', initiatives: [] };
            if (path === '/api/orchestration/capabilities') return { root: '/project', packages: [], businessPlan: { count: 0 } };
            return { sent: true };
        } });
        await page.open();
        const nodes = flatten(panel);
        nodes.find(node => node?.placeholder === 'Initiative title').value = 'Research';
        nodes.find(node => node?.placeholder === 'Describe the outcome you want.').value = 'Explore the market';
        nodes.find(node => node?.tag === 'label' && node.children.includes(' I reviewed the goal and request a coordinator.')).children[0].checked = true;
        await nodes.find(node => node?.tag === 'button' && node.children.includes('Request coordinator')).onclick();
        const request = calls.find(call => call.path === '/api/initiatives/create');
        assert.equal(request.body.goal, 'Explore the market');
        assert.equal(request.body.teamWorkspace, true);
        assert.equal(request.body.command, undefined);
    });

    it('shows the proposed member, role and assignment scope before approval', async () => {
        const panel = el('div');
        const identity = { provider: 'bmad', scope: 'project', modulePath: '.agents/skills/bmod-core/bmod.toml', id: 'analyst' };
        const proposal = { id: 'proposal', revision: 'r1', decisionId: 'decision', summary: 'Research the market',
            assignments: [{ member: identity, capability: 'bmad-analyst', summary: 'Interview customers' }] };
        const page = createChiefOfStaffPage({ panel, el, root: () => '/project', openDecisions: () => {}, api: async path => {
            if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [], capabilities: [],
            }] };
            if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                id: 'initiative', revision: 'r2', title: 'Market', goal: 'Learn', state: 'running', provider: 'bmad',
                teamWorkspace: true, teamProposal: proposal, team: [{ identity, name: 'Mary', title: 'Analyst', status: 'active' }],
                decisions: [{ id: 'decision', kind: 'team-proposal', status: 'pending', sources: [] }], dispatches: [],
            }] };
            return { root: '/project', packages: [], businessPlan: { count: 0 } };
        } });
        await page.open();
        const nodes = flatten(panel);
        const text = nodes.filter(value => typeof value === 'string').join(' ');
        assert.match(text, /Research the market/);
        assert.match(text, /Mary/);
        assert.match(text, /Analyst/);
        assert.match(text, /Interview customers/);
        assert.match(text, /Awaiting review/);
        assert.ok(nodes.some(node => node?.tag === 'button' && node.children.includes('Review team plan')));
    });

    it('requires coordinator-applied approval and rejects a stale assignment', async () => {
        const root = mkdtempSync(join(tmpdir(), 'team-plan-'));
        const module = join(root, '.agents', 'skills', 'bmod-core');
        const skill = join(root, '.agents', 'skills', 'bmad-analyst');
        mkdirSync(module, { recursive: true });
        mkdirSync(skill, { recursive: true });
        writeFileSync(join(module, 'bmod.toml'), '[bmod]\ncode = "core"\nversion = "1"\nskills = ["bmad-analyst"]\n');
        writeFileSync(join(module, 'roster.toml'), '[[members]]\ncode = "analyst"\nskill = "bmad-analyst"\n');
        writeFileSync(join(skill, 'SKILL.md'), '---\nname: bmad-analyst\n---\n');
        const server = await createSpecServer({ root, send: async () => true });
        const base = `http://127.0.0.1:${server.port}`;
        const headers = { 'content-type': 'application/json', 'x-speckit-token': server.token };
        const post = (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify({ expectedRoot: root, ...body }) });
        try {
            const created = (await (await post('/api/initiatives/create', { provider: 'bmad', title: 'Market',
                goal: 'Learn', teamWorkspace: true, confirmed: true })).json()).initiative;
            const owner = { sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Owner',
                url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' };
            let row = server.claimInitiative({ id: created.id, revision: created.revision, owner }, 'runtime');
            const member = (await (await fetch(`${base}/api/orchestration/providers`, { headers })).json()).providers[0].modules[0].agents[0].identity;
            row = server.proposeInitiativeTeam({ id: row.id, revision: row.revision, summary: 'Plan',
                assignments: [{ member, capability: 'bmad-analyst', summary: 'Research' }] }, 'runtime');
            const decision = row.decisions.at(-1);
            assert.throws(() => server.queueInitiativeDispatch({ id: row.id, revision: row.revision, member,
                capability: 'bmad-analyst', summary: 'Research' }, 'runtime'), /approval/i);
            row = (await (await post('/api/initiatives/answer', { id: row.id, revision: row.revision,
                decisionId: decision.id, value: 'approve', confirmed: true })).json()).initiative;
            const answerId = row.decisions.at(-1).answer.id;
            row = server.beginInitiativeDecision({ id: row.id, revision: row.revision, decisionId: decision.id, answerId }, 'runtime');
            row = server.acknowledgeInitiativeDecision({ id: row.id, revision: row.revision, decisionId: decision.id,
                answerId, outcome: 'Approved' }, 'runtime');
            assert.throws(() => server.queueInitiativeDispatch({ id: row.id, revision: row.revision, member,
                capability: 'bmad-analyst', summary: 'Research' }, 'other'), /claimed coordinator/i);
            writeFileSync(join(skill, 'SKILL.md'), '---\nname: bmad-analyst\n---\nUpdated\n');
            assert.throws(() => server.queueInitiativeDispatch({ id: row.id, revision: row.revision, member,
                capability: 'bmad-analyst', summary: 'Research' }, 'runtime'), /changed since approval/i);
        } finally { await server.close(); rmSync(root, { recursive: true, force: true }); }
    });
});

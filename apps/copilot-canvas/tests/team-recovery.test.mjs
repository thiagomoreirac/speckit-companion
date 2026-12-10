import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';
import { createChiefOfStaffPage } from '../com.github.copilot/extensions/speckit-companion/public/chief-of-staff.js';

const el = (tag, attributes = {}, ...children) => ({
    tag, ...attributes, children,
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
});
const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
    node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
const member = { provider: 'bmad', scope: 'project', modulePath: '.agents/skills/bmod-core/bmod.toml', id: 'analyst' };

async function recovery(overrides = {}, api = async () => ({})) {
    const { renderTeamView } = await import('../com.github.copilot/extensions/speckit-companion/public/team-recovery.js');
    const initiative = { id: 'i1', revision: 'r1', state: 'running', owner: { name: 'Owner' },
        team: [{ identity: member, name: 'Analyst', status: 'active' }],
        dispatches: [{ id: 'd1', member, summary: 'Research', state: 'running' }], instructions: [], history: [], ...overrides };
    const status = {};
    const view = renderTeamView({ el, initiative, api, status, sameProject: () => true, refresh: async () => {} });
    return { view, status };
}

describe('team recovery', () => {
    it('shows affected active work before removal and does not claim it stopped', async () => {
        const { view } = await recovery();
        const text = flatten(view).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /Research/);
        assert.match(text, /running/);
        assert.match(text, /not stop/i);
        assert.ok(flatten(view).some(node => node?.tag === 'button' && node.children.includes('Remove member')));
    });

    it('shows recorded instruction and output references after rendering a recovered initiative', async () => {
        const { view } = await recovery({ instructions: [{ id: 'ins', member, text: 'Cite sources', state: 'uncertain', scope: 'assignment' }],
            dispatches: [{ id: 'd1', member, summary: 'Research', state: 'uncertain', evidence: { path: 'report.md' } }] });
        const text = flatten(view).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /Cite sources/);
        assert.match(text, /report\.md/);
        assert.match(text, /uncertain/);
    });

    it('reconstructs team guidance and instructions from the project after the server reopens', async () => {
        const root = mkdtempSync(join(tmpdir(), 'team-reopen-'));
        const module = join(root, '.agents', 'skills', 'bmod-core');
        const skill = join(root, '.agents', 'skills', 'bmad-analyst');
        mkdirSync(module, { recursive: true }); mkdirSync(skill, { recursive: true });
        writeFileSync(join(module, 'bmod.toml'), '[bmod]\ncode = "core"\nversion = "1"\nskills = ["bmad-analyst"]\n');
        writeFileSync(join(module, 'roster.toml'), '[[members]]\ncode = "analyst"\nname = "Analyst"\nskill = "bmad-analyst"\n');
        writeFileSync(join(skill, 'SKILL.md'), '---\nname: bmad-analyst\n---\n');
        let server = await createSpecServer({ root, send: async () => true });
        try {
            const api = async (path, body) => {
                const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
                    method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-speckit-token': server.token },
                    ...(body ? { body: JSON.stringify({ ...body, expectedRoot: root }) } : {}),
                });
                assert.equal(response.status, 200);
                return response.json();
            };
            let row = (await api('/api/initiatives/create', { provider: 'bmad', title: 'Market',
                goal: 'Research', confirmed: true, teamWorkspace: true })).initiative;
            row = server.claimInitiative({ id: row.id, revision: row.revision, owner: {
                sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Owner',
                url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' } }, 'runtime');
            const actualMember = (await api('/api/orchestration/providers')).providers[0].modules[0].agents[0].identity;
            row = (await api('/api/initiatives/team', { id: row.id, revision: row.revision, action: 'add', member: actualMember })).initiative;
            row = (await api('/api/initiatives/team', { id: row.id, revision: row.revision, action: 'preference',
                member: actualMember, key: 'workingGuidance', value: 'Compare sources' })).initiative;
            await api('/api/initiatives/team', { id: row.id, revision: row.revision, action: 'instruction',
                member: actualMember, scope: 'future', text: 'Cite evidence' });
            await server.close();
            server = await createSpecServer({ root, send: async () => true });
            const panel = el('div');
            await createChiefOfStaffPage({ panel, el, root: () => root, api }).open();
            const nodes = flatten(panel);
            assert.ok(nodes.some(node => node?.tag === 'textarea' && node.value === 'Compare sources'));
            assert.ok(nodes.includes('Cite evidence'));
            assert.ok(nodes.includes('Analyst'));
        } finally { await server.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('reports a conflicting edit without claiming removal succeeded', async () => {
        const { view, status } = await recovery({}, async () => { throw new Error('Initiative changed. Reload before updating it.'); });
        const checkbox = flatten(view).find(node => node?.name === 'confirm-removal');
        checkbox.checked = true;
        await flatten(view).find(node => node?.tag === 'button' && node.children.includes('Remove member')).onclick();
        assert.match(status.textContent, /changed/i);
        assert.doesNotMatch(status.textContent, /member removed/i);
    });

    it('requires coordinator reconciliation for uncertain instructions and work', async () => {
        const { view } = await recovery({ dispatches: [{ id: 'd1', member, summary: 'Research', state: 'uncertain' }],
            instructions: [{ id: 'ins', member, text: 'Cite sources', state: 'uncertain' }] });
        const text = flatten(view).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /reconcil/i);
        assert.doesNotMatch(text, /retry automatically/i);
        assert.ok(flatten(view).some(node => node?.tag === 'button' && node.children.includes('Request reconciliation')));
    });

    it('distinguishes paused initiative from each last reported assignment state', async () => {
        const { view } = await recovery({ state: 'paused', dispatches: [
            { id: 'd1', member, summary: 'Research', state: 'running' },
            { id: 'd2', member, summary: 'Draft', state: 'blocked' },
        ] });
        const text = flatten(view).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /paused/i);
        assert.match(text, /Research.*running/);
        assert.match(text, /Draft.*blocked/);
        assert.match(text, /last reported/i);
    });
});

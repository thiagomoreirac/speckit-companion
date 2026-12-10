import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';

const coordinator = { sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Coordinator',
    url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' };

async function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'team-foundation-'));
    for (const [module, skill] of [['one', 'bmad-one'], ['two', 'bmad-two']]) {
        const base = join(root, '.agents', 'skills', `bmod-${module}`);
        const target = join(root, '.agents', 'skills', skill);
        mkdirSync(base, { recursive: true });
        mkdirSync(target, { recursive: true });
        writeFileSync(join(base, 'bmod.toml'), `[bmod]\ncode = "${module}"\nversion = "1"\nskills = ["${skill}"]\n`);
        writeFileSync(join(base, 'roster.toml'), `[[members]]\ncode = "analyst"\nname = "Analyst"\nskill = "${skill}"\n`);
        writeFileSync(join(target, 'SKILL.md'), `---\nname: ${skill}\n---\n`);
    }
    let failDelivery = false;
    const server = await createSpecServer({ root, send: async () => {
        if (failDelivery) throw new Error('Connection interrupted');
        return true;
    } });
    const headers = { 'content-type': 'application/json', 'x-speckit-token': server.token };
    const base = `http://127.0.0.1:${server.port}`;
    const get = path => fetch(base + path, { headers });
    const post = (path, body) => fetch(base + path, { method: 'POST', headers,
        body: JSON.stringify({ expectedRoot: root, ...body }) });
    const created = await (await post('/api/initiatives/create', {
        provider: 'bmad', title: 'Team', goal: 'Deliver the outcome', confirmed: true,
    })).json();
    const row = server.claimInitiative({ id: created.initiative.id, revision: created.initiative.revision,
        owner: coordinator }, 'runtime');
    return { root, server, get, post, row, failDelivery: () => { failDelivery = true; }, close: async () => {
        await server.close();
        rmSync(root, { recursive: true, force: true });
    } };
}

describe('team workspace foundation', () => {
    it('distinguishes same-named members by their installed provenance', async () => {
        const f = await fixture();
        try {
            const response = await f.get('/api/orchestration/providers');
            const { providers } = await response.json();
            const agents = providers.find(item => item.provider === 'bmad').modules.flatMap(item => item.agents);
            assert.equal(agents.length, 2);
            assert.notDeepEqual(agents[0].identity, agents[1].identity);
            assert.ok(agents.every(agent => agent.identity && agent.skillDetected));
        } finally { await f.close(); }
    });

    it('keeps legacy initiatives readable and rejects stale team updates', async () => {
        const f = await fixture();
        try {
            const before = await (await f.get('/api/initiatives')).json();
            assert.equal(before.initiatives[0].id, f.row.id);
            const providers = await (await f.get('/api/orchestration/providers')).json();
            const member = providers.providers[0].modules[0].agents[0].identity;
            const input = { id: f.row.id, revision: f.row.revision, action: 'add', member };
            const added = await f.post('/api/initiatives/team', input);
            assert.equal(added.status, 200);
            assert.equal((await f.post('/api/initiatives/team', input)).status, 409);
            const after = await (await f.get('/api/initiatives')).json();
            assert.equal(after.initiatives[0].team.length, 1);
        } finally { await f.close(); }
    });

    it('requires authentication and the source repository for team mutations', async () => {
        const f = await fixture();
        try {
            const providers = await (await f.get('/api/orchestration/providers')).json();
            const member = providers.providers[0].modules[0].agents[0].identity;
            const body = { id: f.row.id, revision: f.row.revision, action: 'add', member };
            const unauthenticated = await fetch(`http://127.0.0.1:${f.server.port}/api/initiatives/team`, {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ...body, expectedRoot: f.root }),
            });
            assert.notEqual(unauthenticated.status, 200);
            assert.notEqual((await f.post('/api/initiatives/team', { ...body, expectedRoot: `${f.root}-other` })).status, 200);
            const after = await (await f.get('/api/initiatives')).json();
            assert.equal(after.initiatives[0].revision, f.row.revision);
        } finally { await f.close(); }
    });

    it('does not allow another runtime to propose work or start unapproved assignments', async () => {
        const f = await fixture();
        try {
            const providers = await (await f.get('/api/orchestration/providers')).json();
            const member = providers.providers[0].modules[0].agents[0].identity;
            const added = await f.post('/api/initiatives/team', { id: f.row.id, revision: f.row.revision,
                action: 'add', member });
            const row = (await added.json()).initiative;
            const input = { id: row.id, revision: row.revision, summary: 'Plan',
                assignments: [{ member, capability: 'bmad-one', summary: 'Investigate' }] };
            assert.throws(() => f.server.proposeInitiativeTeam(input, 'other'), /claimed coordinator/i);
            const proposed = f.server.proposeInitiativeTeam(input, 'runtime');
            assert.throws(() => f.server.queueInitiativeDispatch({ id: proposed.id, revision: proposed.revision,
                capability: 'bmad-one', summary: 'Start' }, 'runtime'), /approv/i);
        } finally { await f.close(); }
    });

    it('rejects oversized instructions and preserves the initiative', async () => {
        const f = await fixture();
        try {
            const result = await f.post('/api/initiatives/team', { id: f.row.id, revision: f.row.revision,
                action: 'instruction', text: 'x'.repeat(100000), scope: 'future', member: {} });
            assert.ok([400, 413].includes(result.status));
            const after = await (await f.get('/api/initiatives')).json();
            assert.equal(after.initiatives[0].revision, f.row.revision);
        } finally { await f.close(); }
    });

    it('keeps an uncertain instruction from being silently retried after reconnect', async () => {
        const f = await fixture();
        try {
            const providers = await (await f.get('/api/orchestration/providers')).json();
            const member = providers.providers[0].modules[0].agents[0].identity;
            let response = await f.post('/api/initiatives/team', { id: f.row.id, revision: f.row.revision,
                action: 'add', member });
            let row = (await response.json()).initiative;
            row = f.server.proposeInitiativeTeam({ id: row.id, revision: row.revision, summary: 'Research',
                assignments: [{ member, capability: 'bmad-one', summary: 'Investigate' }] }, 'runtime');
            const decision = row.decisions.find(item => item.kind === 'team-proposal');
            response = await f.post('/api/initiatives/answer', { id: row.id, revision: row.revision,
                decisionId: decision.id, value: 'approve', confirmed: true });
            row = (await response.json()).initiative;
            const answerId = row.decisions.find(item => item.id === decision.id).answer.id;
            row = f.server.beginInitiativeDecision({ id: row.id, revision: row.revision,
                decisionId: decision.id, answerId }, 'runtime');
            row = f.server.acknowledgeInitiativeDecision({ id: row.id, revision: row.revision,
                decisionId: decision.id, answerId, outcome: 'Approved' }, 'runtime');
            row = f.server.queueInitiativeDispatch({ id: row.id, revision: row.revision, member,
                capability: 'bmad-one', summary: 'Investigate' }, 'runtime');
            const dispatchId = row.dispatches.at(-1).id;
            row = f.server.updateInitiativeDispatch({ id: row.id, revision: row.revision, dispatchId,
                state: 'allocated', session: { kind: 'runtime', sessionId: 'specialist', name: 'Analyst' } }, 'runtime');
            row = f.server.updateInitiativeDispatch({ id: row.id, revision: row.revision, dispatchId,
                state: 'running' }, 'runtime');
            f.failDelivery();
            response = await f.post('/api/initiatives/team', { id: row.id, revision: row.revision,
                action: 'instruction', member, scope: 'assignment', dispatchId, text: 'Cite sources' });
            const attempted = await response.json();
            assert.equal(attempted.initiative.instructions.at(-1).state, 'uncertain');
            const instructionId = attempted.initiative.instructions.at(-1).id;
            response = await f.post('/api/initiatives/team', { id: row.id, revision: attempted.initiative.revision,
                action: 'retry-instruction', instructionId });
            assert.equal(response.status, 409);
        } finally { await f.close(); }
    });
});

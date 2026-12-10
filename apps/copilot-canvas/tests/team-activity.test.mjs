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
const identity = id => ({ provider: 'bmad', scope: 'project', modulePath: '.agents/skills/bmod-core/bmod.toml', id });

async function workspace(dispatches, extras = {}) {
    const panel = el('div');
    let decisionOpened = false;
    const page = createChiefOfStaffPage({ panel, el, root: () => '/project', openDecisions: () => { decisionOpened = true; },
        api: async path => {
            if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [], capabilities: [],
            }] };
            if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                id: 'initiative', revision: 'r1', title: 'Market', goal: 'Learn', state: 'running', provider: 'bmad',
                teamWorkspace: true, team: [{ identity: identity('analyst'), name: 'Mary', title: 'Analyst', status: 'active' },
                    { identity: identity('architect'), name: 'Winston', title: 'Architect', status: 'active' }],
                dispatches, ...extras,
            }] };
            return { root: '/project', packages: [], businessPlan: { count: 0 } };
        } });
    await page.open();
    return { nodes: flatten(panel), decisionOpened: () => decisionOpened };
}

describe('team activity', () => {
    it('shows members, roles, assigned work and observed state', async () => {
        const { nodes } = await workspace([{ id: 'd1', member: identity('analyst'), capability: 'bmad-analyst',
            summary: 'Research customers', state: 'running' }]);
        const cards = nodes.filter(node => node?.class === 'team-card');
        const text = flatten(cards).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /Mary/);
        assert.match(text, /Analyst/);
        assert.match(text, /Research customers/);
        assert.match(text, /running/i);
        assert.match(text, /Winston/);
    });

    it('distinguishes queued, running, blocked, failed, uncertain and verified work', async () => {
        const states = ['queued', 'allocated', 'running', 'blocked', 'failed', 'uncertain', 'verified'];
        const { nodes } = await workspace(states.map(state => ({ id: state, member: identity('analyst'),
            capability: 'bmad-analyst', summary: `Work ${state}`, state, evidenceCurrent: state === 'verified' })));
        const text = flatten(nodes.filter(node => node?.class === 'team-card')).filter(value => typeof value === 'string').join(' ').toLowerCase();
        for (const state of states) assert.match(text, new RegExp(state));
        assert.match(text, /reported verified/);
    });

    it('shows a pending team decision and navigates to the existing inbox', async () => {
        const { nodes, decisionOpened } = await workspace([{ id: 'd1', member: identity('analyst'),
            capability: 'bmad-analyst', summary: 'Research', state: 'blocked' }],
        { decisions: [{ id: 'decision', dispatchId: 'd1', status: 'pending', sources: [] }] });
        const card = nodes.find(node => node?.class === 'team-card' && flatten(node).includes('Mary'));
        const content = flatten(card).filter(value => typeof value === 'string').join(' ');
        assert.match(content, /decision/i);
        const button = flatten(card).find(node => node?.tag === 'button' && node.children.includes('Open Decisions'));
        assert.ok(button);
        button.onclick();
        assert.equal(decisionOpened(), true);
    });

    it('supports keyboard navigation and a narrow viewport', async t => {
        let browser;
        try {
            const { chromium } = await import('playwright-core');
            browser = await chromium.launch({ channel: 'chrome', headless: true });
        } catch {
            t.skip('Playwright and Chrome are unavailable');
            return;
        }
        const root = mkdtempSync(join(tmpdir(), 'team-activity-browser-'));
        const module = join(root, '.agents', 'skills', 'bmod-core');
        const skill = join(root, '.agents', 'skills', 'bmad-analyst');
        mkdirSync(module, { recursive: true });
        mkdirSync(skill, { recursive: true });
        writeFileSync(join(module, 'bmod.toml'), '[bmod]\ncode = "core"\nversion = "1"\nskills = ["bmad-analyst"]\n');
        writeFileSync(join(module, 'roster.toml'), '[[members]]\ncode = "analyst"\nname = "Mary"\nskill = "bmad-analyst"\n');
        writeFileSync(join(skill, 'SKILL.md'), '---\nname: bmad-analyst\n---\n');
        const server = await createSpecServer({ root, send: async () => true });
        try {
            const headers = { 'content-type': 'application/json', 'x-speckit-token': server.token };
            const base = `http://127.0.0.1:${server.port}`;
            const post = (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify({ expectedRoot: root, ...body }) });
            let row = (await (await post('/api/initiatives/create', { provider: 'bmad', title: 'Market',
                goal: 'Learn', teamWorkspace: true, confirmed: true })).json()).initiative;
            row = server.claimInitiative({ id: row.id, revision: row.revision, owner: {
                sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Owner',
                url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' } }, 'runtime');
            const member = (await (await fetch(`${base}/api/orchestration/providers`, { headers })).json()).providers[0].modules[0].agents[0].identity;
            server.proposeInitiativeTeam({ id: row.id, revision: row.revision, summary: 'Plan',
                assignments: [{ member, capability: 'bmad-analyst', summary: 'Research' }] }, 'runtime');
            const page = await browser.newPage({ viewport: { width: 320, height: 760 } });
            await page.goto(server.url);
            await page.locator('#chief-of-staff-toggle').focus();
            await page.keyboard.press('Enter');
            await page.getByText('Mary', { exact: true }).first().waitFor();
            assert.equal(await page.locator('#chief-of-staff-panel').evaluate(panel => panel.scrollWidth <= panel.clientWidth), true);
            const review = page.getByRole('button', { name: 'Review team plan' });
            await review.focus();
            await page.keyboard.press('Enter');
            await page.getByRole('heading', { name: 'Needs your decision' }).waitFor();
            assert.ok(await page.locator('[role=status]').count());
        } finally { await server.close(); await browser.close(); rmSync(root, { recursive: true, force: true }); }
    });

    it('shows failed work and unavailable members without claiming success', async () => {
        const { nodes } = await workspace([{ id: 'd1', member: identity('analyst'), capability: 'bmad-analyst',
            summary: 'Research', state: 'failed', detail: 'Connection lost' }]);
        const card = nodes.find(node => node?.class === 'team-card' && flatten(node).includes('Mary'));
        const text = flatten(card).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /failed/i);
        assert.match(text, /Connection lost/);
        assert.match(text, /unavailable/i);
        assert.doesNotMatch(text, /success/i);
    });
});

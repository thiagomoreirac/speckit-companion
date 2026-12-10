import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const el = (tag, attributes = {}, ...children) => ({
    tag, ...attributes, children,
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
});
const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
    node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
const identity = (modulePath, id) => ({ provider: 'bmad', scope: 'project', modulePath, id });
const first = identity('.agents/skills/bmod-one/bmod.toml', 'analyst');
const second = identity('.agents/skills/bmod-two/bmod.toml', 'analyst');

async function roster({ team = [], agents = [], dispatches = [] } = {}) {
    const { renderTeamView } = await import('../com.github.copilot/extensions/speckit-companion/public/team-roster.js');
    const calls = [];
    const status = {};
    const initiative = { id: 'i1', revision: 'r1', owner: { name: 'Owner' }, state: 'running', team, dispatches };
    const view = renderTeamView({ el, initiative, provider: { provider: 'bmad', modules: [{ agents }] }, status,
        sameProject: () => true, refresh: async () => {}, api: async (path, body) => { calls.push({ path, body }); return { initiative }; } });
    return { view, calls, status };
}

describe('team roster', () => {
    it('shows discovered members with duplicate names and distinct installation provenance', async () => {
        const { view } = await roster({ agents: [
            { identity: first, name: 'Analyst', title: 'Research', available: true },
            { identity: second, name: 'Analyst', title: 'Strategy', available: true },
        ] });
        const text = flatten(view).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /Research/);
        assert.match(text, /Strategy/);
        assert.match(text, /bmod-one/);
        assert.match(text, /bmod-two/);
        assert.equal(flatten(view).filter(node => node?.tag === 'button' && node.children.includes('Add to team')).length, 2);
    });

    it('adds a member without allocating an assignment', async () => {
        const { view, calls } = await roster({ agents: [{ identity: first, name: 'Analyst', available: true }] });
        const button = flatten(view).find(node => node?.tag === 'button' && node.children.includes('Add to team'));
        await button.onclick();
        assert.deepEqual(calls, [{ path: '/api/initiatives/team', body: { id: 'i1', revision: 'r1', action: 'add', member: first } }]);
    });

    it('retains unavailable members and their recorded preferences', async () => {
        const { view } = await roster({ team: [{ identity: first, name: 'Former analyst', title: 'Research',
            status: 'active', preference: { value: 'Cite sources' } }] });
        const text = flatten(view).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /Former analyst/);
        assert.match(text, /unavailable/i);
        assert.match(text, /Cite sources/);
    });
});

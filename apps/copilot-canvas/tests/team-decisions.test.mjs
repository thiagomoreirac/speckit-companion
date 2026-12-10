import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const el = (tag, attributes = {}, ...children) => ({
    tag, ...attributes, children,
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
});
const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
    node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];

describe('team decisions and outputs', () => {
    it('opens the existing Decisions inbox without granting another approval', async () => {
        const { renderTeamView } = await import('../com.github.copilot/extensions/speckit-companion/public/team-decisions.js');
        let opened = 0;
        const view = renderTeamView({ el, initiative: { decisions: [
            { id: 'd1', title: 'Choose scope', status: 'answered', answer: { value: 'approve' } },
        ], artifacts: [], dispatches: [] }, openDecisions: () => { opened++; } });
        const text = flatten(view).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /answered/i);
        assert.match(text, /permissions/i);
        await flatten(view).find(node => node?.tag === 'button' && node.children.includes('Open Decisions')).onclick();
        assert.equal(opened, 1);
    });

    it('opens referenced artifact bytes with their recorded owner and freshness', async () => {
        const { renderTeamView } = await import('../com.github.copilot/extensions/speckit-companion/public/team-decisions.js');
        const calls = [];
        const view = renderTeamView({ el, root: '/project', sameProject: () => true,
            initiative: { id: 'i1', decisions: [], dispatches: [], artifacts: [
                { path: 'specs/001/spec.md', system: 'spec-kit', role: 'source', state: 'changed', inputs: [] },
                { path: 'business-plan/plan.md', system: 'business-plan', role: 'derived', state: 'current', inputs: [] },
            ] }, api: async path => {
                calls.push(path);
                return { root: '/project', artifact: { text: 'Canonical document', state: 'changed' } };
            } });
        const text = flatten(view).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /spec-kit/);
        assert.match(text, /business-plan/);
        assert.match(text, /changed/i);
        const open = flatten(view).find(node => node?.tag === 'button' && node.children.includes('Open artifact'));
        await open.onclick();
        assert.match(calls[0], /api\/initiatives\/artifact/);
        assert.ok(flatten(view).includes('Canonical document'));
    });
});

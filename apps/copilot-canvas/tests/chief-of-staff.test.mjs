import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createChiefOfStaffPage } from '../com.github.copilot/extensions/speckit-companion/public/chief-of-staff.js';

function element(tag, attributes = {}, ...children) {
    return {
        tag, ...attributes, children,
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = nodes; },
    };
}

describe('Chief of Staff discovery page', () => {
    it('renders the complete team workspace without hiding the initiative', async () => {
        const panel = element('div');
        const page = createChiefOfStaffPage({ panel, el: element, root: () => '/project', api: async path => {
            if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [], capabilities: [],
            }] };
            if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                id: 'initiative', revision: 'r1', title: 'Team outcome', goal: 'Goal', state: 'running',
                provider: 'bmad', teamWorkspace: true, dispatches: [],
            }] };
            return { root: '/project', packages: [], businessPlan: { count: 0 } };
        } });
        await page.open();
        const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
            node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
        const text = flatten(panel).filter(value => typeof value === 'string').join(' ');
        assert.match(text, /Team outcome/);
        assert.doesNotMatch(text, /view unavailable/);
        assert.match(text, /Available team members/);
        assert.match(text, /Recovery and team changes/);
        assert.match(text, /Team decisions and outputs/);
    });

    it('clears stale results and ignores a pending request when the repository changes', async () => {
        let selectedRoot = '/first';
        const pending = [];
        const panel = element('div');
        const page = createChiefOfStaffPage({
            panel, el: element, root: () => selectedRoot,
            api: path => new Promise(resolve => pending.push({ path, resolve })),
        });
        const first = page.open();
        const [, status, content] = panel.children[0].children;
        selectedRoot = '/second';
        const second = page.open();
        pending[0].resolve({ root: '/first', providers: [] });
        pending[1].resolve({ root: '/first', initiatives: [] });
        pending[2].resolve({ root: '/first', businessPlan: { count: 0 }, packages: [] });
        await first;
        assert.deepEqual(content.children, []);
        pending[3].resolve({ root: '/second', providers: [{
            status: 'not-detected', note: 'Second project', modules: [], capabilities: [], issues: [],
        }] });
        pending[4].resolve({ root: '/second', initiatives: [] });
        pending[5].resolve({ root: '/second', businessPlan: { count: 0 }, packages: [] });
        await second;
        assert.equal(status.textContent, '');
        assert.equal(content.children[1].children[2].children[0], 'Second project');
        selectedRoot = null;
        await page.open();
        assert.deepEqual(content.children, []);
        assert.match(status.textContent, /Select a repository/);
    });

    it('offers revalidation for stale completed initiatives and shows installed setup questions', async () => {
        const panel = element('div');
        const calls = [];
        const page = createChiefOfStaffPage({
            panel, el: element, root: () => '/project',
            api: async (path, body) => {
                calls.push({ path, body });
                if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                    provider: 'bmad', status: 'unverified', note: 'Not verified', issues: [], capabilities: [],
                    modules: [{ id: 'method', version: '1', scope: 'project', path: 'bmod.toml',
                        questions: [{ key: 'topology', prompt: 'Choose a topology' }] }],
                }] };
                if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                    id: 'initiative', revision: 'revision', title: 'Example', goal: 'Goal', state: 'completed',
                    provider: 'bmad', dispatches: [], completionCurrent: false,
                }] };
                if (path === '/api/orchestration/capabilities') return { root: '/project', businessPlan: { count: 0 }, packages: [] };
                return { sent: true };
            },
        });
        await page.open();
        const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
            node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
        const nodes = flatten(panel);
        assert.ok(nodes.includes('Choose a topology'));
        assert.ok(nodes.includes('Status: completed · Evidence, artifacts or decisions stale · Provider: bmad'));
        const reopen = nodes.find(node => node?.tag === 'button' && node.children.includes('Reopen for revalidation'));
        assert.ok(reopen);
        await reopen.onclick({ currentTarget: reopen });
        assert.deepEqual(calls.at(-1), { path: '/api/initiatives/action',
            body: { id: 'initiative', revision: 'revision', action: 'reopen' } });
    });

    it('counts acknowledged decisions with changed sources as needing review', async () => {
        const panel = element('div');
        const page = createChiefOfStaffPage({
            panel, el: element, root: () => '/project', openDecisions: () => {},
            api: async path => {
                if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                    provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [], capabilities: [],
                }] };
                if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                    id: 'initiative', revision: 'r1', title: 'Example', goal: 'Goal', state: 'running',
                    provider: 'bmad', dispatches: [], decisions: [
                        { status: 'acknowledged', sources: [{ state: 'changed' }] },
                        { status: 'acknowledged', sources: [{ state: 'current' }] },
                    ],
                }] };
                return { root: '/project', packages: [], businessPlan: { count: 0 } };
            },
        });
        await page.open();
        const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
            node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
        assert.ok(flatten(panel).some(node => node?.tag === 'button' && node.children.includes('Review 1 decision')));
    });

    it('shows the recorded setup preview and its stale approval without claiming execution', async () => {
        const panel = element('div');
        const page = createChiefOfStaffPage({
            panel, el: element, root: () => '/project',
            api: async path => {
                if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                    provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [], capabilities: [],
                }] };
                if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                    id: 'initiative', revision: 'r1', title: 'Example', goal: 'Goal', state: 'running', provider: 'bmad',
                    dispatches: [{ id: 'dispatch', category: 'setup', stage: 'install', capability: 'bmad',
                        state: 'queued', setupDecisionId: 'decision' }],
                    decisions: [{ id: 'decision', status: 'acknowledged', answer: { value: 'approve' },
                        sources: [{ state: 'changed' }], setup: { scope: 'project', command: 'installer',
                            affected: ['.agents/skills'], effects: 'Add files' } }],
                }] };
                return { root: '/project', packages: [], businessPlan: { count: 0 } };
            },
        });

        it('requires manual reconciliation rather than offering to retry stale setup evidence', async () => {
            const panel = element('div');
            const page = createChiefOfStaffPage({
                panel, el: element, root: () => '/project',
                api: async path => {
                    if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                        provider: 'bmad', status: 'setup-required', note: '', modules: [], issues: [], capabilities: [],
                    }] };
                    if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                        id: 'initiative', revision: 'r1', title: 'Setup', goal: 'Install BMAD', state: 'running',
                        provider: 'bmad', decisions: [], dispatches: [{
                            id: 'setup-1', category: 'setup', stage: 'install', state: 'verified', evidenceCurrent: false,
                            evidence: { path: 'install.log', command: 'installer', revision: 'old' },
                        }],
                    }] };
                    return { root: '/project', packages: [], businessPlan: { count: 0 } };
                },
            });
            await page.open();
            const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
                node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
            const nodes = flatten(panel);
            assert.ok(nodes.includes('Reconcile the actual installation before requesting a separately reviewed verification stage. This setup command will not be rerun.'));
            assert.ok(!nodes.some(node => node?.tag === 'button' && node.children.includes('Request revalidation')));
        });
        await page.open();
        const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
            node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
        const nodes = flatten(panel);
        assert.ok(nodes.includes('Setup · install: queued'));
        assert.ok(nodes.includes('Approval: Source changed or unavailable'));
        assert.ok(nodes.includes('installer'));
        assert.ok(nodes.includes('.agents/skills'));
        assert.ok(!nodes.includes('Approval: Approved and acknowledged'));
    });

    it('requires confirmation before requesting an assessment without starting installation', async () => {
        const panel = element('div');
        const calls = [];
        let selectedRoot = '/project';
        const page = createChiefOfStaffPage({
            panel, el: element, root: () => selectedRoot,
            api: async (path, body) => {
                calls.push({ path, body });
                if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                    provider: 'bmad', status: 'not-detected', note: 'Missing', modules: [], issues: [], capabilities: [],
                }] };
                if (path === '/api/initiatives') return { root: '/project', initiatives: [] };
                if (path === '/api/orchestration/capabilities') return { root: '/project', businessPlan: { count: 0 }, packages: [] };
                return { sent: true };
            },
        });
        await page.open();
        const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
            node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
        const nodes = flatten(panel);
        assert.ok(nodes.includes('Setup scope and prerequisites'));
        assert.ok(nodes.includes('Existing project and personal settings must be preserved. Optional modules, migrations and upgrades are not authorized by this assessment.'));
        const setup = nodes.filter(node => node?.tag === 'button' && node.children.includes('Request setup assessment')).at(-1);
        const label = nodes.find(node => node?.tag === 'label' && node.children.includes(' I request a setup assessment.'));
        assert.ok(setup);
        await setup.onclick();
        assert.equal(calls.filter(call => call.path === '/api/initiatives/create').length, 0);
        label.children[0].checked = true;
        selectedRoot = '/other';
        await setup.onclick();
        assert.equal(calls.filter(call => call.path === '/api/initiatives/create').length, 0);
        selectedRoot = '/project';
        await setup.onclick();
        const created = calls.find(call => call.path === '/api/initiatives/create');
        assert.equal(created.body.title, 'BMAD setup assessment');
        assert.match(created.body.goal, /request review before changing/);
        assert.equal(created.body.setupKind, 'bmad-copilot');
    });

    it('shows host plugin status and offers setup even when project skills are already present', async () => {
        const panel = element('div');
        const page = createChiefOfStaffPage({
            panel, el: element, root: () => '/project',
            api: async path => {
                if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                    provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [], capabilities: [],
                    copilot: { state: 'observed', marketplace: 'registered', plugins: [
                        { name: 'bmad-core-tools', state: 'enabled' }, { name: 'bmad-method', state: 'missing' },
                    ] },
                }] };
                if (path === '/api/initiatives') return { root: '/project', initiatives: [] };
                return { root: '/project', businessPlan: { count: 0 }, packages: [] };
            },
        });
        await page.open();
        const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
            node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
        const nodes = flatten(panel);
        assert.ok(nodes.includes('bmad-core-tools: enabled'));
        assert.ok(nodes.includes('bmad-method: missing'));
        assert.ok(nodes.some(node => node?.tag === 'button' && node.children.includes('Request setup assessment')));
    });

    it('sends only the selected, reviewed Business Plan action for the current project', async () => {
        const panel = element('div'), calls = [];
        let selectedRoot = '/project';
        const page = createChiefOfStaffPage({
            panel, el: element, root: () => selectedRoot,
            api: async (path, body) => {
                calls.push({ path, body });
                if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                    provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [], capabilities: [],
                }] };
                if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                    id: 'initiative', revision: 'r1', title: 'Example', goal: 'Goal', state: 'running',
                    owner: { name: 'Owner' }, provider: 'bmad', dispatches: [],
                }] };
                if (path === '/api/orchestration/capabilities') return { root: '/project', packages: [], businessPlan: {
                    count: 2, targets: [{ path: 'a.json', revision: 'a' }, { path: 'b.json', revision: 'b' }],
                    commands: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
                } };
                return { sent: true };
            },
        });
        await page.open();
        const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
            node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
        const nodes = flatten(panel);
        const request = nodes.find(node => node?.tag === 'button' && node.children.includes('Request Business Plan action'));
        const confirmation = nodes.find(node => node?.tag === 'label' && node.children.includes(' I reviewed this action and graph.')).children[0];
        const graph = nodes.find(node => node?.tag === 'label' && node.children.includes('Graph')).children[1];
        const action = nodes.find(node => node?.tag === 'label' && node.children.includes('Action')).children[1];
        graph.value = 'b.json'; action.value = 'two';
        await request.onclick();
        assert.equal(calls.filter(call => call.path === '/api/initiatives/action').length, 0);
        confirmation.checked = true;
        selectedRoot = '/other';
        await request.onclick();
        assert.equal(calls.filter(call => call.path === '/api/initiatives/action').length, 0);
        selectedRoot = '/project';
        await request.onclick();
        assert.deepEqual(calls.at(-1), { path: '/api/initiatives/action', body: {
            id: 'initiative', revision: 'r1', action: 'business-plan', commandId: 'two',
            graphPath: 'b.json', graphRevision: 'b', confirmed: true,
        } });
    });

    it('requires review and pins the chosen provider capability before requesting it', async () => {
        const panel = element('div'), calls = [];
        const page = createChiefOfStaffPage({
            panel, el: element, root: () => '/project',
            api: async (path, body) => {
                calls.push({ path, body });
                if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                    provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [],
                    capabilities: [{ id: 'bmad-a', name: 'A', path: '.agents/skills/bmad-a/SKILL.md',
                        scope: 'project', revision: 'hash', modules: [] }],
                }] };
                if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                    id: 'initiative', revision: 'r1', title: 'Example', goal: 'Goal', state: 'running',
                    owner: { name: 'Owner' }, provider: 'bmad', dispatches: [],
                }] };
                if (path === '/api/orchestration/capabilities') return { root: '/project', packages: [], businessPlan: { count: 0 } };
                return { sent: true };
            },
        });
        await page.open();
        const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
            node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
        const nodes = flatten(panel);
        const button = nodes.find(node => node?.tag === 'button' && node.children.includes('Request provider capability'));
        const confirmation = nodes.find(node => node?.tag === 'label' && node.children.includes(' I reviewed this capability and scope.')).children[0];
        nodes.find(node => node?.tag === 'label' && node.children.includes('Installed capability')).children[1].value = '0';
        await button.onclick();
        assert.equal(calls.filter(call => call.path === '/api/initiatives/action').length, 0);
        confirmation.checked = true;
        await button.onclick();
        assert.deepEqual(calls.at(-1), { path: '/api/initiatives/action', body: {
            id: 'initiative', revision: 'r1', action: 'provider-capability', capabilityId: 'bmad-a',
            scope: 'project', path: '.agents/skills/bmad-a/SKILL.md', capabilityRevision: 'hash', confirmed: true,
        } });
    });

    it('requires review of a specific Spec Kit action before routing it', async () => {
        const panel = element('div'), calls = [];
        let selectedRoot = '/project';
        const page = createChiefOfStaffPage({
            panel, el: element, root: () => selectedRoot,
            api: async (path, body) => {
                calls.push({ path, body });
                if (path === '/api/orchestration/providers') return { root: '/project', providers: [{
                    provider: 'bmad', status: 'unverified', note: '', modules: [], issues: [], capabilities: [],
                }] };
                if (path === '/api/initiatives') return { root: '/project', initiatives: [{
                    id: 'initiative', revision: 'r1', title: 'Example', goal: 'Goal', state: 'running',
                    owner: { name: 'Owner' }, provider: 'bmad', dispatches: [],
                }] };
                if (path === '/api/orchestration/capabilities') return { root: '/project', packages: [], businessPlan: { count: 0 },
                    specKit: { specs: [{ id: 'specs/001-x', title: 'X', path: 'specs/001-x/spec.md', revision: 'hash', commands: ['plan', 'tasks'] }], issues: [] } };
                return { sent: true };
            },
        });
        await page.open();
        const flatten = node => Array.isArray(node) ? node.flatMap(flatten) :
            node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : [node];
        const nodes = flatten(panel);
        const button = nodes.find(node => node?.tag === 'button' && node.children.includes('Request Spec Kit action'));
        const confirmation = nodes.find(node => node?.tag === 'label' && node.children.includes(' I reviewed this specification and action.')).children[0];
        nodes.find(node => node?.tag === 'label' && node.children.includes('Specification and action')).children[1].value = '1';
        await button.onclick();
        assert.equal(calls.filter(call => call.path === '/api/initiatives/action').length, 0);
        confirmation.checked = true;
        selectedRoot = '/other';
        await button.onclick();
        assert.equal(calls.filter(call => call.path === '/api/initiatives/action').length, 0);
        selectedRoot = '/project';
        await button.onclick();
        assert.deepEqual(calls.at(-1), { path: '/api/initiatives/action', body: {
            id: 'initiative', revision: 'r1', action: 'spec-kit', specId: 'specs/001-x',
            specPath: 'specs/001-x/spec.md', specRevision: 'hash', commandId: 'tasks', confirmed: true,
        } });
    });
});

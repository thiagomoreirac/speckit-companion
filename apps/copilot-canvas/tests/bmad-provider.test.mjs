import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { discoverBmad } from '../com.github.copilot/extensions/speckit-companion/bmad-provider.mjs';
import { copilotExecutable, inspectCopilotBmad, inspectCopilotBmadSync } from '../com.github.copilot/extensions/speckit-companion/bmad-copilot.mjs';
import { orchestrationProviders } from '../com.github.copilot/extensions/speckit-companion/orchestration.mjs';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'bmad-discovery-'));
    const write = (path, value) => {
        const file = join(root, path);
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, value);
    };
    return { root, write, close: () => rmSync(root, { recursive: true, force: true }) };
}

describe('BMAD provider discovery', () => {
    it('inspects marketplace and plugin state without conflating it with project setup', async () => {
        const find = () => 'copilot';
        const run = (marketplaces, plugins) => async (file, args, options) => {
            assert.equal(file, 'copilot');
            assert.equal(options.cwd, '.');
            assert.equal(options.timeout, 10000);
            assert.equal(options.shell, undefined);
            assert.equal(args.at(-1), '--json');
            return { stdout: JSON.stringify(args.includes('marketplace') ? marketplaces : plugins) };
        };
        const market = [{ name: 'bmad', source: 'GitHub: bmad-code-org/bmad-plugins' }];
        const plugins = [{ name: 'bmad-core-tools', marketplace: 'bmad', enabled: true },
            { name: 'bmad-method', marketplace: 'bmad', enabled: false }];
        const partial = await inspectCopilotBmad('.', run(market, plugins), find);
        assert.deepEqual(partial.plugins, [
            { name: 'bmad-core-tools', state: 'enabled' }, { name: 'bmad-method', state: 'disabled' },
        ]);
        assert.equal(partial.plan.command, 'copilot plugin enable bmad-method@bmad');
        const missing = await inspectCopilotBmad('.', run([], []), find);
        assert.equal(missing.marketplace, 'missing');
        assert.ok(missing.plugins.every(plugin => plugin.state === 'missing'));
        assert.equal(missing.plan.command, 'copilot plugin marketplace add bmad-code-org/bmad-plugins');
        const noPlugins = await inspectCopilotBmad('.', run(market, []), find);
        assert.equal(noPlugins.plan.command, 'copilot plugin install bmad-core-tools@bmad');
        const noMethod = await inspectCopilotBmad('.', run(market, [plugins[0]]), find);
        assert.equal(noMethod.plan.command, 'copilot plugin install bmad-method@bmad');
        const collision = await inspectCopilotBmad('.', run([{ name: 'bmad', source: 'GitHub: other/repo' }], plugins), find);
        assert.equal(collision.marketplace, 'conflict');
        assert.equal(collision.plan.state, 'blocked');
        const other = await inspectCopilotBmad('.', run(market, [{ name: 'bmad-method', enabled: true, source: 'installed' }]), find);
        assert.equal(other.plugins[1].state, 'other-source');
        assert.equal(other.plan.state, 'blocked');
        const installed = await inspectCopilotBmad('.', run(market, plugins.map(plugin => ({ ...plugin, enabled: true }))), find);
        assert.ok(installed.plugins.every(plugin => plugin.state === 'enabled'));
        assert.equal(installed.plan.state, 'project-setup');
    });

    it('reports failed or unsupported inventory without treating it as missing', async () => {
        const unavailable = await inspectCopilotBmad('.', async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }, () => 'copilot');
        assert.equal(unavailable.state, 'unavailable');
        const invalid = await inspectCopilotBmad('.', async () => ({ stdout: '[{}]' }), () => 'copilot');
        assert.equal(invalid.state, 'unavailable');
        const missing = await inspectCopilotBmad('.', () => assert.fail('must not launch'), () => {
            throw Object.assign(new Error('not found'), { code: 'ENOENT' });
        });
        assert.equal(missing.state, 'unavailable');
        const sync = inspectCopilotBmadSync('.', (file, args, options) => {
            assert.equal(file, 'trusted-copilot');
            assert.equal(options.shell, undefined);
            assert.equal(args.at(-1), '--json');
            return '[]';
        }, () => 'trusted-copilot');
        assert.equal(sync.plan.stage, 'register-marketplace');
    });
    it('never resolves a Copilot executable from the selected project or a relative PATH entry', () => {
        const project = fixture(), user = fixture();
        try {
            const name = process.platform === 'win32' ? 'copilot.exe' : 'copilot';
            project.write(name, 'untrusted');
            user.write(name, 'host');
            assert.equal(copilotExecutable(project.root, [project.root, '.', user.root].join(delimiter)),
                realpathSync(join(user.root, name)));
            assert.throws(() => copilotExecutable(project.root, [project.root, '.'].join(delimiter)), /not found/);
        } finally { project.close(); user.close(); }
    });
    it('discovers only enabled, verified Copilot plugin skills without making disabled plugins available', () => {
        const project = fixture(), user = fixture();
        try {
            const base = '.copilot/installed-plugins/bmad/bmad-method/skills';
            user.write(`${base}/bmod-method/bmod.toml`, '[bmod]\ncode = "method"\nversion = "1"\nskills = ["bmad-agent-pm"]\n');
            user.write(`${base}/bmod-method/roster.toml`, '[[members]]\ncode = "pm"\nname = "PM"\nskill = "bmad-agent-pm"\n');
            user.write(`${base}/bmad-agent-pm/SKILL.md`, '---\nname: bmad-agent-pm\n---\n');
            const copilot = { state: 'observed', marketplace: 'registered', plugins: [{ name: 'bmad-method', state: 'enabled' }] };
            const provider = orchestrationProviders(project.root, { userHome: user.root, copilot })[0];
            assert.equal(provider.modules[0].scope, 'user');
            assert.equal(provider.modules[0].agents[0].available, true);
            assert.equal(provider.capabilities[0].path, `${base}/bmad-agent-pm/SKILL.md`);
            copilot.plugins[0].state = 'disabled';
            assert.equal(orchestrationProviders(project.root, { userHome: user.root, copilot })[0].modules.length, 0);
            copilot.plugins[0].state = 'enabled';
            copilot.marketplace = 'conflict';
            assert.equal(orchestrationProviders(project.root, { userHome: user.root, copilot })[0].capabilities.length, 0);
        } finally { project.close(); user.close(); }
    });
    it('exposes BMAD through the provider-neutral discovery snapshot contract', () => {
        const root = mkdtempSync(join(tmpdir(), 'bmad-provider-contract-'));
        try {
            const [provider] = orchestrationProviders(root, { userHome: '' });
            assert.equal(provider.provider, 'bmad');
            assert.ok(['not-detected', 'unhealthy'].includes(provider.status));
            assert.ok(Array.isArray(provider.modules));
            assert.ok(Array.isArray(provider.capabilities));
            assert.ok(Array.isArray(provider.issues));
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
    it('does not report missing installations as healthy', () => {
        const f = fixture();
        try {
            const result = discoverBmad(f.root, { userHome: null });
            assert.equal(result.status, 'not-detected');
            assert.deepEqual(result.modules, []);
        } finally { f.close(); }
    });

    it('does not hide an existing runtime when skill metadata is absent', () => {
        const f = fixture();
        try {
            mkdirSync(join(f.root, '_bmad'));
            const result = discoverBmad(f.root, { userHome: null });
            assert.equal(result.status, 'partial');
            assert.equal(result.runtime, true);
            assert.match(result.issues[0].message, /no BMAD skills or module records/);
        } finally { f.close(); }
    });

    it('reports a classic installation trace without modifying it', () => {
        const f = fixture();
        try {
            f.write('_bmad/_config/manifest.yaml', 'version: 6\n');
            const result = discoverBmad(f.root, { userHome: null });
            assert.equal(result.status, 'partial');
            assert.ok(result.issues.some(issue => issue.path === '_bmad/_config/manifest.yaml' && /migration assessment/.test(issue.message)));
        } finally { f.close(); }
    });

    it('discovers declared and unknown skills without assuming health', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "7.2.1"\nskills = ["bmad-specialist"]\n');
            f.write('.agents/skills/bmad-specialist/SKILL.md', '---\nname: bmad-specialist\ndescription: "A specialist"\n---\n# Skill\n');
            f.write('.agents/skills/bmad-new/SKILL.md', '---\nname: bmad-new\ndescription: "A new skill"\n---\n');
            const result = discoverBmad(f.root, { userHome: null });
            assert.equal(result.status, 'setup-required');
            assert.equal(result.modules[0].version, '7.2.1');
            assert.deepEqual(result.capabilities.find(item => item.id === 'bmad-specialist').modules, ['example']);
            assert.deepEqual(result.capabilities.find(item => item.id === 'bmad-new').modules, []);
            mkdirSync(join(f.root, '_bmad'));
            const runtime = discoverBmad(f.root, { userHome: null });
            assert.equal(runtime.status, 'unverified');
            assert.match(runtime.note, /Plugin and linked-workspace installations may not be visible/);
        } finally { f.close(); }
    });

    it('reports malformed records and missing declared skills', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmod-broken/bmod.toml', '[bmod\n');
            f.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "1"\nskills = ["bmad-missing"]\n');
            const result = discoverBmad(f.root, { userHome: null });
            assert.equal(result.status, 'partial');
            assert.equal(result.issues.length, 2);
            assert.match(result.issues.map(issue => issue.message).join('\n'), /not installed/);
        } finally { f.close(); }
    });

    it('shows installed configuration questions without applying their defaults', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "1"\nskills = []\n[[bmod.config_questions]]\nkey = "repository.topology"\nprompt = "Which topology?"\ndefault = "monorepo"\nscope = "team"\n');
            const result = discoverBmad(f.root, { userHome: null });
            assert.deepEqual(result.modules[0].questions, [{ key: 'repository.topology', prompt: 'Which topology?',
                proposedDefault: 'monorepo', answerScope: 'team' }]);
            assert.equal(result.status, 'setup-required');
        } finally { f.close(); }
    });

    it('projects installed roster and routing guidance without treating it as executable work', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "1"\nskills = ["bmad-specialist"]\n');
            f.write('.agents/skills/bmad-specialist/SKILL.md', '---\nname: bmad-specialist\n---\n');
            f.write('.agents/skills/bmod-example/roster.toml', '[[members]]\ncode = "analyst"\nname = "Analyst"\ntitle = "Research"\nskill = "bmad-specialist"\n[[members]]\ncode = "guest"\n');
            f.write('.agents/skills/bmod-example/help/routing.toml', '[[routes]]\nkind = "intent"\nwhen = "Research"\nrecommend = "bmad-specialist"\nwhy = "Gather evidence"\n');
            const result = discoverBmad(f.root, { userHome: null });
            const [analyst, guest] = result.modules[0].agents;
            assert.deepEqual(analyst.identity, { provider: 'bmad', scope: 'project',
                modulePath: '.agents/skills/bmod-example/bmod.toml', id: 'analyst' });
            assert.equal(analyst.name, 'Analyst');
            assert.equal(analyst.title, 'Research');
            assert.equal(analyst.skill, 'bmad-specialist');
            assert.equal(analyst.skillDetected, true);
            assert.equal(analyst.skillRevision, result.capabilities.find(item => item.id === 'bmad-specialist').revision);
            assert.equal(guest.skillDetected, null);
            assert.equal(guest.skillRevision, null);
            assert.notDeepEqual(analyst.identity, guest.identity);
            assert.deepEqual(result.modules[0].routes, [{ kind: 'intent', when: 'Research',
                recommendation: 'bmad-specialist', rationale: 'Gather evidence' }]);
        } finally { f.close(); }
    });

    it('does not make a roster skill available unless its module declares it', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmod-owner/bmod.toml', '[bmod]\ncode = "owner"\nversion = "1"\nskills = ["bmad-specialist"]\n');
            f.write('.agents/skills/bmod-owner/roster.toml', '[[members]]\ncode = "specialist"\nskill = "bmad-specialist"\n');
            f.write('.agents/skills/bmod-other/bmod.toml', '[bmod]\ncode = "other"\nversion = "1"\nskills = []\n');
            f.write('.agents/skills/bmod-other/roster.toml', '[[members]]\ncode = "borrowed"\nskill = "bmad-specialist"\n');
            f.write('.agents/skills/bmad-specialist/SKILL.md', '---\nname: bmad-specialist\n---\n');
            const result = orchestrationProviders(f.root, { userHome: null })[0];
            const member = result.modules.find(module => module.id === 'other').agents[0];
            assert.equal(member.skillDetected, false);
            assert.equal(member.available, false);
            assert.equal(member.moduleRevision, result.modules.find(module => module.id === 'other').moduleRevision);
            assert.ok(result.issues.some(issue => /skill not declared by its module/.test(issue.message)));
        } finally { f.close(); }
    });

    it('marks duplicate member identities unavailable without hiding the module', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "1"\nskills = ["bmad-specialist"]\n');
            f.write('.agents/skills/bmad-specialist/SKILL.md', '---\nname: bmad-specialist\n---\n');
            f.write('.agents/skills/bmod-example/roster.toml', '[[members]]\ncode = "analyst"\nskill = "bmad-specialist"\n[[members]]\ncode = "analyst"\nskill = "bmad-specialist"\n');
            const result = orchestrationProviders(f.root, { userHome: null })[0];
            assert.equal(result.status, 'partial');
            assert.equal(result.modules[0].agents.length, 2);
            assert.ok(result.modules[0].agents.every(agent => !agent.available));
            assert.ok(result.issues.some(issue => /ambiguous identity/.test(issue.message)));
        } finally { f.close(); }
    });

    it('retains the module and reports invalid optional guidance', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "1"\nskills = []\n');
            f.write('.agents/skills/bmod-example/help/routing.toml', '[[routes]]\nkind = "intent"\nrecommend = "x"\n');
            const result = discoverBmad(f.root, { userHome: null });
            assert.equal(result.modules[0].id, 'example');
            assert.match(result.issues[0].message, /unsupported route metadata/);
        } finally { f.close(); }
    });

    it('reports unsupported question metadata without hiding its module', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "1"\nskills = []\nconfig_questions = ["unsupported"]\n');
            const result = discoverBmad(f.root, { userHome: null });
            assert.equal(result.modules[0].id, 'example');
            assert.deepEqual(result.modules[0].questions, []);
            assert.match(result.issues[0].message, /unsupported metadata/);
        } finally { f.close(); }
    });

    it('reports mixed project and user installations without merging their provenance', () => {
        const project = fixture(), user = fixture();
        try {
            for (const [f, code] of [[project, 'project-module'], [user, 'user-module']]) {
                f.write(`.agents/skills/bmod-${code}/bmod.toml`, `[bmod]\ncode = "${code}"\nversion = "1"\nskills = []\n`);
            }
            const result = discoverBmad(project.root, { userHome: user.root });
            assert.equal(result.scopeWarning, true);
            assert.deepEqual(result.modules.map(({ id, scope }) => [id, scope]), [
                ['project-module', 'project'], ['user-module', 'user'],
            ]);
        } finally { project.close(); user.close(); }
    });

    it('does not attribute a user skill to a missing project roster member', () => {
        const project = fixture(), user = fixture();
        try {
            project.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "1"\nskills = []\n');
            project.write('.agents/skills/bmod-example/roster.toml', '[[members]]\ncode = "analyst"\nskill = "bmad-specialist"\n');
            user.write('.agents/skills/bmad-specialist/SKILL.md', '---\nname: bmad-specialist\n---\n');
            const result = discoverBmad(project.root, { userHome: user.root });
            assert.equal(result.modules[0].agents[0].skillDetected, false);
            assert.equal(result.capabilities[0].scope, 'user');
            assert.equal(result.scopeWarning, true);
        } finally { project.close(); user.close(); }
    });

    it('retains project discovery when the user installation scope is unavailable', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "1"\nskills = []\n');
            const result = discoverBmad(f.root, { userHome: join(f.root, 'missing-home') });
            assert.equal(result.modules[0].id, 'example');
            assert.equal(result.status, 'partial');
            assert.match(result.issues[0].message, /User installation scope could not be inspected/);
        } finally { f.close(); }
    });

    it('reports an unreadable skills directory without hiding other project locations', t => {
        if (typeof process.getuid !== 'function' || process.getuid() === 0) return t.skip('Requires an unprivileged POSIX process.');
        const f = fixture();
        const inaccessible = join(f.root, '.agents', 'skills');
        try {
            mkdirSync(inaccessible, { recursive: true });
            f.write('.github/skills/bmad-visible/SKILL.md', '---\nname: bmad-visible\n---\n');
            chmodSync(inaccessible, 0);
            const result = discoverBmad(f.root, { userHome: null });
            assert.deepEqual(result.capabilities.map(item => item.id), ['bmad-visible']);
            assert.equal(result.status, 'partial');
            assert.ok(result.issues.some(item => item.path === '.agents/skills' && /EACCES/.test(item.message)));
        } finally {
            chmodSync(inaccessible, 0o700);
            f.close();
        }
    });

    it('reports oversized metadata instead of returning an unbounded inventory', () => {
        const f = fixture();
        try {
            f.write('.agents/skills/bmad-large/SKILL.md', `---\nname: large\ndescription: "${'x'.repeat(4001)}"\n---\n`);
            const result = discoverBmad(f.root, { userHome: null });
            assert.equal(result.status, 'unhealthy');
            assert.equal(result.capabilities.length, 0);
            assert.match(result.issues[0].message, /invalid skill metadata/);
        } finally { f.close(); }
    });

    it('rejects skills that resolve outside the selected project', () => {
        const f = fixture(), external = fixture();
        try {
            external.write('SKILL.md', '---\nname: external\n---\n');
            mkdirSync(join(f.root, '.agents', 'skills'), { recursive: true });
            symlinkSync(external.root, join(f.root, '.agents', 'skills', 'bmad-external'), 'dir');
            const result = discoverBmad(f.root, { userHome: null });
            assert.equal(result.status, 'unhealthy');
            assert.match(result.issues[0].message, /outside its installation scope/);
        } finally { f.close(); external.close(); }
    });

    it('serves discovery only through the authenticated selected-project API', async () => {
        const f = fixture();
        f.write('.agents/skills/bmod-example/bmod.toml', '[bmod]\ncode = "example"\nversion = "1"\nskills = []\n');
        const board = await createSpecServer({ root: f.root, inspectCopilot: async () => ({ state: 'unavailable', reason: 'test' }) });
        try {
            const url = `http://127.0.0.1:${board.port}/api/orchestration/providers`;
            const denied = await fetch(url);
            assert.notEqual(denied.status, 200);
            const response = await fetch(url, { headers: { 'x-speckit-token': board.token } });
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.root, f.root);
            assert.equal(result.providers[0].modules[0].id, 'example');
        } finally { await board.close(); f.close(); }
    });

    it('sends only a confirmed, unchanged installed capability for coordinator review', async () => {
        const f = fixture();
        const path = '.agents/skills/bmad-specialist/SKILL.md';
        f.write(path, '---\nname: Specialist\ndescription: Help\n---\n');
        const sent = [];
        let block = false, release, entered;
        const ready = new Promise(resolve => { entered = resolve; });
        const board = await createSpecServer({ root: f.root, inspectCopilot: async () => ({ state: 'unavailable', reason: 'test' }), send: async prompt => { sent.push(prompt); return true; },
            discoverChildren: async () => {
                if (!block) return { children: [], note: null };
                entered();
                return new Promise(resolve => { release = resolve; });
            },
        });
        const base = `http://127.0.0.1:${board.port}`;
        const headers = { 'content-type': 'application/json', 'x-speckit-token': board.token };
        const post = (endpoint, body) => fetch(`${base}${endpoint}`, {
            method: 'POST', headers, body: JSON.stringify({ expectedRoot: f.root, ...body }),
        });
        try {
            const providers = await (await fetch(`${base}/api/orchestration/providers`, { headers })).json();
            const capability = providers.providers[0].capabilities.find(item => item.path === path && item.scope === 'project');
            assert.match(capability.revision, /^[a-f0-9]{64}$/);
            const created = await (await post('/api/initiatives/create', { provider: 'bmad', title: 'X', goal: 'Y', confirmed: true })).json();
            const row = board.claimInitiative({ id: created.initiative.id, revision: created.initiative.revision,
                owner: { sessionId: '01234567-89ab-cdef-0123-456789abcdef', name: 'Owner', url: 'ghapp://sessions/01234567-89ab-cdef-0123-456789abcdef' } }, 'runtime');
            const action = { id: row.id, revision: row.revision, action: 'provider-capability', capabilityId: capability.id,
                scope: capability.scope, path, capabilityRevision: capability.revision, confirmed: true };
            const before = sent.length;
            assert.notEqual((await post('/api/initiatives/action', { ...action, confirmed: false })).status, 200);
            assert.equal((await post('/api/initiatives/action', { ...action, scope: 'user' })).status, 409);
            assert.equal(sent.length, before);
            assert.equal((await post('/api/initiatives/action', action)).status, 200);
            assert.match(sent.at(-1), /Verify the exact skill/);
            assert.match(sent.at(-1), /Never copy or edit/);
            block = true;
            const pending = post('/api/initiatives/action', action);
            await ready;
            f.write(path, '---\nname: Changed\n---\n');
            release({ children: [], note: null });
            assert.equal((await pending).status, 409);
            assert.equal(sent.length, before + 1);
        } finally { await board.close(); f.close(); }
    });
});

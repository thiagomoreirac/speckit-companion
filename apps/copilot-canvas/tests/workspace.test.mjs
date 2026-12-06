import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { rootSelection, validateRepositoryRoot, validateRoot } from '../com.github.copilot/extensions/speckit-companion/workspace.mjs';
import { buildSnapshot } from '../com.github.copilot/extensions/speckit-companion/specs-core.mjs';
import { createSpecServer } from '../com.github.copilot/extensions/speckit-companion/server.mjs';
import { listWorktrees, pickerStartDirectory, pickFolder } from '../com.github.copilot/extensions/speckit-companion/folder-picker.mjs';

const temp = prefix => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
function repo(path) {
    mkdirSync(join(path, '.git'), { recursive: true });
}

function spec(root, id, title) {
    repo(root);
    mkdirSync(join(root, 'specs', id), { recursive: true });
    writeFileSync(join(root, 'specs', id, 'spec.md'), `# ${title}\n`);
}

describe('repository root selection', () => {
    it('matches Windows extended-length session paths to their Git worktree paths', { skip: process.platform !== 'win32' }, async () => {
        const base = temp('canvas-worktree-path-');
        repo(base);
        const extended = `\\\\?\\${base}`;
        assert.equal(validateRoot(extended), base);
        const board = await createSpecServer({
            root: base, workingDirectory: extended,
            discoverWorktrees: async () => [{ root: base, name: 'Current', branch: 'main', main: true }],
        });
        try {
            assert.equal(board.snapshot.root, board.snapshot.sessionDirectory);
            assert.equal(board.snapshot.worktrees[0].root, board.snapshot.sessionDirectory);
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('lists main, branch and detached worktrees without including missing, prunable or bare entries', async () => {
        const base = temp('canvas-worktrees-');
        const branch = join(base, 'feature tree');
        const detached = join(base, 'detached');
        mkdirSync(branch);
        mkdirSync(detached);
        const records = [
            `worktree ${base}\0HEAD abc\0branch refs/heads/main`,
            `worktree ${branch}\0HEAD def\0branch refs/heads/feature`,
            `worktree ${detached}\0HEAD def\0detached`,
            `worktree ${join(base, 'gone')}\0HEAD def`,
            `worktree ${branch}\0HEAD def\0prunable stale`,
            `worktree ${base}\0bare`,
        ].join('\0\0') + '\0\0';
        try {
            assert.deepEqual(await listWorktrees(branch, async (command, args) => {
                assert.equal(command, 'git');
                assert.deepEqual(args, ['-C', branch, 'worktree', 'list', '--porcelain', '-z']);
                return { stdout: records };
            }), [
                { root: base, name: base.split(/[/\\]/).at(-1), branch: 'main', main: true },
                { root: branch, name: 'feature tree', branch: 'feature', main: false },
                { root: detached, name: 'detached', branch: null, main: false },
            ]);
            await assert.rejects(listWorktrees(branch, async () => { throw new Error('Git unavailable'); }), /Git unavailable/);
        } finally {
            rmSync(base, { recursive: true });
        }
    });

    it('discovers worktrees without session management, selects a listed checkout and returns to the current session', async () => {
        const base = temp('canvas-worktree-select-');
        const [main, current, child] = ['main', 'current', 'child'].map(name => join(base, name));
        [main, current, child].forEach(repo);
        const selection = rootSelection(base);
        let trees = [main, current, child].map((root, index) => ({ root, name: root, main: index === 0, branch: `branch-${index}` }));
        const board = await createSpecServer({
            root: current, saveRoot: selection.write, clearRoot: selection.clear,
            discoverWorktrees: async root => { assert.equal(root, current); return trees; },
            discoverChildren: async () => ({ children: [{ sessionId: 'child', name: 'Child', cwd: child }], note: null }),
        });
        const post = (path, body) => fetch(new URL(path, board.url), {
            method: 'POST', headers: { 'x-speckit-token': board.token, 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        try {
            await board.refreshChildren();
            assert.equal(board.snapshot.root, current, 'an empty current checkout does not follow a child');
            assert.equal(board.snapshot.worktrees.length, 3);
            assert.equal(board.snapshot.sessionDirectory, current);
            assert.equal((await post('/api/root/worktree', { root: main })).status, 200);
            assert.equal(board.snapshot.root, main);
            assert.equal(selection.read(), main);
            assert.equal((await post('/api/root/follow', {})).status, 200);
            assert.equal(board.snapshot.root, current);
            assert.equal(selection.read(), null);
            assert.equal((await post('/api/root/worktree', { root: base })).status, 400);
            trees = trees.filter(tree => tree.root !== main);
            assert.equal((await post('/api/root/worktree', { root: main })).status, 400, 'removed worktrees cannot be selected from a stale list');
            assert.equal(board.snapshot.root, current);
            assert.equal(board.snapshot.worktrees.length, 2);
            assert.equal((await post('/api/root/worktree', { root: child })).status, 200);
            assert.equal(board.snapshot.boundSession.sessionId, 'child', 'known session ownership is preserved');
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('reports failed worktree discovery while retaining the current checkout', async () => {
        const base = temp('canvas-worktree-error-');
        repo(base);
        const messages = [];
        const board = await createSpecServer({
            root: base, log: message => messages.push(message),
            discoverWorktrees: async () => { throw new Error('Git unavailable'); },
        });
        try {
            assert.equal(board.snapshot.root, base);
            assert.deepEqual(board.snapshot.worktrees, []);
            assert.match(board.snapshot.worktreeNote, /Could not list Git worktrees.*Git unavailable/);
            assert.equal(messages.length, 1);
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('saves the shared sort mode separately for each repository', async () => {
        const base = temp('canvas-sort-');
        const first = join(base, 'first');
        const second = join(base, 'second');
        spec(first, '001-one', 'One');
        spec(first, '002-two', 'Two');
        spec(second, '003-three', 'Three');
        writeFileSync(join(first, 'specs', '001-one', '.spec-context.json'), JSON.stringify({ specName: 'Zebra', currentStep: 'specify', status: 'specified', history: [] }));
        writeFileSync(join(first, 'specs', '002-two', '.spec-context.json'), JSON.stringify({ specName: 'Apple', currentStep: 'plan', status: 'planned', history: [] }));
        const selection = rootSelection(base);
        const options = { root: first, saveRoot: selection.write, clearRoot: selection.clear, readSortMode: selection.sortMode, saveSortMode: selection.writeSortMode };
        let board = await createSpecServer(options);
        const post = (path, body) => fetch(new URL(path, board.url), {
            method: 'POST', headers: { 'x-speckit-token': board.token, 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        const snapshot = () => fetch(new URL('/api/snapshot', board.url), { headers: { 'x-speckit-token': board.token } }).then(r => r.json());
        try {
            assert.equal((await snapshot()).sortMode, 'recent');
            let response = await post('/api/sort', { mode: 'name' });
            assert.deepEqual((await response.json()).specs.map(s => s.name), ['002-two', '001-one']);
            response = await post('/api/sort', { mode: 'status' });
            assert.deepEqual((await response.json()).specs.map(s => s.name), ['001-one', '002-two']);
            assert.equal((await post('/api/sort', { mode: 'bad' })).status, 400);
            await post('/api/root', { root: second });
            assert.equal((await snapshot()).sortMode, 'recent');
            await post('/api/sort', { mode: 'number' });
            await post('/api/root', { root: first });
            assert.equal((await snapshot()).sortMode, 'status');
            selection.clear();
            await board.close();
            board = await createSpecServer(options);
            assert.equal((await snapshot()).sortMode, 'status');
            assert.equal(selection.sortMode(second), 'number');
        } finally {
            await board.close();
            rmSync(base, { recursive: true, force: true });
        }
    });

    it('starts the native picker at the main worktree, falling back to the current directory', async () => {
        const base = temp('canvas-picker-start-');
        const tree = join(base, 'tree');
        repo(tree);
        try {
            const git = async () => ({ stdout: `worktree ${base}\0HEAD abc\0\0worktree ${tree}\0HEAD def\0\0` });
            assert.equal(await pickerStartDirectory(tree, git), base);
            assert.equal(await pickerStartDirectory(tree, async () => { throw new Error('not a repository'); }), tree);
            const calls = [];
            const run = async (command, args, options) => {
                calls.push({ command, args, options });
                return command === 'git' ? git() : { stdout: tree };
            };
            assert.equal(await pickFolder(tree, { platform: 'win32', run }), tree);
            assert.equal(calls[1].command, 'powershell.exe');
            assert.equal(calls[1].options.env.SPECKIT_PICKER_START, base);
            assert.equal(await pickFolder(tree, { platform: 'darwin', run: async command => command === 'git' ? git() : { stdout: `${tree}\n` } }), tree);
            assert.equal(await pickFolder(tree, { platform: 'linux', run: async command => {
                if (command === 'git') return git();
                throw Object.assign(new Error('cancelled'), { code: 1, stderr: '' });
            } }), null);
            await assert.rejects(pickFolder(tree, { platform: 'linux', run: async command => {
                if (command === 'git') return git();
                throw Object.assign(new Error('display unavailable'), { code: 1, stderr: 'Cannot open display' });
            } }), /display unavailable/);
        } finally {
            rmSync(base, { recursive: true });
        }
    });

    it('browses through the protected root handler, preserving state on cancel, error and races', async () => {
        const base = temp('canvas-picker-server-');
        const first = join(base, 'first');
        const second = join(base, 'second');
        spec(first, '001-one', 'First');
        spec(second, '002-two', 'Second');
        const selection = rootSelection(base);
        let picker = async () => null;
        const board = await createSpecServer({ root: first, saveRoot: selection.write, browseFolder: root => picker(root), send: async () => true });
        const browse = (headers = {}) => fetch(new URL('/api/root/browse', board.url), {
            method: 'POST', headers: { 'x-speckit-token': board.token, 'Content-Type': 'application/json', ...headers }, body: '{}',
        });
        try {
            let called = false;
            picker = async root => { called = true; assert.equal(root, first); return null; };
            assert.equal((await browse({ origin: 'http://evil.test' })).status, 403);
            assert.equal(called, false);
            assert.deepEqual(await (await browse()).json(), { cancelled: true });
            assert.equal(selection.read(), null);
            picker = async () => { throw new Error('display unavailable'); };
            const failure = await browse();
            assert.equal(failure.status, 400);
            assert.match((await failure.json()).error, /display unavailable/);
            assert.equal(board.snapshot.root, first);
            picker = async () => second;
            assert.deepEqual(await (await browse()).json(), { root: second, count: 1 });
            assert.equal(selection.read(), second);
            let finish;
            picker = () => new Promise(resolve => { finish = resolve; });
            const pending = browse();
            while (!finish) await delay(5);
            board.selectRoot(first);
            finish(second);
            const stale = await pending;
            assert.equal(stale.status, 400);
            assert.match((await stale.json()).error, /changed while/);
            assert.equal(selection.read(), first);
            finish = null;
            const duringRun = browse();
            while (!finish) await delay(5);
            await board.run('001-one', 'plan');
            finish(second);
            const blocked = await duringRun;
            assert.equal(blocked.status, 400);
            assert.match((await blocked.json()).error, /current spec step/);
            assert.equal(selection.read(), first);
            assert.equal((await browse()).status, 400);
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('validates paths and restores the session selection independently of the panel', () => {
        const workspace = temp('canvas-root-storage-');
        try {
            assert.throws(() => validateRoot('relative/path'), /absolute/);
            assert.throws(() => validateRoot(''), /absolute/);
            assert.throws(() => validateRoot(join(workspace, 'missing')), /ENOENT/);
            writeFileSync(join(workspace, 'file'), '');
            assert.throws(() => validateRoot(join(workspace, 'file')), /directory/);
            assert.equal(rootSelection(workspace).read(), null);
            rootSelection(workspace).write(workspace);
            assert.equal(rootSelection(workspace).read(), workspace);
            writeFileSync(join(workspace, 'files/speckit-companion/board.json'), 'broken');
            assert.equal(rootSelection(workspace).read(), null);
            assert.throws(() => rootSelection().write(workspace), /storage is unavailable/);
        } finally {
            rmSync(workspace, { recursive: true });
        }
    });

    it('distinguishes a missing spec directory from an empty one', () => {
        const root = temp('canvas-root-empty-');
        try {
            assert.equal(buildSnapshot(root).missingSpecDirectories, true);
            mkdirSync(join(root, 'specs'));
            assert.equal(buildSnapshot(root).missingSpecDirectories, false);
        } finally {
            rmSync(root, { recursive: true });
        }
    });

    it('switches the existing server, resets focus, persists selection and watches the new root', async () => {
        const workspace = temp('canvas-root-switch-');
        const first = join(workspace, 'first');
        const second = join(workspace, 'second');
        spec(first, '001-one', 'First');
        spec(second, '002-two', 'Second');
        const selection = rootSelection(workspace);
        const board = await createSpecServer({ root: first, saveRoot: selection.write });
        try {
            board.focus('001-one');
            const response = await fetch(new URL('/api/root', board.url), {
                method: 'POST',
                headers: { 'x-speckit-token': board.token, 'Content-Type': 'application/json' },
                body: JSON.stringify({ root: second }),
            });
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { root: second, count: 1 });
            assert.equal(board.snapshot.selected, null);
            assert.equal(selection.read(), second);
            assert.equal(board.snapshot.specs[0].title, 'Second');
            const message = await board.run('002-two', 'ask');
            assert.ok(message.prompt.includes(`Repository directory: ${JSON.stringify(second)}`));
            spec(second, '003-three', 'Third');
            for (let i = 0; i < 50 && board.snapshot.specs.length !== 2; i++) await delay(50);
            assert.equal(board.snapshot.specs.length, 2, 'new repository changes are watched without refresh');
            const bad = await fetch(new URL('/api/root', board.url), {
                method: 'POST',
                headers: { 'x-speckit-token': board.token, 'Content-Type': 'application/json' },
                body: JSON.stringify({ root: join(workspace, 'missing') }),
            });
            assert.equal(bad.status, 400);
            assert.equal(board.snapshot.root, second);
            assert.equal(selection.read(), second);
        } finally {
            await board.close();
            rmSync(workspace, { recursive: true });
        }
    });

    it('keeps the existing board when saving fails and refuses a switch during a run', async () => {
        const root = temp('canvas-root-busy-');
        spec(root, '001-one', 'First');
        const board = await createSpecServer({ root, saveRoot: () => { throw new Error('disk full'); }, send: async () => true });
        try {
            assert.throws(() => board.selectRoot(root), /disk full/);
            assert.equal(board.snapshot.root, root);
            await board.run('001-one', 'plan');
            assert.throws(() => board.selectRoot(root), /current spec step/);
        } finally {
            await board.close();
            rmSync(root, { recursive: true });
        }
    });

    it('opens a chat board at an explicit root and restores it in a fresh panel', async () => {
        const workspace = temp('canvas-root-extension-');
        const chat = join(workspace, 'chat');
        const repository = join(workspace, 'repository');
        repo(chat);
        spec(repository, '001-one', 'Repository spec');
        globalThis.__copilotWorkspacePath = workspace;
        await import('../com.github.copilot/extensions/speckit-companion/extension.mjs');
        const [canvas] = globalThis.__copilotJoined[0].canvases;
        const list = canvas.actions.find(action => action.name === 'list_specs').handler;
        const select = canvas.actions.find(action => action.name === 'select_root').handler;
        try {
            await canvas.open({ instanceId: 'root-first', input: { root: repository }, session: { workingDirectory: chat } });
            assert.equal(list({ instanceId: 'root-first', input: {} }).count, 1);
            const run = canvas.actions.find(action => action.name === 'run_step').handler;
            const message = await run({ instanceId: 'root-first', input: { spec: '001-one', command: 'plan' } });
            assert.ok(message.prompt.includes(`Repository directory: ${JSON.stringify(repository)}`));
            await canvas.onClose({ instanceId: 'root-first' });
            await canvas.open({ instanceId: 'root-second', input: null, session: { workingDirectory: chat } });
            assert.equal(list({ instanceId: 'root-second', input: {} }).count, 1);
            assert.equal(select({ instanceId: 'root-second', input: { root: chat } }).count, 0);
            assert.equal(JSON.parse(readFileSync(join(workspace, 'files/speckit-companion/board.json'), 'utf8')).root, chat);
            await canvas.onClose({ instanceId: 'root-second' });
            await canvas.open({ instanceId: 'root-second', input: { root: repository }, session: { workingDirectory: chat } });
            assert.equal(list({ instanceId: 'root-second', input: {} }).count, 0, 'rehydrating an old open input preserves the later selection');
        } finally {
            await canvas.onClose({ instanceId: 'root-first' });
            await canvas.onClose({ instanceId: 'root-second' });
            globalThis.__copilotWorkspacePath = undefined;
            rmSync(workspace, { recursive: true });
        }
    });
});

describe('session worktree following', () => {
    const waitFor = async (check) => {
        for (let i = 0; i < 60 && !check(); i++) await delay(50);
        assert.ok(check(), 'condition was not reached');
    };

    it('follows its own session without touching a sibling board, and rebinds watchers', async () => {
        const base = temp('canvas-follow-');
        const [parent, childA, childB] = ['parent', 'child-a', 'child-b'].map(name => join(base, name));
        spec(parent, '001-parent', 'Parent');
        spec(childA, '002-a', 'A');
        spec(childB, '003-b', 'B');
        const one = await createSpecServer({ root: parent });
        const two = await createSpecServer({ root: parent });
        try {
            one.followWorkingDirectory(childA);
            assert.equal(one.snapshot.root, childA);
            assert.equal(one.snapshot.rootSource, 'session');
            assert.equal(one.snapshot.specs[0].title, 'A');
            assert.equal(two.snapshot.root, parent, 'a sibling session keeps its own directory');
            two.followWorkingDirectory(childB);
            assert.equal(one.snapshot.root, childA);
            assert.equal(two.snapshot.specs[0].title, 'B');
            spec(childA, '004-new', 'New');
            await waitFor(() => one.snapshot.specs.length === 2);
            spec(parent, '005-old', 'Old repository');
            await delay(400);
            assert.equal(one.snapshot.specs.length, 2, 'the previous directory is no longer watched');
            assert.ok(!(await one.run('002-a', 'ask')).prompt.includes('Repository directory'), 'the board root is the chat directory');
        } finally {
            await one.close();
            await two.close();
            rmSync(base, { recursive: true });
        }
    });

    it('lets an explicit selection win and returns to the session on request', async () => {
        const base = temp('canvas-follow-manual-');
        const [chat, picked, moved] = ['chat', 'picked', 'moved'].map(name => join(base, name));
        [chat, picked, moved].forEach((root, i) => spec(root, `00${i}-x`, root));
        let cleared = 0;
        const board = await createSpecServer({ root: chat, saveRoot: () => {}, clearRoot: () => { cleared++; } });
        try {
            board.selectRoot(picked);
            board.followWorkingDirectory(moved);
            assert.equal(board.snapshot.root, picked);
            assert.equal(board.snapshot.rootSource, 'selected');
            board.followSession();
            assert.equal(cleared, 1);
            assert.equal(board.snapshot.root, moved);
            assert.equal(board.snapshot.rootSource, 'session');
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('waits for a running step before moving to the new directory', async () => {
        const base = temp('canvas-follow-run-');
        const [first, second] = ['first', 'second'].map(name => join(base, name));
        spec(first, '001-one', 'One');
        spec(second, '002-two', 'Two');
        const board = await createSpecServer({ root: first, send: async () => true });
        try {
            const { prompt } = await board.run('001-one', 'plan');
            board.followWorkingDirectory(second);
            assert.equal(board.snapshot.root, first, 'the run keeps reading its own repository');
            board.began(prompt);
            board.settle();
            assert.equal(board.snapshot.root, second);
            assert.equal(board.snapshot.specs[0].title, 'Two');
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('follows runtime context changes per session, ignores preliminary ones and stale saved roots', async () => {
        const base = temp('canvas-follow-extension-');
        const [chat, tree, gone] = ['chat', 'tree', 'gone'].map(name => join(base, name));
        [chat, tree].forEach((root, i) => spec(root, `00${i}-x`, root));
        mkdirSync(join(tree, 'src'));
        globalThis.__copilotWorkspacePath = base;
        await import('../com.github.copilot/extensions/speckit-companion/extension.mjs');
        const [canvas] = globalThis.__copilotJoined[0].canvases;
        const action = name => canvas.actions.find(candidate => candidate.name === name).handler;
        const changed = data => globalThis.__copilotHandlers['session.context_changed']({ data });
        const root = id => action('list_specs')({ instanceId: id, input: {} }).specs[0].title;
        try {
            mkdirSync(join(base, 'files', 'speckit-companion'), { recursive: true });
            writeFileSync(join(base, 'files', 'speckit-companion', 'board.json'), JSON.stringify({ root: gone }));
            await canvas.open({ instanceId: 'follow-a', input: null, session: { workingDirectory: chat } });
            assert.ok(root('follow-a').includes('chat'), 'a stale saved directory falls back to the session');
            changed({ cwd: join(tree, 'src'), gitRoot: tree, pendingGitContext: true });
            assert.ok(root('follow-a').includes('chat'), 'the preliminary event is ignored');
            changed({ cwd: join(tree, 'src'), gitRoot: tree });
            assert.ok(root('follow-a').includes('tree'));
            changed({ cwd: chat });
            await canvas.open({ instanceId: 'follow-a', input: null, session: { workingDirectory: tree } });
            assert.ok(root('follow-a').includes('tree'), 'reopening catches up with the session directory');
            action('select_root')({ instanceId: 'follow-a', input: { root: chat } });
            changed({ cwd: tree });
            assert.ok(root('follow-a').includes('chat'), 'an explicit selection is not overridden');
            action('use_session_directory')({ instanceId: 'follow-a', input: {} });
            assert.ok(root('follow-a').includes('tree'));
            assert.equal(rootSelection(base).read(), null);
        } finally {
            await canvas.onClose({ instanceId: 'follow-a' });
            globalThis.__copilotWorkspacePath = undefined;
            rmSync(base, { recursive: true });
        }
    });
});

describe('coordinator-bound source session', () => {
    it('updates and restores a coordinator list, selects over HTTP, and never guesses a replacement', async () => {
        const base = temp('canvas-coordinated-list-');
        const [chat, first, second, moved] = ['chat', 'first', 'second', 'moved'].map(name => join(base, name));
        repo(chat);
        spec(first, '001-a', 'First');
        spec(second, '002-b', 'Second');
        spec(moved, '003-c', 'Moved');
        globalThis.__copilotWorkspacePath = base;
        await import('../com.github.copilot/extensions/speckit-companion/extension.mjs');
        const [canvas] = globalThis.__copilotJoined.at(-1).canvases;
        const update = canvas.actions.find(action => action.name === 'update_coordinated_sessions').handler;
        const sessions = [
            { sessionId: 'one', cwd: first, name: 'First', activity: 'idle' },
            { sessionId: 'two', cwd: second, name: 'Second', activity: 'busy' },
        ];
        let opened;
        const read = async () => (await fetch(new URL('/api/snapshot', opened.url), { headers: { 'x-speckit-token': new URL(opened.url).searchParams.get('token') } })).json();
        const select = async id => fetch(new URL('/api/root/coordinated', opened.url), {
            method: 'POST',
            headers: { 'x-speckit-token': new URL(opened.url).searchParams.get('token'), 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: id }),
        });
        const replace = list => update({ instanceId: 'list-board', input: { sessions: list } });
        try {
            opened = await canvas.open({ instanceId: 'list-board', input: null, session: { workingDirectory: chat } });
            replace(sessions);
            assert.equal((await read()).root, chat, 'multiple options are not selected automatically');
            assert.equal((await select('one')).status, 200);
            assert.equal((await read()).boundSession.sessionId, 'one');
            assert.throws(() => replace([sessions[0], sessions[0]]), /Duplicate/);
            assert.throws(() => replace([{ ...sessions[0], cwd: 'relative' }]), /absolute/);
            assert.throws(() => replace([{ ...sessions[0], cwd: join(base, 'missing') }]), /ENOENT/);
            assert.throws(() => replace([{ ...sessions[0], sessionId: '  ' }]), /requires/);
            assert.throws(() => replace([{ ...sessions[0], extra: true }]), /requires/);
            assert.throws(() => replace([{ ...sessions[0], activity: 'archived' }]), /requires/);
            assert.deepEqual((await read()).coordinatedSessions, sessions);
            replace([{ ...sessions[0], cwd: moved }, sessions[1]]);
            assert.equal((await read()).root, moved);
            assert.equal((await read()).specs[0].title, 'Moved');
            spec(moved, '004-d', 'Watched');
            for (let i = 0; i < 50 && (await read()).specs.length !== 2; i++) await delay(50);
            assert.equal((await read()).specs.length, 2, 'the moved worktree is watched');
            replace([sessions[1]]);
            assert.equal((await read()).root, moved);
            assert.equal((await read()).boundSession.sessionId, 'one', 'a removed source remains selected and visibly unavailable');
            await canvas.onClose({ instanceId: 'list-board' });
            opened = await canvas.open({ instanceId: 'list-board', input: null, session: { workingDirectory: chat } });
            assert.equal((await read()).root, moved);
            assert.equal((await read()).boundSession.sessionId, 'one');
            assert.deepEqual((await read()).coordinatedSessions, [sessions[1]]);
            assert.equal((await select('one')).status, 404);
            assert.equal((await select('two')).status, 200);
            assert.equal((await read()).root, second);
            canvas.actions.find(action => action.name === 'use_session_directory').handler({ instanceId: 'list-board' });
            assert.equal(rootSelection(base).read(), null);
            assert.deepEqual(rootSelection(base).sessions(), [sessions[1]]);
        } finally {
            await canvas.onClose({ instanceId: 'list-board' });
            globalThis.__copilotWorkspacePath = undefined;
            rmSync(base, { recursive: true });
        }
    });

    it('does not replace the list or source when session storage fails', async () => {
        const base = temp('canvas-coordinated-failure-');
        const [first, moved] = ['first', 'moved'].map(name => join(base, name));
        spec(first, '001-a', 'First');
        spec(moved, '002-b', 'Moved');
        const item = { sessionId: 'one', cwd: first, name: 'First' };
        const board = await createSpecServer({
            root: first, manual: true, bound: { sessionId: 'one', name: 'First' }, coordinatedSessions: [item],
            saveCoordinatedSessions: () => { throw new Error('disk full'); },
        });
        try {
            assert.throws(() => board.updateCoordinatedSessions([{ ...item, cwd: moved }]), /disk full/);
            assert.equal(board.snapshot.root, first);
            assert.deepEqual(board.snapshot.coordinatedSessions, [item]);
            assert.equal(board.snapshot.boundSession.name, 'First');
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('rejects a moved selected worktree reported busy without changing the saved list', async () => {
        const base = temp('canvas-coordinated-busy-');
        const [first, moved] = ['first', 'moved'].map(name => join(base, name));
        spec(first, '001-a', 'First');
        spec(moved, '002-b', 'Moved');
        const selection = rootSelection(base);
        const board = await createSpecServer({ root: first, saveRoot: selection.write, saveCoordinatedSessions: selection.writeSessions, send: async () => true });
        const item = { sessionId: 'one', cwd: first, name: 'First', activity: 'idle' };
        try {
            board.updateCoordinatedSessions([item]);
            board.selectCoordinatedSession('one');
            await board.run('001-a', 'plan');
            board.updateCoordinatedSessions([{ ...item, activity: 'busy' }]);
            assert.throws(() => board.updateCoordinatedSessions([{ ...item, cwd: moved, activity: 'busy' }]), /selected session is busy/);
            assert.equal(board.snapshot.root, first);
            assert.deepEqual(selection.sessions(), [{ ...item, activity: 'busy' }]);
            board.updateCoordinatedSessions([{ ...item, activity: 'idle' }]);
            board.updateCoordinatedSessions([{ ...item, cwd: moved, activity: 'idle' }]);
            assert.equal(board.snapshot.root, moved);
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('binds, rebinds the same session to a new worktree, persists, and rolls back on failure', async () => {
        const base = temp('canvas-bind-');
        const [chat, treeA, treeB] = ['chat', 'tree-a', 'tree-b'].map(name => join(base, name));
        repo(chat);
        spec(treeA, '001-a', 'A');
        spec(treeB, '002-b', 'B');
        globalThis.__copilotWorkspacePath = base;
        await import('../com.github.copilot/extensions/speckit-companion/extension.mjs');
        const [canvas] = globalThis.__copilotJoined.at(-1).canvases;
        const action = name => canvas.actions.find(candidate => candidate.name === name).handler;
        const title = id => action('list_specs')({ instanceId: id, input: {} }).specs[0]?.title;
        const open = () => canvas.open({ instanceId: 'bind-a', input: null, session: { workingDirectory: chat } });
        try {
            await open();
            const bound = action('bind_coordinated_session')({ instanceId: 'bind-a', input: { sessionId: 'c1', cwd: treeA, name: 'agents' } });
            assert.deepEqual(bound.source, { sessionId: 'c1', name: 'agents' });
            assert.equal(title('bind-a'), 'A');
            action('bind_coordinated_session')({ instanceId: 'bind-a', input: { sessionId: 'c1', cwd: treeB } });
            assert.equal(title('bind-a'), 'B', 'the same session rebinds to a new worktree');
            assert.throws(() => action('bind_coordinated_session')({ instanceId: 'bind-a', input: { sessionId: 'c2', cwd: join(base, 'missing') } }), /ENOENT/);
            assert.equal(title('bind-a'), 'B', 'a failed bind keeps the previous binding');
            assert.equal(rootSelection(base).source().sessionId, 'c1');
            await canvas.onClose({ instanceId: 'bind-a' });
            await open();
            assert.equal(title('bind-a'), 'B', 'the binding survives a reopen and outranks the own directory');
            globalThis.__copilotHandlers['session.context_changed']({ data: { cwd: chat } });
            assert.equal(title('bind-a'), 'B');
            action('select_root')({ instanceId: 'bind-a', input: { root: treeA } });
            assert.equal(rootSelection(base).source(), null, 'a manual choice replaces the binding');
            action('bind_coordinated_session')({ instanceId: 'bind-a', input: { sessionId: 'c1', cwd: treeB } });
            action('use_session_directory')({ instanceId: 'bind-a', input: {} });
            assert.equal(rootSelection(base).source(), null);
            assert.equal(action('list_specs')({ instanceId: 'bind-a', input: {} }).specs.length, 0, 'back on the empty chat directory');
        } finally {
            await canvas.onClose({ instanceId: 'bind-a' });
            globalThis.__copilotWorkspacePath = undefined;
            rmSync(base, { recursive: true });
        }
    });

    it('keeps the binding through the board\'s ordinary buttons and drops it only on an explicit disconnect', async () => {
        const base = temp('canvas-bind-buttons-');
        const [chat, tree, other] = ['chat', 'tree', 'other'].map(name => join(base, name));
        repo(chat);
        spec(tree, '001-t', 'T');
        spec(other, '002-o', 'O');
        const board = await createSpecServer({ root: chat, saveRoot: () => {}, clearRoot: () => {}, send: async () => true });
        const post = (path, body) => fetch(`http://127.0.0.1:${board.port}${path}`, {
            method: 'POST',
            headers: { 'x-speckit-token': board.token, 'content-type': 'application/json', host: `127.0.0.1:${board.port}` },
            body: JSON.stringify(body),
        }).then(async res => ({ status: res.status, body: await res.json() }));
        try {
            board.bindSession({ sessionId: 'c1', cwd: tree, name: 'agents' });
            assert.equal((await post('/api/refresh', {})).status, 200);
            assert.equal((await post('/api/focus', { spec: '001-t' })).status, 200);
            assert.equal((await post('/api/root', { root: tree })).status, 200, 'Use repository on the shown directory');
            assert.equal((await post('/api/root/child', { sessionId: 'nope' })).status, 404);
            assert.equal(board.snapshot.rootSource, 'bound');
            assert.deepEqual(board.snapshot.boundSession, { sessionId: 'c1', name: 'agents' });
            assert.equal(board.snapshot.root, tree);
            await post('/api/root', { root: other });
            assert.equal(board.snapshot.rootSource, 'selected', 'choosing another directory is an explicit switch');
            board.bindSession({ sessionId: 'c1', cwd: tree });
            assert.equal((await post('/api/root/follow', {})).status, 200);
            assert.equal(board.snapshot.rootSource, 'session');
            assert.equal(board.snapshot.boundSession, null);
            board.bindSession({ sessionId: 'c1', cwd: tree });
            assert.equal((await post('/api/run', { spec: '001-t', command: 'plan' })).status, 200);
            assert.equal(board.snapshot.rootSource, 'bound', 'a step keeps the binding');
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('refuses a bind while a step is running and keeps commands in the owning chat', async () => {
        const base = temp('canvas-bind-run-');
        const [chat, tree] = ['chat', 'tree'].map(name => join(base, name));
        spec(chat, '001-c', 'C');
        spec(tree, '002-t', 'T');
        const board = await createSpecServer({ root: chat, send: async () => true, saveRoot: () => {}, clearRoot: () => {} });
        try {
            await board.run('001-c', 'plan');
            assert.throws(() => board.bindSession({ sessionId: 'c1', cwd: tree }), /Wait for the current spec step/);
            assert.equal(board.snapshot.root, chat);
            assert.throws(() => board.bindSession({ sessionId: ' ', cwd: tree }), /session id/);
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });
});

describe('parent chat following owned sessions', () => {
    const waitFor = async (check) => {
        for (let i = 0; i < 60 && !check(); i++) await delay(50);
        assert.ok(check(), 'condition was not reached');
    };
    const child = (sessionId, cwd) => ({ sessionId, name: sessionId, cwd, state: 'idle' });

    it('shows the only owned session\'s worktree, follows its changes and falls back when it goes away', async () => {
        const base = temp('canvas-owned-');
        const [chat, treeA, treeB] = ['chat', 'tree-a', 'tree-b'].map(name => join(base, name));
        repo(chat);
        spec(treeA, '001-a', 'A');
        spec(treeB, '002-b', 'B');
        let owned = [child('c1', treeA)];
        const board = await createSpecServer({ root: chat, discoverChildren: async () => ({ children: owned, note: null }) });
        try {
            await waitFor(() => board.snapshot.root === treeA);
            assert.equal(board.snapshot.rootSource, 'child');
            assert.equal(board.snapshot.specs[0].title, 'A');
            owned = [child('c1', treeB)];
            await board.refreshChildren();
            assert.equal(board.snapshot.root, treeB, 'a new worktree for the same session is followed');
            owned = [];
            await board.refreshChildren();
            assert.equal(board.snapshot.root, chat, 'an archived session drops out');
            assert.equal(board.snapshot.rootSource, 'session');
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('never guesses between several sessions and only accepts a listed one', async () => {
        const base = temp('canvas-owned-many-');
        const [chat, treeA, treeB] = ['chat', 'tree-a', 'tree-b'].map(name => join(base, name));
        repo(chat);
        spec(treeA, '001-a', 'A');
        spec(treeB, '002-b', 'B');
        const saved = [];
        const board = await createSpecServer({
            root: chat,
            saveRoot: root => saved.push(root),
            clearRoot: () => {},
            discoverChildren: async () => ({ children: [child('c1', treeA), child('c2', treeB)], note: null }),
        });
        try {
            await waitFor(() => board.snapshot.children.length === 2);
            assert.equal(board.snapshot.root, chat);
            assert.throws(() => board.selectChild('someone-elses'), /not a session owned/);
            assert.throws(() => board.selectChild(undefined), /not a session owned/);
            board.selectChild('c2');
            assert.equal(board.snapshot.root, treeB);
            assert.equal(board.snapshot.rootSource, 'bound');
            assert.deepEqual(saved, [treeB]);
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('keeps a chat that holds specs, honours a manual choice and defers during a run', async () => {
        const base = temp('canvas-owned-keep-');
        const [chat, tree, empty] = ['chat', 'tree', 'empty'].map(name => join(base, name));
        spec(chat, '001-chat', 'Chat');
        spec(tree, '002-tree', 'Tree');
        repo(empty);
        const discover = async () => ({ children: [child('c1', tree)], note: null });
        const withSpecs = await createSpecServer({ root: chat, discoverChildren: discover });
        const manual = await createSpecServer({ root: empty, manual: true, discoverChildren: discover });
        try {
            await delay(150);
            assert.equal(withSpecs.snapshot.root, chat, 'a chat that holds specs is not replaced');
            assert.equal(manual.snapshot.root, empty, 'an explicit choice outranks discovery');
        } finally {
            await withSpecs.close();
            await manual.close();
        }
        const owned = [];
        const board = await createSpecServer({ root: chat, send: async () => true, discoverChildren: async () => ({ children: owned, note: null }) });
        try {
            const { prompt } = await board.run('001-chat', 'plan');
            owned.push(child('c1', tree));
            board.followWorkingDirectory(empty);
            await board.refreshChildren();
            assert.equal(board.snapshot.root, chat, 'a step in flight keeps its repository');
            board.began(prompt);
            board.settle();
            assert.equal(board.snapshot.root, tree, 'the move happens once the step has settled');
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('surfaces a runtime that cannot list sessions and names the repository on commands', async () => {
        const base = temp('canvas-owned-note-');
        const [chat, tree] = ['chat', 'tree'].map(name => join(base, name));
        repo(chat);
        spec(tree, '001-t', 'T');
        let unavailable = true;
        const board = await createSpecServer({
            root: chat,
            send: async () => true,
            discoverChildren: async () => {
                if (unavailable) throw new Error('management is disabled');
                return { children: [child('c1', tree)], note: null };
            },
        });
        try {
            await waitFor(() => board.snapshot.childNote === 'management is disabled');
            assert.equal(board.snapshot.root, chat);
            unavailable = false;
            await board.refreshChildren();
            assert.equal(board.snapshot.root, tree);
            assert.equal(board.snapshot.childNote, null);
            const { prompt } = await board.run('001-t', 'plan');
            assert.ok(prompt.includes(`Repository directory: ${JSON.stringify(tree)}`), 'the command names the owned worktree');
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });

    it('lists only sessions whose parent is this session through the runtime', async () => {
        const base = temp('canvas-owned-rpc-');
        const [chat, mine, other] = ['chat', 'mine', 'other'].map(name => join(base, name));
        repo(chat);
        spec(mine, '001-m', 'Mine');
        spec(other, '002-o', 'Other');
        const calls = [];
        globalThis.__copilotWorkspacePath = base;
        globalThis.__copilotManagementList = async params => {
            calls.push(params);
            return { sessions: [
                { sessionId: 'x1', name: 'x1', cwd: other, state: 'busy', parentSessionId: 'someone-else' },
                { sessionId: 'x2', name: 'x2', cwd: other, state: 'idle' },
                { sessionId: 'm1', name: 'm1', cwd: mine, state: 'idle', parentSessionId: 'parent-session' },
            ] };
        };
        await import('../com.github.copilot/extensions/speckit-companion/extension.mjs');
        const [canvas] = globalThis.__copilotJoined.at(-1).canvases;
        const action = name => canvas.actions.find(candidate => candidate.name === name).handler;
        try {
            await canvas.open({ instanceId: 'owned-a', input: null, session: { workingDirectory: chat } });
            await waitFor(() => action('list_specs')({ instanceId: 'owned-a', input: {} }).specs[0]?.title === 'Mine');
            assert.deepEqual(calls[0], {});
            assert.throws(() => action('select_child')({ instanceId: 'owned-a', input: { sessionId: 'x2' } }), /not a session owned/);
        } finally {
            await canvas.onClose({ instanceId: 'owned-a' });
            globalThis.__copilotManagementList = undefined;
            globalThis.__copilotWorkspacePath = undefined;
            rmSync(base, { recursive: true });
        }
    });

    it('settles on a symlinked working directory without re-applying the root', async () => {
        const base = temp('canvas-symlink-');
        const real = join(base, 'real');
        const link = join(base, 'link');
        repo(real);
        spec(real, '001-a', 'A');
        symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
        const logs = [];
        const server = await createSpecServer({ root: validateRoot(real), workingDirectory: link, discoverWorktrees: async () => [], log: message => logs.push(message) });
        try {
            assert.deepEqual(logs, []);
            assert.equal(server.snapshot.root, validateRoot(real));
        } finally {
            await server.close();
            rmSync(base, { recursive: true });
        }
    });

    it('treats a corrupt saved selection as empty', () => {
        const base = temp('canvas-corrupt-');
        try {
            mkdirSync(join(base, 'files', 'speckit-companion'), { recursive: true });
            writeFileSync(join(base, 'files', 'speckit-companion', 'board.json'), '{ not json');
            const selection = rootSelection(base);
            assert.equal(selection.read(), null);
            assert.deepEqual(selection.sessions(), []);
        } finally {
            rmSync(base, { recursive: true });
        }
    });

    it('accepts only a git repository root or a .specify folder as the board root', async () => {
        const base = temp('canvas-repo-root-');
        const plain = join(base, 'plain');
        const git = join(base, 'git');
        const specify = join(base, 'specify');
        mkdirSync(plain);
        mkdirSync(join(git, '.git'), { recursive: true });
        mkdirSync(join(specify, '.specify'), { recursive: true });
        const board = await createSpecServer({ root: git, saveRoot: () => {} });
        try {
            assert.equal(validateRepositoryRoot(git), git);
            assert.equal(validateRepositoryRoot(specify), specify);
            assert.throws(() => validateRepositoryRoot(plain), /root of a repository/);
            assert.throws(() => board.selectRoot(plain), /root of a repository/);
            assert.throws(() => board.bindSession({ sessionId: 's', cwd: plain }), /root of a repository/);
            assert.equal(board.selectRoot(specify).root, specify);
            assert.equal(board.snapshot.root, specify);
        } finally {
            await board.close();
            rmSync(base, { recursive: true });
        }
    });
});

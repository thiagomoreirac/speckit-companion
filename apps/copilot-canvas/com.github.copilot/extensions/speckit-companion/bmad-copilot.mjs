import { execFile, execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const SOURCE = 'github: bmad-code-org/bmad-plugins';
const PLUGINS = ['bmad-core-tools', 'bmad-method'];

function inside(root, target) {
    const path = relative(root, target);
    return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

export function copilotExecutable(root, searchPath = process.env.PATH ?? '') {
    const project = realpathSync(root);
    const name = process.platform === 'win32' ? 'copilot.exe' : 'copilot';
    for (const directory of searchPath.split(delimiter)) {
        if (!isAbsolute(directory)) continue;
        const candidate = join(directory, name);
        if (inside(project, candidate)) continue;
        try {
            const resolved = realpathSync(candidate);
            if (!inside(project, resolved) && statSync(resolved).isFile()) return resolved;
        } catch (error) {
            if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
        }
    }
    throw Object.assign(new Error('Copilot CLI not found outside the project.'), { code: 'ENOENT' });
}

export function copilotSetupPlan(snapshot) {
    if (snapshot.state !== 'observed') return { state: 'blocked', reason: snapshot.reason };
    if (snapshot.marketplace === 'conflict' || snapshot.plugins.some(plugin => plugin.state === 'other-source')) {
        return { state: 'blocked', reason: 'A BMAD name belongs to a different source. Reconcile it before setup.' };
    }
    if (snapshot.marketplace === 'missing') {
        if (snapshot.plugins.some(plugin => plugin.state !== 'missing')) {
            return { state: 'blocked', reason: 'Installed plugins have no matching marketplace. Reconcile the host inventory first.' };
        }
        return { state: 'action', stage: 'register-marketplace', command: 'copilot plugin marketplace add bmad-code-org/bmad-plugins',
            scope: 'Copilot CLI host', effects: 'Register the BMAD marketplace for this Copilot configuration.',
            affected: ['Copilot CLI configuration and plugin cache'] };
    }
    for (const plugin of snapshot.plugins) {
        if (plugin.state === 'missing') return { state: 'action', stage: `install-${plugin.name}`,
            command: `copilot plugin install ${plugin.name}@bmad`, scope: 'Copilot CLI host',
            effects: `Install ${plugin.name} from the registered BMAD marketplace.`, affected: ['Copilot CLI configuration and plugin cache'] };
        if (plugin.state === 'disabled') return { state: 'action', stage: `enable-${plugin.name}`,
            command: `copilot plugin enable ${plugin.name}@bmad`, scope: 'Copilot CLI host',
            effects: `Enable ${plugin.name} for future Copilot sessions.`, affected: ['Copilot CLI configuration and plugin cache'] };
    }
    return { state: 'project-setup', stage: 'project-setup',
        command: 'Invoke the installed bmad skill setup in a fresh session.',
        scope: 'Selected project',
        effects: 'Inspect the installed provider for exact project changes before requesting approval.' };
}

function inventory(marketplaceText, pluginText) {
    const marketplaces = JSON.parse(marketplaceText);
    const plugins = JSON.parse(pluginText);
    if (!Array.isArray(marketplaces) || !Array.isArray(plugins) ||
        marketplaces.some(item => !item || typeof item.name !== 'string' || typeof item.source !== 'string') ||
        plugins.some(item => !item || typeof item.name !== 'string' || typeof item.enabled !== 'boolean' ||
            (item.marketplace !== undefined && typeof item.marketplace !== 'string'))) {
        throw new Error('Unsupported Copilot inventory format.');
    }
    const matches = marketplaces.filter(item => item.name === 'bmad');
    if (matches.length > 1) throw new Error('Ambiguous Copilot marketplace inventory.');
    const marketplace = !matches.length ? 'missing' : matches[0].source.toLowerCase() === SOURCE ? 'registered' : 'conflict';
    const items = PLUGINS.map(name => {
        const found = plugins.filter(item => item.name === name);
        if (found.length > 1) throw new Error('Ambiguous Copilot plugin inventory.');
        return { name, state: !found.length ? 'missing' : found[0].marketplace !== 'bmad' ? 'other-source' :
            found[0].enabled ? 'enabled' : 'disabled' };
    });
    const result = { state: 'observed', marketplace, plugins: items };
    return { ...result, plan: copilotSetupPlan(result) };
}

function unavailable(error) {
    const result = { state: 'unavailable', reason: error.code === 'ENOENT' ? 'Copilot CLI not found.' :
        error.killed ? 'Copilot plugin inspection timed out.' : 'Copilot plugin inventory could not be inspected.' };
    return { ...result, plan: copilotSetupPlan(result) };
}

export async function inspectCopilotBmad(root, run = exec, find = copilotExecutable) {
    try {
        const executable = find(root);
        const options = { cwd: root, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true };
        const [marketplaceResult, pluginResult] = await Promise.all([
            run(executable, ['plugin', 'marketplace', 'list', '--json'], options),
            run(executable, ['plugin', 'list', '--json'], options),
        ]);
        return inventory(marketplaceResult.stdout, pluginResult.stdout);
    } catch (error) {
        return unavailable(error);
    }
}

export function inspectCopilotBmadSync(root, run = execFileSync, find = copilotExecutable) {
    try {
        const executable = find(root);
        const options = { cwd: root, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
        return inventory(run(executable, ['plugin', 'marketplace', 'list', '--json'], options),
            run(executable, ['plugin', 'list', '--json'], options));
    } catch (error) {
        return unavailable(error);
    }
}

import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { parse as parseToml } from './vendor/provider-toml.mjs';
import { parseDocument } from './vendor/extension-config-yaml.mjs';

const ROOTS = ['.agents/skills', '.github/skills', '.claude/skills'];
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/;
const MAX_FILE = 128 * 1024;
const MAX_ENTRIES = 500;
const MAX_RESULTS = 500;
const MAX_DECLARATIONS = 2000;

function inside(root, target) {
    const path = relative(root, target);
    return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function checkedPath(root, path, kind) {
    let target;
    try { target = realpathSync(join(root, path)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!inside(root, target)) throw new Error(`${path} resolves outside its installation scope.`);
    const stat = statSync(target);
    if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw new Error(`${path} is not a regular ${kind}.`);
    if (kind === 'file' && stat.size > MAX_FILE) throw new Error(`${path} exceeds the inspection limit.`);
    return target;
}

function readBytes(root, path) {
    const file = checkedPath(root, path, 'file');
    if (!file) return null;
    const bytes = readFileSync(file);
    if (bytes.length > MAX_FILE) throw new Error(`${path} exceeds the inspection limit.`);
    return bytes;
}

function read(root, path) {
    const bytes = readBytes(root, path);
    return bytes ? bytes.toString('utf8') : null;
}

function frontmatter(raw, path) {
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) throw new Error(`${path} has no skill metadata.`);
    const doc = parseDocument(match[1], { uniqueKeys: true });
    if (doc.errors.length) throw new Error(`${path} has invalid skill metadata.`);
    const value = doc.toJS();
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.name !== 'string' ||
        value.name.length > 160 || (typeof value.description === 'string' && value.description.length > 4000)) {
        throw new Error(`${path} has invalid skill metadata.`);
    }
    return { name: value.name, description: typeof value.description === 'string' ? value.description : '' };
}

function moduleDetails(root, scope, skillsPath, name, issues, budget) {
    const agents = [], routes = [];
    const base = `${skillsPath}/${name}`;
    const bounded = (value, limit) => typeof value === 'string' && value.length <= limit;
    for (const [file, field] of [['roster.toml', 'members'], ['help/routing.toml', 'routes']]) {
        const path = `${base}/${file}`;
        try {
            const raw = read(root, path);
            if (raw === null) continue;
            const entries = parseToml(raw)[field];
            if (entries === undefined) continue;
            if (!Array.isArray(entries) || entries.length > 200) throw new Error(`${path} has unsupported ${field} metadata.`);
            if (budget.details + entries.length > MAX_DECLARATIONS) throw new Error('The provider detail inventory exceeds the inspection limit.');
            budget.details += entries.length;
            for (const entry of entries) {
                if (!entry || typeof entry !== 'object') throw new Error(`${path} has unsupported ${field} metadata.`);
                if (field === 'members') {
                    if (!bounded(entry.code, 120) || !NAME.test(entry.code) ||
                        (entry.skill !== undefined && (!bounded(entry.skill, 120) || !NAME.test(entry.skill))) ||
                        (entry.name !== undefined && !bounded(entry.name, 160)) ||
                        (entry.title !== undefined && !bounded(entry.title, 300))) throw new Error(`${path} has unsupported member metadata.`);
                    agents.push({ id: entry.code, name: entry.name || entry.code, title: entry.title ?? '',
                        skill: entry.skill ?? null, rosterRevision: createHash('sha256').update(raw).digest('hex') });
                } else {
                    if (!bounded(entry.kind, 120) || !bounded(entry.when, 2000) ||
                        !bounded(entry.recommend, 2000) || (entry.why !== undefined && !bounded(entry.why, 2000))) {
                        throw new Error(`${path} has unsupported route metadata.`);
                    }
                    routes.push({ kind: entry.kind, when: entry.when, recommendation: entry.recommend, rationale: entry.why ?? '' });
                }
            }
        } catch (error) {
            issues.push({ scope, path, message: error.message });
        }
    }
    return { agents, routes };
}

function scanScope(root, scope, modules, capabilities, issues, budget, roots = ROOTS) {
    for (const skillsPath of roots) {
        let directory;
        try { directory = checkedPath(root, skillsPath, 'directory'); }
        catch (error) { issues.push({ scope, path: skillsPath, message: error.message }); continue; }
        if (!directory) continue;
        let entries;
        try { entries = readdirSync(directory, { withFileTypes: true }); }
        catch (error) {
            if (!['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
            issues.push({ scope, path: skillsPath, message: `Skills directory could not be inspected: ${error.message}` });
            continue;
        }
        if (entries.length > MAX_ENTRIES) {
            issues.push({ scope, path: skillsPath, message: 'The skills directory exceeds the inspection limit.' });
            continue;
        }
        const names = entries.map(entry => entry.name).filter(name => NAME.test(name)).sort();
        const declared = new Set();
        for (const name of names.filter(name => name.startsWith('bmod-'))) {
            const path = `${skillsPath}/${name}/bmod.toml`;
            try {
                const raw = read(root, path);
                if (raw === null) continue;
                const record = parseToml(raw).bmod;
                if (!record || typeof record.code !== 'string' || !NAME.test(record.code) ||
                    typeof record.version !== 'string' || record.version.length > 120 ||
                    (record.update_source !== undefined && (typeof record.update_source !== 'string' || record.update_source.length > 500)) ||
                    !Array.isArray(record.skills) || record.skills.length > MAX_RESULTS ||
                    record.skills.some(skill => typeof skill !== 'string' || !NAME.test(skill))) {
                    throw new Error(`${path} has an unsupported module record.`);
                }
                if (modules.length >= MAX_RESULTS) throw new Error('The module inventory exceeds the inspection limit.');
                if (budget.declarations + record.skills.length > MAX_DECLARATIONS) throw new Error('The declared skill inventory exceeds the inspection limit.');
                budget.declarations += record.skills.length;
                let questions = [];
                if (record.config_questions !== undefined) {
                    if (!Array.isArray(record.config_questions) || record.config_questions.length > 100 ||
                        record.config_questions.some(question => !question || typeof question !== 'object' ||
                            typeof question.key !== 'string' || question.key.length > 120 ||
                            question.key.split('.').some(part => !part || part !== part.trim() || /[\u0000-\u001f]/.test(part)) ||
                            typeof question.prompt !== 'string' || !question.prompt.trim() || question.prompt.length > 4000 ||
                            (question.default !== undefined && (typeof question.default !== 'string' || question.default.length > 4000)) ||
                            (question.scope !== undefined && (typeof question.scope !== 'string' || question.scope.length > 120)))) {
                        issues.push({ scope, path, message: 'Some configuration questions have unsupported metadata; inspect the installed provider before setup.' });
                    } else if (budget.details + record.config_questions.length > MAX_DECLARATIONS) {
                        issues.push({ scope, path, message: 'The provider detail inventory exceeds the inspection limit.' });
                    } else {
                        budget.details += record.config_questions.length;
                        questions = record.config_questions.map(({ key, prompt, default: proposedDefault, scope: answerScope }) => ({
                            key, prompt, ...(proposedDefault !== undefined ? { proposedDefault } : {}),
                            ...(answerScope !== undefined ? { answerScope } : {}),
                        }));
                    }
                }
                modules.push({ id: record.code, version: record.version, scope, path,
                    moduleRevision: createHash('sha256').update(raw).digest('hex'),
                    source: typeof record.update_source === 'string' ? record.update_source : null, skills: record.skills, questions,
                    ...moduleDetails(root, scope, skillsPath, name, issues, budget) });
                for (const skill of record.skills) declared.add(skill);
            } catch (error) { issues.push({ scope, path, message: error.message }); }
        }
        for (const name of names.filter(name => declared.has(name) || name === 'bmad' || name.startsWith('bmad-'))) {
            const path = `${skillsPath}/${name}/SKILL.md`;
            if (capabilities.length >= MAX_RESULTS) {
                issues.push({ scope, path: skillsPath, message: 'The capability inventory exceeds the inspection limit.' });
                break;
            }
            try {
                const bytes = readBytes(root, path);
                if (bytes === null) throw new Error(`${path} is missing.`);
                const raw = bytes.toString('utf8');
                const metadata = frontmatter(raw, path);
                capabilities.push({ id: name, name: metadata.name, description: metadata.description, scope, path,
                    revision: createHash('sha256').update(bytes).digest('hex'),
                    modules: modules.filter(module => module.scope === scope && module.path.startsWith(`${skillsPath}/`) && module.skills.includes(name)).map(module => module.id) });
            } catch (error) { issues.push({ scope, path, message: error.message }); }
        }
        for (const name of declared) {
            if (!names.includes(name)) issues.push({ scope, path: `${skillsPath}/${name}`, message: 'A declared skill is not installed in this scope.' });
        }
    }
}

export function discoverBmad(projectRoot, { userHome = homedir(), copilot } = {}) {
    const root = realpathSync(projectRoot);
    const modules = [], capabilities = [], issues = [];
    const budget = { declarations: 0, details: 0 };
    scanScope(root, 'project', modules, capabilities, issues, budget);
    if (userHome) {
        try {
            const home = realpathSync(userHome);
            if (home !== root) {
                const pluginRoots = copilot?.state === 'observed' && copilot.marketplace === 'registered'
                    ? (copilot.plugins ?? []).filter(plugin => ['bmad-core-tools', 'bmad-method'].includes(plugin.name) && plugin.state === 'enabled')
                        .map(plugin => `.copilot/installed-plugins/bmad/${plugin.name}/skills`) : [];
                scanScope(home, 'user', modules, capabilities, issues, budget, [...ROOTS, ...pluginRoots]);
                for (const path of pluginRoots) {
                    if (!modules.some(module => module.path.startsWith(`${path}/`))) {
                        issues.push({ scope: 'user', path, message: 'Enabled Copilot plugin metadata was not found in the default user installation. Inspect the active host configuration.' });
                    }
                }
            }
        } catch (error) {
            issues.push({ scope: 'user', path: 'user home', message: `User installation scope could not be inspected: ${error.message}` });
        }
    }
    for (const module of modules) {
        const skillsPath = module.path.slice(0, module.path.lastIndexOf('/bmod-'));
        module.agents = module.agents.map(agent => {
            const declared = agent.skill && module.skills.includes(agent.skill);
            const skill = declared && capabilities.find(capability => capability.id === agent.skill &&
                capability.scope === module.scope && capability.path.startsWith(`${skillsPath}/`));
            if (agent.skill && !declared) issues.push({ scope: module.scope, path: module.path,
                message: `Roster member ${agent.id} references a skill not declared by its module.` });
            return { ...agent, identity: { provider: 'bmad', scope: module.scope, modulePath: module.path, id: agent.id },
                moduleRevision: module.moduleRevision,
                skillDetected: agent.skill ? Boolean(skill) : null, skillRevision: skill?.revision ?? null };
        });
    }
    const detected = modules.length > 0 || capabilities.length > 0;
    let runtime = false;
    try { runtime = Boolean(checkedPath(root, '_bmad', 'directory')); }
    catch (error) { issues.push({ scope: 'project', path: '_bmad', message: error.message }); }
    if (runtime) {
        const path = '_bmad/_config/manifest.yaml';
        try {
            if (checkedPath(root, path, 'file')) issues.push({ scope: 'project', path,
                message: 'A classic BMAD installation trace is present. Use the installed provider migration assessment before changing it.' });
        } catch (error) { issues.push({ scope: 'project', path, message: error.message }); }
    }
    if (runtime && !detected) {
        issues.push({ scope: 'project', path: '_bmad', message: 'A project runtime exists, but no BMAD skills or module records were found in the inspected locations.' });
    }
    const installed = [...modules, ...capabilities];
    const scopeWarning = installed.some(item => item.scope === 'project') && installed.some(item => item.scope === 'user');
    return {
        provider: 'bmad', status: runtime && !detected ? 'partial' : !detected ? (issues.length ? 'unhealthy' : 'not-detected') : issues.length ? 'partial' : runtime ? 'unverified' : 'setup-required',
        runtime, scopeWarning, modules, capabilities, issues,
        note: `${runtime ? 'Project runtime detected; provider health has not been verified.' : 'Project setup has not been verified.'} Plugin and linked-workspace installations may not be visible.`,
    };
}

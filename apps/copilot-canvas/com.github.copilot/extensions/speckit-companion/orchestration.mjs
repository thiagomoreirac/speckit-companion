import { discoverBmad } from './bmad-provider.mjs';
import { integrationSnapshot } from './ecosystem.mjs';
import { lstatSync, readFileSync } from 'node:fs';
import { digest, projectPath } from './vendor/work-evidence.mjs';

const PROVIDERS = [
    { id: 'bmad', discover: discoverBmad },
];
const PROVIDER_STATES = new Set(['not-detected', 'setup-required', 'installing', 'failed', 'partial', 'unhealthy', 'incompatible', 'unverified', 'healthy']);

function providerSnapshot(id, snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || snapshot.provider !== id ||
        !PROVIDER_STATES.has(snapshot.status) ||
        !Array.isArray(snapshot.modules) || !Array.isArray(snapshot.capabilities) || !Array.isArray(snapshot.issues)) {
        throw new Error(`The ${id} orchestration provider returned an invalid discovery snapshot.`);
    }
    for (const capability of snapshot.capabilities) {
        if (!capability || typeof capability.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(capability.id) ||
            !['project', 'user'].includes(capability.scope) || typeof capability.path !== 'string' ||
            !capability.path || capability.path.length > 1000 || !/^[a-f0-9]{64}$/.test(capability.revision ?? '')) {
            throw new Error(`The ${id} orchestration provider returned invalid capability metadata.`);
        }
    }
    const identities = new Map();
    for (const module of snapshot.modules) {
        if (!module || typeof module.path !== 'string' || !module.path || module.path.length > 1000 ||
            !['project', 'user'].includes(module.scope) || !/^[a-f0-9]{64}$/.test(module.moduleRevision ?? '') ||
            (module.agents !== undefined && !Array.isArray(module.agents))) {
            throw new Error(`The ${id} orchestration provider returned invalid module metadata.`);
        }
        for (const agent of module.agents ?? []) {
            const identity = agent?.identity;
            if (!identity || identity.provider !== id || identity.scope !== module.scope ||
                identity.modulePath !== module.path || typeof identity.id !== 'string' ||
                !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(identity.id) || identity.id !== agent.id ||
                agent.moduleRevision !== module.moduleRevision || !/^[a-f0-9]{64}$/.test(agent.rosterRevision ?? '') ||
                (agent.skillDetected === true && (!/^[a-f0-9]{64}$/.test(agent.skillRevision ?? '') ||
                    !snapshot.capabilities.some(capability => capability.id === agent.skill &&
                        capability.scope === identity.scope && capability.revision === agent.skillRevision)))) {
                throw new Error(`The ${id} orchestration provider returned invalid member metadata.`);
            }
            const key = JSON.stringify([identity.provider, identity.scope, identity.modulePath, identity.id]);
            identities.set(key, (identities.get(key) ?? 0) + 1);
        }
    }
    const issues = [...snapshot.issues];
    let ambiguous = false;
    const modules = snapshot.modules.map(module => ({
        ...module,
        ...(module.agents ? { agents: module.agents.map(agent => {
            const identity = agent.identity;
            const key = JSON.stringify([identity.provider, identity.scope, identity.modulePath, identity.id]);
            const duplicate = identities.get(key) > 1;
            if (duplicate) {
                ambiguous = true;
                issues.push({ scope: module.scope, path: module.path, message: `Member ${identity.id} has an ambiguous identity.` });
            }
            const capability = agent.skillDetected === true
                ? { id: agent.skill, revision: agent.skillRevision } : null;
            return { ...agent, capability, available: !duplicate && Boolean(capability) };
        }) } : {}),
    }));
    return { ...snapshot, modules, issues, ...(ambiguous ? { status: 'partial' } : {}) };
}

export function orchestrationProviders(root, options) {
    return PROVIDERS.map(({ id, discover }) => providerSnapshot(id, discover(root, options)));
}

export function orchestrationCapabilities(root, businessPlan, specKit = { specs: [], issues: [] }) {
    const integrations = integrationSnapshot(root);
    const targetIssues = [];
    const targets = (businessPlan.plans ?? []).flatMap(plan => {
        const path = typeof plan.filePath === 'string' ? plan.filePath.replaceAll('\\', '/') : '';
        try {
            const file = projectPath(root, path);
            if (!file) {
                targetIssues.push({ path, message: 'Graph is missing or is not a regular file inside this repository.' });
                return [];
            }
            if (lstatSync(file).size > 1024 * 1024) {
                targetIssues.push({ path, message: 'Graph exceeds the review size limit.' });
                return [];
            }
            const bytes = readFileSync(file);
            if (bytes.length > 1024 * 1024) {
                targetIssues.push({ path, message: 'Graph exceeds the review size limit.' });
                return [];
            }
            return [{ path, revision: digest(bytes) }];
        } catch (error) {
            if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
            targetIssues.push({ path, message: `Graph could not be inspected: ${error.message}` });
            return [];
        }
    });
    return {
        root,
        packages: integrations.packages,
        discoveryWarning: integrations.discoveryWarning,
        businessPlan: { ...businessPlan, targets, targetIssues },
        specKit,
    };
}

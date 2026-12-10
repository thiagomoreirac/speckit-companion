const statusLabels = {
    'not-detected': 'Not detected',
    'setup-required': 'Project setup not detected',
    partial: 'Needs attention',
    unhealthy: 'Unable to inspect',
    unverified: 'Health not verified',
};

const teamViews = [
    ['Plan', () => import('./team-plan.js')],
    ['Activity', () => import('./team-activity.js')],
    ['Member', () => import('./team-member.js')],
    ['Roster', () => import('./team-roster.js')],
    ['Recovery', () => import('./team-recovery.js')],
    ['Decisions and outputs', () => import('./team-decisions.js')],
];

export function createChiefOfStaffPage({ api, el, panel, root, sendResult, openDecisions, openBusinessPlan }) {
    let request = 0;
    const status = el('p', { role: 'status' });
    const content = el('div', {});
    const refresh = el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => open() }, 'Refresh capabilities');
    panel.append(el('div', { class: 'ecosystem-panel chief-page' },
        el('header', { class: 'board-heading' },
            el('div', {}, el('h2', { id: 'chief-of-staff-heading', tabindex: -1 }, 'Chief of Staff'),
                el('p', {}, 'Direct your team and follow its work in this project.')),
            refresh),
        status, content));

    function render(provider, initiatives, inventory, selectedRoot, views) {
        const delivery = result => result.route === 'coordinator' ? 'Sent directly to the claimed coordinator runtime' : 'Sent to this session for relay to the coordinator';
        function sameProject() {
            if (root() === selectedRoot) return true;
            status.textContent = 'The repository changed. Refresh Chief of Staff before acting.';
            return false;
        }
        const modules = provider.modules.map(module => el('li', {},
            el('strong', {}, module.id), ` · ${module.version} · ${module.scope}`, el('p', {}, el('code', {}, module.path)),
            module.source ? el('p', {}, 'Recorded source: ', el('code', {}, module.source)) : '',
            module.questions?.length ? el('details', {}, el('summary', {}, 'Configuration questions from installed metadata'),
                el('ul', {}, module.questions.map(question => el('li', {}, el('code', {}, question.key), ': ', question.prompt,
                    question.proposedDefault !== undefined ? el('p', {}, 'Declared default: ', question.proposedDefault || '(empty)') : '',
                    question.answerScope ? el('p', {}, `Declared answer scope: ${question.answerScope}`) : ''))),
                el('p', {}, 'These are provider metadata, not necessarily pending questions, approved answers, or effective configuration.')) : '',
            module.agents?.length ? el('details', {}, el('summary', {}, `Roster (${module.agents.length})`),
                el('ul', {}, module.agents.map(agent => el('li', {}, el('strong', {}, agent.name),
                    agent.title ? ` · ${agent.title}` : '', agent.skill ? ` · ${agent.skill}${agent.skillDetected ? ' detected' : ' not detected'}` : ' · guest')))) : '',
            module.routes?.length ? el('details', {}, el('summary', {}, `Provider guidance (${module.routes.length})`),
                el('p', {}, 'Installed guidance is advisory, not a queued action.'),
                el('ul', {}, module.routes.map(route => el('li', {}, el('strong', {}, route.when),
                    el('p', {}, route.recommendation), route.rationale ? el('p', {}, route.rationale) : '')))) : ''));
        const skills = provider.capabilities.map(skill => el('li', {},
            el('strong', {}, skill.name), ` · ${skill.scope}`,
            skill.modules.length ? ` · ${skill.modules.join(', ')}` : ' · unregistered skill',
            skill.description ? el('p', {}, skill.description) : null,
            el('code', {}, skill.path)));
        const issues = provider.issues.map(issue => el('li', {}, el('code', {}, issue.path), `: ${issue.message}`));
        const needsSetup = ['not-detected', 'unhealthy', 'partial', 'setup-required'].includes(provider.status);
        const setupConfirmed = el('input', { type: 'checkbox' });
        const setup = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
            if (!sameProject()) return;
            if (!setupConfirmed.checked) { status.textContent = 'Confirm the setup assessment before requesting it.'; return; }
            setup.disabled = true;
            try {
                const result = await api('/api/initiatives/create', { provider: provider.provider, title: 'BMAD setup assessment',
                    goal: 'Set up BMAD for Copilot and this project; inspect the installation and request review before changing it.',
                    setupKind: 'bmad-copilot', confirmed: true });
                if (sendResult && !result.deliveryError) await sendResult(result, 'BMAD setup assessment');
                await open();
                status.textContent = result.deliveryError ? `Setup assessment recorded, but delivery is uncertain: ${result.deliveryError} Reconcile the allocation before retrying.` :
                    result.sent ? 'Setup assessment requested; the coordinator must claim it.' : 'No session received the request. Reconcile this allocation before retrying.';
            } catch (error) {
                await open();
                status.textContent = `${error.message} Check the initiative list before retrying.`;
            } finally { setup.disabled = false; }
        } }, 'Request setup assessment');
        const title = el('input', { type: 'text', maxlength: 160, placeholder: 'Initiative title' });
        const goal = el('textarea', { maxlength: 4000, rows: 4, placeholder: 'Describe the outcome you want.' });
        const confirmed = el('input', { type: 'checkbox' });
        const start = el('button', { type: 'button', class: 'btn btn-primary',
            onclick: async () => {
                if (!sameProject()) return;
                if (!confirmed.checked) { status.textContent = 'Review the initiative and confirm before starting.'; return; }
                if (!title.value.trim() || !goal.value.trim()) { status.textContent = 'Enter a title and intended outcome.'; return; }
                start.disabled = true;
                try {
                    const result = await api('/api/initiatives/create', { provider: provider.provider, title: title.value, goal: goal.value, teamWorkspace: true, confirmed: true });
                    if (sendResult && !result.deliveryError) await sendResult(result, 'initiative coordinator');
                    await open();
                    status.textContent = result.deliveryError ? `Initiative recorded, but delivery is uncertain: ${result.deliveryError} Reconcile the allocation before retrying.` :
                        result.sent ? 'Coordinator allocation requested. The initiative is not running until its owner claims it.' : 'No session received the request. Reconcile this allocation before retrying.';
                } catch (error) {
                    await open();
                    status.textContent = `${error.message} Check the initiative list before retrying.`;
                } finally { start.disabled = false; }
            },
        }, 'Request coordinator');
        const cards = initiatives.map(item => {
            const team = item.teamWorkspace || item.team?.length || item.teamProposal ? views.map(view => {
                if (!view.render) return el('p', { role: 'status' }, `${view.name} view unavailable: ${view.error}`);
                try {
                    return view.render({ el, api, initiative: item, provider, inventory, root: selectedRoot,
                        sameProject, refresh: open, status, sendResult, openDecisions, openBusinessPlan });
                } catch (error) {
                    return el('p', { role: 'status' }, `${view.name} view unavailable: ${error.message}`);
                }
            }) : [];
            const controls = el('div', { class: 'ecosystem-actions' });
            let ask = '';
            let businessPlan = '';
            let providerCapability = '';
            let specKit = '';
            if (item.owner && ['running', 'paused'].includes(item.state)) {
                const question = el('textarea', { maxlength: 4000, rows: 2, placeholder: 'Ask about this initiative' });
                const send = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
                    if (!sameProject()) return;
                    if (!question.value.trim()) { status.textContent = 'Enter a question for the coordinator.'; return; }
                    send.disabled = true;
                    try {
                        const result = await api('/api/initiatives/action', { id: item.id, revision: item.revision, action: 'ask', question: question.value });
                        if (sendResult) await sendResult(result, 'initiative question');
                        status.textContent = result.sent ? `${delivery(result)}; the answer is not yet available.` : 'No session received the question.';
                    } catch (error) { status.textContent = error.message; }
                    finally { send.disabled = false; }
                } }, 'Ask Chief of Staff');
                ask = el('div', {}, el('label', {}, 'Question for the coordinator', question), send);
            }
            if (item.owner && item.state === 'running' && inventory.businessPlan.targets?.length && inventory.businessPlan.commands?.length) {
                const target = el('select', {}, inventory.businessPlan.targets.map(plan => el('option', { value: plan.path }, plan.path)));
                const command = el('select', {}, inventory.businessPlan.commands.map(option => el('option', { value: option.id }, option.label)));
                const confirmed = el('input', { type: 'checkbox' });
                const request = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
                    if (!sameProject()) return;
                    if (!confirmed.checked) { status.textContent = 'Review the Business Plan action and confirm before requesting it.'; return; }
                    const selected = inventory.businessPlan.targets.find(plan => plan.path === target.value);
                    if (!selected) { status.textContent = 'Select a Business Plan graph.'; return; }
                    request.disabled = true;
                    try {
                        const result = await api('/api/initiatives/action', { id: item.id, revision: item.revision, action: 'business-plan',
                            commandId: command.value, graphPath: selected.path, graphRevision: selected.revision, confirmed: true });
                        if (sendResult) await sendResult(result, 'Business Plan action');
                        status.textContent = result.sent ? `${delivery(result)}; no action is verified yet.` : 'No session received the request.';
                    } catch (error) { status.textContent = error.message; }
                    finally { request.disabled = false; }
                } }, 'Request Business Plan action');
                businessPlan = el('details', {}, el('summary', {}, 'Business Plan action'),
                    el('p', {}, 'The coordinator checks the installed capability and graph before dispatch. Existing Business Plan gates remain authoritative.'),
                    el('label', {}, 'Graph', target), el('label', {}, 'Action', command),
                    el('label', {}, confirmed, ' I reviewed this action and graph.'), request);
            }
            if (item.owner && item.state === 'running' && item.provider === provider.provider && provider.capabilities.length) {
                const available = provider.capabilities.filter(capability => capability.revision);
                if (available.length) {
                    const selected = el('select', {}, available.map((capability, index) =>
                        el('option', { value: String(index) }, `${capability.name} · ${capability.scope} · ${capability.path}`)));
                    const confirmed = el('input', { type: 'checkbox' });
                    const request = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
                        if (!sameProject()) return;
                        if (!confirmed.checked) { status.textContent = 'Review the provider capability and confirm before requesting it.'; return; }
                        const capability = available.find((_, index) => String(index) === selected.value);
                        if (!capability) { status.textContent = 'Select an installed provider capability.'; return; }
                        request.disabled = true;
                        try {
                            const result = await api('/api/initiatives/action', { id: item.id, revision: item.revision, action: 'provider-capability',
                                capabilityId: capability.id, scope: capability.scope, path: capability.path,
                                capabilityRevision: capability.revision, confirmed: true });
                            if (sendResult) await sendResult(result, 'provider capability');
                            status.textContent = result.sent ? `${delivery(result)}; no action is verified yet.` : 'No session received the request.';
                        } catch (error) { status.textContent = error.message; }
                        finally { request.disabled = false; }
                    } }, 'Request provider capability');
                    providerCapability = el('details', {}, el('summary', {}, 'Choose a provider capability'),
                        el('p', {}, 'The entry file is revision-pinned; other provider resources are not. The coordinator verifies availability, prerequisites and side effects before dispatch.'),
                        el('label', {}, 'Installed capability', selected),
                        el('label', {}, confirmed, ' I reviewed this capability and scope.'), request);
                }
            }
            if (item.owner && item.state === 'running' && inventory.specKit?.specs?.some(spec => spec.commands.length)) {
                const choices = inventory.specKit.specs.flatMap(spec => spec.commands.map(command => ({ spec, command })));
                const selected = el('select', {}, choices.map((choice, index) =>
                    el('option', { value: String(index) }, `${choice.spec.title} · ${choice.spec.path} · ${choice.command}`)));
                const confirmed = el('input', { type: 'checkbox' });
                const request = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
                    if (!sameProject()) return;
                    if (!confirmed.checked) { status.textContent = 'Review the Spec Kit action and confirm before requesting it.'; return; }
                    const choice = choices.find((_, index) => String(index) === selected.value);
                    if (!choice) { status.textContent = 'Select a specification and action.'; return; }
                    request.disabled = true;
                    try {
                        const result = await api('/api/initiatives/action', { id: item.id, revision: item.revision, action: 'spec-kit',
                            specId: choice.spec.id, specPath: choice.spec.path, specRevision: choice.spec.revision,
                            commandId: choice.command, confirmed: true });
                        if (sendResult) await sendResult(result, 'Spec Kit action');
                        status.textContent = result.sent ? `${delivery(result)}; no action is verified yet.` : 'No session received the request.';
                    } catch (error) { status.textContent = error.message; }
                    finally { request.disabled = false; }
                } }, 'Request Spec Kit action');
                specKit = el('details', {}, el('summary', {}, 'Spec Kit action'),
                    el('p', {}, 'Review the specification in the board before confirming. Its bytes are revision-pinned; other documents, commands and hooks are not. Existing Spec Kit gates and run records remain authoritative.'),
                    el('label', {}, 'Specification and action', selected),
                    el('label', {}, confirmed, ' I reviewed this specification and action.'), request);
            }
            const actions = item.state === 'requested' ? [['refresh', 'Reconcile allocation']] :
                item.state === 'completed' && !item.completionCurrent ? [['reopen', 'Reopen for revalidation']] :
                ['stopped', 'completed'].includes(item.state) ? [] :
                    [['refresh', 'Reconcile'], ['health', 'Request health check'], [item.state === 'paused' ? 'resume' : 'pause', item.state === 'paused' ? 'Resume' : 'Pause'], ['stop', 'Stop safely']];
            if (item.state === 'running' && item.recommendation) actions.unshift(['recommendation', 'Request recommended action']);
            for (const [action, label] of actions) {
                controls.append(el('button', { type: 'button', class: 'btn btn-quiet', onclick: async event => {
                    if (!sameProject()) return;
                    const button = event.currentTarget;
                    button.disabled = true;
                    try {
                        const result = await api('/api/initiatives/action', { id: item.id, revision: item.revision, action });
                        if (sendResult) await sendResult(result, `initiative ${action}`);
                        status.textContent = result.sent ? `${delivery(result)}; waiting for the outcome.` : 'No session received the request.';
                    } catch (error) { status.textContent = error.message; }
                    finally { button.disabled = false; }
                } }, label));
            }
            const pending = (item.decisions ?? []).filter(decision => ['pending', 'answered', 'applying', 'stale'].includes(decision.status) ||
                (decision.status === 'acknowledged' && decision.sources?.some(source => source.state !== 'current'))).length;
            const archives = el('div', {});
            for (const archive of item.historyArchives ?? []) {
                const events = el('ul', {});
                const load = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
                    if (!sameProject()) return;
                    load.disabled = true;
                    try {
                        const query = new URLSearchParams({ id: item.id, archive });
                        const result = await api(`/api/initiatives/history?${query}`);
                        if (result.root !== root()) throw new Error('The repository changed. Refresh first.');
                        events.replaceChildren(...result.archive.history.map(entry => el('li', {}, `${entry.at} · ${entry.action}`)));
                    } catch (error) { status.textContent = error.message; }
                    finally { load.disabled = false; }
                } }, 'Load older history');
                archives.append(load, events);
            }
            function setupPreview(dispatch) {
                if (dispatch.category !== 'setup') return '';
                const decision = (item.decisions ?? []).find(entry => entry.id === dispatch.setupDecisionId);
                if (!decision?.setup) return el('p', {}, 'No reviewed setup preview recorded; reconcile this stage before starting or retrying.');
                const sourceChanged = decision.sources?.some(source => source.state !== 'current');
                const approval = sourceChanged ? 'Source changed or unavailable' :
                    decision.status === 'acknowledged' && decision.answer?.value === 'approve' ? 'Approved and acknowledged' :
                    decision.status === 'acknowledged' && decision.answer?.value === 'reject' ? 'Rejected' : `Decision ${decision.status}`;
                return el('details', {}, el('summary', {}, 'Reviewed setup preview'),
                    el('p', {}, `Approval: ${approval}`),
                    el('p', {}, 'Scope: ', decision.setup.scope || 'Unavailable'),
                    el('p', {}, 'Command: ', el('code', {}, decision.setup.command || 'Unavailable')),
                    el('p', {}, 'Affected locations: ', Array.isArray(decision.setup.affected) ? decision.setup.affected.join(', ') : 'Unavailable'),
                    el('p', {}, 'Expected side effects: ', decision.setup.effects || 'Unavailable'),
                    el('p', {}, 'Only cited sources are tracked. The coordinator must recheck other inputs and native permissions.'));
            }
            return el('li', { class: 'decision-row chief-initiative' }, el('h4', {}, item.title), el('p', {}, item.goal),
                el('p', {}, `Status: ${item.state}${item.state === 'completed' && !item.completionCurrent ? ' · Evidence, artifacts or decisions stale' : ''} · Provider: ${item.provider}`),
                item.route?.length ? el('p', {}, `Route: ${item.route.join(' → ')}`) : el('p', {}, 'Route not yet reported.'),
                item.owner && /^ghapp:\/\/sessions\/[a-f0-9-]{36}$/i.test(item.owner.url)
                    ? el('a', { href: item.owner.url }, `Open reported coordinator: ${item.owner.name}`) :
                    item.ownerRuntimeId ? el('p', {}, 'Coordinator runtime: ', el('code', {}, item.ownerRuntimeId), ' · App session link not verified.') :
                    item.allocation?.runtimeId ? el('p', {}, 'Allocated runtime awaiting claim: ', el('code', {}, item.allocation.runtimeId)) :
                    el('p', {}, 'Coordinator not yet claimed.'),
                item.detail ? el('p', {}, item.detail) : '',
                item.recommendation ? el('div', {}, el('h5', {}, 'Recommended next action'),
                    el('p', {}, item.recommendation.summary), el('p', {}, item.recommendation.rationale),
                    el('p', {}, 'Capability: ', el('code', {}, item.recommendation.capability))) : '',
                pending && openDecisions ? el('button', { type: 'button', class: 'btn btn-quiet', onclick: openDecisions }, `Review ${pending} decision${pending === 1 ? '' : 's'}`) : '',
                item.dispatches.length ? el('ul', {}, item.dispatches.map(dispatch => el('li', {},
                    `${dispatch.category === 'setup' ? `Setup · ${dispatch.stage}` : dispatch.capability}: ${dispatch.state === 'verified' ? 'reported verified' : dispatch.state}`,
                    dispatch.state === 'verified' ? (dispatch.evidenceCurrent ? ' · Evidence bytes match; result not independently verified' : ' · Evidence stale') : '',
                    dispatch.category === 'setup' && dispatch.state === 'verified' && !dispatch.evidenceCurrent ?
                        el('p', {}, 'Reconcile the actual installation before requesting a separately reviewed verification stage. This setup command will not be rerun.') : '',
                    dispatch.detail ? ` · ${dispatch.detail}` : '',
                    dispatch.session ? el('p', {}, `Reported ${dispatch.session.kind === 'runtime' ? 'runtime' : 'app session'}: `,
                        el('code', {}, dispatch.session.sessionId), ` · ${dispatch.session.name}`) : '',
                    setupPreview(dispatch),
                    dispatch.evidence ? el('details', {}, el('summary', {}, 'Evidence and command'),
                        el('p', {}, 'Evidence: ', el('code', {}, dispatch.evidence.path)),
                        el('p', {}, 'Command: ', el('code', {}, dispatch.evidence.command)),
                        el('p', {}, 'Revision: ', el('code', {}, dispatch.evidence.revision))) : '',
                    dispatch.reconciliation ? el('details', {}, el('summary', {}, 'Reconciliation'),
                        el('p', {}, dispatch.reconciliation.summary), el('p', {}, 'Evidence: ', el('code', {}, dispatch.reconciliation.path))) : '',
                    dispatch.replacedBy ? ' · Retried' : '',
                    (dispatch.state === 'failed' || (dispatch.state === 'verified' && !dispatch.evidenceCurrent && dispatch.category !== 'setup')) &&
                    !dispatch.replacedBy && item.state === 'running' ?
                        el('button', { type: 'button', class: 'btn btn-quiet', onclick: async event => {
                            if (!sameProject()) return;
                            const button = event.currentTarget;
                            button.disabled = true;
                            try {
                                const result = await api('/api/initiatives/action', { id: item.id, revision: item.revision, action: 'retry', dispatchId: dispatch.id });
                                if (sendResult) await sendResult(result, 'initiative retry');
                                status.textContent = result.sent ? `${delivery(result)}; the coordinator must reconcile the retry.` : 'No session received the retry request.';
                            } catch (error) { status.textContent = error.message; }
                            finally { button.disabled = false; }
                        } }, dispatch.state === 'verified' ? 'Request revalidation' : 'Request retry') : ''))) : el('p', {}, 'No dispatches reported.'),
                item.artifacts?.length ? el('div', {}, el('h5', {}, 'Referenced artifacts'), el('ul', {}, item.artifacts.map(artifact =>
                    el('li', {}, el('code', {}, artifact.path), ` · ${artifact.system} · ${artifact.role}`,
                        artifact.state === 'unavailable' ? ' · unavailable' : artifact.state === 'changed' ? ' · changed since assessment' :
                            artifact.inputs.some(input => input.state !== 'current') ? ' · input changed or unavailable' : ' · matches assessment')))) : '',
                item.history?.length ? el('div', {}, el('h5', {}, 'Recent history'), el('ul', {}, item.history.slice(-5).reverse().map(entry =>
                    el('li', {}, `${entry.at} · ${entry.action}`)))) : '',
                ...team, archives, ask, businessPlan, providerCapability, specKit,
                controls);
        });
        content.replaceChildren(...[
            el('section', {}, el('h3', {}, 'Initiatives'), cards.length ? el('ul', { class: 'decision-list' }, ...cards) : el('p', {}, 'No initiatives in this repository.'),
                el('h4', {}, 'Start an initiative'), el('div', { class: 'chief-form' }, el('label', {}, 'Title', title), el('label', {}, 'Intended outcome', goal)),
                el('p', {}, needsSetup ? 'The coordinator will inspect setup before starting team work. Installation requires a reviewed decision; this request changes no files.' :
                    'This requests a dedicated coordinator. Provider setup and session ownership must be verified before work starts.'),
                el('label', {}, confirmed, ' I reviewed the goal and request a coordinator.'), el('div', { class: 'ecosystem-actions' }, start)),
            el('section', {}, el('h3', {}, 'BMAD'), el('p', {}, statusLabels[provider.status] ?? 'Unknown status'),
                el('p', {}, provider.note),
                provider.copilot?.state === 'observed' ? el('div', {}, el('h4', {}, 'Copilot CLI plugins'),
                    el('p', {}, `BMAD marketplace: ${provider.copilot.marketplace}`),
                    el('ul', {}, provider.copilot.plugins.map(plugin => el('li', {}, `${plugin.name}: ${plugin.state}`))),
                    provider.copilot.plan?.state === 'blocked' ? el('p', { role: 'status' }, provider.copilot.plan.reason) :
                        provider.copilot.plan ? el('p', {}, 'Next setup stage: ', el('code', {}, provider.copilot.plan.command)) : null,
                    el('p', {}, 'This is the canvas host CLI inventory, not proof that this session loaded the skills or that project setup is complete.')) :
                    provider.copilot ? el('p', { role: 'status' }, provider.copilot.reason) : null,
                provider.scopeWarning ? el('p', {}, 'Project and user installations are both present; skills may shadow one another.') : null,
                el('div', {}, el('p', {}, 'Request setup for the selected project. The coordinator reviews each required installation or repair stage before changing anything.'),
                    el('details', {}, el('summary', {}, 'Setup scope and prerequisites'),
                        el('p', {}, 'Target project: ', el('code', {}, selectedRoot)),
                        el('p', {}, 'The official provider documents Node.js 22 or later, npm, Git and uv as prerequisites; this assessment has not checked them.'),
                        el('p', {}, 'Project skills and _bmad configuration may be affected. The coordinator must inspect the actual installation and preview exact files and changes before asking for approval.'),
                        el('p', {}, 'Existing project and personal settings must be preserved. Optional modules, migrations and upgrades are not authorized by this assessment.'),
                        el('a', { href: 'https://docs.bmad-method.org/start/install-bmad/', target: '_blank', rel: 'noopener noreferrer' }, 'Official installation guidance')),
                    el('label', {}, setupConfirmed, ' I request a setup assessment.'), el('div', { class: 'ecosystem-actions' }, setup))),
            el('section', {}, el('h3', {}, 'Project capabilities'),
                el('p', {}, `Business Plans: ${inventory.businessPlan.count}`),
                openBusinessPlan ? el('button', { type: 'button', class: 'btn btn-quiet', onclick: openBusinessPlan }, 'Open Business Plan') : '',
                inventory.businessPlan.targetIssues?.length ? el('ul', { role: 'status' }, inventory.businessPlan.targetIssues.map(issue =>
                    el('li', {}, el('code', {}, issue.path), `: ${issue.message}`))) : '',
                inventory.specKit?.issues?.length ? el('ul', { role: 'status' }, inventory.specKit.issues.map(issue =>
                    el('li', {}, el('code', {}, issue.path), `: ${issue.message}`))) : '',
                inventory.discoveryWarning ? el('p', { role: 'status' }, inventory.discoveryWarning) : '',
                el('ul', {}, inventory.packages.flatMap(group => group.installed.map(item =>
                    el('li', {}, `${group.kind}: ${item.id}${item.version ? ` · ${item.version}` : ''}${item.enabled ? '' : ' · disabled'}`)))),
                el('p', {}, 'Installed package records identify available integrations; they do not prove an action can run.')),
            issues.length ? el('section', {}, el('h3', {}, 'Inspection issues'), el('ul', {}, ...issues)) : null,
            el('section', {}, el('h3', {}, `Modules (${modules.length})`), modules.length ? el('ul', {}, ...modules) : el('p', {}, 'No module records detected.')),
            el('section', {}, el('h3', {}, `Capabilities (${skills.length})`), skills.length ? el('ul', {}, ...skills) : el('p', {}, 'No BMAD skills detected.')),
            el('p', {}, 'Provider discovery is read-only. Setup changes require a coordinator assessment and a reviewed decision.'),
        ].filter(Boolean));
    }

    async function open() {
        const selectedRoot = root();
        const current = ++request;
        content.replaceChildren();
        if (!selectedRoot) {
            status.textContent = 'Select a repository before inspecting capabilities.';
            refresh.disabled = false;
            return;
        }
        status.textContent = 'Inspecting installed capabilities…';
        refresh.disabled = true;
        try {
            const [result, records, inventory, ...loaded] = await Promise.all([
                api('/api/orchestration/providers'), api('/api/initiatives'), api('/api/orchestration/capabilities'),
                ...teamViews.map(async ([name, load]) => {
                    try {
                        const module = await load();
                        if (typeof module.renderTeamView !== 'function') throw new Error('View does not export renderTeamView.');
                        return { name, render: module.renderTeamView };
                    } catch (error) {
                        return { name, error: error.message };
                    }
                }),
            ]);
            if (request !== current || root() !== selectedRoot || result.root !== selectedRoot || records.root !== selectedRoot || inventory.root !== selectedRoot) return;
            render(result.providers[0], records.initiatives, inventory, selectedRoot, loaded);
            status.textContent = '';
        } catch (error) {
            if (request === current && root() === selectedRoot) status.textContent = `Unable to inspect capabilities: ${error.message}`;
        } finally {
            if (request === current) refresh.disabled = false;
        }
    }

    return { open, noticeChange: () => { status.textContent = 'Initiative records changed. Refresh to see the latest state.'; } };
}

function sameMember(a, b) {
    return a?.provider === b?.provider && a?.scope === b?.scope &&
        a?.modulePath === b?.modulePath && a?.id === b?.id;
}

export function renderTeamView({ el, api, initiative, root, sameProject, openDecisions, openBusinessPlan }) {
    const decisions = initiative.decisions ?? [];
    const artifacts = initiative.artifacts ?? [];
    return el('section', { class: 'board-subsection' }, el('h5', {}, 'Team decisions and outputs'),
        el('p', { class: 'board-muted' }, 'Answers and acknowledgements have separate states. Decisions do not grant native permissions or unrelated approvals.'),
        decisions.length ? el('ul', {}, decisions.map(decision => {
            const dispatch = (initiative.dispatches ?? []).find(item => item.id === decision.dispatchId);
            const member = (initiative.team ?? []).find(item => sameMember(item.identity, dispatch?.member));
            return el('li', {}, `${decision.question || decision.title || 'Decision'} · ${decision.status}`,
                dispatch ? el('p', {}, `Affected work: ${dispatch.summary}${member ? ` · ${member.name}` : ''}`) : '',
                decision.context ? el('p', {}, decision.context) : '');
        })) : el('p', {}, 'No team decisions recorded.'),
        decisions.length && openDecisions ? el('button', { type: 'button', class: 'btn btn-quiet', onclick: openDecisions }, 'Open Decisions') : '',
        artifacts.length ? el('ul', {}, artifacts.map(artifact => {
            const content = el('div', {});
            const open = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
                if (!sameProject()) return;
                open.disabled = true;
                try {
                    const query = new URLSearchParams({ id: initiative.id, path: artifact.path });
                    const result = await api(`/api/initiatives/artifact?${query}`);
                    if (!sameProject() || result.root !== root) return;
                    content.replaceChildren(el('p', {}, `Current file: ${result.artifact.state}`),
                        el('pre', { tabindex: 0 }, result.artifact.text));
                } catch (error) { content.replaceChildren(el('p', { role: 'status' }, `Artifact unavailable: ${error.message}`)); }
                finally { open.disabled = false; }
            } }, 'Open artifact');
            return el('li', {}, el('code', {}, artifact.path), ` · ${artifact.system} · ${artifact.role} · ${artifact.state}`,
                (artifact.inputs ?? []).some(input => input.state !== 'current') ? ' · input changed or unavailable' : '',
                open, content);
        })) : el('p', {}, 'No linked artifacts recorded.'),
        artifacts.some(artifact => artifact.system === 'business-plan') && openBusinessPlan ?
            el('button', { type: 'button', class: 'btn btn-quiet', onclick: openBusinessPlan }, 'Open Business Plan workspace') : '');
}

function sameMember(a, b) {
    return a?.provider === b?.provider && a?.scope === b?.scope &&
        a?.modulePath === b?.modulePath && a?.id === b?.id;
}

export function renderTeamView({ el, initiative, provider, openDecisions }) {
    const members = initiative.team ?? [];
    const discovered = (provider.modules ?? []).flatMap(module => module.agents ?? []);
    return el('section', { class: 'board-subsection' },
        el('h5', {}, 'Team activity'),
        el('p', { class: 'board-muted' }, 'States are reported by the coordinator, not live session observations.'),
        members.length ? el('div', { class: 'team-grid' }, members.map(member => {
            const agent = discovered.find(candidate => sameMember(candidate.identity, member.identity));
            const available = agent?.available && agent.capability?.revision === member.capability?.revision;
            const dispatches = initiative.dispatches.filter(dispatch => sameMember(dispatch.member, member.identity));
            const decisions = (initiative.decisions ?? []).filter(decision =>
                ['pending', 'answered', 'applying', 'stale'].includes(decision.status) &&
                (!decision.dispatchId || dispatches.some(dispatch => dispatch.id === decision.dispatchId)));
            return el('article', { class: 'team-card' },
                el('h5', {}, member.name || member.identity.id),
                el('p', {}, member.title || 'Role not reported'),
                el('p', {}, member.status === 'removed' ? 'Removed from team' : available ? 'Provider member available' : 'Provider member unavailable or changed'),
                initiative.state === 'paused' ? el('p', {}, 'Initiative paused; assignment states are the last reported states.') : '',
                dispatches.length ? el('ul', {}, dispatches.map(dispatch => el('li', {},
                    el('strong', {}, dispatch.summary), ` · ${dispatch.state === 'verified' ? 'reported verified' : dispatch.state}`,
                    dispatch.state === 'verified' ? dispatch.evidenceCurrent ? ' · Evidence bytes match' : ' · Evidence stale or unavailable' : '',
                    dispatch.detail ? el('p', {}, dispatch.detail) : ''))) : el('p', {}, 'No assignment reported.'),
                decisions.length ? el('p', {}, `${decisions.length} decision${decisions.length === 1 ? '' : 's'} need attention.`) : '',
                decisions.length && openDecisions ? el('button', { type: 'button', class: 'btn btn-quiet', onclick: openDecisions }, 'Open Decisions') : '');
        })) : el('p', {}, 'No team members have been selected.'));
}

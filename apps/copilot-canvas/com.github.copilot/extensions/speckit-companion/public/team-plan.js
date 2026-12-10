function sameMember(a, b) {
    return a?.provider === b?.provider && a?.scope === b?.scope &&
        a?.modulePath === b?.modulePath && a?.id === b?.id;
}

export function renderTeamView({ el, initiative, openDecisions }) {
    const proposal = initiative.teamProposal;
    if (!proposal) return el('section', { class: 'board-subsection' },
        el('h5', {}, 'Team plan'), el('p', {}, 'The coordinator has not proposed a team plan yet.'));
    const decision = (initiative.decisions ?? []).find(item => item.id === proposal.decisionId);
    const status = !decision ? 'Decision unavailable' :
        decision.status === 'pending' ? 'Awaiting review' :
            decision.status === 'acknowledged' && decision.answer?.value === 'approve' ? 'Approved and acknowledged' :
                decision.status === 'acknowledged' ? 'Not approved' : `Decision ${decision.status}`;
    return el('section', { class: 'board-subsection' },
        el('h5', {}, 'Team plan'), el('p', {}, proposal.summary),
        el('p', {}, `Status: ${status}`),
        el('ul', {}, proposal.assignments.map(assignment => {
            const member = (initiative.team ?? []).find(entry => sameMember(entry.identity, assignment.member));
            return el('li', {}, el('strong', {}, member?.name ?? assignment.member.id),
                member?.title ? ` · ${member.title}` : '', ` · ${assignment.member.scope}`,
                el('p', {}, assignment.summary), el('p', {}, 'Capability: ', el('code', {}, assignment.capability)));
        })),
        openDecisions && decision ? el('button', { type: 'button', class: 'btn btn-quiet', onclick: openDecisions }, 'Review team plan') : '',
        el('p', { class: 'board-muted' }, 'A plan approval does not grant other approvals or native permissions.'));
}

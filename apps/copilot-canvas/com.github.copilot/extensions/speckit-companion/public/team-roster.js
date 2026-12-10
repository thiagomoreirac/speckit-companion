function sameMember(a, b) {
    return a?.provider === b?.provider && a?.scope === b?.scope &&
        a?.modulePath === b?.modulePath && a?.id === b?.id;
}

export function renderTeamView({ el, api, initiative, provider, sameProject, refresh, status }) {
    const agents = (provider.modules ?? []).flatMap(module => module.agents ?? []);
    const members = initiative.team ?? [];
    const editable = initiative.owner && ['running', 'paused'].includes(initiative.state);
    const missing = members.filter(member => member.status === 'active' &&
        !agents.some(agent => sameMember(agent.identity, member.identity) && agent.available &&
            agent.capability?.revision === member.capability?.revision));
    return el('section', { class: 'board-subsection' },
        el('h5', {}, 'Available team members'),
        el('p', { class: 'board-muted' }, 'Adding a member does not start work. Assignments require an approved plan.'),
        agents.length ? el('div', { class: 'team-grid' }, agents.map(agent => {
            const active = members.some(member => member.status === 'active' && sameMember(agent.identity, member.identity));
            const add = el('button', { type: 'button', class: 'btn btn-quiet', disabled: !editable || active || !agent.available,
                onclick: async () => {
                    if (!sameProject()) return;
                    add.disabled = true;
                    try {
                        await api('/api/initiatives/team', { id: initiative.id, revision: initiative.revision,
                            action: 'add', member: agent.identity });
                        if (!sameProject()) return;
                        await refresh();
                        status.textContent = 'Member added. No assignment was started.';
                    } catch (error) {
                        status.textContent = `Unable to add member: ${error.message} Refresh before retrying.`;
                    } finally { add.disabled = false; }
                } }, active ? 'On team' : 'Add to team');
            return el('article', { class: 'team-card' }, el('strong', {}, agent.name || agent.identity.id),
                el('p', {}, agent.title || 'Role not reported'),
                el('p', {}, `${agent.identity.provider} · ${agent.identity.scope} · ${agent.identity.id}`),
                el('p', {}, el('code', {}, agent.identity.modulePath)),
                el('p', {}, agent.available ? 'Available' : 'Unavailable or ambiguous'), add);
        })) : el('p', {}, 'No provider members were discovered in this project.'),
        missing.length ? el('div', {}, el('h5', {}, 'Unavailable or changed team members'),
            missing.map(member => el('p', {}, `${member.name || member.identity.id} · unavailable or changed · `,
                el('code', {}, member.identity.modulePath), member.preference ? ` · Saved guidance: ${member.preference.value}` : ''))) : '');
}

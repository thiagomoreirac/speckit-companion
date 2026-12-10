function sameMember(a, b) {
    return a?.provider === b?.provider && a?.scope === b?.scope &&
        a?.modulePath === b?.modulePath && a?.id === b?.id;
}

export function renderTeamView({ el, api, initiative, sameProject, refresh, status, sendResult }) {
    const activeStates = ['queued', 'allocated', 'running', 'blocked', 'uncertain'];
    const work = (initiative.dispatches ?? []).filter(item => activeStates.includes(item.state));
    const uncertain = (initiative.instructions ?? []).filter(item => ['requested', 'uncertain'].includes(item.state));
    const request = el('button', { type: 'button', class: 'btn btn-quiet', disabled: !initiative.owner,
        onclick: async () => {
            if (!sameProject()) return;
            request.disabled = true;
            try {
                const result = await api('/api/initiatives/action', { id: initiative.id, revision: initiative.revision, action: 'refresh' });
                if (sendResult) await sendResult(result, 'initiative reconciliation');
                status.textContent = result.sent ? 'Reconciliation requested; outcomes are not yet confirmed.' :
                    'No session received the reconciliation request. Check the coordinator before retrying.';
            } catch (error) { status.textContent = `Unable to request reconciliation: ${error.message}`; }
            finally { request.disabled = false; }
        } }, 'Request reconciliation');
    return el('section', { class: 'board-subsection' }, el('h5', {}, 'Recovery and team changes'),
        el('p', {}, `Initiative: ${initiative.state}. Assignment states below are last reported, not live confirmation.`),
        work.length ? el('ul', {}, work.map(item => el('li', {}, `${item.summary} · ${item.state}`,
            item.evidence ? el('p', {}, 'Evidence: ', el('code', {}, item.evidence.path)) : ''))) :
            el('p', {}, 'No active or uncertain assignments reported.'),
        uncertain.length ? el('div', {}, el('p', {}, 'Reconcile these instructions before retrying or sending another.'),
            el('ul', {}, uncertain.map(item => el('li', {}, `${item.text} · ${item.state}`)))) : '',
        work.some(item => item.state === 'uncertain') || uncertain.length ? request : '',
        ...(initiative.team ?? []).filter(member => member.status === 'active').map(member => {
            const affected = work.filter(item => sameMember(item.member, member.identity));
            const confirm = el('input', { type: 'checkbox', name: 'confirm-removal' });
            const remove = el('button', { type: 'button', class: 'btn btn-quiet',
                disabled: !initiative.owner || !['running', 'paused'].includes(initiative.state),
                onclick: async () => {
                    if (!sameProject()) return;
                    if (!confirm.checked) { status.textContent = 'Review the affected work and confirm removal.'; return; }
                    remove.disabled = true;
                    try {
                        await api('/api/initiatives/team', { id: initiative.id, revision: initiative.revision,
                            action: 'remove', member: member.identity, confirmed: true });
                        if (!sameProject()) return;
                        await refresh();
                        status.textContent = 'Member removed from the team. Existing assignments were not stopped.';
                    } catch (error) { status.textContent = `Unable to remove member: ${error.message} Refresh before retrying.`; }
                    finally { remove.disabled = false; }
                } }, 'Remove member');
            return el('div', { class: 'team-card' }, el('strong', {}, member.name || member.identity.id),
                affected.length ? el('p', {}, `Affected work: ${affected.map(item => `${item.summary} (${item.state})`).join(', ')}`) :
                    el('p', {}, 'No active work reported for this member.'),
                el('p', {}, 'Removing a member does not stop existing assignments or erase their history.'),
                el('label', {}, confirm, ' I reviewed the affected work.'), remove);
        }));
}

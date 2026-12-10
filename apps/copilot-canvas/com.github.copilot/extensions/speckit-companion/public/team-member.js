function sameMember(a, b) {
    return a?.provider === b?.provider && a?.scope === b?.scope &&
        a?.modulePath === b?.modulePath && a?.id === b?.id;
}

export function renderTeamView({ el, api, initiative, root: initiativeRoot, sameProject, refresh, status }) {
    return el('section', { class: 'board-subsection' }, el('h5', {}, 'Team members'),
        ...(initiative.team ?? []).map(member => {
            const assignments = initiative.dispatches.filter(item => sameMember(item.member, member.identity));
            const instructions = (initiative.instructions ?? []).filter(item => sameMember(item.member, member.identity));
            const guidance = el('textarea', { name: 'guidance', maxlength: 2000, rows: 2 });
            guidance.value = member.preference?.value ?? '';
            const saveGuidance = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
                if (!sameProject()) return;
                saveGuidance.disabled = true;
                try {
                    await api('/api/initiatives/team', { id: initiative.id, revision: initiative.revision,
                        action: 'preference', member: member.identity, key: 'workingGuidance', value: guidance.value });
                    await refresh();
                    status.textContent = 'Working guidance saved for future assignments.';
                } catch (error) { status.textContent = `${error.message} Refresh before trying again.`; }
                finally { saveGuidance.disabled = false; }
            } }, 'Save working guidance');
            const text = el('textarea', { name: 'instruction', maxlength: 4000, rows: 3 });
            const eligible = assignments.filter(item => ['allocated', 'running', 'blocked'].includes(item.state));
            const scope = el('select', { name: 'scope' }, el('option', { value: 'future' }, 'Future assignments'),
                ...eligible.map(item => el('option', { value: `assignment:${item.id}` }, `Assignment: ${item.summary}`)));
            scope.value = 'future';
            const saveInstruction = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
                if (!sameProject()) return;
                if (!text.value?.trim()) { status.textContent = 'Enter an instruction before saving.'; return; }
                const assignment = eligible.find(item => `assignment:${item.id}` === scope.value);
                if (scope.value !== 'future' && !assignment) { status.textContent = 'Select an available instruction scope.'; return; }
                saveInstruction.disabled = true;
                try {
                    const result = await api('/api/initiatives/team', { id: initiative.id, revision: initiative.revision,
                        action: 'instruction', member: member.identity, scope: assignment ? 'assignment' : 'future',
                        ...(assignment ? { dispatchId: assignment.id } : {}), text: text.value });
                    await refresh();
                    const saved = result.initiative?.instructions?.at(-1);
                    status.textContent = result.deliveryError ? `Instruction saved; delivery is uncertain: ${result.deliveryError}` :
                        saved?.state === 'acknowledged' ? 'The coordinator acknowledged the instruction.' :
                            saved?.state === 'uncertain' ? 'Instruction saved; delivery is uncertain. Reconcile before sending another.' :
                            saved?.state === 'failed' ? 'Instruction saved, but no coordinator received it.' :
                                saved?.state === 'delivered' ? 'Instruction delivered to the coordinator; application is not yet confirmed.' :
                                assignment ? 'Instruction delivered to the coordinator; application is not yet confirmed.' :
                                    'Instruction saved for future assignments.';
                } catch (error) { status.textContent = `${error.message} Refresh before trying again.`; }
                finally { saveInstruction.disabled = false; }
            } }, 'Save instruction');
            const canEdit = member.status === 'active' && initiative.owner && ['running', 'paused'].includes(initiative.state);
            function evidenceView(item) {
                if (!item.evidence) return '';
                const content = el('div', {});
                const button = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
                    if (!sameProject()) return;
                    button.disabled = true;
                    try {
                        const query = new URLSearchParams({ id: initiative.id, dispatchId: item.id });
                        const result = await api(`/api/initiatives/evidence?${query}`);
                        if (!sameProject() || result.root !== undefined && result.root !== initiativeRoot) return;
                        content.replaceChildren(el('p', {}, result.evidence.current ? 'Evidence bytes match the recorded file.' :
                            'Evidence changed since it was recorded.'), el('pre', {}, result.evidence.text));
                    } catch (error) { content.replaceChildren(el('p', { role: 'status' }, `Evidence unavailable: ${error.message}`)); }
                    finally { button.disabled = false; }
                } }, 'Open evidence');
                return el('div', {}, el('p', {}, 'Evidence: ', el('code', {}, item.evidence.path),
                    item.evidenceCurrent ? ' · bytes match' : ' · stale or unavailable'), button, content);
            }
            return el('details', { class: 'team-card' },
                el('summary', {}, `${member.name || member.identity.id} · ${member.title || 'Role not reported'}`),
                el('p', {}, `Provider: ${member.identity.provider} · ${member.identity.scope}`),
                el('p', {}, 'Module: ', el('code', {}, member.identity.modulePath)),
                el('h5', {}, 'Assignments'),
                assignments.length ? el('ul', {}, assignments.map(item => el('li', {}, `${item.summary} · ${item.state}`,
                    item.detail ? el('p', {}, item.detail) : '',
                    item.session?.url && /^ghapp:\/\/sessions\/[a-f0-9-]{36}$/i.test(item.session.url) &&
                        item.session.url === `ghapp://sessions/${item.session.sessionId}` ?
                        el('p', {}, el('a', { href: item.session.url }, `Open ${item.session.name}`)) : '',
                    evidenceView(item)))) : el('p', {}, 'No assignments reported.'),
                el('h5', {}, 'Recent activity'),
                el('ul', {}, (initiative.history ?? []).filter(entry => sameMember(entry.member, member.identity) ||
                    assignments.some(item => item.id === entry.dispatchId) ||
                    instructions.some(item => item.id === entry.instructionId)).slice(-5).reverse()
                    .map(entry => el('li', {}, `${entry.at} · ${entry.action}`))),
                el('h5', {}, 'Working guidance'),
                el('p', {}, member.preference ? `Effective source: ${member.preference.source} · Scope: ${member.preference.scope}` :
                    'Effective source: no user override · Scope: initiative'),
                el('p', { class: 'board-muted' }, 'Included in later eligible assignments; it does not change installed provider settings or active work.'),
                canEdit ? el('div', { class: 'team-form' }, el('label', {}, 'Working guidance', guidance), saveGuidance) : el('p', {}, 'Editing is unavailable for this member.'),
                el('h5', {}, 'Instructions'),
                instructions.length ? el('ul', {}, instructions.map(item => el('li', {}, item.text,
                    ` · ${item.scope} · ${item.state}`, item.outcome ? el('p', {}, item.outcome) : '',
                    ['requested', 'uncertain'].includes(item.state) ? el('p', {}, 'Reconcile before sending another instruction.') : ''))) : el('p', {}, 'No instructions recorded.'),
                canEdit ? el('div', { class: 'team-form' }, el('label', {}, 'Instruction', text),
                    el('label', {}, 'Scope', scope), saveInstruction) : '');
        }));
}

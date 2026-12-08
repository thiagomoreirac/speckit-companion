const labels = {
    pending: 'Needs your answer', dispatching: 'Answer saved; delivery not yet confirmed',
    sent: 'Answer sent; waiting for the command to resume', resumed: 'Answer applied',
    blocked: 'Answer saved; not delivered', uncertain: 'Delivery uncertain; check the owning session',
    stale: 'Document changed; a fresh request is needed',
};

export function createInputQueue({ api, el, panel, toggle, root }) {
    let selected = null;
    let generation = 0;
    let detailGeneration = 0;
    let detailKey = null;
    let loadedRoot = null;
    const drafts = new Map();
    const heading = el('h2', { id: 'input-heading', tabindex: '-1' }, 'Needs your input');
    const status = el('p', { role: 'status', 'aria-live': 'polite' });
    const list = el('nav', { class: 'input-list', 'aria-label': 'Companion requests' });
    const detail = el('section', { class: 'input-detail', 'aria-label': 'Selected request' });
    panel.replaceChildren(el('header', { class: 'settings-heading' }, heading,
        el('button', { class: 'btn btn-quiet', type: 'button', onclick: () => refresh(true) }, 'Refresh requests')),
    el('p', {}, 'Your decisions pause Companion work. Automated checks remain evidence; permissions and authentication use native host approvals.'),
    status, el('div', { class: 'input-layout' }, list, detail));

    async function show(row, expectedGeneration) {
        try {
            const request = await api(`/api/input-request?spec=${encodeURIComponent(row.spec)}&id=${encodeURIComponent(row.id)}`);
            if (expectedGeneration !== detailGeneration || selected !== row.id) return;
            const key = JSON.stringify([root(), request.id, request.version]);
            const draft = drafts.get(key) ?? { choice: '', note: '' };
            drafts.set(key, draft);
            const message = el('p', { role: 'status', 'aria-live': 'polite' }, request.unavailable ?? request.error ?? labels[request.status]);
            const body = el('div', {}, el('h3', {}, request.title),
                el('p', { class: 'input-identity' }, request.spec, ' · ', request.runId),
                el('p', {}, request.question),
                request.explanation && el('p', { class: 'input-explanation' }, request.explanation), message);
            if (request.answer) {
                body.append(el('p', {}, el('strong', {}, 'Your answer: '),
                    request.options.find(option => option.value === request.answer.choice)?.label ?? 'Something else',
                    request.answer.note && ` - ${request.answer.note}`));
            }
            if (request.outcome) body.append(el('p', {}, el('strong', {}, 'Command outcome: '), request.outcome));
            if (request.status === 'stale' && request.owned && !request.supersededBy) {
                const refreshStatus = request.refresh?.status;
                const button = el('button', { class: 'btn btn-primary', type: 'button',
                    disabled: refreshStatus && refreshStatus !== 'blocked', onclick: async () => {
                        button.disabled = true;
                        try {
                            await api('/api/input-request/refresh', { spec: request.spec, id: request.id, version: request.version, confirmed: true });
                            await refresh(true);
                        } catch (error) { message.textContent = error.message; button.disabled = false; }
                    } }, refreshStatus === 'blocked' ? 'Retry requesting fresh review' : 'Request fresh review');
                body.append(button);
                if (request.refresh) body.append(el('p', { role: 'status' }, request.refresh.error ??
                    (refreshStatus === 'sent' ? 'Fresh review requested; waiting for the command.' : 'Fresh-review delivery is not yet confirmed.')));
            }
            if (request.actionable && request.status === 'pending') {
                const options = [...request.options, ...(request.kind === 'clarification' ? [{ value: 'custom', label: 'Something else' }] : [])];
                const fieldset = el('fieldset', { class: 'input-choices' }, el('legend', {}, 'Choose your response'));
                for (const option of options) {
                    const radio = el('input', { type: 'radio', name: 'input-choice', value: option.value, required: true,
                        onchange: () => { draft.choice = option.value; } });
                    radio.checked = draft.choice === option.value;
                    fieldset.append(el('label', {}, radio, el('span', {}, option.label,
                        request.recommended === option.value && el('strong', {}, ' (recommended)'),
                        option.description && el('span', { class: 'input-tradeoff' }, option.description))));
                }
                const note = el('textarea', { rows: 3, maxlength: 4000, 'aria-label': 'Your answer or requested changes',
                    oninput: event => { draft.note = event.target.value; } });
                note.value = draft.note;
                const submit = el('button', { type: 'submit', class: 'btn btn-primary' }, request.kind === 'clarification' ? 'Send answer and continue' : 'Submit review and continue');
                const form = el('form', { onsubmit: async event => {
                    event.preventDefault();
                    submit.disabled = true;
                    message.textContent = 'Saving your answer...';
                    try {
                        const result = await api('/api/input-request/answer', { spec: request.spec, id: request.id,
                            version: request.version, choice: draft.choice, note: draft.note, confirmed: true });
                        message.textContent = labels[result.status];
                        await refresh(true);
                    } catch (error) {
                        message.textContent = error.message;
                        submit.disabled = false;
                        await refresh();
                    }
                } }, fieldset, el('label', {}, 'Your answer or requested changes', note),
                el('p', {}, 'Add a note for Something else or Request changes. Approval applies only to these document revisions.'), submit);
                body.append(form);
            }
            if (request.actionable && request.status === 'blocked') {
                const retry = el('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
                    retry.disabled = true;
                    try {
                        await api('/api/input-request/answer', { spec: request.spec, id: request.id, version: request.version, confirmed: true });
                        await refresh(true);
                    } catch (error) { message.textContent = error.message; retry.disabled = false; }
                } }, 'Retry sending saved answer');
                body.append(retry);
            }
            for (const evidence of request.evidence) {
                body.append(el('details', { class: 'input-evidence', open: request.kind !== 'clarification' },
                    el('summary', {}, `Review ${evidence.name}`), el('pre', {}, evidence.content)));
            }
            detail.replaceChildren(body);
        } catch (error) {
            if (expectedGeneration === detailGeneration) detail.replaceChildren(el('p', { role: 'alert' }, error.message));
        }
    }

    async function refresh(force = false) {
        const mine = ++generation;
        const expectedRoot = root();
        try {
            const inbox = await api('/api/input-requests');
            if (mine !== generation || root() !== expectedRoot) return;
            if (loadedRoot !== expectedRoot) { selected = null; detailKey = null; loadedRoot = expectedRoot; detailGeneration++; }
            const visible = inbox.items.filter(row => !row.supersededBy);
            const pending = visible.filter(row => row.status !== 'resumed');
            toggle.textContent = pending.length ? `Needs your input (${pending.length})` : 'Needs your input';
            status.textContent = inbox.errors.length
                ? inbox.errors.map(row => `${row.spec}: ${row.error}`).join(' ')
                : pending.length ? `${pending.length} request${pending.length === 1 ? '' : 's'} awaiting an answer or command resumption.` : 'No requests need your input.';
            if (panel.hidden) return;
            if (!visible.some(row => row.id === selected)) selected = pending[0]?.id ?? visible.at(-1)?.id ?? null;
            list.replaceChildren(...[...pending, ...visible.filter(row => row.status === 'resumed')].map(row =>
                el('button', { class: 'btn btn-quiet', type: 'button', 'aria-pressed': String(row.id === selected),
                    onclick: () => { selected = row.id; detailKey = null; refresh(true); } },
                el('strong', {}, row.title), el('span', {}, row.spec), el('span', {}, labels[row.status]))));
            const row = inbox.items.find(row => row.id === selected);
            if (!row) { detail.replaceChildren(el('p', {}, 'Companion questions and required spec/plan reviews appear here when a command pauses.')); return; }
            const nextKey = JSON.stringify([expectedRoot, row]);
            if (force || detailKey !== nextKey) {
                detailKey = nextKey;
                await show(row, ++detailGeneration);
            }
        } catch (error) {
            if (mine === generation) {
                status.textContent = `Cannot load requests: ${error.message}`;
                toggle.textContent = 'Needs your input - unavailable';
            }
        }
    }
    return { refresh, open: () => { refresh(true); heading.focus(); } };
}

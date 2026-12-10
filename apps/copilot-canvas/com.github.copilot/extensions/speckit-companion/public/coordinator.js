const stateLabels = {
    queued: 'Queued', running: 'Running', blocked: 'Blocked', 'awaiting-approval': 'Needs approval',
    'awaiting-validation': 'Needs validation', verified: 'Verified', failed: 'Failed', untracked: 'Not individually tracked',
};

export function createCoordinatorPage({ api, el, panel, root, sendResult, openSpec }) {
    let model, request = 0, mode = 'execution', selected = null, dirty = false;
    let scopeDraft = null, scopeRoot = null, scopeEdited = false;
    const status = el('p', { role: 'status', class: 'coordinator-status' });
    const content = el('div', {});
    const refresh = el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => open() }, 'Refresh records');
    const discard = el('button', { type: 'button', class: 'btn btn-quiet', onclick: async () => {
        discard.disabled = true; content.inert = true;
        try { await open(undefined, { discardEdits: true }); }
        finally { discard.disabled = false; content.inert = false; }
    } }, 'Discard edits and reload');
    const executionTab = el('button', { type: 'button', class: 'btn btn-quiet', 'aria-pressed': 'true',
        onclick: () => { if (dirty) { status.textContent = 'Save your policy edits or reload before switching views.'; return; } mode = 'execution'; render(); } }, 'Execution graph');
    const policyTab = el('button', { type: 'button', class: 'btn btn-quiet', 'aria-pressed': 'false',
        onclick: () => { if (mode === 'policy') return; request++; refresh.disabled = false; mode = 'policy'; render(); } }, 'Configure policy');
    const scopeTab = el('button', { type: 'button', class: 'btn btn-quiet', 'aria-pressed': 'false',
        onclick: () => { if (dirty) { status.textContent = 'Save your policy edits or reload before switching views.'; return; } mode = 'scope'; render(); } }, 'Scope');
    panel.append(el('div', { class: 'ecosystem-panel coordinator-page' },
        el('header', { class: 'board-heading' }, el('div', {},
            el('h2', { tabindex: -1 }, 'Multi-spec coordinator'),
            el('p', {}, 'One owner, explicit dependencies, evidence before readiness.')), el('div', { class: 'ecosystem-actions' }, refresh, discard)),
        el('nav', { class: 'ecosystem-actions coordinator-view-tabs', 'aria-label': 'Coordinator views' }, executionTab, scopeTab, policyTab),
        status, content));

    const link = (url, text) => /^ghapp:\/\/sessions\/[a-f0-9-]{36}$/i.test(url ?? '')
        ? el('a', { href: url }, text) : el('span', {}, 'Session link unavailable');
    async function action(kind, extra = {}) {
        if (model?.root !== root()) { status.textContent = 'The repository changed. Reload Coordinator before acting.'; return; }
        if (dirty && !['review', 'improve'].includes(kind)) { status.textContent = 'Save or reload your edits before requesting this action.'; return; }
        const revision = model.run?.revision ?? model.config.revision;
        status.textContent = 'Sending request to the owning chat...';
        try {
            const result = await api('/api/coordinator/action', { action: kind, revision, policyRevision: model.config.revision, ...extra });
            await sendResult(result, `coordinator ${kind}`);
            if (!dirty) await open();
            status.textContent = result.sent ? `Request sent.${dirty ? ' Your unsaved edits were retained.' : ' Execution and approvals still need confirmation from the owning session.'}` : 'No session received this request. Use the prompt shown in chat; do not duplicate a pending allocation.';
        } catch (error) {
            const message = error.message;
            // A start may already have been durably recorded before delivery failed.
            if (kind === 'start') await open();
            status.textContent = message;
        }
    }
    function button(label, kind, extra = {}, disabled = false) {
        return el('button', { type: 'button', class: 'btn btn-quiet', disabled,
            onclick: async event => {
                const control = event.currentTarget;
                control.disabled = true;
                try { await action(kind, typeof extra === 'function' ? extra() : extra); } finally { control.disabled = disabled; }
            } }, label);
    }

    function execution() {
        const { run } = model;
        const { nodes, edges, layers, cyclic } = model.graph;
        const active = run && run.state !== 'completed';
        const selectedSpecs = scopeDraft;
        const savedSpecs = new Set(model.config.nodes.map(node => node.spec));
        const scopeChanged = () => scopeDraft.size !== savedSpecs.size || [...scopeDraft].some(id => !savedSpecs.has(id));
        let start;
        const picker = el('div', { class: 'coordinator-spec-list' });
        for (const spec of model.specs) {
            const checkbox = el('input', { type: 'checkbox', checked: selectedSpecs.has(spec.id),
                onchange: () => {
                    checkbox.checked ? scopeDraft.add(spec.id) : scopeDraft.delete(spec.id);
                    scopeEdited = true;
                    if (start) start.disabled = !model.config.revision || scopeChanged();
                } });
            picker.append(el('section', { class: 'coordinator-spec-card' },
                el('label', { class: 'coordinator-spec-heading' }, checkbox,
                    el('span', {}, el('strong', {}, spec.title), el('code', {}, spec.id))),
                openSpec ? el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => openSpec(spec.id) }, 'Open specification') : ''));
        }
        const scope = el('section', { class: 'coordinator-scope' },
            el('h3', {}, 'Choose specifications'),
            el('p', {}, active ? 'Update the specification scope in this coordinator session. Assigned work must be reconciled before its specification can be removed.'
                : 'Select the specifications to coordinate. This selection does not create dependencies.'),
            picker.childElementCount ? picker : el('p', {}, 'No specifications found in this repository.'));
        if (model.specs.length) {
            const confirmed = el('input', { type: 'checkbox' });
            const save = el('button', { type: 'button', class: 'btn btn-primary', onclick: async () => {
                if (!confirmed.checked) { status.textContent = 'Confirm the selected specification scope first.'; return; }
                if (!scopeDraft.size) { status.textContent = 'Choose at least one specification.'; return; }
                save.disabled = true;
                try {
                    if (model.root !== root()) throw new Error('The repository changed. Reload before saving the scope.');
                    await api('/api/coordinator/scope', { revision: active ? run.revision : model.config.revision,
                        ...(active ? { runId: run.runId } : {}), confirmed: true, specs: [...scopeDraft] });
                    scopeDraft = null; scopeEdited = false;
                    await open();
                    status.textContent = active ? 'Scope saved in the current coordinator run. No session was created.' : 'Scope saved. Start the coordinator when ready.';
                } catch (error) { status.textContent = error.message; }
                finally { save.disabled = false; }
            } }, 'Save selected scope');
            scope.append(el('label', { class: 'coordinator-confirm' }, confirmed, 'Apply this specification scope.'),
                el('div', { class: 'ecosystem-actions' }, save));
        }
        if (mode === 'scope') return scope;
        const controls = el('div', { class: 'ecosystem-actions' });
        if (!run || run.state === 'completed') {
            start = button('Start coordinator session', 'start', {}, !model.config.revision || scopeChanged());
            start.classList.remove('btn-quiet');
            start.classList.add('btn-primary');
            controls.append(start);
        } else {
            controls.append(button('Reconcile live sessions', 'refresh'), button('Resume coordinator', 'resume'), button('Pause at safe boundary', 'pause'));
            if (run.state === 'paused' && model.config.revision !== run.policyRevision) controls.append(button('Restart / re-pin policy', 'repin'));
        }
        const intro = el('section', { class: 'coordinator-run', 'aria-label': 'Coordinator run' },
            el('h3', {}, 'Coordinator run'),
            el('p', { class: 'coordinator-run-identity' }, run ? `Run ${run.runId} - ${run.state}` : 'No coordinator run started. Configure the scope and save a reviewed policy first.'),
            run?.owner ? link(run.owner.url, `Open ${run.owner.name}`) : '',
            run ? el('p', { class: 'coordinator-run-policy' }, 'Pinned policy: ', el('code', {}, run.policyRevision), model.config.revision !== run.policyRevision ? ' (configuration has changed; this run keeps its original policy)' : '') : '',
            controls,
            el('p', { class: 'coordinator-note' }, 'These are reported records, not live app status. Approval buttons open the current native decision; they do not approve blindly.'));
        if (!nodes.length) return el('div', {}, intro, el('p', {}, 'Choose specifications in the Scope tab to see their requirements and tasks.'));

        const positions = new Map();
        const byId = new Map(nodes.map(node => [node.id, node]));
        const groups = [...new Set(nodes.map(node => node.spec))].map(id => ({
            id, title: model.specs.find(spec => spec.id === id)?.title ?? id,
            columns: layers.map(layer => layer.filter(nodeId => byId.get(nodeId)?.spec === id)),
        }));
        const width = Math.max(360, layers.length * 200 + 16);
        let height = 12;
        for (const group of groups) {
            group.top = height;
            group.height = 48 + Math.max(...group.columns.map(column => column.length)) * 76 + 8;
            group.columns.forEach((column, index) => column.forEach((id, row) =>
                positions.set(id, { x: index * 200 + 16, y: group.top + 44 + row * 76 })));
            height += group.height + 12;
        }
        const graph = el('div', { class: 'coordinator-graph', 'aria-label': 'Dependency graph, producers on the left and consumers on the right' });
        const canvas = el('div', { class: 'coordinator-graph-canvas' });
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
        for (const group of groups) {
            const lane = el('section', { class: 'coordinator-graph-group', 'aria-label': `Specification: ${group.title}` },
                el('h4', {}, group.title));
            lane.style.top = `${group.top}px`;
            lane.style.height = `${group.height}px`;
            for (const id of group.columns.flat()) {
                const node = byId.get(id);
                const position = positions.get(id);
                const label = node.state === 'verified' && !node.evidenceCurrent ? 'Evidence stale or unavailable' : node.ready ? 'Ready to dispatch' : stateLabels[node.state];
                const shortLabel = node.kind === 'spec' ? node.label : node.id.slice(node.spec.length + 1);
                const control = el('button', { type: 'button', class: 'coordinator-node', 'data-state': node.state,
                    'aria-pressed': String(selected === node.id), 'aria-label': `${node.kind}: ${node.label}. ${label}`,
                    onclick: () => { selected = node.id; render(); content.querySelector('.coordinator-node[aria-pressed="true"]')?.focus(); } },
                    el('strong', {}, shortLabel), el('span', { class: 'coordinator-node-kind' }, `${node.kind} · ${label}`));
                control.style.left = `${position.x}px`; control.style.top = `${position.y - group.top}px`;
                lane.append(control);
            }
            canvas.append(lane);
        }
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
        svg.setAttribute('width', String(width));
        svg.setAttribute('height', String(height));
        svg.setAttribute('aria-hidden', 'true');
        const defs = document.createElementNS(svg.namespaceURI, 'defs');
        const marker = document.createElementNS(svg.namespaceURI, 'marker');
        for (const [key, value] of Object.entries({ id: 'coordinator-arrow', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse' })) marker.setAttribute(key, value);
        const arrow = document.createElementNS(svg.namespaceURI, 'path');
        arrow.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
        marker.append(arrow); defs.append(marker); svg.append(defs);
        for (const edge of edges) {
            const from = positions.get(edge.from), to = positions.get(edge.to);
            const path = document.createElementNS(svg.namespaceURI, 'path');
            path.setAttribute('d', `M ${from.x + 160} ${from.y + 30} C ${from.x + 180} ${from.y + 30}, ${to.x - 20} ${to.y + 30}, ${to.x} ${to.y + 30}`);
            path.setAttribute('class', `coordinator-edge coordinator-edge-${edge.kind}`);
            path.setAttribute('marker-end', 'url(#coordinator-arrow)');
            const title = document.createElementNS(svg.namespaceURI, 'title');
            title.textContent = `${edge.kind}: ${edge.contract}`;
            path.append(title); svg.append(path);
        }
        canvas.append(svg);
        graph.append(canvas);
        const node = nodes.find(item => item.id === selected);
        const detail = el('aside', { class: 'coordinator-node-detail', 'aria-label': 'Selected dependency node' });
        if (!node) detail.append(el('p', {}, 'Select a node to inspect its owner, evidence and blocked dependencies.'));
        else {
            detail.append(el('h3', {}, node.label), el('code', {}, node.id),
                el('div', { class: 'coordinator-tags' }, el('span', { class: 'coordinator-tag' }, node.kind),
                    el('span', { class: 'coordinator-tag', 'data-state': node.state }, stateLabels[node.state])),
                el('p', {}, node.detail || 'No execution report yet.'),
                node.session ? link(node.session.url, `Open ${node.session.name}`) : el('p', {}, 'No child owner reported.'),
                node.waitingFor.length ? el('p', {}, 'Waiting for: ', node.waitingFor.join(', ')) : '',
                node.evidence ? el('dl', {}, el('dt', {}, 'Evidence'), el('dd', {}, node.evidence.path),
                    el('dt', {}, 'Verified revision'), el('dd', {}, el('code', {}, node.evidence.revision)),
                    el('dt', {}, 'Command'), el('dd', {}, el('code', {}, node.evidence.command)),
                    el('dt', {}, 'Freshness'), el('dd', {}, node.evidenceCurrent ? 'Recorded bytes match' : 'Stale or unavailable')) : '',
                el('ul', { class: 'coordinator-contracts' }, edges.filter(edge => edge.to === node.id || edge.from === node.id)
                    .map(edge => el('li', {}, `${edge.from} -> ${edge.to}: ${edge.kind} (${edge.source}). ${edge.contract}`))),
                run ? el('div', { class: 'ecosystem-actions' },
                    node.state === 'awaiting-approval' ? button('Review native approval', 'approve', { node: node.id }) : '',
                    node.state === 'awaiting-validation' ? button('Run validation', 'validate', { node: node.id }) : '',
                    node.state === 'blocked' ? button('Resolve blocker', 'unblock', { node: node.id }) : '') : '');
        }
        return el('div', {}, intro,
            el('div', { class: 'coordinator-graph-heading' },
                el('h3', {}, 'Execution dependencies'),
                el('p', {}, 'Requirements and tasks are grouped by specification. Select a node for its full details.'),
                el('div', { class: 'coordinator-legend', 'aria-label': 'Dependency types' },
                    el('span', { class: 'coordinator-legend-item', 'data-kind': 'task' }, 'Task'),
                    el('span', { class: 'coordinator-legend-item', 'data-kind': 'requirement' }, 'Requirement'),
                    el('span', { class: 'coordinator-legend-item', 'data-kind': 'integration' }, 'Integration')),
                el('p', { class: 'coordinator-note' }, 'Only configured contracts gate dispatch; document links are informational.')),
            cyclic.length ? el('p', { role: 'alert' }, 'The displayed dependencies contain a cycle; affected nodes appear in the final column.') : '',
            el('div', { class: 'coordinator-execution' }, graph, detail));
    }

    function configuration() {
        const config = model.config;
        const form = el('form', { class: 'coordinator-policy' });
        const sectionInputs = {};
        const recommendedSections = [];
        for (const section of model.sections.filter(section => section.id !== 'dependencies')) {
            const defaults = section.text.split(/(?<=\.)\s+/);
            let remaining = config.sections[section.id];
            const options = defaults.map(text => {
                const index = remaining.indexOf(text);
                const checked = index !== -1;
                if (checked) remaining = `${remaining.slice(0, index)}${remaining.slice(index + text.length)}`;
                const checkbox = el('input', { type: 'checkbox', checked });
                return { text, checkbox };
            });
            if (['authority', 'ownership', 'scheduling', 'evidence', 'integration'].includes(section.id)) {
                recommendedSections.push(() => { for (const option of options) option.checkbox.checked = true; });
            }
            const input = el('textarea', { id: `coordinator-policy-${section.id}`, rows: 3, maxlength: 4000 });
            input.value = remaining.trim();
            const value = () => [...options.filter(option => option.checkbox.checked).map(option => option.text), input.value.trim()].filter(Boolean).join(' ');
            sectionInputs[section.id] = value;
            form.append(el('details', { class: 'coordinator-policy-section' },
                el('summary', {}, section.title),
                el('p', {}, section.challenge),
                ...options.map(option => el('label', { class: 'coordinator-policy-option' }, option.checkbox, el('span', {}, option.text))),
                el('label', { for: input.id }, 'Additional instructions'), input,
                el('div', { class: 'ecosystem-actions' },
                    button('Review saved section', 'review', { section: section.id }),
                    button('Improve instructions', 'improve', () => ({ section: section.id, draft: value() })))));
        }
        const concurrency = el('input', { type: 'number', min: 1, max: 20, required: true, id: 'coordinator-concurrency' });
        concurrency.value = config.maxConcurrentSessions;
        const retries = el('input', { type: 'number', min: 0, max: 5, required: true, id: 'coordinator-retries' }); retries.value = config.maxRetries;
        const merge = el('select', { id: 'coordinator-merge' },
            el('option', { value: 'never' }, 'Human approval before merging'),
            el('option', { value: 'local' }, 'Allow verified local integration'),
            el('option', { value: 'github' }, 'Allow verified GitHub merges, subject to trusted policy'));
        merge.value = config.merge;
        const branch = el('input', { id: 'coordinator-branch', required: true, maxlength: 160 }); branch.value = config.targetBranch;
        form.append(el('fieldset', { class: 'coordinator-limits' }, el('legend', {}, 'Execution boundaries'),
            el('label', { for: concurrency.id }, 'Maximum concurrent child sessions'), concurrency,
            el('label', { for: retries.id }, 'Retries per node'), retries,
            el('label', { for: merge.id }, 'Integration authority'), merge,
            el('label', { for: branch.id }, 'Exact target branch'), branch,
            el('p', {}, 'Stricter repository and app limits always win. GitHub mode cannot widen origin/HEAD autonomy policy.'),
            el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => {
                for (const apply of recommendedSections) apply();
                merge.value = 'local';
                branch.value = 'main';
                confirmed.checked = false;
                dirty = true;
                status.textContent = 'Recommended local main integration prepared as an unsaved draft. Additional instructions were retained; review them for conflicts before confirming and saving. Active runs are unchanged.';
            } }, 'Use recommended local main integration'),
            el('p', { class: 'coordinator-note' }, 'Prepares the recommended instructions and local main target for review, retaining additional instructions. It does not save, merge, push or change a pinned run.')));

        const confirmed = el('input', { type: 'checkbox', required: true });
        const save = el('button', { type: 'submit', class: 'btn btn-primary' }, 'Save reviewed policy and graph');
        const saveStatus = el('p', { role: 'status', class: 'coordinator-save-status' });
        form.append(el('label', { class: 'coordinator-confirm' }, confirmed, 'I reviewed the scope and authority. These settings do not waive mandatory permissions or checks.'), save,
            saveStatus, el('p', {}, 'Policies persist in .speckit-companion/coordinator/policy.json. Active runs keep their pinned snapshot; pause and reconcile before re-pinning.'));
        form.addEventListener('input', () => { dirty = true; });
        form.addEventListener('invalid', event => {
            saveStatus.textContent = event.target === confirmed ? 'Confirm that you reviewed the scope and authority before saving.' : event.target.validationMessage;
        }, true);
        form.addEventListener('submit', async event => {
            event.preventDefault(); save.disabled = true; form.inert = true;
            saveStatus.textContent = 'Saving reviewed policy...';
            try {
                if (model.root !== root()) throw new Error('The repository changed. Copy your edits, then discard and reload before saving.');
                await api('/api/coordinator/save', { revision: config.revision, confirmed: confirmed.checked,
                    sections: { ...config.sections, ...Object.fromEntries(Object.entries(sectionInputs).map(([id, value]) => [id, value()])) },
                    maxConcurrentSessions: Number(concurrency.value), maxRetries: Number(retries.value),
                    merge: merge.value, targetBranch: branch.value, nodes: config.nodes.map(node => node.id), edges: config.edges });
                dirty = false; scopeDraft = null; await open(); status.textContent = 'Reviewed policy saved. No work was started.';
            } catch (error) { saveStatus.textContent = error.message; status.textContent = error.message; }
            finally { save.disabled = false; form.inert = false; }
        });
        return form;
    }
    function render() {
        if (!model) { status.textContent = 'Loading coordinator records...'; return; }
        const previousGraph = content.querySelector('.coordinator-graph');
        const scroll = { left: previousGraph?.scrollLeft ?? 0, top: previousGraph?.scrollTop ?? 0 };
        executionTab.setAttribute('aria-pressed', String(mode === 'execution'));
        scopeTab.setAttribute('aria-pressed', String(mode === 'scope'));
        policyTab.setAttribute('aria-pressed', String(mode === 'policy'));
        content.replaceChildren(mode === 'policy' ? configuration() : execution());
        const graph = content.querySelector('.coordinator-graph');
        if (graph) { graph.scrollLeft = scroll.left; graph.scrollTop = scroll.top; }
    }
    async function open(nextMode, { discardEdits = false } = {}) {
        if (dirty && !discardEdits) { status.textContent = 'Unsaved policy edits retained. Save them before reloading.'; return; }
        if (nextMode) mode = nextMode;
        if (discardEdits) status.textContent = 'Reloading saved records...';
        const mine = ++request, directory = root();
        refresh.disabled = true;
        try {
            const next = await api('/api/coordinator');
            if (mine !== request || root() !== directory || next.root !== directory) return;
            model = next;
            if (discardEdits) dirty = false;
            if (discardEdits || !scopeEdited || !scopeDraft || scopeRoot !== directory) {
                scopeRoot = directory;
                scopeEdited = false;
                scopeDraft = new Set((next.run && next.run.state !== 'completed' ? next.run.policy.nodes : next.config.nodes).map(node => node.spec));
            }
            render();
            if (discardEdits) status.textContent = 'Unsaved edits discarded. Saved records reloaded.';
        } catch (error) { status.textContent = error.message; }
        finally { if (mine === request) refresh.disabled = false; }
    }
    function updateSpecs(specs) {
        if (!model || model.root !== root()) return;
        model.specs = specs.map(spec => ({ id: spec.id, title: spec.title, status: spec.status, steps: spec.steps, done: spec.done }));
        if (mode === 'execution') render();
    }
    return { open, updateSpecs, refreshExecution: () => { if (mode === 'execution') open(); } };
}

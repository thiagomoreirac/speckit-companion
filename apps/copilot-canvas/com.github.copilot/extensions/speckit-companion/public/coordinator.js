const stateLabels = {
    queued: 'Queued', running: 'Running', blocked: 'Blocked', 'awaiting-approval': 'Needs approval',
    'awaiting-validation': 'Needs validation', verified: 'Verified', failed: 'Failed',
};

export function createCoordinatorPage({ api, el, panel, root, sendResult, openSpec }) {
    let model, request = 0, mode = 'execution', selected = null, dirty = false;
    let scopeDraft = null, scopeRoot = null;
    const feedbackDrafts = new Map();
    const status = el('p', { role: 'status', class: 'coordinator-status' });
    const content = el('div', {});
    const refresh = el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => open() }, 'Refresh records');
    const discard = el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => {
        for (const key of feedbackDrafts.keys()) if (JSON.parse(key)[0] === model?.root) feedbackDrafts.delete(key);
        dirty = false; open();
    } }, 'Discard edits and reload');
    const executionTab = el('button', { type: 'button', class: 'btn btn-quiet', 'aria-pressed': 'true',
        onclick: () => { if (dirty) { status.textContent = 'Save your policy edits or reload before switching views.'; return; } mode = 'execution'; render(); } }, 'Execution graph');
    const policyTab = el('button', { type: 'button', class: 'btn btn-quiet', 'aria-pressed': 'false',
        onclick: () => { if (mode === 'policy') return; request++; refresh.disabled = false; mode = 'policy'; render(); } }, 'Configure policy');
    panel.append(el('div', { class: 'ecosystem-panel coordinator-page' },
        el('header', { class: 'board-heading' }, el('div', {},
            el('h2', { tabindex: -1 }, 'Multi-spec coordinator'),
            el('p', {}, 'One owner, explicit dependencies, evidence before readiness.')), el('div', { class: 'ecosystem-actions' }, refresh, discard)),
        el('nav', { class: 'ecosystem-actions', 'aria-label': 'Coordinator views' }, executionTab, policyTab),
        status, content));

    const link = (url, text) => /^ghapp:\/\/sessions\/[a-f0-9-]{36}$/i.test(url ?? '')
        ? el('a', { href: url }, text) : el('span', {}, 'Session link unavailable');
    async function action(kind, extra = {}) {
        if (model?.root !== root()) { status.textContent = 'The repository changed. Reload Coordinator before acting.'; return; }
        if (dirty) { status.textContent = 'Save or reload your edits before requesting a review.'; return; }
        const revision = model.run?.revision ?? model.config.revision;
        status.textContent = 'Sending request to the owning chat...';
        try {
            const result = await api('/api/coordinator/action', { action: kind, revision, policyRevision: model.config.revision, ...extra });
            await sendResult(result, `coordinator ${kind}`);
            await open();
            status.textContent = result.sent ? 'Request sent. Execution and approvals still need confirmation from the owning session.' : 'No session received this request. Use the prompt shown in chat; do not duplicate a pending allocation.';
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
                try { await action(kind, extra); } finally { control.disabled = disabled; }
            } }, label);
    }

    function execution() {
        const { run, nodes, edges, layers } = model;
        const active = run && run.state !== 'completed';
        const selectedSpecs = active ? new Set(run.policy.nodes.map(node => node.spec)) : scopeDraft;
        const savedSpecs = new Set(model.config.nodes.map(node => node.spec));
        const scopeChanged = () => scopeDraft.size !== savedSpecs.size || [...scopeDraft].some(id => !savedSpecs.has(id));
        let start;
        const picker = el('div', { class: 'coordinator-spec-list' });
        for (const spec of model.specs) {
            const checkbox = el('input', { type: 'checkbox', checked: selectedSpecs.has(spec.id), disabled: Boolean(active),
                onchange: () => {
                    checkbox.checked ? scopeDraft.add(spec.id) : scopeDraft.delete(spec.id);
                    if (start) start.disabled = !model.config.revision || scopeChanged();
                } });
            const phases = ['specify', 'plan', 'tasks', 'implement'].map(step =>
                el('li', {}, `${step[0].toUpperCase()}${step.slice(1)}: ${spec.steps?.[step] ?? 'not started'}`));
            const reported = nodes.find(node => node.id === spec.id);
            picker.append(el('section', { class: 'coordinator-spec-card' },
                el('label', {}, checkbox, el('strong', {}, spec.title), el('code', {}, spec.id)),
                el('ul', { class: 'coordinator-phases', 'aria-label': `Pipeline for ${spec.title}` }, phases),
                el('p', {}, `Spec status: ${spec.status ?? 'not started'}${reported ? ` · Coordinator: ${stateLabels[reported.state]}` : ''}`),
                openSpec ? el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => openSpec(spec.id) }, 'Open specification') : ''));
        }
        const scope = el('section', { class: 'coordinator-scope' },
            el('h3', {}, active ? 'Specifications in this run' : 'Choose specifications'),
            el('p', {}, active ? 'The run keeps its pinned scope. Pipeline status comes from each specification; coordinator states are separately reported.'
                : 'Select one or more specifications, review the saved settings and dependencies, then save the scope before starting.'),
            picker.childElementCount ? picker : el('p', {}, 'No specifications found in this repository.'));
        if (!active && model.specs.length) {
            const confirmed = el('input', { type: 'checkbox' });
            const save = el('button', { type: 'button', class: 'btn btn-primary', onclick: async () => {
                if (!confirmed.checked) { status.textContent = 'Review the coordinator settings and confirm the selected scope first.'; return; }
                if (!scopeDraft.size) { status.textContent = 'Choose at least one specification.'; return; }
                const config = model.config;
                const selectedIds = new Set(model.inventory.filter(node => scopeDraft.has(node.spec) &&
                    (node.kind === 'spec' || config.nodes.some(existing => existing.id === node.id))).map(node => node.id));
                const retainedEdges = config.edges.filter(edge => selectedIds.has(edge.from) && selectedIds.has(edge.to));
                save.disabled = true;
                try {
                    if (model.root !== root()) throw new Error('The repository changed. Reload before saving the scope.');
                    await api('/api/coordinator/save', { revision: config.revision, confirmed: true,
                        sections: config.sections, maxConcurrentSessions: config.maxConcurrentSessions, maxRetries: config.maxRetries,
                        merge: config.merge, targetBranch: config.targetBranch, nodes: [...selectedIds], edges: retainedEdges });
                    scopeDraft = null;
                    await open();
                    status.textContent = 'Scope saved. Start the coordinator when ready.';
                } catch (error) { status.textContent = error.message; }
                finally { save.disabled = false; }
            } }, 'Save selected scope');
            scope.append(el('p', {}, 'Existing dependencies between selected nodes are retained; removing a specification removes its edges from the saved scope.'),
                el('label', { class: 'coordinator-confirm' }, confirmed, 'I reviewed the selected scope and Coordinator settings.'),
                el('div', { class: 'ecosystem-actions' }, save));
        }
        const controls = el('div', { class: 'ecosystem-actions' });
        if (!run || run.state === 'completed') {
            start = button('Start coordinator session', 'start', {}, !model.config.revision || scopeChanged());
            start.classList.add('btn-primary');
            controls.append(start);
        } else {
            controls.append(button('Reconcile live sessions', 'refresh'), button('Resume coordinator', 'resume'), button('Pause at safe boundary', 'pause'));
        }
        const intro = el('div', { class: 'coordinator-run' },
            el('p', {}, run ? `Run ${run.runId} - ${run.state}` : 'No coordinator run started. Configure the scope and save a reviewed policy first.'),
            run?.owner ? link(run.owner.url, `Open ${run.owner.name}`) : '',
            run ? el('p', {}, 'Pinned policy: ', el('code', {}, run.policyRevision), model.config.revision !== run.policyRevision ? ' (configuration has changed; this run keeps its original policy)' : '') : '',
            controls,
            el('p', {}, 'These are reported records, not live app status. Approval buttons open the current native decision; they do not approve blindly.'));
        if (!nodes.length) return el('div', {}, scope, intro, el('p', {}, 'No dependency nodes selected.'));

        const positions = new Map();
        layers.forEach((layer, column) => layer.forEach((id, row) => positions.set(id, { x: column * 280 + 16, y: row * 128 + 16 })));
        const width = layers.length * 280 + 16;
        const height = Math.max(...layers.map(layer => layer.length)) * 128 + 16;
        const graph = el('div', { class: 'coordinator-graph', 'aria-label': 'Dependency graph, producers on the left and consumers on the right' });
        const canvas = el('div', { class: 'coordinator-graph-canvas' });
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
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
            path.setAttribute('d', `M ${from.x + 240} ${from.y + 50} C ${from.x + 260} ${from.y + 50}, ${to.x - 20} ${to.y + 50}, ${to.x} ${to.y + 50}`);
            path.setAttribute('class', `coordinator-edge coordinator-edge-${edge.kind}`);
            path.setAttribute('marker-end', 'url(#coordinator-arrow)');
            const title = document.createElementNS(svg.namespaceURI, 'title');
            title.textContent = `${edge.kind}: ${edge.contract}`;
            path.append(title); svg.append(path);
        }
        canvas.append(svg);
        for (const node of nodes) {
            const position = positions.get(node.id);
            const label = node.state === 'verified' && !node.evidenceCurrent ? 'Evidence stale or unavailable' : node.ready ? 'Ready to dispatch' : stateLabels[node.state];
            const control = el('button', { type: 'button', class: 'coordinator-node', 'data-state': node.state,
                'aria-pressed': String(selected === node.id), 'aria-label': `${node.kind}: ${node.label}. ${label}`,
                onclick: () => { selected = node.id; render(); } },
                el('span', { class: 'coordinator-node-kind' }, node.kind),
                el('strong', {}, node.label), el('span', {}, label));
            control.style.left = `${position.x}px`; control.style.top = `${position.y}px`;
            canvas.append(control);
        }
        graph.append(canvas);
        const node = nodes.find(item => item.id === selected);
        const detail = el('aside', { class: 'coordinator-node-detail', 'aria-label': 'Selected dependency node' });
        if (!node) detail.append(el('p', {}, 'Select a node to inspect its owner, evidence and blocked dependencies.'));
        else {
            detail.append(el('h3', {}, node.label), el('code', {}, node.id),
                el('p', {}, `${node.kind} - ${stateLabels[node.state]}`),
                el('p', {}, node.detail || 'No execution report yet.'),
                node.session ? link(node.session.url, `Open ${node.session.name}`) : el('p', {}, 'No child owner reported.'),
                node.waitingFor.length ? el('p', {}, 'Waiting for: ', node.waitingFor.join(', ')) : '',
                node.evidence ? el('dl', {}, el('dt', {}, 'Evidence'), el('dd', {}, node.evidence.path),
                    el('dt', {}, 'Verified revision'), el('dd', {}, el('code', {}, node.evidence.revision)),
                    el('dt', {}, 'Command'), el('dd', {}, el('code', {}, node.evidence.command)),
                    el('dt', {}, 'Freshness'), el('dd', {}, node.evidenceCurrent ? 'Recorded bytes match' : 'Stale or unavailable')) : '',
                el('ul', { class: 'coordinator-contracts' }, edges.filter(edge => edge.to === node.id || edge.from === node.id)
                    .map(edge => el('li', {}, `${edge.from} -> ${edge.to}: ${edge.kind}. ${edge.contract}`))),
                run ? el('div', { class: 'ecosystem-actions' },
                    node.state === 'awaiting-approval' ? button('Review native approval', 'approve', { node: node.id }) : '',
                    node.state === 'awaiting-validation' ? button('Run validation', 'validate', { node: node.id }) : '',
                    node.state === 'blocked' ? button('Resolve blocker', 'unblock', { node: node.id }) : '') : '');
        }
        return el('div', {}, scope, intro,
            el('p', { class: 'coordinator-legend' }, 'Solid: task dependency. Dashed: requirement dependency. Dotted: integration dependency. Arrows point to consumers.'),
            el('div', { class: 'coordinator-execution' }, graph, detail));
    }

    function configuration() {
        const config = model.config;
        const chosen = new Set(config.nodes.map(node => node.id));
        let edges = config.edges.map(edge => ({ ...edge }));
        const form = el('form', { class: 'coordinator-policy' });
        const sectionInputs = {};
        for (const section of model.sections) {
            const input = el('textarea', { id: `coordinator-policy-${section.id}`, rows: 6, maxlength: 4000, required: true,
                oninput: () => { dirty = true; } });
            input.value = config.sections[section.id];
            sectionInputs[section.id] = input;
            const feedback = el('textarea', { rows: 2, maxlength: 2000, id: `coordinator-feedback-${section.id}` });
            feedback.dataset.policyFeedback = 'true';
            const feedbackKey = JSON.stringify([model.root, section.id]);
            feedback.value = feedbackDrafts.get(feedbackKey) ?? '';
            feedback.addEventListener('input', () => feedbackDrafts.set(feedbackKey, feedback.value));
            form.append(el('details', { class: 'coordinator-policy-section' },
                el('summary', {}, section.title),
                el('p', {}, section.challenge),
                el('label', { for: input.id }, 'Coordinator instructions'), input,
                el('label', { for: feedback.id }, 'Evidence or feedback for a proposed improvement'), feedback,
                el('div', { class: 'ecosystem-actions' },
                    el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => action('review', { section: section.id }) }, 'Review saved section'),
                    el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => action('improve', { section: section.id, feedback: feedback.value }) }, 'Propose instructions'))));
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
            el('p', {}, 'Stricter repository and app limits always win. GitHub mode cannot widen origin/HEAD autonomy policy.')));

        const nodeList = el('div', { class: 'coordinator-node-picker' });
        const search = el('input', { type: 'search', id: 'coordinator-node-search', placeholder: 'Filter by spec, task or requirement' });
        const from = el('select', { id: 'coordinator-from', required: false });
        const to = el('select', { id: 'coordinator-to', required: false });
        const edgeList = el('ul', { class: 'coordinator-contracts' });
        function syncEdges() {
            edgeList.replaceChildren(...edges.map((edge, index) => el('li', {},
                `${edge.from} -> ${edge.to} (${edge.kind}): ${edge.contract} `,
                el('button', { type: 'button', class: 'btn btn-quiet', 'aria-label': `Remove dependency ${edge.from} to ${edge.to}`,
                    onclick: () => { edges.splice(index, 1); dirty = true; syncEdges(); } }, 'Remove'))));
            for (const select of [from, to]) {
                const value = select.value;
                select.replaceChildren(...model.inventory.filter(node => chosen.has(node.id)).map(node => el('option', { value: node.id }, `${node.kind}: ${node.label}`)));
                if (chosen.has(value)) select.value = value;
            }
        }
        function showNodes() {
            const query = search.value.toLowerCase();
            nodeList.replaceChildren(...model.inventory.filter(node => `${node.id} ${node.label}`.toLowerCase().includes(query)).map(node => {
                const checkbox = el('input', { type: 'checkbox', checked: chosen.has(node.id),
                    onchange: () => {
                        if (checkbox.checked) chosen.add(node.id);
                        else { chosen.delete(node.id); edges = edges.filter(edge => edge.from !== node.id && edge.to !== node.id); }
                        dirty = true; syncEdges();
                    } });
                return el('label', {}, checkbox, `${node.kind}: ${node.label}`, el('code', {}, node.id));
            }));
        }
        search.addEventListener('input', showNodes);
        showNodes(); syncEdges();
        const edgeKind = el('select', { id: 'coordinator-edge-kind' },
            ...['task', 'requirement', 'integration'].map(kind => el('option', { value: kind }, kind)));
        const contract = el('input', { id: 'coordinator-contract', maxlength: 500, placeholder: 'Evidence required before the consumer can start' });
        form.append(el('fieldset', {}, el('legend', {}, 'Dependency scope'),
            el('p', {}, 'Select up to 120 nodes. Dependencies are explicit; checkboxes in tasks.md never imply verified readiness.'),
            el('label', { for: search.id }, 'Find nodes'), search, nodeList,
            el('label', { for: from.id }, 'Producer'), from, el('label', { for: to.id }, 'Consumer'), to,
            el('label', { for: edgeKind.id }, 'Dependency type'), edgeKind,
            el('label', { for: contract.id }, 'Acceptance evidence contract'), contract,
            el('button', { type: 'button', class: 'btn btn-quiet', onclick: () => {
                if (!from.value || !to.value || from.value === to.value || !contract.value.trim()) { status.textContent = 'Choose distinct selected nodes and specify the required evidence.'; return; }
                edges.push({ from: from.value, to: to.value, kind: edgeKind.value, contract: contract.value.trim() });
                dirty = true; syncEdges(); contract.value = '';
            } }, 'Add dependency'), edgeList));
        const confirmed = el('input', { type: 'checkbox', required: true });
        const save = el('button', { type: 'submit', class: 'btn btn-primary' }, 'Save reviewed policy and graph');
        form.append(el('label', { class: 'coordinator-confirm' }, confirmed, 'I reviewed the scope and authority. These settings do not waive mandatory permissions or checks.'), save,
            el('p', {}, 'Policies persist in .speckit-companion/coordinator/policy.json. Active runs keep a pinned snapshot; pause and reconcile before editing.'));
        form.addEventListener('input', event => { if (!event.target.dataset.policyFeedback) dirty = true; });
        form.addEventListener('submit', async event => {
            event.preventDefault(); save.disabled = true; form.inert = true;
            try {
                if (model.root !== root()) throw new Error('The repository changed. Copy your edits, then discard and reload before saving.');
                await api('/api/coordinator/save', { revision: config.revision, confirmed: confirmed.checked,
                    sections: Object.fromEntries(Object.entries(sectionInputs).map(([id, input]) => [id, input.value])),
                    maxConcurrentSessions: Number(concurrency.value), maxRetries: Number(retries.value),
                    merge: merge.value, targetBranch: branch.value, nodes: [...chosen], edges });
                dirty = false; scopeDraft = null; await open(); status.textContent = 'Reviewed policy saved. No work was started.';
            } catch (error) { status.textContent = error.message; }
            finally { save.disabled = false; form.inert = false; }
        });
        return form;
    }
    function render() {
        if (!model) { status.textContent = 'Loading coordinator records...'; return; }
        const previousGraph = content.querySelector('.coordinator-graph');
        const scroll = { left: previousGraph?.scrollLeft ?? 0, top: previousGraph?.scrollTop ?? 0 };
        executionTab.setAttribute('aria-pressed', String(mode === 'execution'));
        policyTab.setAttribute('aria-pressed', String(mode === 'policy'));
        content.replaceChildren(mode === 'execution' ? execution() : configuration());
        const graph = content.querySelector('.coordinator-graph');
        if (graph) { graph.scrollLeft = scroll.left; graph.scrollTop = scroll.top; }
    }
    async function open(nextMode) {
        if (dirty) { status.textContent = 'Unsaved policy edits retained. Save them before reloading.'; return; }
        if (nextMode) mode = nextMode;
        const mine = ++request, directory = root();
        refresh.disabled = true;
        try {
            const next = await api('/api/coordinator');
            if (mine !== request || root() !== directory || next.root !== directory) return;
            model = next;
            if (!scopeDraft || scopeRoot !== directory) {
                scopeRoot = directory;
                scopeDraft = new Set(next.config.nodes.map(node => node.spec));
            }
            render();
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

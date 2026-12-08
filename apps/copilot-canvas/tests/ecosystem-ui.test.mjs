import assert from 'node:assert/strict';
import { it } from 'node:test';
import { JSDOM } from 'jsdom';
import { createEcosystemView } from '../com.github.copilot/extensions/speckit-companion/public/ecosystem.js';

it('filters extensions and reviews hook switches before changing them', async () => {
    const dom = new JSDOM('<!doctype html><body><main></main></body>', { url: 'http://localhost' });
    const { document, Event, Node, HTMLDialogElement } = dom.window;
    const oldDocument = globalThis.document;
    globalThis.document = document;
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function (value = '') {
        this.returnValue = value;
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
    const el = (tag, props = {}, ...children) => {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
            if (value == null || value === false) continue;
            if (key === 'class') node.className = value;
            else if (key === 'dataset') Object.assign(node.dataset, value);
            else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
            else node.setAttribute(key, value === true ? '' : value);
        }
        for (const child of children.flat()) if (child != null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
        return node;
    };
    const root = 'fixture';
    const hook = { when: 'after', step: 'plan', extension: 'example', command: 'example.check', enabled: true, optional: true };
    const writes = [];
    const info = { root, baseline: '1.4.3', cli: false, localSetup: true, provider: 'claude', hasBashPrerequisites: true,
        firstParty: [], packages: [{ kind: 'extension', installed: [{ id: 'companion', version: '0.28.0', enabled: true,
            setup: { name: 'Companion', mode: 'manual' } }] }], discovered: [], catalog: [
            { id: 'diagram', name: 'Spec Diagram', source: 'https://example.com/diagram', version: '1.0.0', area: 'Design', effect: 'Draw diagrams', certification: 'Not verified' },
            { id: 'fix-findings', name: 'Fix Findings', source: 'https://example.com/fix', version: '1.0.0', area: 'Quality', effect: 'Fix findings', certification: 'Not verified' },
            { id: 'companion', name: 'Companion', source: 'https://example.com/companion', version: '0.30.0', area: 'Workflow', effect: 'Pipeline', certification: 'Not verified', installed: true, updateAvailable: true },
        ] };
    const api = async (path, body) => {
        if (path === '/api/integrations') return info;
        if (path === '/api/workflow-runs') return { root, runs: [] };
        if (path === '/api/workflow/hooks') return { root, editable: true, revision: 'r1', bindings: [{ ...hook }] };
        if (path === '/api/workflow') { writes.push(body); hook.enabled = body.enabled; return {}; }
        if (path === '/api/integrations/preview' && body.id === 'update:companion') return { token: 'update-review', changes: 'This sends a request to chat; it does not update the extension.' };
        throw new Error(`Unexpected request: ${path}`);
    };
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    try {
        const pane = document.querySelector('main');
        createEcosystemView({ el, api, root: () => root, notify: message => { throw new Error(message); } }).integrations(pane);
        await tick();
        [...pane.querySelectorAll('button')].find(button => button.textContent === 'Request update to 0.30.0').click();
        await tick();
        const updateDialog = document.querySelector('dialog');
        assert.match(updateDialog.textContent, /does not update the extension/);
        [...updateDialog.querySelectorAll('button')].find(button => button.textContent === 'Cancel').click();
        const search = pane.querySelector('[aria-label="Search curated extensions"]');
        search.value = 'fix-findings';
        search.dispatchEvent(new Event('input'));
        const rows = [...pane.querySelectorAll('.integration-candidates > li')];
        assert.deepEqual(rows.map(row => row.hidden), [true, false, true]);
        const details = pane.querySelector('.integration-hooks details');
        details.open = true;
        details.dispatchEvent(new Event('toggle'));
        await tick();
        pane.querySelector('[role="switch"]').click();
        const dialog = document.querySelector('dialog');
        assert.equal(writes.length, 0);
        [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Save hook').click();
        await tick();
        assert.equal(writes.length, 1);
        assert.equal(writes[0].enabled, false);
        assert.equal(pane.querySelector('[role="switch"]').getAttribute('aria-checked'), 'false');
    } finally {
        globalThis.document = oldDocument;
        dom.window.close();
    }
});

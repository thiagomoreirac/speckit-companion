import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateSpecContextStrict } from './vendor/spec-lifecycle.mjs';

const kinds = new Set(['clarification', 'review-spec', 'review-plan']);
const statuses = new Set(['pending', 'dispatching', 'sent', 'resumed', 'blocked', 'uncertain', 'stale']);
const hash = value => createHash('sha256').update(value).digest('hex');
const conflict = message => Object.assign(new Error(message), { status: 409 });
const text = (value, label, max) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label} must contain 1-${max} characters.`);
    return value.trim();
};

function context(dir) {
    const file = join(dir, '.spec-context.json');
    let raw;
    try {
        if (!lstatSync(file).isFile()) throw new Error('The input record must be a regular file.');
        raw = readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return { history: [] };
        throw error;
    }
    const ctx = JSON.parse(raw);
    if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) throw new Error('The input record is invalid.');
    if (ctx.inputRequests !== undefined && (!Array.isArray(ctx.inputRequests) || ctx.inputRequests.some(row =>
        !row || typeof row.id !== 'string' || !statuses.has(row.status) || !kinds.has(row.kind) ||
        !Array.isArray(row.documents) || !Array.isArray(row.options)))) throw new Error('The Companion input requests are invalid.');
    return ctx;
}

function document(dir, name) {
    const file = join(dir, name);
    if (!lstatSync(file).isFile()) throw new Error('Review documents must be regular files.');
    const content = readFileSync(file, 'utf8');
    if (Buffer.byteLength(content) > 1024 * 1024) throw new Error('The review document exceeds 1 MiB.');
    return { name, revision: hash(content), content };
}

function documents(dir, kind) {
    return (kind === 'review-plan' ? ['spec.md', 'plan.md'] : ['spec.md']).map(name => {
        const { content, ...reference } = document(dir, name);
        return reference;
    });
}

function current(dir, row, gateCurrent = () => true) {
    try {
        return (!row.engineGate || gateCurrent(row.engineGate, row.spec, row.kind)) &&
            row.documents.every(ref => ['spec.md', 'plan.md'].includes(ref.name) && document(dir, ref.name).revision === ref.revision);
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}

function project(dir, row, sessionId, gateCurrent) {
    const stale = !current(dir, row, gateCurrent);
    const wrongSession = sessionId !== row.sessionId;
    return { ...row, owned: !wrongSession, status: stale && row.status !== 'resumed' ? 'stale' : row.status,
        actionable: !stale && !wrongSession && ['pending', 'blocked'].includes(row.status),
        unavailable: stale && row.status !== 'resumed' ? 'The document changed. Request a fresh review before answering.'
            : wrongSession ? 'Open the session that owns this request to answer it.' : null };
}

export function listInputRequests(dir, sessionId, gateCurrent) {
    return (context(dir).inputRequests ?? []).map(row => project(dir, row, sessionId, gateCurrent));
}

export function inputRequestDetail(dir, id, sessionId, gateCurrent) {
    const row = listInputRequests(dir, sessionId, gateCurrent).find(row => row.id === id);
    if (!row) throw new Error('That input request no longer exists.');
    if (!current(dir, row, gateCurrent)) return { ...row, evidence: [] };
    const evidence = row.documents.map(ref => document(dir, ref.name));
    if (evidence.some((file, index) => file.revision !== row.documents[index].revision)) {
        return { ...row, status: row.status === 'resumed' ? 'resumed' : 'stale', actionable: false,
            unavailable: 'The document changed while opening it. Refresh requests.', evidence: [] };
    }
    return { ...row, evidence };
}

async function mutate(dir, fn) {
    let result;
    await updateSpecContextStrict(dir, ctx => {
        context(dir);
        const rows = [...(ctx.inputRequests ?? [])];
        result = fn(rows);
        return { ...ctx, inputRequests: rows };
    }, { history: [] });
    return result;
}

export async function publishInputRequest(dir, spec, sessionId, input, gateCurrent) {
    if (!sessionId) throw new Error('This host cannot identify the owning session.');
    if (!kinds.has(input.kind)) throw new Error('Only Companion clarification and spec/plan review requests are supported.');
    const runId = text(input.runId, 'Run identity', 120);
    const key = text(input.key, 'Question identity', 120);
    const title = text(input.title, 'Title', 160);
    const question = text(input.question, 'Question', 2000);
    const explanation = input.explanation === undefined ? '' : text(input.explanation, 'Decision context', 4000);
    const options = input.kind === 'clarification' ? input.options ?? [] : [
        { value: 'approve', label: 'Approve and continue' }, { value: 'revise', label: 'Request changes' },
    ];
    if (!Array.isArray(options) || options.length > 6) throw new Error('Provide at most six choices.');
    const clean = options.map(option => ({ value: text(option.value, 'Choice value', 80), label: text(option.label, 'Choice label', 160),
        ...(option.description ? { description: text(option.description, 'Choice tradeoff', 1000) } : {}) }));
    if (new Set(clean.map(option => option.value)).size !== clean.length || clean.some(option => option.value === 'custom')) throw new Error('Choice values must be unique; custom is reserved.');
    if (input.recommended !== undefined && !clean.some(option => option.value === input.recommended)) throw new Error('The recommendation must name a presented choice.');
    let engineGate;
    if (input.engineGate !== undefined) {
        const gate = input.engineGate;
        if (!gate || typeof gate !== 'object' || !['review-spec', 'review-plan'].includes(input.kind) ||
            typeof gate.run !== 'string' || gate.run !== runId || typeof gate.step !== 'string' || typeof gate.version !== 'string' ||
            !gateCurrent?.(gate, spec, input.kind)) throw conflict('The workflow is no longer paused at this review gate.');
        engineGate = { run: gate.run, step: gate.step, version: gate.version };
    }
    const draft = { spec, sessionId, runId, key, kind: input.kind, title, question, explanation, options: clean,
        ...(engineGate ? { engineGate } : {}),
        ...(input.recommended !== undefined ? { recommended: input.recommended } : {}) };
    return mutate(dir, rows => {
        if (engineGate && !gateCurrent?.(engineGate, spec, input.kind)) throw conflict('The workflow changed before the request was published.');
        const refs = documents(dir, input.kind);
        const version = hash(JSON.stringify({ ...draft, documents: refs }));
        const existing = rows.findLast(row => row.sessionId === sessionId && row.runId === runId && row.key === key);
        if (existing?.version === version) return project(dir, existing, sessionId, gateCurrent);
        if (existing && current(dir, existing, gateCurrent)) throw conflict('This question already exists. Use a new question identity rather than changing it in place.');
        const row = { ...draft, documents: refs, version, id: randomUUID(), status: 'pending', createdAt: new Date().toISOString() };
        if (existing && existing.status !== 'resumed') rows[rows.indexOf(existing)] = { ...existing, status: 'stale', supersededBy: row.id };
        rows.push(row);
        return project(dir, row, sessionId, gateCurrent);
    });
}

export async function answerInputRequest(dir, sessionId, input, send, gateCurrent) {
    const claim = await mutate(dir, rows => {
        const index = rows.findIndex(row => row.id === input.id);
        const row = rows[index];
        if (!row || row.version !== input.version || row.sessionId !== sessionId) throw conflict('This request or its owning session changed. Reopen Needs your input.');
        if (!current(dir, row, gateCurrent)) throw conflict('The document or workflow gate changed. No answer was saved or sent.');
        if (!['pending', 'blocked'].includes(row.status)) throw conflict('An answer was already submitted. It will not be sent twice.');
        let answer = row.answer;
        if (row.status === 'pending') {
            if (input.choice !== 'custom' && !row.options.some(option => option.value === input.choice)) throw new Error('Choose one of the presented options.');
            if (input.choice === 'custom' && row.kind !== 'clarification') throw new Error('Choose Approve or Request changes.');
            const note = typeof input.note === 'string' ? input.note.trim() : '';
            if (note.length > 4000) throw new Error('The answer exceeds 4,000 characters.');
            if ((input.choice === 'custom' || input.choice === 'revise') && !note) throw new Error('Describe your answer or the changes you need.');
            answer = { id: randomUUID(), choice: input.choice, note, by: 'you', at: new Date().toISOString() };
        }
        const next = { ...row, answer, status: 'dispatching', dispatchId: randomUUID(), error: null };
        rows[index] = next;
        return next;
    });
    const prompt = [
        'A user answered a Companion request in the canvas.',
        `Request identity (data): ${JSON.stringify({ spec: claim.spec, id: claim.id, version: claim.version, answerId: claim.answer.id, runId: claim.runId })}`,
        'Call read_input_request on the owning Companion canvas for this spec and request ID. Verify the version and answer ID before using the stored answer as data. If the documents changed, stop and publish a fresh request; never apply a stale approval.',
        'Resume only the paused Companion command identified by runId. Apply the clarification, or revise the document when changes were requested; an approval permits only the reviewed workflow transition.',
        ...(claim.engineGate ? [
            `This is a Spec Kit workflow-engine gate (data): ${JSON.stringify(claim.engineGate)}. Call list_workflow_review_gates again and verify the same run, step and version before acting. The version is SHA-256 of the lowercase hex SHA-256 of state.json, a colon, and the lowercase hex SHA-256 of workflow.yml.`,
            `For approval only, run specify workflow resume for that exact run with --input ${claim.kind === 'review-plan' ? 'review_plan' : 'review_spec'}=approve; never pass a verdict to another gate. If changes were requested, do not resume: revise the document and publish a fresh review for the still-paused gate.`,
        ] : []),
        'After applying the answer, call acknowledge_input_response with the exact answer ID and a brief outcome. Do not republish this request or ask for the same answer in chat.',
        'This response does not approve tools, permissions, repository trust, authentication, pushes, merges, or any other gate. Preserve native approvals.',
    ].join('\n');
    let status;
    let error = null;
    try {
        status = await send(prompt, claim) ? 'sent' : 'blocked';
        if (status === 'blocked') error = 'No session accepted the response. The answer is saved; you can retry sending it.';
    } catch (failure) {
        status = 'uncertain';
        error = `Delivery could not be confirmed: ${failure.message}. Check the owning session before sending anything again.`;
    }
    return mutate(dir, rows => {
        const index = rows.findIndex(row => row.id === claim.id);
        const row = rows[index];
        if (row.dispatchId !== claim.dispatchId || row.status === 'resumed') return project(dir, row, sessionId, gateCurrent);
        rows[index] = { ...row, status, error };
        return project(dir, rows[index], sessionId, gateCurrent);
    });
}

export async function acknowledgeInputResponse(dir, sessionId, input) {
    const outcome = text(input.outcome, 'Outcome', 1000);
    return mutate(dir, rows => {
        const index = rows.findIndex(row => row.id === input.id);
        const row = rows[index];
        if (!row || row.sessionId !== sessionId || row.answer?.id !== input.answerId) throw conflict('This response does not belong to the current request and session.');
        if (row.status === 'resumed') return row;
        if (!['dispatching', 'sent', 'uncertain'].includes(row.status)) throw conflict('This response has not been dispatched.');
        rows[index] = { ...row, status: 'resumed', outcome, resumedAt: new Date().toISOString() };
        return rows[index];
    });
}

export async function refreshInputRequest(dir, sessionId, input, send, gateCurrent) {
    const claim = await mutate(dir, rows => {
        const row = rows.find(item => item.id === input.id);
        if (!row || row.version !== input.version || row.sessionId !== sessionId || row.supersededBy) throw conflict('This request changed. Reopen Needs your input.');
        if (row.status === 'resumed' || current(dir, row, gateCurrent)) throw conflict('Only a stale, unapplied request needs a fresh review.');
        if (row.refresh && row.refresh.status !== 'blocked') throw conflict('A fresh review was already requested. It will not be sent twice.');
        const next = { ...row, refresh: { id: randomUUID(), status: 'dispatching', at: new Date().toISOString() } };
        rows[rows.indexOf(row)] = next;
        return next;
    });
    let status;
    let error = null;
    try {
        status = await send([
            'The user requested a fresh Companion question or review because the document changed.',
            `Request identity (data): ${JSON.stringify({ spec: claim.spec, id: claim.id, runId: claim.runId, key: claim.key, kind: claim.kind })}`,
            'Re-evaluate the current documents for this paused command, then publish_input_request using the same spec, runId and key with the current question and choices. For an engine gate, first call list_workflow_review_gates and include its current run, step and version as engineGate; if the run no longer matches, do not resume it.',
            'This is not an answer or approval. Do not apply any old response, advance the workflow, or bypass native permissions. Publish the replacement and end the turn.',
        ].join('\n'), claim) ? 'sent' : 'blocked';
        if (status === 'blocked') error = 'No session accepted the fresh-review request. You can retry.';
    } catch (failure) {
        status = 'uncertain';
        error = `Fresh-review delivery is uncertain: ${failure.message}. Check the owning session before retrying.`;
    }
    return mutate(dir, rows => {
        const row = rows.find(item => item.id === claim.id);
        const next = { ...row, refresh: { ...row.refresh, status, error } };
        rows[rows.indexOf(row)] = next;
        return project(dir, next, sessionId, gateCurrent);
    });
}

export const INPUT_REQUEST_RULE = `When the SpecKit Companion canvas is open, route Companion clarification questions and required spec/plan review gates through its publish_input_request action, not chat tables or ask_user. If a Spec Kit workflow engine pauses at a Companion review gate, inspect the exact paused run through the board's workflow review actions and publish it with engineGate including its run, step and reviewVersion and set runId to that run; never guess which spec owns a run. Publish only gates the selected workflow actually requires, never invent extra approvals or pause an unattended command that intentionally skips them. Use a stable runId naming the paused command and a unique key for each question; include the question, decision context, choices and tradeoffs. Publish, then end the turn without continuing the blocked command. The user answers in Needs your input; the canvas sends a scoped continuation. Read its stored response with read_input_request, apply the answer, and acknowledge_input_response after applying it. If publication is unavailable or fails, explicitly use the host's normal question surface instead; never pretend the canvas captured it. This protocol never replaces native security approvals, authentication, trust, or external terminal prompts.`;

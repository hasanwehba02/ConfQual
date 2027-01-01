import { reviewHints } from './reviewHints.js';

const base = '/api/conference-access/native-reviewers';
const when = value => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });

const trackNames = { research: 'Research Papers', demos: 'Invited Demos' };
const bidLabels = [['', 'No bid'], ['want', 'I want to review it'], ['can', 'I can review it'], ['avoid', 'I would rather not']];

function progress({ review_version: version, overdue, deadline, reminded_at: reminded }) {
    if (version) return `Version ${version} submitted`;
    const due = overdue ? `Overdue since ${when(deadline)}` : deadline ? `Review due ${when(deadline)}` : 'Review not submitted';
    return reminded ? `${due} · A chair reminded you on ${when(reminded)}` : due;
}

// The review form for one paper. It saves while the reviewer types and never replaces their
// text, here or on the server, without asking.
function wireReviewEditor() {
    const byId = name => document.getElementById(`reviewer-review${name}`);
    const section = byId('');
    const form = byId('-form');
    const status = byId('-status');
    const conflict = byId('-conflict');
    const submitButton = byId('-submit');
    const controls = new Map();
    let editor;

    const warn = event => event.preventDefault();
    const report = (target, text) => { if (target === editor) status.textContent = text; };
    const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
    // The unsent draft if there is one, otherwise the latest submitted version.
    const answersOf = data => {
        const source = data.draft ?? data.history[0] ?? {};
        return Object.fromEntries(data.form.fields.map(({ name, type }) => [name, source[name] ?? (type === 'score' ? null : '')]));
    };

    function markClean(target) {
        target.dirty = false;
        clearTimeout(target.timer);
        window.removeEventListener('beforeunload', warn);
    }

    async function request(target, method = 'GET', body) {
        const response = await fetch(target.url, { method,
            ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
        const data = await response.json().catch(() => null);
        if (!response.ok) throw Object.assign(new Error(data?.error || 'Review request failed.'), { status: response.status });
        return data;
    }

    function describe(data, answers) {
        return data.form.fields.map(({ name, label, options }) => {
            const line = document.createElement('p');
            const value = options ? options.find(option => option.value === answers[name])?.label : answers[name];
            line.textContent = `${label}: ${value || 'blank'}`;
            return line;
        });
    }

    function addField({ name, label, options, maxLength, required }) {
        const wrapper = document.createElement('label');
        const control = document.createElement(options ? 'select' : 'textarea');
        if (options) {
            control.append(new window.Option('Choose', ''), ...options.map(option => new window.Option(option.label, option.value)));
        } else {
            control.maxLength = maxLength;
            control.rows = maxLength > 1000 ? 8 : 2;
        }
        control.name = name;
        control.required = Boolean(options || required);
        wrapper.append(label, control);
        controls.set(name, control);
        return wrapper;
    }

    function showHints({ data, values }) {
        const hints = reviewHints(values, data.hint_rules);
        byId('-hints').replaceChildren(...hints.map(text => Object.assign(document.createElement('li'), { textContent: text })));
        byId('-hints-section').hidden = !hints.length;
        return hints;
    }

    function show(target, data) {
        markClean(target);
        Object.assign(target, { data, version: data.draft_version, values: answersOf(data), stale: false });
        // The review stays tied to the paper version the reviewer opened.
        target.submissionVersion ??= data.submission_version;
        if (target !== editor) return;
        controls.clear();
        byId('-fields').replaceChildren(...data.form.fields.map(addField));
        for (const [name, control] of controls) control.value = target.values[name] ?? '';
        showHints(target);
        byId('-deadline').textContent = !data.deadline ? 'No review deadline has been set.'
            : data.open ? `Review deadline: ${when(data.deadline)}. You can submit your review until then.`
                : `The review deadline passed on ${when(data.deadline)}. You can save a draft, but not submit it. Ask a chair for more time.`;
        if (data.awaiting_discussion) byId('-deadline').textContent += ' You submitted this review. You can change it only while the discussion of its track is open. You can still save a draft.';
        submitButton.disabled = !data.open || Boolean(data.awaiting_discussion);
        conflict.hidden = true;
        byId('-history').replaceChildren(...data.history.map(entry => {
            const item = document.createElement('li');
            const heading = document.createElement('strong');
            heading.textContent = `Version ${entry.version}, submitted ${when(entry.submitted_at)}, for paper version ${entry.submission_version}` +
                (entry.current_assignment ? '' : ' (earlier assignment)');
            item.append(heading, ...describe(data, entry));
            return item;
        }));
        if (!data.history.length) byId('-history').textContent = 'Nothing submitted yet.';
        status.textContent = data.draft ? `Draft saved ${when(data.draft_saved_at)}. It is not submitted.` : '';
    }

    // After a 409: finds out whether the stored text differs, and if so offers the choice.
    async function compare(target) {
        const other = await request(target);
        if (other.draft_version === target.version) return false;
        if (same(answersOf(other), target.values)) {
            show(target, other);
            return true;
        }
        Object.assign(target, { other, stale: true });
        if (target === editor) {
            byId('-other').replaceChildren(...describe(other, answersOf(other)));
            conflict.hidden = false;
        }
        report(target, 'Not saved. Choose which text to keep.');
        return true;
    }

    // Saves and submissions of one review run one after another.
    function enqueue(target, task) {
        target.pending = (target.pending ?? Promise.resolve()).then(task);
        return target.pending;
    }

    function save(target) {
        clearTimeout(target.timer);
        return enqueue(target, async () => {
            if (!target.dirty || target.stale) return;
            const { values } = target;
            report(target, 'Saving…');
            try {
                const saved = await request(target, 'PUT', { draftVersion: target.version, answers: values });
                target.version = saved.draft_version;
                if (target.values !== values) return;
                markClean(target);
                report(target, `Draft saved ${when(saved.draft_saved_at)}. It is not submitted.`);
            } catch (error) {
                if (error.status === 409 && await compare(target).catch(() => false)) return;
                report(target, `Not saved: ${error.message} Your text is still here.`);
                if (!error.status || error.status >= 500 || [409, 429].includes(error.status)) target.timer = setTimeout(save, 10000, target);
            }
        });
    }

    function submit(target) {
        void save(target);
        return enqueue(target, async () => {
            if (target.stale || target.dirty) return;
            const payload = { submissionVersion: target.submissionVersion, answers: target.values };
            // Trying the same text again reuses the ID, so a lost response cannot submit twice.
            if (!same(target.attempt?.payload, payload)) target.attempt = { payload, requestId: window.crypto.randomUUID() };
            report(target, 'Submitting…');
            let receipt;
            try {
                receipt = await request(target, 'POST', { ...payload, requestId: target.attempt.requestId, draftVersion: target.version });
            } catch (error) {
                if (error.status === 409 && await compare(target).catch(() => false)) return;
                report(target, `Not submitted: ${error.message} Your text is still here.`);
                return;
            }
            target.attempt = null;
            target.onSubmitted(receipt.version);
            const done = `Version ${receipt.version} submitted ${when(receipt.submitted_at)}.`;
            try {
                show(target, await request(target));
                report(target, done);
            } catch {
                report(target, `${done} Reopen the paper to see it.`);
            }
        });
    }

    form.addEventListener('input', () => {
        const target = editor;
        target.values = Object.fromEntries(target.data.form.fields.map(({ name, type }) => {
            const { value } = controls.get(name);
            return [name, type !== 'score' ? value : value === '' ? null : Number(value)];
        }));
        showHints(target);
        target.dirty = true;
        window.addEventListener('beforeunload', warn);
        if (target.stale) return;
        report(target, 'Not saved yet.');
        clearTimeout(target.timer);
        target.timer = setTimeout(save, 1000, target);
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        const target = editor;
        if (!target || target.stale || form.inert) return;
        const hints = showHints(target).map(text => `${text}\n`).join('');
        if (!window.confirm(`${hints && `Before you submit:\n${hints}\n`}Submit this review to the chairs? You can change it afterwards only while the discussion of its track is open. Earlier versions are kept.`)) return;
        form.inert = true;
        void submit(target).finally(() => { form.inert = false; });
    });
    byId('-keep').addEventListener('click', () => {
        const target = editor;
        Object.assign(target, { version: target.other.draft_version, data: target.other, stale: false, dirty: true });
        conflict.hidden = true;
        void save(target);
    });
    byId('-take').addEventListener('click', () => show(editor, editor.other));

    return {
        isDirty: () => Boolean(editor?.dirty),
        async open(url, signal, onSubmitted) {
            const target = { url, onSubmitted };
            const data = await request(target);
            signal.throwIfAborted();
            editor = target;
            show(target, data);
            section.hidden = false;
        },
        // Saves what is left. Resolves to false if the reviewer chooses to stay with unsaved text.
        async leave() {
            const target = editor;
            if (target) {
                await save(target);
                if (target.dirty && !window.confirm('Your latest changes to this review are not saved. Leave and lose them?')) return false;
                markClean(target);
            }
            editor = null;
            section.hidden = true;
            return true;
        },
        // Leaves without saving, once the reviewer has given up access to the paper.
        discard() {
            if (editor) markClean(editor);
            editor = null;
            section.hidden = true;
        },
        // The dialog closed without asking, so a last save is all that can be done.
        abandon() { if (editor?.dirty) void save(editor); }
    };
}

export function wireReviewerPortal() {
    const dialog = document.getElementById('reviewer-portal-dialog');
    const status = document.getElementById('reviewer-portal-status');
    const invitations = document.getElementById('reviewer-invitations');
    const assignments = document.getElementById('reviewer-assignments');
    const detail = document.getElementById('reviewer-paper-detail');
    const title = document.getElementById('reviewer-paper-title');
    const abstract = document.getElementById('reviewer-paper-abstract');
    const metadata = document.getElementById('reviewer-paper-metadata');
    const download = document.getElementById('reviewer-download-pdf');
    const review = wireReviewEditor();
    let session;
    let busy = false;
    let selected;

    async function send(path, method = 'GET', body) {
        const signal = session.signal;
        const response = await fetch(base + path, { signal, method,
            ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
        const data = response.status === 204 ? null : await response.json();
        signal.throwIfAborted();
        if (!response.ok) throw new Error(data?.error || 'Reviewer request failed.');
        return data;
    }

    async function run(task) {
        if (busy) return;
        const activeSession = session;
        busy = true;
        status.textContent = 'Loading…';
        try {
            await task();
            if (activeSession === session && status.textContent === 'Loading…') status.textContent = '';
        } catch (error) {
            if (!activeSession.signal.aborted) status.textContent = error.message || 'Reviewer request failed.';
        } finally {
            if (activeSession === session) busy = false;
        }
    }

    function stay() {
        status.textContent = 'Your review is still open.';
    }

    async function loadAssignments(draftId) {
        if (!await review.leave()) return stay();
        detail.hidden = true;
        selected = null;
        const rows = await send(`/${encodeURIComponent(draftId)}/assignments`);
        assignments.replaceChildren();
        for (const assignment of rows) {
            const item = document.createElement('li');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-sm';
            button.textContent = assignment.title;
            const state = document.createElement('p');
            state.className = 'text-muted';
            state.textContent = progress(assignment);
            button.addEventListener('click', () => void run(async () => {
                if (!await review.leave()) return stay();
                detail.hidden = true;
                selected = null;
                const path = `/${encodeURIComponent(draftId)}/assignments/${encodeURIComponent(assignment.submission_id)}`;
                const paper = await send(path);
                title.textContent = paper.title;
                abstract.textContent = paper.abstract;
                metadata.replaceChildren();
                for (const [label, value] of [['Track', trackNames[paper.track] ?? ''], ['Version', String(paper.version)]]) {
                    const term = document.createElement('dt');
                    const definition = document.createElement('dd');
                    term.textContent = label;
                    definition.textContent = value;
                    metadata.append(term, definition);
                }
                selected = { draftId, submissionId: assignment.submission_id };
                download.hidden = !paper.file_id;
                detail.hidden = false;
                title.focus();
                await review.open(`${base}${path}/review`, session.signal, version => {
                    state.textContent = progress({ review_version: version });
                });
                window.dispatchEvent(new CustomEvent('review-paper-opened', { detail: selected }));
                status.textContent = 'Paper loaded.';
            }));
            item.append(button, state);
            assignments.append(item);
        }
        if (!rows.length) assignments.textContent = 'No assigned papers.';
        status.textContent = 'Assigned papers loaded.';
    }

    function profileForm(invitation) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Availability and expertise (chairs only)';
        const form = document.createElement('form');
        form.className = 'auth-form';
        const field = (text, tag, values) => {
            const label = document.createElement('label');
            const control = Object.assign(document.createElement(tag), values);
            label.append(text, control);
            form.append(label);
            return control;
        };
        const available = field('I can take more papers', 'input', { type: 'checkbox', checked: invitation.available });
        const capacity = field('Most papers at once (blank for no limit)', 'input', { type: 'number', min: 0, max: 100, value: invitation.capacity ?? '' });
        const expertise = field('Expertise', 'input', { maxLength: 1000, value: invitation.expertise ?? '' });
        const saveButton = document.createElement('button');
        saveButton.type = 'submit'; saveButton.className = 'btn btn-sm'; saveButton.textContent = 'Save';
        form.ariaLabel = `Availability and expertise for ${invitation.name} (${invitation.year}), ${trackNames[invitation.track] ?? ''}`;
        form.append(saveButton);
        form.addEventListener('submit', event => {
            event.preventDefault();
            void run(async () => {
                await send(`/${encodeURIComponent(invitation.draft_id)}/profile/${encodeURIComponent(invitation.track)}`, 'PUT', {
                    available: available.checked, capacity: capacity.value === '' ? null : Number(capacity.value), expertise: expertise.value
                });
                form.removeAttribute('data-dirty');
                status.textContent = 'Availability and expertise saved.';
            });
        });
        details.append(summary, form);
        return details;
    }

    async function loadBids(invitation) {
        const path = `/${encodeURIComponent(invitation.draft_id)}/bids/${encodeURIComponent(invitation.track)}`;
        const papers = await send(path);
        if (!await review.leave()) return stay();
        detail.hidden = true;
        assignments.replaceChildren(...papers.map(paper => {
            const item = document.createElement('li');
            const details = document.createElement('details');
            const summary = document.createElement('summary');
            const text = document.createElement('p');
            summary.textContent = paper.title;
            text.textContent = paper.abstract;
            details.append(summary, text);
            const choice = document.createElement('select');
            choice.ariaLabel = `Bid for ${paper.title}`;
            choice.append(...bidLabels.map(([value, label]) => new window.Option(label, value)));
            choice.value = paper.bid ?? '';
            choice.options[0].disabled = true;
            choice.addEventListener('change', () => void run(async () => {
                await send(`${path}/${encodeURIComponent(paper.submission_id)}`, 'PUT', { bid: choice.value });
                status.textContent = 'Bid saved.';
            }));
            item.append(details, choice);
            return item;
        }));
        if (!papers.length) assignments.textContent = 'No papers are open for bidding.';
        status.textContent = 'Papers open for bidding loaded. A bid does not assign a paper.';
    }

    async function loadInvitations() {
        const rows = await send('/invitations');
        invitations.replaceChildren();
        for (const invitation of rows) {
            const item = document.createElement('li');
            const name = `${invitation.name} (${invitation.year}), ${trackNames[invitation.track] ?? ''}`;
            item.append(`${invitation.name} (${invitation.year}) · ${trackNames[invitation.track] ?? ''} · ${invitation.status} `);
            for (const action of invitation.status === 'pending' ? ['accept', 'decline'] : []) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn btn-sm';
                button.textContent = action === 'accept' ? 'Accept invitation' : 'Decline invitation';
                button.ariaLabel = `${button.textContent} to ${name}`;
                button.addEventListener('click', () => void run(async () => {
                    button.disabled = true;
                    try {
                        await send(`/invitations/${encodeURIComponent(invitation.id)}/${action}`, 'POST');
                        await loadInvitations();
                        if (action === 'accept') await loadAssignments(invitation.draft_id);
                        status.textContent = action === 'accept' ? 'Invitation accepted.' : 'Invitation declined.';
                    } finally {
                        button.disabled = false;
                    }
                }));
                item.append(button);
            }
            if (invitation.status === 'accepted') {
                const show = document.createElement('button');
                show.type = 'button';
                show.className = 'btn btn-sm';
                show.textContent = 'Show assigned papers';
                show.ariaLabel = `Show assigned papers of ${name}`;
                show.addEventListener('click', () => void run(() => loadAssignments(invitation.draft_id)));
                item.append(show);
                if (invitation.bidding_open) {
                    const bid = document.createElement('button');
                    bid.type = 'button'; bid.className = 'btn btn-sm'; bid.textContent = 'Bid on papers';
                    bid.ariaLabel = `Bid on papers of ${name}`;
                    bid.addEventListener('click', () => void run(() => loadBids(invitation)));
                    item.append(bid);
                }
                item.append(profileForm(invitation));
            }
            invitations.append(item);
        }
        if (!rows.length) invitations.textContent = 'No active reviewer invitations.';
        status.textContent = 'Invitations loaded.';
    }

    document.getElementById('reviewer-portal-btn').addEventListener('click', () => {
        session?.abort();
        session = new AbortController();
        busy = false;
        selected = null;
        invitations.replaceChildren();
        assignments.replaceChildren();
        detail.hidden = true;
        dialog.showModal();
        void run(loadInvitations);
    });
    const conflictPath = () => `/${encodeURIComponent(selected.draftId)}/assignments/${encodeURIComponent(selected.submissionId)}/conflict`;
    document.getElementById('reviewer-declare-conflict').addEventListener('click', () => {
        if (!selected || !window.confirm('Declare a conflict with this paper? You lose access to it at once, including any draft. Submitted reviews are kept. This cannot be undone here.')) return;
        void run(async () => {
            const { draftId } = selected;
            await send(conflictPath(), 'POST', { certain: true });
            review.discard();
            await loadAssignments(draftId);
            status.textContent = 'Conflict recorded. You no longer have access to the paper.';
        });
    });
    document.getElementById('reviewer-possible-conflict').addEventListener('click', () => {
        const reason = selected && window.prompt('Describe the possible conflict. Only chairs without a conflict see this. You keep access until a chair decides.');
        if (!reason?.trim()) return;
        void run(async () => {
            await send(conflictPath(), 'POST', { certain: false, reason });
            status.textContent = 'Possible conflict reported to the chairs.';
        });
    });
    async function confirmClose(event) {
        if (!review.isDirty()) return;
        event.preventDefault();
        if (await review.leave()) dialog.close();
    }
    dialog.addEventListener('cancel', event => void confirmClose(event));
    dialog.addEventListener('submit', event => { if (event.target.method === 'dialog') void confirmClose(event); });
    dialog.addEventListener('close', () => {
        session?.abort();
        review.abandon();
    });
    download.addEventListener('click', () => void run(async () => {
        if (!selected) return;
        const path = `/${encodeURIComponent(selected.draftId)}/assignments/${encodeURIComponent(selected.submissionId)}/file`;
        const response = await fetch(base + path, { signal: session.signal });
        if (!response.ok) throw new Error('File unavailable.');
        const blob = await response.blob();
        session.signal.throwIfAborted();
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'submission.pdf';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
}

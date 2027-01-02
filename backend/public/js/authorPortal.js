import { markInvalid } from './a11y.js';
import { showAuthorDecision } from './decisionPortal.js';
import { showAuthorRebuttal } from './discussionPortal.js';

const base = '/api/conference-access/native-author';

export function wireAuthorPortal() {
    const dialog = document.getElementById('author-portal-dialog');
    const status = document.getElementById('author-portal-status');
    const invitations = document.getElementById('author-invitations');
    const claims = document.getElementById('author-coauthor-claims');
    const continuations = document.getElementById('author-import-continuations');
    const trackSelect = document.getElementById('author-track');
    const submissionSelect = document.getElementById('author-submission');
    const form = document.getElementById('author-submission-form');
    const withdraw = document.getElementById('author-withdraw');
    const receipts = document.getElementById('author-receipts');
    const policy = document.getElementById('author-track-policy');
    const fileLabel = document.getElementById('author-file-label');
    const fileGuidance = document.getElementById('author-file-guidance');
    const save = form.querySelector('[type="submit"]');
    let session;
    let tracks = [];
    let selected;
    let draftId;
    let requestId;
    let busy = false;

    async function send(path, method = 'GET', body) {
        const signal = session.signal;
        const response = await fetch(base + path, {
            signal, method,
            ...(body instanceof FormData ? { body } : body && {
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            })
        });
        const data = response.status === 204 ? null : await response.json();
        signal.throwIfAborted();
        if (!response.ok) throw new Error(data?.error || 'Submission request failed.');
        return data;
    }

    const track = () => tracks[Number(trackSelect.value)];
    const path = () => `/${track().draft_id}/tracks/${track().track}/submissions`;
    const trackName = value => value === 'research' ? 'Research Papers' : 'Invited Demos';

    function setBusy(value) {
        busy = value;
        trackSelect.disabled = value;
        submissionSelect.disabled = value;
        const readOnly = !track()?.allowed || selected?.status === 'withdrawn' || selected?.access === 'coauthor';
        for (const field of [form.elements.title, form.elements.abstract, form.elements.coauthors]) {
            field.readOnly = readOnly || value;
        }
        form.elements.file.disabled = readOnly || value;
        save.disabled = readOnly || value;
        withdraw.disabled = readOnly || value || !selected;
    }

    async function loadInvitations() {
        const rows = await send('/invitations');
        invitations.replaceChildren();
        for (const invitation of rows) {
            const item = document.createElement('li');
            item.textContent = `${invitation.name} (${invitation.year}) · ${invitation.status} `;
            if (invitation.status === 'pending') {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn btn-sm';
                button.textContent = 'Accept invitation';
                button.ariaLabel = `Accept invitation to ${invitation.name} (${invitation.year})`;
                button.dataset.discards = '';
                button.addEventListener('click', () => void run(async () => {
                    button.disabled = true;
                    try {
                        await send(`/invitations/${invitation.id}/accept`, 'POST');
                        await loadInvitations();
                        await loadTracks();
                        status.textContent = 'Invitation accepted.';
                    } finally {
                        button.disabled = false;
                    }
                }));
                item.append(button);
            }
            invitations.append(item);
        }
        if (!rows.length) invitations.textContent = 'No active invitations.';
        const coauthorClaims = await send('/coauthor-claims');
        claims.replaceChildren();
        for (const claim of coauthorClaims) {
            const item = document.createElement('li');
            item.textContent = `${claim.name} (${claim.year}) · ${trackName(claim.track)} `;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-sm';
            button.textContent = 'Accept coauthor invitation';
            button.ariaLabel = `Accept coauthor invitation to ${claim.name} (${claim.year}), ${trackName(claim.track)}`;
            button.dataset.discards = '';
            button.addEventListener('click', () => void run(async () => {
                button.disabled = true;
                try {
                    await send(`/${claim.draft_id}/tracks/${claim.track}/submissions/${claim.submission_id}/coauthor-claim`, 'POST');
                    await loadInvitations();
                    await loadTracks();
                    status.textContent = 'Coauthor access granted.';
                } finally {
                    button.disabled = false;
                }
            }));
            item.append(button);
            claims.append(item);
        }
        if (!coauthorClaims.length) claims.textContent = 'No pending coauthor invitations.';
        const nominations = await send('/import-continuations');
        continuations.replaceChildren();
        for (const nomination of nominations) {
            const row = document.createElement('li');
            row.textContent = `${nomination.title} · ${trackName(nomination.track)} · ${nomination.status} `;
            if (nomination.status === 'nominated') {
                const available = await send(`/${nomination.draftId}/tracks/${nomination.track}/submissions`);
                const eligible = available.filter(item => item.access === 'owner' && item.status === 'submitted');
                const select = document.createElement('select');
                select.setAttribute('aria-label', `Your submission to link to ${nomination.title}`);
                select.replaceChildren(...eligible.map(item => new window.Option(item.title, item.id)));
                const claim = document.createElement('button');
                claim.type = 'button';
                claim.className = 'btn btn-sm';
                claim.textContent = 'Claim imported submission';
                claim.ariaLabel = `Claim imported submission ${nomination.title}`;
                claim.disabled = !eligible.length;
                if (!eligible.length) row.append('Create a complete submission in this track, then reopen My submissions to claim it.');
                else {
                    row.append(select, claim);
                    claim.addEventListener('click', () => void run(async () => {
                        claim.disabled = true;
                        try {
                            await send(`/import-continuations/${nomination.id}/claim`, 'POST', { submissionId: select.value });
                            await loadInvitations();
                            status.textContent = 'Claim recorded. The lead chair must confirm the link.';
                        } finally {
                            claim.disabled = false;
                        }
                    }));
                }
            }
            continuations.append(row);
        }
        document.getElementById('author-invitations-section').open = rows.some(row => row.status === 'pending') ||
            coauthorClaims.length > 0 || nominations.some(row => row.status === 'nominated');
        if (!nominations.length) continuations.textContent = 'No imported papers to claim.';
    }

    async function loadTracks() {
        tracks = await send('/tracks');
        trackSelect.replaceChildren(...tracks.map((entry, index) =>
            new window.Option(`${entry.name} (${entry.year}) · ${trackName(entry.track)}`, String(index))));
        const opened = tracks.findIndex(entry => entry.draft_id === window.sessionStorage.getItem('confqual-open-conference'));
        if (opened >= 0) trackSelect.value = String(opened);
        window.sessionStorage.removeItem('confqual-open-conference');
        await loadSubmissions();
    }

    async function loadSubmissions(preferred = '') {
        form.hidden = true;
        receipts.replaceChildren();
        submissionSelect.replaceChildren();
        selected = null;
        await showAuthorDecision(null);
        await showAuthorRebuttal(null);
        if (!tracks.length) {
            policy.textContent = 'No published tracks are available to this account.';
            return;
        }
        const active = track();
        const deadline = new Intl.DateTimeFormat(undefined, {
            dateStyle: 'medium', timeStyle: 'short', timeZone: active.time_zone
        }).format(new Date(active.deadline));
        const closed = active.reason === 'invitation_required'
            ? 'You need an accepted author invitation to submit or make changes.'
            : 'The deadline has passed. Submissions can no longer be created, changed or withdrawn here. Contact the conference chair if you need to withdraw.';
        const about = [active.place, active.starts_on && [active.starts_on, active.ends_on !== active.starts_on && active.ends_on].filter(Boolean).join(' to '),
            active.website, active.contact_email && `Questions: ${active.contact_email}`].filter(Boolean).join(' · ');
        policy.textContent = `Submission deadline: ${deadline} (${active.time_zone}). ${active.allowed ? '' : closed} ${about}`.trim();
        const submissions = await send(path());
        submissionSelect.replaceChildren(new window.Option('New submission', ''),
            ...submissions.map(item => new window.Option(item.title, item.id)));
        submissionSelect.value = preferred || submissions[0]?.id || '';
        await showSubmission();
    }

    async function showSubmission() {
        selected = submissionSelect.value ? await send(`${path()}/${submissionSelect.value}`) : null;
        form.reset();
        draftId = selected?.id || window.crypto.randomUUID();
        requestId = window.crypto.randomUUID();
        receipts.replaceChildren();
        fileLabel.hidden = track().track !== 'research';
        fileGuidance.hidden = fileLabel.hidden || track().template?.anonymous === false;
        form.elements.file.required = !fileLabel.hidden && !selected;
        if (selected) {
            if (selected.access === 'coauthor') status.textContent = 'Coauthor access is read-only.';
            form.elements.title.value = selected.title;
            form.elements.abstract.value = selected.abstract;
            form.elements.coauthors.value = (selected.coauthors || []).map(author => `${author.name}, ${author.email}`).join('\n');
            for (const revision of selected.revisions || []) {
                const item = document.createElement('li');
                item.textContent = `Version ${revision.version} · ${revision.status} · ${new Date(revision.accepted_at).toLocaleString()} · Policy version ${revision.policy_version} · Receipt ${revision.receipt_id}${revision.file_id ? ` · File ${revision.file_id}` : ''}`;
                if (revision.file_id && revision.version === selected.version && selected.status === 'submitted') {
                    const download = document.createElement('button');
                    download.type = 'button';
                    download.className = 'btn btn-sm';
                    download.textContent = 'Download PDF';
                    download.ariaLabel = `Download PDF of version ${revision.version}`;
                    download.addEventListener('click', async () => {
                        try {
                            const response = await fetch(base + `${path()}/${selected.id}/revisions/${revision.version}/file`, { signal: session.signal });
                            if (!response.ok) throw new Error('File unavailable.');
                            const url = URL.createObjectURL(await response.blob());
                            const anchor = document.createElement('a');
                            anchor.href = url;
                            anchor.download = 'submission.pdf';
                            anchor.click();
                            setTimeout(() => URL.revokeObjectURL(url), 1000);
                        } catch (error) {
                            if (!session.signal.aborted) status.textContent = error.message;
                        }
                    });
                    item.append(' ', download);
                }
                receipts.append(item);
            }
        }
        form.hidden = false;
        setBusy(busy);
        const selectedPath = selected && `${path()}/${selected.id}`;
        await showAuthorDecision(selectedPath, session.signal);
        await showAuthorRebuttal(selectedPath, session.signal);
    }

    async function run(task) {
        if (busy) return;
        const activeSession = session;
        setBusy(true);
        status.textContent = '';
        try {
            await task();
        } catch (error) {
            if (!activeSession.signal.aborted) status.textContent = error.message;
        } finally {
            if (session === activeSession) setBusy(false);
        }
    }

    document.getElementById('author-portal-btn').addEventListener('click', () => {
        session?.abort();
        session = new AbortController();
        tracks = [];
        invitations.replaceChildren();
        claims.replaceChildren();
        continuations.replaceChildren();
        trackSelect.replaceChildren();
        submissionSelect.replaceChildren();
        receipts.replaceChildren();
        form.hidden = true;
        selected = null;
        busy = false;
        dialog.showModal();
        void run(async () => {
            await loadInvitations();
            await loadTracks();
        });
    });
    dialog.addEventListener('close', () => session?.abort());
    trackSelect.addEventListener('change', () => void run(() => loadSubmissions()));
    submissionSelect.addEventListener('change', () => void run(showSubmission));
    form.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            const coauthors = form.elements.coauthors.value.split('\n').filter(line => line.trim()).map(line => {
                const separator = line.lastIndexOf(',');
                if (separator < 1) {
                    markInvalid(form.elements.coauthors, status);
                    throw new Error('Enter each coauthor as name, email.');
                }
                return { name: line.slice(0, separator).trim(), email: line.slice(separator + 1).trim() };
            });
            const submission = {
                ...(selected ? { requestId, version: selected.version } : { submissionId: draftId }),
                title: form.elements.title.value, abstract: form.elements.abstract.value, coauthors
            };
            let body = submission;
            if (track().track === 'research') {
                body = new FormData();
                body.append('submission', JSON.stringify(submission));
                if (form.elements.file.files[0]) body.append('file', form.elements.file.files[0]);
            }
            const saved = await send(selected ? `${path()}/${selected.id}` : path(), selected ? 'PUT' : 'POST', body);
            await loadSubmissions(draftId);
            await loadInvitations();
            status.textContent = `Submission saved. Your receipt is below.${saved?.pdf_names_author
                ? ' Warning: the file properties of your PDF seem to name an author, and reviewers can see them. Remove the name and upload the PDF again before the deadline.' : ''}`;
        });
    });
    withdraw.addEventListener('click', () => {
        if (!selected || !window.confirm('Withdraw this submission? This is final: it cannot be edited or restored. Coauthors, reviewers and chairs lose access to it.')) return;
        void run(async () => {
            await send(`${path()}/${selected.id}/withdraw`, 'POST', { requestId, version: selected.version });
            await loadSubmissions(draftId);
            status.textContent = 'Submission withdrawn.';
        });
    });
}

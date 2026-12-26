const base = '/api/conference-access/native-reviewers';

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
    let session;
    let busy = false;
    let selected;

    async function send(path, method = 'GET') {
        const signal = session.signal;
        const response = await fetch(base + path, { signal, method });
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
        } catch (error) {
            if (!activeSession.signal.aborted) status.textContent = error.message || 'Reviewer request failed.';
        } finally {
            if (activeSession === session) busy = false;
        }
    }

    async function loadAssignments(draftId) {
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
            button.addEventListener('click', () => void run(async () => {
                detail.hidden = true;
                selected = null;
                const paper = await send(`/${encodeURIComponent(draftId)}/assignments/${encodeURIComponent(assignment.submission_id)}`);
                title.textContent = paper.title;
                abstract.textContent = paper.abstract;
                metadata.replaceChildren();
                for (const [label, value] of [['Track', paper.track], ['Version', String(paper.version)]]) {
                    const term = document.createElement('dt');
                    const definition = document.createElement('dd');
                    term.textContent = label;
                    definition.textContent = value;
                    metadata.append(term, definition);
                }
                selected = { draftId, submissionId: assignment.submission_id };
                download.hidden = !paper.file_id;
                detail.hidden = false;
                status.textContent = 'Paper loaded.';
            }));
            item.append(button);
            assignments.append(item);
        }
        if (!rows.length) assignments.textContent = 'No assigned papers.';
        status.textContent = 'Assigned papers loaded.';
    }

    async function loadInvitations() {
        const rows = await send('/invitations');
        invitations.replaceChildren();
        for (const invitation of rows) {
            const item = document.createElement('li');
            item.append(`${invitation.name} (${invitation.year}) · ${invitation.track} · ${invitation.status} `);
            for (const action of invitation.status === 'pending' ? ['accept', 'decline'] : []) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn btn-sm';
                button.textContent = action === 'accept' ? 'Accept invitation' : 'Decline invitation';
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
                show.addEventListener('click', () => void run(() => loadAssignments(invitation.draft_id)));
                item.append(show);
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
    dialog.addEventListener('close', () => session?.abort());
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

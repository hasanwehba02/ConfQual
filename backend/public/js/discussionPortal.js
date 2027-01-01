import { el, prose, request, renderPeerReviews, renderThread } from './decisionDom.js';

export function wireDiscussionPortal() {
    const dialog = document.getElementById('discussion-dialog');
    const status = document.getElementById('discussion-status');
    const paper = document.getElementById('discussion-paper');
    const thread = document.getElementById('discussion-thread');
    const messages = document.getElementById('discussion-messages');
    const reviews = document.getElementById('discussion-reviews');
    const form = document.getElementById('discussion-form');
    let session;
    let requestId;
    let rows = [];

    // A newer action or closing the dialog cancels the one in progress.
    async function run(task) {
        session?.abort();
        session = new AbortController();
        const { signal } = session;
        status.textContent = 'Working…';
        try {
            status.textContent = await task(signal) || '';
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        }
    }

    async function show(signal, body) {
        const { draft_id: draftId, submission_id: submissionId } = rows[Number(paper.value)];
        if (!body) thread.hidden = true;
        const discussion = await request(`/native-reviewers/${encodeURIComponent(draftId)}/assignments/${encodeURIComponent(submissionId)}/discussion`, signal, body);
        renderPeerReviews(reviews, discussion.reviews);
        renderThread(messages, discussion);
        form.hidden = !discussion.open;
        form.reset();
        requestId = window.crypto.randomUUID();
        thread.hidden = false;
        return discussion.open ? '' : 'This discussion is closed. You can still read it.';
    }

    document.getElementById('reviewer-open-discussions').addEventListener('click', () => {
        thread.hidden = true;
        paper.replaceChildren();
        dialog.showModal();
        void run(async signal => {
            rows = await request('/native-reviewers/discussions', signal);
            paper.replaceChildren(...rows.map((row, index) => new window.Option(`${row.title} · ${row.name} (${row.year})`, String(index))));
            if (!rows.length) return 'No discussions are open to you. You can join the discussion of a paper once you have submitted your review and the chairs have opened the discussion of its track.';
            return show(signal);
        });
    });
    dialog.addEventListener('close', () => session?.abort());
    paper.addEventListener('change', () => void run(signal => show(signal)));
    form.addEventListener('submit', event => {
        event.preventDefault();
        void run(async signal => {
            await show(signal, { requestId, body: form.elements.body.value });
            return 'Message posted.';
        });
    });
}

// The author's side of the optional response stage, for the selected submission.
export async function showAuthorRebuttal(path, signal) {
    const section = document.getElementById('author-rebuttal');
    const status = document.getElementById('author-rebuttal-status');
    const content = document.getElementById('author-rebuttal-content');
    const form = document.getElementById('author-rebuttal-form');
    section.hidden = true;
    status.textContent = '';
    if (!path) return;
    const url = `/native-author${path}/rebuttal`;

    function render(data) {
        const nodes = [];
        if (data.open) nodes.push(el('p', `Open until ${new Date(data.closes_at).toLocaleString()}. No decision has been shared with you by opening this stage.`));
        for (const review of data.reviews) nodes.push(el('h4', review.label), prose(review.comments));
        for (const row of data.rebuttals) nodes.push(el('h4', `Your response, version ${row.version} · ${new Date(row.written_at).toLocaleString()}`), prose(row.body));
        content.replaceChildren(...nodes);
        form.reset();
        form.hidden = !data.can_write;
        section.hidden = !data.open && !data.rebuttals.length;
        const requestId = window.crypto.randomUUID();
        form.onsubmit = async event => {
            event.preventDefault();
            const send = form.querySelector('button');
            send.disabled = true;
            status.textContent = 'Working…';
            try {
                render(await request(url, signal, { requestId, version: data.rebuttals[0]?.version ?? 0, body: form.elements.body.value }));
                status.textContent = 'Response sent.';
            } catch (error) {
                if (!signal.aborted) status.textContent = error.message;
            } finally {
                send.disabled = false;
            }
        };
    }
    render(await request(url, signal));
}

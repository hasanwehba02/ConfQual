import { el, prose, button, request, renderThread } from './decisionDom.js';

const outcomes = { accept: 'Accepted', reject: 'Rejected' };
const trackNames = { research: 'Research Papers', demos: 'Invited Demos' };
const stageNames = { rebuttal: 'Author response', meta_review: 'Meta-review', discussion: 'Discussion' };
const statusText = {
    ready: 'Ready to release',
    released: 'Released to the authors',
    already_released: 'Already released. Nothing was sent again',
    undecided: 'Not released: no decision is recorded',
    changed: 'Not released: the decision or its reviews changed after your preview. Preview it again',
    paper_changed: 'Not released: the authors revised the paper after this decision. Record the decision again',
    decider_conflicted: 'Not released: the chair who decided now has a conflict with this paper. Record the decision again yourself, then preview it',
    withdrawn: 'Not released: the paper was withdrawn',
    own_review_pending: 'Not released: submit your own review of this paper first',
    stage_open: 'Not released: an author response or meta-review stage is still open for this track',
    unavailable: 'Not released: you cannot handle this paper. If you have a conflict, ask another chair. If there is no other eligible chair, the lead chair can invite an assisting chair in Conference setup',
    failed: 'Not released: something went wrong. Try this paper again'
};

// Shows released content to an author and the same content to a chair as a preview.
function renderContent(content) {
    const nodes = [];
    if (content.update) nodes.push(el('p', 'This updates an earlier decision.'));
    nodes.push(el('p', `Decision: ${outcomes[content.outcome]}`));
    if (content.message) nodes.push(prose(content.message));
    for (const review of content.reviews) nodes.push(el('h4', review.label), prose(review.comments));
    if (!content.reviews.length) nodes.push(el('p', 'No review comments are included.'));
    return nodes;
}

export async function showAuthorDecision(path, signal) {
    const section = document.getElementById('author-decision');
    const body = document.getElementById('author-decision-content');
    section.hidden = true;
    body.replaceChildren();
    if (!path) return;
    const { released_at: releasedAt, content } = await request(`/native-author${path}/decision`, signal);
    if (!content) return;
    body.replaceChildren(el('p', `Released ${new Date(releasedAt).toLocaleString()}`), ...renderContent(content));
    section.hidden = false;
}

export function wireDecisionPortal() {
    const byId = id => document.getElementById(id);
    const dialog = byId('decisions-dialog');
    const status = byId('decisions-status');
    const papers = byId('decisions-papers');
    const previous = byId('decisions-previous');
    const next = byId('decisions-next');
    const previewButton = byId('decisions-preview');
    const previewSection = byId('decisions-preview-section');
    const previewList = byId('decisions-preview-list');
    const releaseButton = byId('decisions-release');
    const notice = byId('decisions-notification');
    const results = byId('decisions-results');
    const detail = byId('decisions-detail');
    const reviews = byId('decisions-reviews');
    const versions = byId('decisions-versions');
    const form = byId('decisions-form');
    let session;
    let draftId;
    let page = 1;
    let pageSize = 0;
    let previews = [];
    let current;
    let requestId;
    let busy = false;
    let discussionId;
    let metaId;
    let metaVersion = 0;
    let stageRows = [];
    const messages = byId('decisions-messages');
    const messageForm = byId('decisions-message-form');
    const metaSection = byId('decisions-meta');
    const metaReviews = byId('decisions-meta-reviews');
    const metaForm = byId('decisions-meta-form');
    const stageList = byId('decisions-stages');
    const stageForm = byId('decisions-stage-form');
    const send = (path, body) => request(`/native-chair/${encodeURIComponent(draftId)}${path}`, session.signal, body);

    async function run(task) {
        if (busy) return;
        const activeSession = session;
        busy = true;
        status.textContent = 'Working…';
        try {
            status.textContent = await task() || '';
        } catch (error) {
            if (!activeSession.signal.aborted) status.textContent = error.message;
        } finally {
            if (activeSession === session) busy = false;
        }
    }

    function clearPreview() {
        previews = [];
        previewList.replaceChildren();
        previewSection.hidden = true;
    }

    function describe(row) {
        if (row.own_review_pending) return 'you review this paper, so its reviews, scores, discussion and decision stay hidden from you until you submit your own review';
        const parts = [`${row.reviews} submitted review${row.reviews === 1 ? '' : 's'}`];
        if (!row.version) parts.push('no decision');
        else parts.push(`${outcomes[row.outcome]}, version ${row.version}`,
            row.released_version === row.version ? 'released'
                : row.released_version ? `not released (authors see version ${row.released_version})` : 'not released');
        if (row.paper_changed) parts.push('the authors revised the paper after this decision; record it again');
        return parts.join(' · ');
    }

    async function loadPapers() {
        clearPreview();
        const rows = await send(`/decisions?page=${page}`);
        pageSize = rows.length;
        previous.disabled = page <= 1;
        next.disabled = pageSize < 100;
        papers.replaceChildren(...rows.map(row => {
            const item = el('li');
            const label = el('label');
            const box = el('input');
            box.type = 'checkbox';
            box.value = row.id;
            box.disabled = !row.version || row.paper_changed || row.released_version === row.version;
            box.addEventListener('change', clearPreview);
            label.append(box, ` ${row.title} · ${describe(row)} `);
            item.append(label);
            if (!row.own_review_pending) {
                const open = button('Open', () => void run(async () => { await openPaper(row.id); byId('decisions-paper-title').focus(); }));
                open.ariaLabel = `Open ${row.title}`;
                open.dataset.discards = 'decisions-detail';
                item.append(open);
            }
            return item;
        }));
        if (!rows.length) papers.textContent = 'No papers are available to you here. Papers you have a conflict with are left to the other chairs. If there is no other eligible chair, the lead chair can invite an assisting chair in Conference setup.';
    }

    // Keeps what is typed when it reloads the paper already open.
    async function openPaper(id) {
        const reload = !detail.hidden && current?.id === id;
        if (!reload) detail.hidden = true;
        current = await send(`/decisions/${encodeURIComponent(id)}`);
        requestId = window.crypto.randomUUID();
        const paperVersion = version => `Paper version ${version}${version === current.version ? '' : ` (the authors have since submitted version ${current.version})`}`;
        byId('decisions-paper-title').textContent = current.title;
        reviews.replaceChildren(...current.reviews.map(review => {
            const item = el('li');
            item.append(el('p', `${review.reviewer_email} · Recommendation ${review.recommendation} (from -3 to 3) · Confidence ${review.confidence} of 5 · ${paperVersion(review.submission_version)}`));
            if (!review.counted) item.append(el('p', 'This reviewer no longer has access or has a conflict. Authors will not receive this review.'));
            item.append(el('h5', 'Comments to authors'), prose(review.comments_to_authors));
            if (review.comments_to_chairs) item.append(el('h5', 'Comments to chairs only'), prose(review.comments_to_chairs));
            if (review.ai_use) item.append(el('h5', 'AI tools used, as the reviewer reports'), prose(review.ai_use));
            return item;
        }));
        if (!current.reviews.length) reviews.textContent = 'No submitted reviews.';
        versions.replaceChildren(...current.decisions.map(decision => {
            const item = el('li');
            item.append(el('p', `Version ${decision.version} · ${outcomes[decision.outcome]} · ${decision.decided_by} · ${new Date(decision.decided_at).toLocaleString()} · ${paperVersion(decision.submission_version)} · ${decision.released_at ? `Released ${new Date(decision.released_at).toLocaleString()}` : 'Not released'}`),
                prose(`Rationale: ${decision.rationale}`));
            if (decision.message_to_authors) item.append(prose(`Message to authors: ${decision.message_to_authors}`));
            return item;
        }));
        if (!current.decisions.length) versions.textContent = 'No decision recorded.';
        if (!reload) for (const other of [form, messageForm, metaForm]) other.reset();
        showDiscussion(await send(`/decisions/${encodeURIComponent(id)}/discussion`));
        detail.hidden = false;
    }

    function showDiscussion(discussion) {
        metaVersion = discussion.meta_reviews[0]?.version ?? 0;
        discussionId = window.crypto.randomUUID();
        metaId = window.crypto.randomUUID();
        renderThread(messages, discussion);
        metaReviews.replaceChildren(...discussion.meta_reviews.map(row => {
            const item = el('li');
            item.append(el('p', `Version ${row.version} · ${new Date(row.written_at).toLocaleString()}`), prose(row.body));
            return item;
        }));
        if (!metaVersion) metaReviews.textContent = 'No meta-review.';
        metaForm.hidden = !discussion.meta_review_open;
        metaSection.hidden = !metaVersion && metaForm.hidden;
    }

    async function loadStages(rows) {
        stageRows = rows ?? await send('/stages');
        stageList.replaceChildren(...stageRows.map(row => el('li', `${trackNames[row.track]} · ${stageNames[row.stage]} · ${
            row.opens_at ? `${new Date(row.opens_at).toLocaleString()} to ${new Date(row.closes_at).toLocaleString()}` : 'Off'
        } · set ${new Date(row.set_at).toLocaleString()}${row.current ? row.open ? ' · open now' : '' : ' · replaced'}`)));
        if (!stageRows.length) stageList.textContent = 'Every stage is off on every track.';
    }

    function setStage(dates) {
        const { track, stage } = stageForm.elements;
        const version = stageRows.find(row => row.current && row.track === track.value && row.stage === stage.value)?.version ?? 0;
        void run(async () => {
            await loadStages(await send('/stages', { track: track.value, stage: stage.value, version, ...dates }));
            delete stageForm.dataset.dirty;
            clearPreview();
            return 'Stage saved. Decisions already released stay released.';
        });
    }

    byId('chair-open-decisions').addEventListener('click', () => {
        draftId = byId('chair-conference').value;
        if (!draftId) return;
        session?.abort();
        session = new AbortController();
        busy = false;
        page = 1;
        detail.hidden = true;
        results.replaceChildren();
        papers.replaceChildren();
        dialog.showModal();
        void run(async () => { await loadPapers(); await loadStages(); });
    });
    dialog.addEventListener('close', () => session?.abort());
    previous.addEventListener('click', () => void run(() => { page -= 1; return loadPapers(); }));
    next.addEventListener('click', () => void run(() => { page += 1; return loadPapers(); }));

    form.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            const { id, title, decisions } = current;
            const saved = await send(`/decisions/${encodeURIComponent(id)}`, {
                requestId, version: decisions[0]?.version ?? 0, outcome: form.elements.outcome.value,
                rationale: form.elements.rationale.value, message: form.elements.message.value
            });
            form.reset();
            await openPaper(id);
            await loadPapers();
            return `Decision version ${saved.version} recorded for ${title}. Authors cannot see it until you release it.`;
        });
    });

    messageForm.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            const discussion = await send(`/decisions/${encodeURIComponent(current.id)}/discussion`,
                { requestId: discussionId, body: messageForm.elements.body.value });
            messageForm.reset();
            showDiscussion(discussion);
            return 'Message posted.';
        });
    });
    metaForm.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            const discussion = await send(`/decisions/${encodeURIComponent(current.id)}/meta-review`,
                { requestId: metaId, version: metaVersion, body: metaForm.elements.body.value });
            metaForm.reset();
            showDiscussion(discussion);
            return 'Meta-review saved.';
        });
    });
    stageForm.addEventListener('submit', event => {
        event.preventDefault();
        const { opens, closes } = stageForm.elements;
        setStage({ opensAt: new Date(opens.value).toISOString(), closesAt: new Date(closes.value).toISOString() });
    });
    byId('decisions-stage-off').addEventListener('click', () => setStage({ opensAt: null, closesAt: null }));

    previewButton.addEventListener('click', () => void run(async () => {
        const submissionIds = [...papers.querySelectorAll('input:checked')].map(box => box.value);
        if (!submissionIds.length) return 'Select at least one paper with an unreleased decision.';
        clearPreview();
        results.replaceChildren();
        const rows = await send('/decision-preview', { submissionIds });
        previews = rows.filter(row => row.status === 'ready');
        previewList.replaceChildren(...rows.map(row => {
            const item = el('li');
            item.append(el('h4', row.title || 'Unavailable paper'));
            item.append(...(row.status === 'ready' ? renderContent(row.content) : [el('p', statusText[row.status])]));
            return item;
        }));
        notice.textContent = previews.length
            ? `Notification text, held and not sent: ${previews[0].notification.subject}. ${previews[0].notification.body}` : '';
        releaseButton.disabled = !previews.length;
        previewSection.hidden = false;
        return 'Preview ready. Nothing has been released.';
    }));

    releaseButton.addEventListener('click', () => {
        const count = previews.length;
        if (!count || !window.confirm(`Release ${count} decision${count === 1 ? '' : 's'} to the authors now? A release cannot be taken back. You can only release a correction.`)) return;
        void run(async () => {
            const rows = await send('/decision-releases', {
                papers: previews.map(({ submissionId, version, contentHash }) => ({ submissionId, version, contentHash }))
            });
            await loadPapers();
            // A chair who became conflicted can no longer reload the open paper.
            if (rows.some(row => row.submissionId === current?.id && row.status === 'unavailable')) detail.hidden = true;
            if (current && !detail.hidden) await openPaper(current.id);
            results.replaceChildren(...rows.map(row => el('li', `${row.title || 'Unavailable paper'}: ${statusText[row.status]}.`)));
            return `${rows.filter(row => row.status === 'released').length} of ${rows.length} released.`;
        });
    });
}

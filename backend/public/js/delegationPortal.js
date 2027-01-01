import { el, prose } from './decisionDom.js';
import { actionButton, createPortalDialog } from './portalDialog.js';

const get = id => document.getElementById(id);
const when = value => new Date(value).toLocaleString();
const trackNames = { research: 'Research Papers', demos: 'Invited Demos' };
const statusNames = {
    proposed: 'Waiting for a chair', refused: 'Refused by a chair', pending: 'Invited, not accepted yet', accepted: 'Accepted',
    declined: 'Declined', withdrawn: 'Withdrawn', expired: 'Expired', ended: 'Ended with the assignment'
};
const isOpen = row => ['proposed', 'pending', 'accepted'].includes(row.status);
// The same button repeats in every row, so its spoken name says which row.
const rowButton = (label, about, onClick) => Object.assign(actionButton(label, onClick), { ariaLabel: `${label}: ${about}` });
const contributionOf = row => row.contribution
    ? [el('p', `Contribution by ${row.email}, submitted ${when(row.contributed_at)}, for paper version ${row.contribution_paper_version}`), prose(row.contribution)]
    : [];

// The part of an open review where the assigned reviewer asks for help and reads it.
function wireReviewerSide() {
    const section = get('reviewer-delegation');
    const status = get('reviewer-delegation-status');
    const list = get('reviewer-delegations');
    const form = get('reviewer-delegation-form');
    let paper;

    async function send(target, suffix = '', method = 'GET', body) {
        const { draftId, submissionId } = target;
        const response = await fetch(`/api/conference-access/native-reviewers/${encodeURIComponent(draftId)}/assignments/${encodeURIComponent(submissionId)}/delegations${suffix}`,
            { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
        const data = response.status === 204 ? null : await response.json().catch(() => null);
        if (!response.ok) throw new Error(data?.error || 'Request failed.');
        return data;
    }

    // Adds to the review form and lets it save as if the reviewer had typed. Their own text stays.
    function copy(text) {
        const field = get('reviewer-review-form').elements.comments_to_authors;
        if (!field || field.closest('[inert]')) return;
        const joined = field.value.trim() ? `${field.value}\n\n${text}` : text;
        if (joined.length > field.maxLength) {
            status.textContent = 'Not copied: your comments to authors would be too long. Copy the parts you need by hand.';
            return;
        }
        field.value = joined;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.focus();
        status.textContent = 'Added to your comments to authors, after your own text. Edit it before you submit: the review is yours.';
    }

    function show(target, { policy, delegations }) {
        if (target !== paper) return;
        section.hidden = !policy && !delegations.length;
        form.hidden = !policy;
        get('reviewer-delegation-policy').textContent = policy
            ? `A chair approves each person before they are invited. At most ${policy.per_reviewer} at once for you on this track and ${policy.per_paper} for this paper. They see only this paper.`
            : 'Subreviewers are turned off for this track. Nobody you asked can open the paper now.';
        list.replaceChildren(...delegations.map(row => {
            const item = el('li');
            const until = row.status === 'pending' ? ` until ${when(row.expires_at)}` : row.status === 'accepted' ? `, access until ${when(row.expires_at)}` : '';
            item.append(el('p', `${row.email} · ${statusNames[row.status]}${until}`), ...contributionOf(row));
            if (row.contribution) item.append(rowButton('Copy into my draft', `contribution by ${row.email}`, () => copy(row.contribution)));
            if (isOpen(row)) {
                item.append(rowButton('Withdraw', `request for ${row.email}`, () => {
                    if (!window.confirm(`Withdraw this request? ${row.email} loses access to the paper at once. A submitted contribution is kept.`)) return;
                    void act(() => send(target, `/${encodeURIComponent(row.id)}`, 'DELETE'), 'Withdrawn.');
                }));
            }
            return item;
        }));
    }

    async function act(task, done = '') {
        const target = paper;
        status.textContent = 'Working…';
        try {
            await task();
            show(target, await send(target));
            if (target === paper) status.textContent = done;
        } catch (error) {
            if (target === paper) status.textContent = error.message;
        }
    }

    window.addEventListener('review-paper-opened', event => {
        paper = event.detail;
        section.hidden = true;
        form.reset();
        void act(async () => {});
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        const { email } = form.elements;
        const target = paper;
        void act(async () => {
            await send(target, '', 'POST', { email: email.value });
            form.reset();
        }, 'Request sent to the chairs. Nobody is invited until a chair approves.');
    });
}

function wireChairSide() {
    const status = get('subreviewers-status');
    const form = get('subreviewers-policy-form');
    const list = get('subreviewers-list');
    const { send, run, openFrom } = createPortalDialog(get('subreviewers-dialog'), status);
    let path;
    let policies = [];

    function showPolicy() {
        const { track, perReviewer, perPaper } = form.elements;
        const policy = policies.find(row => row.track === track.value);
        get('subreviewers-policy').textContent = policy
            ? `Allowed: at most ${policy.per_reviewer} at once per reviewer and ${policy.per_paper} per paper.` : 'Turned off.';
        perReviewer.value = policy?.per_reviewer ?? 1;
        perPaper.value = policy?.per_paper ?? 1;
        get('subreviewers-off').hidden = !policy;
    }

    async function load() {
        const data = await send(`${path}/delegations`);
        policies = data.policies;
        showPolicy();
        list.replaceChildren(...data.delegations.map(row => {
            const item = el('li');
            item.append(el('p', `${row.title} · ${trackNames[row.track] ?? ''}`),
                el('p', `${row.reviewer_email} asked for ${row.email} · ${statusNames[row.status]}`), ...contributionOf(row));
            if (row.own_review_pending) item.append(el('p', 'Submit your own review of this paper to read contributions to it.'));
            if (!isOpen(row)) return item;
            const url = `${path}/delegations/${encodeURIComponent(row.id)}`;
            const about = `${row.email} for ${row.title}`;
            if (row.ineligible) {
                item.append(el('p', row.status === 'proposed'
                    ? 'Cannot be approved: this person has a conflict with the paper or another role on it.'
                    : 'Has no access now: this person has a conflict with the paper or another role on it.'));
            } else if (row.status === 'proposed' && !row.mine) {
                item.append(rowButton('Approve', about, () => void run(async () => {
                    const { activationProof } = await send(`${url}/approve`, 'POST');
                    await load();
                    status.textContent = `Approved. ConfQual does not send an email. Tell ${row.email} to sign in and open My reviews, then Help with a review. Share this one-time activation code with them through a separate trusted channel: ${activationProof.proof}. It expires ${when(activationProof.expiresAt)}.`;
                })));
            } else if (row.status === 'proposed') {
                item.append(el('p', 'Another chair must decide on your own request.'));
            }
            const proposed = row.status === 'proposed';
            item.append(rowButton(proposed ? 'Refuse' : 'Withdraw', about, () => {
                if (!window.confirm(proposed ? 'Refuse this request?' : `Withdraw? ${row.email} loses access to the paper at once.`)) return;
                void run(async () => {
                    await send(url, 'DELETE');
                    await load();
                    status.textContent = proposed ? 'Request refused.' : 'Withdrawn.';
                });
            }));
            return item;
        }));
        if (!data.delegations.length) list.textContent = 'No requests on papers you can open.';
    }

    openFrom('chair-portal-dialog', 'Subreviewers', async () => {
        list.replaceChildren();
        const draftId = get('chair-conference').value;
        form.hidden = !draftId;
        if (!draftId) throw new Error('Choose a conference first.');
        path = `/native-chair/${encodeURIComponent(draftId)}`;
        await load();
    });
    form.elements.track.addEventListener('change', showPolicy);
    form.addEventListener('submit', event => {
        event.preventDefault();
        const { track, perReviewer, perPaper } = form.elements;
        void run(async () => {
            await send(`${path}/delegation-policy/${track.value}`, 'PUT', { perReviewer: Number(perReviewer.value), perPaper: Number(perPaper.value) });
            await load();
            status.textContent = 'Limits saved.';
        });
    });
    get('subreviewers-off').addEventListener('click', () => {
        if (!window.confirm('Turn off subreviewers for this track? Everyone helping on it loses access at once, until you allow it again.')) return;
        void run(async () => {
            await send(`${path}/delegation-policy/${form.elements.track.value}`, 'DELETE');
            await load();
            status.textContent = 'Turned off.';
        });
    });
}

function wireSubreviewerSide() {
    const status = get('subreviews-status');
    const list = get('subreviews-list');
    const section = get('subreview-paper');
    const form = get('subreview-form');
    const { send, run, openFrom, download } = createPortalDialog(get('subreviews-dialog'), status);
    const { text } = form.elements;
    let current;

    async function open(path) {
        section.hidden = true;
        current = null;
        const paper = await send(`${path}/paper`);
        current = { path, draftVersion: paper.draft_version, paperVersion: paper.version };
        get('subreview-paper-title').textContent = paper.title;
        get('subreview-paper-abstract').textContent = paper.abstract;
        get('subreview-paper-facts').textContent = [trackNames[paper.track], `Version ${paper.version}`,
            paper.anonymous ? 'The authors are hidden' : `Authors: ${[paper.author_email, ...paper.coauthors.map(({ name }) => name)].join(', ')}`,
            `You have access until ${when(paper.expires_at)}`].join(' · ');
        get('subreview-download').hidden = !paper.has_file;
        form.reset();
        text.value = paper.draft ?? paper.contribution ?? '';
        showSubmitted(paper.contribution, paper.contributed_at);
        section.hidden = false;
        get('subreview-paper-title').focus();
        status.textContent = paper.draft === null ? '' : 'Your saved draft is loaded. It is not submitted.';
    }

    function showSubmitted(contribution, at) {
        get('subreview-submitted').replaceChildren(...(contribution
            ? [el('p', `Submitted ${when(at)}. Submitting again replaces this text:`), prose(contribution)] : [el('p', 'Nothing submitted yet.')]));
    }

    async function load() {
        const rows = await send('/native-subreviewers/delegations');
        list.replaceChildren(...rows.map(row => {
            const item = el('li');
            const path = `/native-subreviewers/delegations/${encodeURIComponent(row.id)}`;
            const pending = row.status === 'pending';
            const about = `${row.name} (${row.year}), ${trackNames[row.track] ?? ''}, until ${when(row.expires_at)}`;
            item.append(el('p', `${row.name} (${row.year}) · ${trackNames[row.track] ?? ''} · ${pending ? 'Invitation, answer by' : 'Accepted, access until'} ${when(row.expires_at)}`));
            const leave = () => void run(async () => {
                await send(`${path}/decline`, 'POST');
                if (current?.path === path) {
                    form.reset();
                    section.hidden = true;
                    current = null;
                }
                await load();
                status.textContent = pending ? 'Invitation declined.' : 'You no longer have access to the paper.';
            });
            if (pending) {
                item.append(rowButton('Accept', about, () => void run(async () => {
                    await send(`${path}/accept`, 'POST');
                    await load();
                    status.textContent = 'Invitation accepted. You can open the paper.';
                })), rowButton('Decline', about, leave));
                return item;
            }
            const show = rowButton('Open paper', about, () => void run(() => open(path)));
            show.dataset.discards = 'subreview-form';
            item.append(show, rowButton('Stop helping', about, () => {
                if (window.confirm('Stop helping with this paper? You lose access at once, including any draft. A submitted contribution is kept.')) leave();
            }));
            return item;
        }));
        if (!rows.length) list.textContent = 'Nobody has asked for your help. An invitation appears here once a chair approves it.';
    }

    async function write(method, done) {
        const target = current;
        const value = text.value;
        const { draft_version: version, contributed_at: at } = await send(`${target.path}/contribution`, method,
            { draftVersion: target.draftVersion, text: value, ...(method === 'POST' ? { paperVersion: target.paperVersion } : {}) });
        target.draftVersion = version;
        if (text.value === value) form.removeAttribute('data-dirty');
        if (at) showSubmitted(value, at);
        status.textContent = done;
    }

    openFrom('reviewer-portal-dialog', 'Help with a review', async () => {
        list.replaceChildren();
        section.hidden = true;
        current = null;
        await load();
    });
    get('subreview-save').addEventListener('click', () => void run(() => write('PUT', 'Draft saved. Only you can see it.')));
    get('subreview-download').addEventListener('click', () => void run(() => download(`${current.path}/file`, 'submission.pdf')));
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (!window.confirm('Submit this to the assigned reviewer and the chairs?')) return;
        void run(() => write('POST', 'Contribution submitted.'));
    });
}

export function wireDelegationPortal() {
    wireReviewerSide();
    wireChairSide();
    wireSubreviewerSide();
}

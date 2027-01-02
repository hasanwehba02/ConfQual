import { reviewHints } from './reviewHints.js';
import { wireReminderEmails } from './reminderEmails.js';

const base = '/api/conference-access/native-chair';

function invitationStatus(result) {
    const proof = result?.activationProof;
    if (!proof?.proof) return 'Reviewer invitation sent.';
    const expiry = new Date(proof.expiresAt).toLocaleString();
    return `Invitation sent. Share this one-time activation code with the reviewer through a separate trusted channel: ${proof.proof}. It expires ${expiry}. This code is shown only once.`;
}

const when = value => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
const trackNames = { research: 'Research Papers', demos: 'Invited Demos' };

function reviewStatus({ reviewer_conflicted: conflicted, review_version: version, submitted_at: at, overdue, deadline, reminded_at: reminded }) {
    const submitted = version ? `version ${version} submitted ${when(at)}` : '';
    if (conflicted) return submitted ? `${submitted}, access blocked by a conflict` : 'access blocked by a conflict';
    if (submitted) return submitted;
    const due = overdue ? `overdue since ${when(deadline)}` : deadline ? `review due ${when(deadline)}` : 'review not submitted';
    return reminded ? `${due}, reminded ${when(reminded)}` : due;
}

const bidNames = { want: 'wants to review it', can: 'can review it', avoid: 'would rather not' };

export function wireChairPortal() {
    const dialog = document.getElementById('chair-portal-dialog');
    const status = document.getElementById('chair-portal-status');
    const invitations = document.getElementById('chair-invitations');
    const importNotice = document.getElementById('chair-import-notice');
    const conference = document.getElementById('chair-conference');
    const submission = document.getElementById('chair-submission');
    const detail = document.getElementById('chair-submission-detail');
    const title = document.getElementById('chair-paper-title');
    const abstract = document.getElementById('chair-paper-abstract');
    const metadata = document.getElementById('chair-paper-metadata');
    const download = document.getElementById('chair-download-pdf');
    const conflict = document.getElementById('chair-declare-conflict');
    const previous = document.getElementById('chair-previous');
    const next = document.getElementById('chair-next');
    const reviewerForm = document.getElementById('chair-reviewer-invite-form');
    const reviewerInvitations = document.getElementById('chair-reviewer-invitations');
    const reviewerAppointment = document.getElementById('chair-reviewer-appointment');
    const assignReviewer = document.getElementById('chair-assign-reviewer');
    const reviewerAssignments = document.getElementById('chair-reviewer-assignments');
    const deadlineForm = document.getElementById('chair-review-deadline-form');
    let withDemos = new Set();
    const hintForm = document.getElementById('chair-review-hint-form');
    const deadlines = document.getElementById('chair-review-deadlines');
    const submissionDeadlineForm = document.getElementById('chair-submission-deadline-form');
    const submissionDeadlines = document.getElementById('chair-submission-deadlines');
    let submissionRows = [];
    const showReviews = document.getElementById('chair-show-reviews');
    const reviewList = document.getElementById('chair-review-list');
    const reviewerOptions = document.getElementById('chair-reviewer-options');
    const possibleConflicts = document.getElementById('chair-possible-conflicts');
    const bidding = document.getElementById('chair-bidding');
    const toggleBidding = document.getElementById('chair-toggle-bidding');
    let biddingOpen = false;
    let page = 1;
    let pageSize = 0;
    let session;
    let selected;
    let busy = false;
    const itemPath = () => `/${conference.value}/submissions/${submission.value}`;

    async function send(path, method = 'GET', body) {
        const signal = session.signal;
        const root = path.startsWith('/drafts/') || path.startsWith('/native-chair/')
            ? '/api/conference-access' : base;
        const response = await fetch(root + path, {
            signal, method,
            ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
        });
        const data = response.status === 204 ? null : await response.json();
        signal.throwIfAborted();
        if (!response.ok) throw new Error(data?.error || 'Chair request failed.');
        return data;
    }

    async function run(task) {
        if (busy) return;
        const activeSession = session;
        busy = true;
        conference.disabled = submission.disabled = conflict.disabled = download.disabled = previous.disabled = next.disabled = true;
        reviewerForm.querySelector('button').disabled = reviewerAppointment.disabled = assignReviewer.disabled = true;
        status.textContent = '';
        try {
            await task();
        } catch (error) {
            if (!activeSession.signal.aborted) status.textContent = error.message;
        } finally {
            if (activeSession === session) {
                busy = false;
                conference.disabled = submission.disabled = conflict.disabled = download.disabled = false;
                reviewerForm.querySelector('button').disabled = reviewerAppointment.disabled = assignReviewer.disabled = false;
                previous.disabled = page <= 1;
                next.disabled = pageSize < 100;
            }
        }
    }

    async function loadInvitations() {
        const rows = await send('/invitations');
        invitations.replaceChildren();
        for (const invitation of rows) {
            const item = document.createElement('li');
            const name = `${invitation.name} (${invitation.year})`;
            const pending = invitation.status === 'pending';
            item.textContent = `${name} · Assisting chair · ${pending ? `Pending, expires ${new Date(invitation.expires_at).toLocaleString()}` : 'Accepted, access active'} `;
            if (pending) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn btn-sm';
                button.textContent = 'Accept chair invitation';
                button.ariaLabel = `Accept chair invitation for ${name}`;
                button.addEventListener('click', () => void run(async () => {
                    button.disabled = true;
                    try {
                        await send(`/invitations/${invitation.id}/accept`, 'POST');
                        await loadInvitations();
                        await loadConferences(invitation.draft_id);
                        status.textContent = `You are now an assisting chair of ${name}.`;
                    } catch (error) {
                        await loadInvitations();
                        throw error;
                    } finally {
                        button.disabled = false;
                    }
                }));
                item.append(button);
            }
            invitations.append(item);
        }
        if (!rows.length) invitations.textContent = 'No chair invitations. For imported conferences, see Members.';
        document.getElementById('chair-invitations-section').open = rows.some(row => row.status === 'pending');
    }

    // Without demos there is nothing to choose, here and in the dialogs opened from here.
    function showTracks() {
        const one = !withDemos.has(conference.value);
        document.body.toggleAttribute('data-one-track', one);
        if (one) for (const select of document.querySelectorAll('.track-choice select')) select.value = 'research';
    }

    async function loadConferences(wanted) {
        const rows = await send('/conferences');
        conference.replaceChildren(...rows.map(row =>
            new window.Option(`${row.name} (${row.year}) · ${row.role === 'lead_chair' ? 'Lead chair' : 'Assisting chair'}`, row.draft_id)));
        if (rows.some(row => row.draft_id === wanted)) conference.value = wanted;
        withDemos = new Set(rows.filter(row => row.demos !== false).map(row => row.draft_id));
        showTracks();
        page = 1;
        await loadSubmissions();
    }

    async function loadSubmissions() {
        selected = null;
        pageSize = 0;
        detail.hidden = true;
        submission.replaceChildren();
        reviewList.replaceChildren();
        deadlines.textContent = bidding.textContent = importNotice.textContent = '';
        reviewerOptions.replaceChildren();
        possibleConflicts.replaceChildren();
        if (!conference.value) {
            status.textContent = 'You are not a chair of a conference set up in ConfQual.';
            return;
        }
        const rows = await send(`/${conference.value}/submissions?page=${page}`);
        pageSize = rows.length;
        submission.replaceChildren(...rows.map(row => new window.Option(row.title, row.id)));
        if (rows.length) await showSubmission();
        else status.textContent = 'No accessible submissions. A conflicted chair must leave the paper to another eligible chair.';
        await loadReviewerInvitations();
        await loadReviewDeadlines();
        await loadHintRules();
        const papers = (count, track) => `${count} ${track === 'research' ? 'Research' : 'Demos'} ${count === 1 ? 'paper' : 'papers'}`;
        importNotice.textContent = (await send(`/${conference.value}/import-notices`)).flatMap(row => [
            row.blocked && `${papers(row.blocked, row.track)} closed to every chair and reviewer: an imported conflict of interest does not say who it belongs to, the import has no author list, or the imported record was deleted. Resolve it under Unnamed imported conflicts in Chair submissions, or ask your operator.`,
            row.without_authors && `Warning: ${papers(row.without_authors, row.track)} without an author list in the import, so author conflicts could not be checked.`,
            row.on_hold && `${papers(row.on_hold, row.track)} cannot get new reviewers until an imported-paper claim is confirmed, or its nomination is revoked or expires.`
        ]).filter(Boolean).join(' ');
    }

    async function loadReviewDeadlines() {
        reminders.refresh();
        const rows = await send(`/native-chair/${encodeURIComponent(conference.value)}/review-deadlines`);
        deadlines.textContent = rows?.length
            ? rows.map(row => `${trackNames[row.track]}: reviews due ${when(row.deadline)}.`).join(' ')
            : 'No review deadline is set, so reviewers can submit at any time.';
        submissionRows = await send(`/drafts/${encodeURIComponent(conference.value)}/deadlines`) ?? [];
        submissionDeadlines.textContent = submissionRows.map(row => `${trackNames[row.track]}: submissions close ${when(row.deadline)}${
            row.extensions?.at(-1)?.despite_conflict ? ' (last extended by the lead chair despite a conflict of interest, because no other chair could)' : ''}.`).join(' ');
    }

    async function loadHintRules() {
        const rules = await send(`/native-chair/${encodeURIComponent(conference.value)}/review-hints`);
        const { track, minWords, strongWords } = hintForm.elements;
        if (!rules?.[track.value]) return;
        minWords.value = rules[track.value].min_words;
        strongWords.value = rules[track.value].strong_score_words;
    }

    async function loadReviewerInvitations() {
        reviewerInvitations.replaceChildren();
        reviewerAppointment.replaceChildren(new window.Option('Choose a reviewer', ''));
        reviewerAssignments.replaceChildren();
        if (!conference.value) return;
        const rows = await send(`/drafts/${encodeURIComponent(conference.value)}/reviewer-invitations`);
        for (const invitation of rows) {
            const item = document.createElement('li');
            const track = trackNames[invitation.track];
            item.textContent = `${track} · ${invitation.email} · ${invitation.status} `;
            if (invitation.appointment_id) {
                const option = new window.Option(`${invitation.email} · ${track}`, invitation.appointment_id);
                option.dataset.track = invitation.track;
                reviewerAppointment.add(option);
                const revoke = document.createElement('button');
                revoke.type = 'button'; revoke.className = 'btn btn-sm'; revoke.textContent = 'Revoke reviewer access';
                revoke.ariaLabel = `Revoke reviewer access for ${invitation.email}, ${track}`;
                revoke.addEventListener('click', () => {
                    if (!window.confirm(`Revoke ${invitation.email} as a reviewer for ${track}? They immediately lose reviewer access to their assigned papers on this track. Their older reviewer invitations for this conference are cancelled or will be refused. Chair access is separate. Chair invitations are not affected.`)) return;
                    void run(async () => {
                        await send(`/native-chair/${encodeURIComponent(conference.value)}/reviewer-appointments/${encodeURIComponent(invitation.appointment_id)}`, 'DELETE');
                        await loadReviewerInvitations();
                        status.textContent = 'Reviewer access revoked. They can no longer open papers assigned to them as a reviewer on this track.';
                    });
                });
                item.append(invitation.revocation_denied || revoke);
            }
            if (invitation.status === 'pending') {
                const revoke = document.createElement('button');
                revoke.type = 'button'; revoke.className = 'btn btn-sm'; revoke.textContent = 'Revoke invitation';
                revoke.ariaLabel = `Revoke invitation for ${invitation.email}, ${track}`;
                revoke.addEventListener('click', () => void run(async () => {
                    await send(`/drafts/${encodeURIComponent(conference.value)}/reviewer-invitations/${encodeURIComponent(invitation.id)}`, 'DELETE');
                    await loadReviewerInvitations();
                    status.textContent = 'Reviewer invitation revoked.';
                }));
                const resend = document.createElement('button');
                resend.type = 'button'; resend.className = 'btn btn-sm'; resend.textContent = 'Resend invitation';
                resend.ariaLabel = `Resend invitation to ${invitation.email}, ${track}`;
                resend.addEventListener('click', () => void run(async () => {
                    const created = await send(`/drafts/${encodeURIComponent(conference.value)}/reviewer-invitations/${encodeURIComponent(invitation.id)}/resend`, 'POST');
                    await loadReviewerInvitations();
                    status.textContent = `${invitationStatus(created)} The earlier invitation and code no longer work.`;
                }));
                item.append(revoke, resend);
            }
            reviewerInvitations.append(item);
        }
        await loadReviewerAssignments();
    }

    async function loadReviewerAssignments() {
        reviewerAssignments.replaceChildren();
        if (!conference.value || !selected) return;
        const rows = await send(`/native-chair/${encodeURIComponent(conference.value)}/reviewers/${encodeURIComponent(selected.track)}/assignments`);
        for (const assignment of rows.filter(row => row.submission_id === selected.id)) {
            const item = document.createElement('li');
            item.textContent = `${assignment.email} · ${reviewStatus(assignment)} `;
            const revoke = document.createElement('button');
            revoke.type = 'button'; revoke.className = 'btn btn-sm'; revoke.textContent = 'Revoke assignment';
            revoke.ariaLabel = `Revoke assignment of ${assignment.email}`;
            revoke.addEventListener('click', () => void run(async () => {
                await send(`/native-chair/${encodeURIComponent(conference.value)}/review-assignments/${encodeURIComponent(assignment.id)}`, 'DELETE');
                await loadReviewerAssignments();
                status.textContent = 'Reviewer assignment revoked.';
            }));
            item.append(revoke);
            if (!assignment.review_version && !assignment.reviewer_conflicted) {
                const remind = document.createElement('button');
                remind.type = 'button'; remind.className = 'btn btn-sm'; remind.textContent = 'Remind';
                remind.ariaLabel = `Remind ${assignment.email}`;
                remind.addEventListener('click', () => void run(async () => {
                    await send(`/native-chair/${encodeURIComponent(conference.value)}/review-assignments/${encodeURIComponent(assignment.id)}/reminder`, 'POST');
                    await loadReviewerAssignments();
                    status.textContent = `${assignment.email} will see the reminder in My reviews.`;
                }));
                item.append(remind);
            }
            if (assignment.deadline) {
                const more = document.createElement('details');
                const summary = document.createElement('summary');
                summary.textContent = 'Give more time';
                summary.ariaLabel = `Give more time to ${assignment.email}`;
                const label = document.createElement('label');
                const until = document.createElement('input');
                until.type = 'datetime-local'; until.ariaLabel = `New deadline for ${assignment.email} (UTC)`;
                label.append('New deadline (UTC)', until);
                const extend = document.createElement('button');
                extend.type = 'button'; extend.className = 'btn btn-sm'; extend.textContent = 'Save new deadline';
                extend.ariaLabel = `Save new deadline for ${assignment.email}`;
                extend.addEventListener('click', () => void run(async () => {
                    until.required = true;
                    if (!until.reportValidity()) throw new Error('Choose the new deadline for this reviewer.');
                    await send(`/native-chair/${encodeURIComponent(conference.value)}/review-assignments/${encodeURIComponent(assignment.id)}/extension`, 'PUT',
                        { until: new Date(`${until.value}Z`).toISOString() });
                    await loadReviewerAssignments();
                    status.textContent = `${assignment.email} has more time for this paper.`;
                }));
                more.append(summary, label, extend);
                item.append(more);
            }
            reviewerAssignments.append(item);
        }
        if (!reviewerAssignments.children.length) reviewerAssignments.textContent = 'No reviewers assigned to this paper.';
        await loadReviewerOptions();
    }

    async function loadReviewerOptions() {
        const options = await send(itemPath() + '/reviewer-options');
        biddingOpen = Boolean(options?.bidding_open);
        toggleBidding.textContent = `${biddingOpen ? 'Close' : 'Open'} bidding for ${trackNames[selected.track]}`;
        bidding.textContent = `Bidding for ${trackNames[selected.track]} is ${biddingOpen ? 'open' : 'closed'}. While it is open, every reviewer of this track can read the titles and abstracts of papers they have no conflict with.`;
        reviewerOptions.replaceChildren(...(options?.reviewers ?? []).map(reviewer => {
            const item = document.createElement('li');
            item.textContent = [reviewer.email, reviewer.accepting ? 'can take more papers' : 'not taking more papers',
                `${reviewer.papers} assigned that you can see`, reviewer.bid && bidNames[reviewer.bid],
                reviewer.expertise && `expertise: ${reviewer.expertise}`].filter(Boolean).join(' · ');
            return item;
        }));
        possibleConflicts.replaceChildren(...(options?.possible_conflicts ?? []).map(report => {
            const item = document.createElement('li');
            item.textContent = `Possible conflict reported by ${report.email}: ${report.reason} ` +
                (report.resolution ? `(${report.resolution} ${when(report.resolved_at)})` : '');
            for (const [resolution, label] of report.resolution ? [] : [['confirmed', 'Confirm conflict'], ['dismissed', 'Not a conflict']]) {
                const button = document.createElement('button');
                button.type = 'button'; button.className = 'btn btn-sm'; button.textContent = label;
                button.ariaLabel = `${label}, reported by ${report.email}`;
                button.addEventListener('click', () => void run(async () => {
                    await send(`/native-chair/${encodeURIComponent(conference.value)}/possible-conflicts/${encodeURIComponent(report.id)}/resolve`, 'POST', { resolution });
                    await loadReviewerAssignments();
                    status.textContent = 'Decision recorded.';
                }));
                item.append(button);
            }
            return item;
        }));
    }

    async function loadReviews() {
        reviewList.replaceChildren();
        if (!selected) {
            status.textContent = 'Choose a submission first.';
            return;
        }
        const rows = await send(itemPath() + '/reviews');
        const rules = (await send(`/native-chair/${encodeURIComponent(conference.value)}/review-hints`))?.[selected.track];
        for (const review of rows) {
            const item = document.createElement('li');
            const heading = document.createElement('strong');
            heading.textContent = `${review.email} · version ${review.version}, submitted ${when(review.submitted_at)}, for paper version ${review.submission_version}` +
                (review.assignment_ended ? ' (no longer assigned)' : '');
            item.append(heading, ...[`Recommendation (-3 to 3): ${review.recommendation}`, `Confidence (1 to 5): ${review.confidence}`,
                `Comments to authors: ${review.comments_to_authors}`,
                `Confidential comments to chairs: ${review.comments_to_chairs || 'None'}`,
                `AI tools used, as the reviewer reports: ${review.ai_use || 'None'}`,
                ...reviewHints(review, rules).map(text => `Hint: ${text}`)].map(text => {
                const line = document.createElement('p');
                line.textContent = text;
                return line;
            }));
            reviewList.append(item);
        }
        status.textContent = rows.length ? 'Submitted reviews loaded.' : 'No reviews submitted for this paper yet.';
    }

    async function showSubmission() {
        detail.hidden = true;
        reviewList.replaceChildren();
        selected = await send(itemPath());
        title.textContent = selected.title;
        abstract.textContent = selected.abstract;
        metadata.replaceChildren();
        const fields = [
            ['Track', selected.track === 'research' ? 'Research Papers' : 'Invited Demos'],
            ['Version', String(selected.version)],
            ['Received', new Date(selected.accepted_at).toLocaleString()],
            ['Visibility', selected.anonymous ? 'Blind submission' : 'Named submission']
        ];
        if (!selected.anonymous) {
            fields.push(['Author', selected.author_email], ['Coauthors',
                (selected.coauthors || []).map(person => `${person.name} (${person.email})`).join(', ') || 'None']);
        }
        for (const [label, value] of fields) {
            const term = document.createElement('dt');
            const definition = document.createElement('dd');
            term.textContent = label;
            definition.textContent = value;
            metadata.append(term, definition);
        }
        download.hidden = !selected.file_id;
        document.getElementById('chair-file-guidance').hidden = !selected.anonymous || !selected.file_id;
        detail.hidden = false;
        await loadReviewerAssignments();
    }

    document.getElementById('chair-portal-btn').addEventListener('click', () => {
        session?.abort();
        session = new AbortController();
        busy = false;
        const wanted = conference.value;
        invitations.replaceChildren();
        conference.replaceChildren();
        submission.replaceChildren();
        reviewerInvitations.replaceChildren();
        reviewerAppointment.replaceChildren();
        reviewerAssignments.replaceChildren();
        reviewerOptions.replaceChildren();
        possibleConflicts.replaceChildren();
        reviewList.replaceChildren();
        deadlines.textContent = bidding.textContent = '';
        detail.hidden = true;
        selected = null;
        dialog.showModal();
        void run(async () => {
            await loadInvitations();
            await loadConferences(wanted);
        });
    });
    dialog.addEventListener('close', () => session?.abort());
    // Suggestions are confirmed in a dialog above this one, which then shows the new assignments.
    window.addEventListener('reviewers-assigned', () => { if (dialog.open) void run(loadReviewerAssignments); });
    conference.addEventListener('change', () => void run(async () => { showTracks(); page = 1; await loadSubmissions(); }));
    previous.addEventListener('click', () => void run(async () => { page -= 1; await loadSubmissions(); }));
    next.addEventListener('click', () => void run(async () => { page += 1; await loadSubmissions(); }));
    submission.addEventListener('change', () => void run(showSubmission));
    reviewerForm.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            const created = await send(`/drafts/${encodeURIComponent(conference.value)}/reviewer-invitations`, 'POST', {
                track: reviewerForm.elements.track.value,
                email: reviewerForm.elements.email.value.trim()
            });
            reviewerForm.reset();
            await loadReviewerInvitations();
            status.textContent = invitationStatus(created);
        });
    });
    toggleBidding.addEventListener('click', () => void run(async () => {
        if (!selected) throw new Error('Choose a submission first.');
        await send(`/native-chair/${encodeURIComponent(conference.value)}/bidding/${encodeURIComponent(selected.track)}`, biddingOpen ? 'DELETE' : 'PUT');
        await loadReviewerOptions();
        status.textContent = biddingOpen ? 'Bidding opened.' : 'Bidding closed.';
    }));
    showReviews.addEventListener('click', () => void run(loadReviews));
    deadlineForm.addEventListener('submit', event => {
        event.preventDefault();
        const { track, deadline } = deadlineForm.elements;
        void run(async () => {
            await send(`/native-chair/${encodeURIComponent(conference.value)}/review-deadlines/${track.value}`, 'PUT',
                { deadline: new Date(`${deadline.value}Z`).toISOString() });
            deadlineForm.reset();
            await loadReviewDeadlines();
            await loadReviewerAssignments();
            status.textContent = 'Review deadline set.';
        });
    });
    const reminders = wireReminderEmails({ send, conferenceId: () => conference.value });
    hintForm.addEventListener('change', event => { if (event.target === hintForm.elements.track) void run(loadHintRules); });
    hintForm.addEventListener('submit', event => {
        event.preventDefault();
        const { track, minWords, strongWords } = hintForm.elements;
        void run(async () => {
            await send(`/native-chair/${encodeURIComponent(conference.value)}/review-hints/${track.value}`, 'PUT',
                { min_words: Number(minWords.value), strong_score_words: Number(strongWords.value) });
            status.textContent = 'Review hints saved.';
        });
    });
    submissionDeadlineForm.addEventListener('submit', event => {
        event.preventDefault();
        const { track, deadline } = submissionDeadlineForm.elements;
        if (!window.confirm(`Extend the ${trackNames[track.value]} submission deadline to ${deadline.value.replace('T', ' ')} UTC? Authors see it immediately. A closed track reopens for submissions, edits and withdrawals. You cannot move a deadline earlier.`)) return;
        void run(async () => {
            await send(`/drafts/${encodeURIComponent(conference.value)}/tracks/${track.value}/deadline-extension`, 'POST', {
                currentDeadline: submissionRows.find(row => row.track === track.value)?.deadline, deadline: new Date(`${deadline.value}Z`).toISOString()
            });
            submissionDeadlineForm.reset();
            await loadReviewDeadlines();
            status.textContent = 'Submission deadline extended.';
        });
    });
    assignReviewer.addEventListener('click', () => void run(async () => {
        const appointment = reviewerAppointment.selectedOptions[0];
        if (!selected || !appointment?.value || appointment.dataset.track !== selected.track) {
            status.textContent = 'Choose an appointed reviewer for this paper’s track.';
            return;
        }
        await send(`/native-chair/${encodeURIComponent(conference.value)}/reviewers/${encodeURIComponent(selected.track)}/assignments`, 'POST', {
            submissionId: selected.id,
            appointmentId: appointment.value
        });
        await loadReviewerAssignments();
        status.textContent = 'Reviewer assigned.';
    }));
    conflict.addEventListener('click', () => {
        if (!selected || !window.confirm('Declare a conflict and revoke your access to this submission?')) return;
        void run(async () => {
            await send(itemPath() + '/conflict', 'POST');
            await loadSubmissions();
            status.textContent = 'Conflict recorded. Access to the submission has been removed. Another chair must handle it, and must record any unreleased decision of yours again. If there is no other eligible chair, the lead chair can invite an assisting chair in Conference setup.';
        });
    });
    download.addEventListener('click', () => void run(async () => {
        const response = await fetch(base + itemPath() + `/revisions/${selected.version}/file`, { signal: session.signal });
        if (!response.ok) throw new Error('File unavailable.');
        const url = URL.createObjectURL(await response.blob());
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'submission.pdf';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
}

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startConference } from './nativeOperationsFixture.mjs';

const answers = { recommendation: 1, confidence: 3, comments_to_authors: 'REVIEW-FOR-AUTHORS', comments_to_chairs: '' };

// A conference with an imported edition, and every way a reviewer or chair can reach one paper.
// The app allows 500 requests per test file.
export async function startImportedConference(t) {
    const conference = await startConference(t);
    const { db, workspace, draft, actors, emails, appointment, call, request } = conference;
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    const chairUrl = `/native-chair/${draft}`;
    const nominationsUrl = `/drafts/${draft}/import-continuations`;
    const post = (url, actor, body = {}) => call(url, { actor, method: 'POST', body });

    // "outsider" and "coauthor" are two more reviewers. "reviewer" is the one the imports name.
    const appointments = { reviewer: appointment };
    for (const name of ['outsider', 'coauthor']) {
        const invitation = await one(`INSERT INTO native_reviewer_invitation (draft_id, track, email, invited_by, expires_at, status, accepted_by, resolved_at)
            VALUES ($1, 'research', $2, $3, now() + INTERVAL '1 day', 'accepted', $4, now()) RETURNING id`, [draft, emails[name], actors.lead, actors[name]]);
        appointments[name] = (await one(`INSERT INTO native_reviewer_appointment (draft_id, track, reviewer_id, invitation_id)
            VALUES ($1, 'research', $2, $3) RETURNING id`, [draft, actors[name], invitation.id])).id;
    }
    const assign = (id, name, actor = 'lead') => post(`${chairUrl}/reviewers/research/assignments`, actor, { submissionId: id, appointmentId: appointments[name] });

    const series = await one("INSERT INTO conference_series (workspace_id, name) VALUES ($1, 'Imported') RETURNING id", [workspace]);
    const edition = await one('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2028) RETURNING id', [workspace, series.id]);
    let external = 0;
    async function person(email) {
        const researcher = await one("INSERT INTO researcher (workspace_id, first_name, last_name, email) VALUES ($1, 'Synthetic', 'Person', $2) RETURNING id", [workspace, email]);
        const participant = await one('INSERT INTO participant (workspace_id, researcher_id, edition_id) VALUES ($1, $2, $3) RETURNING id', [workspace, researcher.id, edition.id]);
        return { id: participant.id, researcher: researcher.id };
    }
    const importedAuthor = await person(emails.author);
    async function importPaper(title, conflicted = []) {
        external += 1;
        const paper = await one('INSERT INTO paper (workspace_id, edition_id, external_submission_id, title) VALUES ($1, $2, $3, $4) RETURNING id', [workspace, edition.id, external, title]);
        await db.query('INSERT INTO paper_author_new (workspace_id, paper_id, participant_id, is_corresponding) VALUES ($1, $2, $3, true)', [workspace, paper.id, importedAuthor.id]);
        for (const who of conflicted) await db.query('INSERT INTO conflict (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [workspace, paper.id, who.id]);
        return paper.id;
    }
    const link = async (paperId, id) => (await one(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id,
            title, track, nominated_email, nominated_by, expires_at, status, claimed_by, submission_id, claimed_at, linked_by, linked_at)
        VALUES ($1, $2, 2028, $3, $4, $5, 'Imported', 'research', $6, $7, now(), 'linked', $8, $9, now(), $7, now()) RETURNING id`,
    [draft, workspace, edition.id, paperId, importedAuthor.id, emails.author, actors.lead, actors.author, id])).id;
    const nominate = paperId => post(nominationsUrl, 'lead', { editionId: edition.id, paperId, track: 'research', email: emails.author });
    const claimNomination = (id, submissionId) => post(`/native-author/import-continuations/${id}/claim`, 'author', { submissionId });
    const revoke = id => call(`${nominationsUrl}/${id}`, { method: 'DELETE' });

    // Reviewers discuss, and change a submitted review, only while this stage is open.
    await db.query(`INSERT INTO native_stage_window (draft_id, track, stage, version, opens_at, closes_at, set_by)
        VALUES ($1, 'research', 'discussion', 1, now() - INTERVAL '1 hour', now() + INTERVAL '1 hour', $2)`, [draft, actors.lead]);

    // Everything a reviewer can do with an assigned paper. The writes really happen when allowed.
    async function reviewerAnswers(actor, id) {
        const base = `/native-reviewers/${draft}/assignments`;
        const review = await call(`${base}/${id}/review`, { actor });
        const draftVersion = review.body?.draft_version ?? 0;
        const saved = await call(`${base}/${id}/review`, { actor, method: 'PUT', body: { draftVersion, answers } });
        const submitted = await post(`${base}/${id}/review`, actor, { requestId: randomUUID(), draftVersion: draftVersion + 1, submissionVersion: 1, answers });
        return {
            list: (await call(base, { actor })).body.some(row => row.submission_id === id),
            detail: (await call(`${base}/${id}`, { actor })).status === 200,
            file: (await request(`${base}/${id}/file`, { actor })).status === 200,
            review: review.status === 200, saved: saved.status === 200, submitted: submitted.status === 201,
            discussion: (await call(`${base}/${id}/discussion`, { actor })).status === 200,
            message: (await post(`${base}/${id}/discussion`, actor, { requestId: randomUUID(), body: 'Synthetic' })).status === 200,
            discussions: (await call('/native-reviewers/discussions', { actor })).body.some(row => row.submission_id === id)
        };
    }
    const reviewerAll = value => ({ list: value, detail: value, file: value, review: value, saved: value, submitted: value, discussion: value, message: value, discussions: value });
    async function chairAnswers(actor, id) {
        const lists = {};
        for (const [name, url, key] of [['submissions', 'submissions', 'id'], ['decisions', 'decisions', 'id'],
            ['assignments', 'reviewers/research/assignments', 'submission_id']]) {
            lists[name] = (await call(`${chairUrl}/${url}`, { actor })).body.some(row => row[key] === id);
        }
        const [preview] = (await post(`${chairUrl}/decision-preview`, actor, { submissionIds: [id] })).body;
        return {
            ...lists, preview: preview.status !== 'unavailable',
            detail: (await call(`${chairUrl}/submissions/${id}`, { actor })).status === 200,
            file: (await request(`${chairUrl}/submissions/${id}/revisions/1/file`, { actor })).status === 200,
            options: (await call(`${chairUrl}/submissions/${id}/reviewer-options`, { actor })).status === 200,
            reviews: (await call(`${chairUrl}/submissions/${id}/reviews`, { actor })).status === 200,
            decision: (await call(`${chairUrl}/decisions/${id}`, { actor })).status === 200,
            discussion: (await call(`${chairUrl}/decisions/${id}/discussion`, { actor })).status === 200,
            message: (await post(`${chairUrl}/decisions/${id}/discussion`, actor, { requestId: randomUUID(), body: 'Synthetic' })).status === 200
        };
    }
    const chairAll = value => ({ submissions: value, decisions: value, assignments: value, preview: value, detail: value, file: value,
        options: value, reviews: value, decision: value, discussion: value, message: value });
    const counts = async (actor = 'lead') => {
        const { status, body } = await call(`${chairUrl}/import-notices`, { actor });
        assert.equal(status, 200);
        return body.find(row => row.track === 'research') ?? null;
    };
    const canRevoke = async () => (await call(`/drafts/${draft}/reviewer-invitations`)).body.every(row => row.revocation_denied === null);
    return { ...conference, chairUrl, nominationsUrl, post, appointments, assign, edition, importedAuthor, person, importPaper, link, nominate,
        claimNomination, revoke, reviewerAnswers, reviewerAll, chairAnswers, chairAll, counts, canRevoke };
}

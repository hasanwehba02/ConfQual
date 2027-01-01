const ExcelJS = require('exceljs');
const db = require('../config/database');
const runImporter = require('../importer/runImporter');
const { runWithFileContext } = require('../importer/workbookReader');
const { AppError } = require('../utils/appError');
const { headers } = require('../utils/sampleWorkbook');
const { conflictSql, conflictPairsSql } = require('./nativeAccess');
const { verifiedEmail } = require('../middleware/verifiedEmail');
const { uuid } = require('../utils/patterns');
const { ownReviewPending } = require('./nativeDecisions');

// Conferences run in ConfQual use the analytics of imported ones: their records are written as the
// sheets of an export and go through the same importer, so every indicator is calculated the same way.
// Only the chairs of the conference may read the result. A paper that one of them may not open,
// or whose latest decision is not released, is left out entirely.

// True when paper "s" has to stay closed to this chair, or when that cannot be decided.
const closedTo = (account, email) => `(${conflictSql('s', account, email)} OR ${ownReviewPending(account)}) IS NOT FALSE`;

// Hides those editions from everyone else, and from a chair who has gained a conflict since. Runs
// inside the workspace scope, before anything reads analytics.
async function hideNativeEditions(req, _res, next) {
    try {
        const { rows } = await db.queryUnscoped(`SELECT e.id FROM edition e JOIN conference_draft d ON d.id = e.native_draft_id
            WHERE e.workspace_id = $1 AND ($3::text IS NOT NULL
                AND EXISTS (SELECT 1 FROM workspace_member m WHERE m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin')
                AND (d.lead_user_id = $2 OR EXISTS (SELECT 1 FROM native_chair_invitation i
                    WHERE i.draft_id = d.id AND i.accepted_by = $2 AND i.status = 'accepted'))
                AND NOT EXISTS (SELECT 1 FROM paper shown JOIN native_submission s ON s.id = shown.native_submission_id
                    WHERE shown.edition_id = e.id AND ${closedTo('$2', '$3')})) IS NOT TRUE`, [db.getWorkspaceId(), uuid.test(req.user?.sub) ? req.user.sub : null, verifiedEmail(req.authUser)]);
        return rows.length ? db.withHiddenEditions(rows.map(row => row.id), () => next()) : next();
    } catch (error) {
        return next(error);
    }
}

async function readShown(client, draftId) {
    const { rows: [shown] } = await client.query(`SELECT e.id AS edition_id, e.uploaded_at AS updated_at,
            (SELECT count(*)::int FROM paper WHERE edition_id = e.id) AS papers
        FROM edition e WHERE e.native_draft_id = $1`, [draftId]);
    return shown ?? null;
}

async function readRecords(client, draftId, lead, leadEmail) {
    const { rows: papers } = await client.query(`WITH judge AS MATERIALIZED (SELECT $2::uuid AS account, $3::text AS email
            UNION ALL SELECT accepted_by, email FROM native_chair_invitation WHERE draft_id = $1 AND status = 'accepted')
        SELECT s.id, s.author_id, r.title, r.author_email, r.coauthors, released.outcome,
            t.template->>'anonymous' = 'false' AS named, sent.accepted_at AS submitted_at, r.accepted_at AS updated_at
        FROM native_submission s
        JOIN draft_track_policy t ON (t.draft_id, t.track, t.version) = (s.draft_id, s.track, s.policy_version)
        JOIN LATERAL (SELECT * FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
        JOIN native_submission_revision sent ON sent.submission_id = s.id AND sent.version = 1
        JOIN native_released_decision released ON released.submission_id = s.id
        WHERE s.draft_id = $1 AND r.status = 'submitted'
            AND released.version = (SELECT max(version) FROM native_decision WHERE submission_id = s.id)
            AND NOT EXISTS (SELECT 1 FROM judge WHERE ${closedTo('judge.account', 'judge.email')})
        ORDER BY sent.accepted_at, s.id`, [draftId, lead, leadEmail]);
    const ids = papers.map(paper => paper.id);
    const read = async (sql, params = [ids]) => (await client.query(sql, params)).rows;
    const active = `native_reviewer_appointment p ON p.id = a.appointment_id AND p.revoked_at IS NULL`;
    const messages = await read(`SELECT submission_id, author_id, body, posted_at FROM native_discussion_message
        WHERE submission_id = ANY ($1::uuid[]) ORDER BY posted_at, id`);
    const metaReviews = await read(`SELECT DISTINCT ON (submission_id) submission_id, written_by, body, written_at FROM native_stage_entry
        WHERE submission_id = ANY ($1::uuid[]) AND stage = 'meta_review' ORDER BY submission_id, version DESC`);
    return {
        papers, messages, metaReviews,
        // The last two parts find people who wrote in a discussion before their role ended.
        committee: await read(`SELECT DISTINCT ON (account) account, email, role FROM (
                SELECT $2::uuid AS account, $3::text AS email, 'chair' AS role, 0 AS rank
                UNION ALL SELECT accepted_by, email, 'chair', 1 FROM native_chair_invitation WHERE draft_id = $1 AND status = 'accepted'
                UNION ALL SELECT p.reviewer_id, i.email, 'PC member', 2 FROM native_reviewer_appointment p
                    JOIN native_reviewer_invitation i ON i.id = p.invitation_id WHERE p.draft_id = $1 AND p.revoked_at IS NULL
                UNION ALL SELECT accepted_by, email, 'chair', 3 FROM native_chair_invitation WHERE draft_id = $1 AND accepted_by = ANY ($4::uuid[])
                UNION ALL SELECT accepted_by, email, 'PC member', 4 FROM native_reviewer_invitation WHERE draft_id = $1 AND accepted_by = ANY ($4::uuid[])
            ) role ORDER BY account, rank, email`,
        [draftId, lead, leadEmail, [...messages.map(row => row.author_id), ...metaReviews.map(row => row.written_by)]]),
        assignments: await read(`SELECT a.submission_id, p.reviewer_id, v.version, v.recommendation, v.confidence, v.comments_to_authors,
                v.submitted_at, helper.accepted_by AS helper_id, helper.email AS helper_email
            FROM native_review_assignment a JOIN ${active}
            LEFT JOIN native_submitted_review v ON v.assignment_id = a.id
            LEFT JOIN LATERAL (SELECT accepted_by, email FROM native_review_delegation g WHERE g.assignment_id = a.id
                AND g.status = 'accepted' AND g.contribution IS NOT NULL ORDER BY g.contributed_at DESC LIMIT 1) helper ON true
            WHERE a.submission_id = ANY ($1::uuid[]) AND a.revoked_at IS NULL ORDER BY a.assigned_at, a.id`),
        bids: await read(`SELECT a.submission_id, p.reviewer_id, a.bid FROM native_review_bid a JOIN ${active}
            WHERE a.submission_id = ANY ($1::uuid[]) ORDER BY a.submission_id, p.reviewer_id`),
        conflicts: await read(`SELECT DISTINCT a.submission_id, p.reviewer_id FROM (${conflictPairsSql}) a JOIN ${active} ORDER BY 1, 2`)
    };
}

// Numbers people as an export does: one number for each person, whichever roles they have.
function numberPeople(draftId, { papers, committee, assignments }) {
    const known = new Map(); // account or address -> person
    let count = 0;
    const person = (email, account, name) => {
        const found = known.get(account) ?? known.get(email) ?? { number: ++count, email };
        for (const key of [account, email]) if (key && !known.has(key)) known.set(key, found);
        found.name ??= name;
        return found;
    };
    // Chairs do not see the authors of an anonymous track. Each gets a number of their own, because
    // a shared one would connect a rejected paper to a published one.
    const hiddenAuthor = () => {
        const number = ++count;
        return { number, first: 'Hidden author', last: String(number), email: `author-${number}.${draftId}@hidden.invalid` };
    };
    for (const row of committee) person(row.email, row.account);
    for (const row of assignments) if (row.version && row.helper_id) person(row.helper_email, row.helper_id);
    const authors = papers.map(paper => [{ email: paper.author_email }, ...paper.coauthors].map((author, i) =>
        paper.named ? person(author.email, i === 0 ? paper.author_id : null, author.name) : hiddenAuthor()));
    return { authors, find: account => known.get(account), named: new Set(known.values()) };
}

// ConfQual knows most people by address only. A name that the workspace already has is kept.
async function namePeople(client, people) {
    const { rows } = await client.query(`SELECT lower(trim(email)) AS email FROM researcher
        WHERE lower(trim(email)) = ANY ($1::text[]) AND concat(first_name, last_name) <> ''`, [[...people].map(person => person.email)]);
    const existing = new Set(rows.map(row => row.email));
    for (const person of people) {
        const words = (person.name ?? '').trim().split(/\s+/);
        const last = words.length > 1 ? words.pop() : '';
        Object.assign(person, existing.has(person.email) ? { first: '', last: '' } : { first: words.join(' ') || person.email, last });
    }
}

const bidWords = { want: 'yes', can: 'maybe', avoid: 'no' };
const day = date => date.toISOString().slice(0, 10);
const time = date => date.toISOString().slice(11, 19);

// Comments to chairs, author responses, messages to authors and unsent drafts have no place in
// the analytics and stay out.
function toWorkbook({ papers, committee, assignments, bids, conflicts, messages, metaReviews }, { authors, find }) {
    const numbers = new Map(papers.map((paper, i) => [paper.id, i + 1]));
    const paper = row => numbers.get(row.submission_id);
    const reviewer = row => find(row.reviewer_id).number;
    const sheets = {
        'Submissions': [[...headers['Submissions'], 'Notified', 'Reviews sent'], ...papers.map((row, i) =>
            [i + 1, row.title, null, row.submitted_at.toISOString(), row.updated_at.toISOString(), null, null, row.outcome, 'yes', 'yes'])],
        'Program committee': [headers['Program committee'], ...committee.map(({ account, role }) => {
            const { number, first, last, email } = find(account);
            return [number, number, first, last, email, null, null, role];
        })],
        'Authors': [headers['Authors'], ...authors.flatMap((list, paperIndex) => list.map(({ number, first, last, email }, i) =>
            [paperIndex + 1, first, last, email, null, null, number, i === 0 ? 'yes' : 'no']))],
        'Submission assignment': [headers['Submission assignment'], ...assignments.map(row => [reviewer(row), paper(row)])],
        'Bids': [headers['Bids'], ...bids.map(row => [reviewer(row), paper(row), bidWords[row.bid]])],
        'Conflicts of interest': [headers['Conflicts of interest'], ...conflicts.map(row => [reviewer(row), paper(row)])],
        'Reviews': [[...headers['Reviews'], 'Subreviewer person #', 'Subreviewer first name', 'Subreviewer last name', 'Subreviewer email', 'Date', 'Time'],
            ...assignments.filter(row => row.version).map((row, i) => {
                const helper = find(row.helper_id);
                return [i + 1, paper(row), reviewer(row), null, i + 1, row.version, row.comments_to_authors,
                    `Overall evaluation: ${row.recommendation}\nReviewer's confidence: ${row.confidence}`, row.recommendation,
                    helper?.number, helper?.first, helper?.last, helper?.email, day(row.submitted_at), time(row.submitted_at)];
            })],
        'Comments': [headers['Comments'], ...messages.map(row => [paper(row), find(row.author_id)?.number, null, row.body, day(row.posted_at), time(row.posted_at)])],
        'Metareviews': [['Submission #', 'Member #', 'Member name', 'Recommendation', 'Text', 'Date', 'Time'],
            ...metaReviews.map(row => [paper(row), find(row.written_by)?.number, null, null, row.body, day(row.written_at), time(row.written_at)])]
    };
    const workbook = new ExcelJS.Workbook();
    for (const [name, rows] of Object.entries(sheets)) workbook.addWorksheet(name).addRows(rows);
    return workbook;
}

// Empties the edition before new records are written. Its thresholds, configuration and general notes stay.
// Notes about a paper or a person go: they may be about a paper that is now left out.
async function clearEdition(client, editionId) {
    await client.query('SELECT 1 FROM edition WHERE id = $1 FOR UPDATE', [editionId]);
    await client.query(`DELETE FROM note n WHERE n.edition_id = $1 AND NOT EXISTS (SELECT 1 FROM conference_note c WHERE c.note_id = n.id)
        AND NOT EXISTS (SELECT 1 FROM edition_note e WHERE e.note_id = n.id)`, [editionId]);
    await client.query('UPDATE note SET author_participant_id = NULL WHERE author_participant_id IN (SELECT id FROM participant WHERE edition_id = $1)', [editionId]);
    await client.query('DELETE FROM alert_occurrence WHERE edition_id = $1', [editionId]);
    await client.query("UPDATE edition_sentiment SET status = 'idle', run_id = NULL WHERE edition_id = $1", [editionId]);
    await client.query('DELETE FROM paper WHERE edition_id = $1', [editionId]);
    await client.query('DELETE FROM participant WHERE edition_id = $1', [editionId]);
}

// Creates the edition of the conference, or replaces its records. The caller holds the conference
// row, which keeps other writes out, and has checked that the actor is the lead chair.
async function showInAnalytics(client, draftId, req, enterWorkspace) {
    const { rows: [conference] } = await client.query(`SELECT p.name, p.year, p.workspace_id, e.id AS edition_id, e.conference_id, e.year AS edition_year,
            (SELECT count(*)::int FROM native_submission WHERE draft_id = p.draft_id) AS submissions,
            EXISTS (SELECT 1 FROM conference_series c JOIN edition taken ON taken.conference_id = c.id
                WHERE c.workspace_id = p.workspace_id AND c.name = p.name AND taken.year = p.year) AS taken
        FROM conference_publication p LEFT JOIN edition e ON e.native_draft_id = p.draft_id WHERE p.draft_id = $1`, [draftId]);
    if (!conference.edition_id && conference.taken) {
        throw new AppError('The analytics already show an imported edition with this name and year. Keep it: the conflicts of interest from the import are needed in this conference.', 409);
    }
    const records = await readRecords(client, draftId, req.user.sub, req.verifiedEmail);
    if (!records.papers.length) {
        throw new AppError('There is no paper to show yet. A paper is shown once its latest decision is released, unless a chair has or may have a conflict of interest with it or still has to review it.', 409);
    }
    await enterWorkspace(conference.workspace_id);
    const people = numberPeople(draftId, records);
    await namePeople(client, people.named);
    if (conference.edition_id) await clearEdition(client, conference.edition_id);
    const meta = { name: conference.name, year: conference.edition_year ?? conference.year, fromConference: true, seriesId: conference.conference_id };
    const { editionId } = await runWithFileContext(null, () => runImporter(null, meta, undefined, { partOfTransaction: true }),
        toWorkbook(records, people));
    await client.query('UPDATE edition SET native_draft_id = $2, uploaded_at = CURRENT_TIMESTAMP WHERE id = $1', [editionId, draftId]);
    await client.query(`UPDATE paper p SET native_submission_id = source.id FROM unnest($2::uuid[]) WITH ORDINALITY source(id, number)
        WHERE p.edition_id = $1 AND p.external_submission_id = source.number`, [editionId, records.papers.map(paper => paper.id)]);
    return { ...await readShown(client, draftId), workspaceId: conference.workspace_id, leftOut: conference.submissions - records.papers.length };
}

module.exports = { hideNativeEditions, readShown, showInAnalytics };

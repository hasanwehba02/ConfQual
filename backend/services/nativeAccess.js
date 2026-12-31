const db = require('../config/database');
const { AppError, NotFoundError } = require('../utils/appError');
const { importedConflict, importedAccountConflict, importedSourceMissing, importedUnidentified, importedWithoutAuthors, importedIdentities } = require('./importedConflict');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Every way an account proves in a conference that it owns an address: accepting an invitation,
// submitting a paper, joining one as coauthor, helping review one, registering to attend, or
// acting as its chair.
const proofs = [
    ...['reviewer', 'chair', 'author'].map(kind => ({ from: `native_${kind}_invitation proof`, draft: 'proof.draft_id', account: 'proof.accepted_by', address: 'proof.email' })),
    { from: 'native_submission mine JOIN native_submission_revision proof ON proof.submission_id = mine.id', draft: 'mine.draft_id', account: 'mine.author_id', address: 'proof.author_email' },
    { from: 'native_submission mine JOIN native_submission_coauthor proof ON proof.submission_id = mine.id', draft: 'mine.draft_id', account: 'proof.account_id', address: 'proof.email' },
    { from: 'native_review_delegation proof', draft: 'proof.draft_id', account: 'proof.accepted_by', address: 'proof.email' },
    ...['native_registration', 'native_chair_address'].map(table => ({ from: `${table} proof`, draft: 'proof.draft_id', account: 'proof.account_id', address: 'proof.email' }))
];

// Those addresses and the current one. Changing the account email therefore cannot hide a
// conflict. `email` may not use the aliases "proof" and "mine".
const ownAddresses = (draft, actor, email) => `(SELECT ${email}::text AS address
    ${proofs.map(proof => `UNION SELECT ${proof.address} FROM ${proof.from} WHERE ${proof.draft} = ${draft} AND ${proof.account} = ${actor}`).join(' ')})`;

// The title without case, spaces and punctuation. Has to match the indexes in migration 033.
const titleKey = alias => `regexp_replace(lower(${alias}.title), '[[:space:][:punct:]]+', '', 'g')`;
// Not clock_timestamp(): PostgreSQL cannot hash a subquery with a volatile function.
const openNomination = "nominated.status = 'nominated' AND nominated.expires_at > statement_timestamp()";

// The imported papers behind a submission: the one its author claimed or, until then, every
// nominated one it may turn out to be. That is each open nomination in the same conference and
// track whose email the submitting account proved it owns, because it may claim that nomination
// with any of its papers, or whose title this paper has had, whoever submitted it. The arrays
// are worked out once for each paper, not for each pair of paper and nomination.
const importedSources = alias => `(SELECT linked.* FROM native_import_continuation linked
        WHERE linked.submission_id = ${alias}.id AND linked.status IN ('claimed', 'linked')
    UNION ALL SELECT nominated.* FROM native_import_continuation nominated
        WHERE nominated.draft_id = ${alias}.draft_id AND nominated.track = ${alias}.track AND ${openNomination}
            AND (nominated.nominated_email = ANY (ARRAY(SELECT proved.address FROM ${ownAddresses(`${alias}.draft_id`, `${alias}.author_id`, 'NULL')} proved))
                OR ${titleKey('nominated')} = ANY (ARRAY(SELECT ${titleKey('titled')} FROM native_submission_revision titled WHERE titled.submission_id = ${alias}.id)))
            AND NOT EXISTS (SELECT 1 FROM native_import_continuation taken
                WHERE taken.submission_id = ${alias}.id AND taken.status IN ('claimed', 'linked')))`;

// Whether any of those sources meets the condition on "ic". Few papers have one, so this first
// tests, with plain equalities that PostgreSQL can work out once for a whole list, if there can be any.
const anySource = (alias, condition) => `(CASE WHEN EXISTS (SELECT 1 FROM native_import_continuation linked
        WHERE linked.submission_id = ${alias}.id AND linked.status IN ('claimed', 'linked'))
    OR EXISTS (SELECT 1 FROM native_import_continuation nominated JOIN native_submission_revision titled ON ${titleKey('titled')} = ${titleKey('nominated')}
        WHERE ${openNomination} AND titled.submission_id = ${alias}.id)
    ${proofs.map(proof => `OR EXISTS (SELECT 1 FROM native_import_continuation nominated, ${proof.from}
        WHERE ${openNomination} AND ${proof.address} = nominated.nominated_email AND ${proof.draft} = ${alias}.draft_id AND ${proof.account} = ${alias}.author_id)`).join(' ')}
    THEN EXISTS (SELECT 1 FROM ${importedSources(alias)} ic WHERE ${condition}) ELSE false END)`;

// True when nobody can tell whose imported conflict this is, so it may be anyone's.
const unidentifiedConflictSql = alias => anySource(alias, importedUnidentified('ic'));

// Closed to every chair and reviewer because of the imported record. A nomination whose source
// was deleted can no longer be claimed, so only its kept record counts.
const closed = `(${importedUnidentified('ic')} OR (ic.status <> 'nominated' AND ${importedSourceMissing('ic')}))`;
const importBlockSql = alias => anySource(alias, closed);

const importWithoutAuthorsSql = alias => anySource(alias, importedWithoutAuthors('ic'));

const conflicts = (alias, actor, email, { listed = false, orClosed = false }) => {
    const imported = `${orClosed ? `${closed} OR` : ''} ${importedAccountConflict('ic', actor)} OR EXISTS (
        SELECT 1 FROM ${ownAddresses(`${alias}.draft_id`, actor, email)} own WHERE ${importedConflict('ic', 'own.address')})`;
    return `${alias}.author_id = ${actor} OR EXISTS (
        SELECT 1 FROM native_submission_conflict x WHERE x.submission_id = ${alias}.id AND x.account_id = ${actor}) OR EXISTS (
        SELECT 1 FROM ${ownAddresses(`${alias}.draft_id`, actor, email)} own
        WHERE EXISTS (SELECT 1 FROM native_submission_revision h WHERE h.submission_id = ${alias}.id AND (h.author_email = own.address
            ${listed ? "OR h.coauthors @> jsonb_build_array(jsonb_build_object('email', own.address))" : ''})))
        OR ${anySource(alias, imported)}`;
};

// True when the account behind the actor/email parameters may not handle this submission, or
// when nobody may because of its imported record.
const conflictSql = (alias, actor = '$2', email = '$3') => `(${conflicts(alias, actor, email, { listed: true, orClosed: true })})`;

// The part of conflictSql about this account alone. Use it where a closed paper has its own
// answer, or for actions on a whole track, which a closed paper must not stop.
const personalConflictSql = (alias, actor = '$2', email = '$3') => `(${conflicts(alias, actor, email, { listed: true })})`;

// personalConflictSql for every pair of a paper and a reviewer appointment at once: testing the
// pairs one by one takes minutes on a large track. $1 lists the papers, all in one track. The
// two have to find the same people, which tests/conflictPairs.test.mjs checks.
const conflictPairsSql = `WITH paper AS MATERIALIZED (SELECT s.id, s.draft_id, s.track, s.author_id,
        ARRAY(SELECT ic.id FROM ${importedSources('s')} ic) AS sources FROM native_submission s WHERE s.id = ANY ($1::uuid[])),
    reviewer AS MATERIALIZED (SELECT p.id, p.draft_id, p.reviewer_id FROM native_reviewer_appointment p
        WHERE p.revoked_at IS NULL AND (p.draft_id, p.track) IN (SELECT draft_id, track FROM paper)),
    identity AS MATERIALIZED (SELECT reviewer.id, own.address AS value FROM reviewer
            CROSS JOIN LATERAL ${ownAddresses('reviewer.draft_id', 'reviewer.reviewer_id', 'NULL')} own WHERE own.address IS NOT NULL
        UNION ALL SELECT id, reviewer_id::text FROM reviewer),
    source AS MATERIALIZED (SELECT paper.id AS submission_id, ic.workspace_id, ic.edition_id, ic.paper_id
        FROM paper JOIN native_import_continuation ic ON ic.id = ANY (paper.sources))
    SELECT paper.id AS submission_id, reviewer.id AS appointment_id FROM paper JOIN reviewer ON reviewer.reviewer_id = paper.author_id
    UNION SELECT paper.id, reviewer.id FROM paper JOIN native_submission_conflict x ON x.submission_id = paper.id
        JOIN reviewer ON reviewer.reviewer_id = x.account_id
    UNION SELECT paper.id, identity.id FROM paper JOIN native_submission_revision h ON h.submission_id = paper.id
        JOIN identity ON identity.value = h.author_email
    UNION SELECT paper.id, identity.id FROM paper JOIN native_submission_revision h ON h.submission_id = paper.id
        CROSS JOIN LATERAL jsonb_array_elements(h.coauthors) person JOIN identity ON identity.value = person->>'email'
    UNION SELECT source.submission_id, identity.id FROM source CROSS JOIN LATERAL ${importedIdentities('source')} found
        JOIN identity ON identity.value = found.identity
    UNION SELECT source.submission_id, identity.id FROM source JOIN native_import_continuation kept
            ON (kept.workspace_id, kept.paper_id) = (source.workspace_id, source.paper_id) AND kept.source_conflicts IS NOT NULL
        JOIN identity ON import_conflict_key(kept.id, identity.value) = ANY (kept.source_conflicts)`;

// The same without unconfirmed coauthor listings. Use it for actions on a whole track that
// change it for everyone: otherwise any author could block every chair by naming them.
const confirmedConflictSql = (alias, actor = '$2', email = '$3') => `(${conflicts(alias, actor, email, {})})`;

// True while the paper may continue an imported one whose author has not claimed it, or whose
// claim the lead chair has not confirmed. It holds new assignments only.
const importPendingSql = alias => anySource(alias, "ic.status <> 'linked'");

// Without the address, every email comparison above is silently false.
function requireVerifiedEmail(req) {
    if (!req.verifiedEmail) throw new AppError('A verified email is required.', 403);
}

// Remembers the address a chair of a published conference uses now. It commits on its own, so a
// request that is refused counts too, and it writes only when the address is new. An archived
// conference takes no writes.
async function recordChairAddress(draftId, actor, email) {
    if (!email || !uuid.test(draftId)) return;
    await db.query(`INSERT INTO native_chair_address (draft_id, account_id, email)
        SELECT p.draft_id, $2::uuid, $3::text FROM conference_publication p JOIN conference_draft d ON d.id = p.draft_id
        JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
        WHERE p.draft_id = $1 AND (d.lead_user_id = $2 OR EXISTS (SELECT 1 FROM native_chair_invitation i
                WHERE i.draft_id = p.draft_id AND i.accepted_by = $2 AND i.status = 'accepted'))
            AND NOT EXISTS (SELECT 1 FROM native_chair_address known WHERE (known.draft_id, known.account_id, known.email) = (p.draft_id, $2, $3))
            AND NOT EXISTS (SELECT 1 FROM native_conference_archive z WHERE z.draft_id = p.draft_id AND z.reopened_at IS NULL)
        ON CONFLICT DO NOTHING`, [draftId, actor, email]);
}

// Runs the callback in a transaction that holds the caller's lead or assisting chair grant. Pass
// `assigning` before requireAssignable: a chair revocation locks the conference before the grant.
async function withNativeChair(req, callback, { assigning = false } = {}) {
    requireVerifiedEmail(req);
    const { draftId } = req.params;
    if (!uuid.test(draftId)) throw new NotFoundError('Conference not found');
    return db.withTransaction(async client => {
        const { rows: [draft] } = await client.query(`SELECT d.lead_user_id FROM conference_publication p
            JOIN conference_draft d ON d.id = p.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            WHERE p.draft_id = $1 FOR SHARE OF ${assigning ? 'd, m' : 'm'}`, [draftId]);
        if (!draft) throw new NotFoundError('Conference not found');
        if (draft.lead_user_id !== req.user.sub) {
            const { rowCount } = await client.query(`SELECT 1 FROM native_chair_invitation
                WHERE draft_id = $1 AND accepted_by = $2 AND status = 'accepted' FOR SHARE`, [draftId, req.user.sub]);
            if (!rowCount) throw new NotFoundError('Conference not found');
        }
        return callback(client, draftId);
    });
}

// The caller's active, unconflicted assignment on a submitted paper. Holds the assignment
// and appointment so a revocation cannot slip in before the surrounding write commits.
async function requireReviewerAssignment(client, req) {
    requireVerifiedEmail(req);
    const { draftId, submissionId } = req.params;
    if (!uuid.test(draftId) || !uuid.test(submissionId)) throw new NotFoundError('Review assignment unavailable.');
    const { rows: [row] } = await client.query(`SELECT a.id, a.submission_id, a.draft_id, a.track, a.assigned_at,
            r.version AS submission_version, t.template
        FROM native_review_assignment a
        JOIN native_reviewer_appointment p ON p.id = a.appointment_id
        JOIN native_submission s ON s.id = a.submission_id
        JOIN conference_draft d ON d.id = a.draft_id
        JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
        JOIN draft_track_policy t ON (t.draft_id, t.track, t.version) = (s.draft_id, s.track, s.policy_version)
        JOIN LATERAL (SELECT version, status FROM native_submission_revision
            WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
        WHERE a.submission_id = $1 AND p.reviewer_id = $2 AND a.draft_id = $4 AND a.revoked_at IS NULL
            AND p.revoked_at IS NULL AND r.status = 'submitted' AND NOT ${conflictSql('s')}
        FOR SHARE OF a, p`, [submissionId, req.user.sub, req.verifiedEmail, draftId]);
    if (!row) throw new NotFoundError('Review assignment unavailable.');
    return row;
}

const importBlocked = 'No chair or reviewer can open this paper yet, because an imported conflict of interest does not say who it belongs to, the import has no author list for it, or its imported record was deleted. Resolve it under Unnamed imported conflicts in Chair submissions, or ask your operator.';
const importPending = 'New reviewers cannot be assigned yet, because this paper may continue an imported paper whose author has not claimed it, or whose claim is not confirmed. Try again once the lead chair has confirmed the claim, or revoked the nomination.';

// Call this before adding any review assignment, and before any other lock on the papers. It
// locks the conference against a new nomination, then the papers, and refuses closed or held ones.
async function requireAssignable(client, req, submissionIds) {
    const { draftId } = req.params;
    await client.query('SELECT 1 FROM conference_draft WHERE id = $1 FOR SHARE', [draftId]);
    await client.query('SELECT 1 FROM native_submission WHERE id = ANY($1::uuid[]) AND draft_id = $2 ORDER BY id FOR UPDATE', [submissionIds, draftId]);
    const { rows } = await client.query(`SELECT ${personalConflictSql('s')} AS own, ${importBlockSql('s')} AS blocked, ${importPendingSql('s')} AS pending
        FROM native_submission s WHERE s.id = ANY($1::uuid[]) AND s.draft_id = $4`, [submissionIds, req.user.sub, req.verifiedEmail, draftId]);
    if (rows.some(row => row.own)) throw new NotFoundError('Review assignment unavailable.');
    if (rows.some(row => row.blocked)) throw new AppError(importBlocked, 409);
    if (rows.some(row => row.pending)) throw new AppError(importPending, 409);
}

module.exports = {
    uuid, ownAddresses, conflictSql, personalConflictSql, confirmedConflictSql, unidentifiedConflictSql, importBlockSql, importPendingSql, importWithoutAuthorsSql,
    conflictPairsSql, importBlocked, recordChairAddress, withNativeChair, requireReviewerAssignment, requireAssignable
};

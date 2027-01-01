const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { ownAddresses, importBlocked } = require('../services/nativeAccess');
const { importedConflict, importedAccountConflict, importedSourceMissing, importedUnidentified } = require('../services/importedConflict');
const { readPublication, withOwnedDraft } = require('../services/conferenceDraft');
const { emailPattern, uuid } = require('../utils/patterns');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');

const unavailable = 'Import continuation unavailable. An eligible lead chair and verified corresponding author are required.';
const unidentified = 'This imported paper cannot be nominated yet, because an imported conflict of interest does not say who it belongs to. Resolve it under Unnamed imported conflicts in Chair submissions, or ask your operator.';
const chairPath = '/drafts/:draftId/import-continuations';
const authorPath = '/native-author/import-continuations';

const matchingAuthor = `FROM paper p
    JOIN paper_author_new a ON a.workspace_id = p.workspace_id AND a.paper_id = p.id AND a.is_corresponding IS TRUE
    JOIN participant person ON person.workspace_id = p.workspace_id AND person.edition_id = p.edition_id
        AND person.id = a.participant_id
    JOIN researcher r ON r.workspace_id = person.workspace_id AND r.id = person.researcher_id`;
const currentNomination = `p.workspace_id = c.workspace_id AND p.edition_id = c.edition_id AND p.id = c.paper_id
    AND NOT COALESCE(p.is_deleted, false) AND person.id = c.participant_id AND lower(trim(r.email)) = c.nominated_email`;
const currentRevision = `LEFT JOIN LATERAL (SELECT status, abstract, file_id FROM native_submission_revision
    WHERE submission_id = c.submission_id ORDER BY version DESC LIMIT 1) latest ON true`;
const chairConflict = `(${importedSourceMissing('c')} OR ${importedAccountConflict('c', '$2')}
    OR c.claimed_by = $2 OR EXISTS (SELECT 1 FROM native_submission_conflict nc
        WHERE nc.submission_id = c.submission_id AND nc.account_id = $2)
    OR EXISTS (SELECT 1 FROM ${ownAddresses('c.draft_id', '$2', '$3')} own WHERE ${importedConflict('c', 'own.address')}
        OR EXISTS (SELECT 1 FROM native_submission_revision nr WHERE nr.submission_id = c.submission_id
            AND (nr.author_email = own.address OR nr.coauthors @> jsonb_build_array(jsonb_build_object('email', own.address))))))`;

function validateId(value) {
    if (typeof value !== 'string' || !uuid.test(value)) throw new NotFoundError(unavailable);
}

function project(row, chair = false) {
    const result = {
        id: row.id, draftId: row.draft_id, title: row.title, track: row.track,
        status: row.status, expiresAt: row.expires_at,
        submissionId: !chair || row.status === 'linked' ? row.submission_id : null
    };
    if (chair) {
        // Nobody may look at the paper yet, and that includes its title and what it still lacks.
        const hidden = row.unidentified && row.status !== 'nominated';
        return {
            ...result, ...(row.unidentified ? { title: null, submissionId: null } : {}), unidentifiedConflict: row.unidentified, editionId: row.edition_id, paperId: row.paper_id, sourceSubmissionId: row.source_submission_id,
            missingAbstract: hidden ? null : !row.abstract, missingPdf: hidden ? null : row.track === 'research' && !row.file_id,
            verifiedAuthorClaim: ['claimed', 'linked'].includes(row.status), nativeStatus: hidden ? null : row.native_status ?? null
        };
    }
    return result;
}

async function chairRecords(client, req, id = null) {
    const { rows } = await client.query(`SELECT c.id, c.draft_id, c.title, c.track, c.expires_at,
        CASE WHEN c.status = 'nominated' AND c.expires_at <= clock_timestamp() THEN 'expired' ELSE c.status END AS status,
        c.submission_id, c.edition_id, c.paper_id, c.source_submission_id, ${importedUnidentified('c')} AS unidentified,
        latest.status AS native_status, latest.abstract, latest.file_id
        FROM native_import_continuation c ${currentRevision}
        WHERE c.draft_id = $1 AND ($4::uuid IS NULL OR c.id = $4) AND
            NOT COALESCE(${chairConflict}, false)
        ORDER BY c.created_at DESC, c.id`, [req.params.draftId, req.user.sub, req.verifiedEmail, id]);
    return rows.map(row => project(row, true));
}

async function chairRecord(client, req, id) {
    const [record] = await chairRecords(client, req, id);
    if (!record) throw new NotFoundError(unavailable);
    return record;
}

async function lockRecord(client, req) {
    const { rows: [record] } = await client.query(`SELECT c.* FROM native_import_continuation c
        JOIN conference_draft d ON d.id = c.draft_id
        JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
        WHERE c.id = $1 AND ($2::uuid IS NULL OR c.draft_id = $2)
            AND ($2::uuid IS NOT NULL OR (c.status IN ('nominated','claimed','linked') AND
                (c.claimed_by = $3 OR (c.status = 'nominated' AND c.nominated_email = $4))))
        FOR UPDATE OF c FOR SHARE OF m`, [req.params.id, req.params.draftId ?? null, req.user.sub, req.verifiedEmail]);
    if (!record) throw new NotFoundError(unavailable);
    return record;
}

// Imported papers that can be nominated, one row for each corresponding author. Without a paper and
// an address it reads the whole edition. Papers the lead chair has a conflict with are left out.
async function nominationSources(client, req, draftId, editionId, { paperId = null, email = null } = {}) {
    const { rows } = await client.query(`WITH source AS (
        SELECT p.id AS paper_id, p.workspace_id, p.edition_id, e.year, p.external_submission_id,
            person.id AS participant_id, p.title, lower(trim(r.email)) AS email, NULL::text[] AS source_conflicts
        ${matchingAuthor}
        JOIN edition e ON e.id = p.edition_id AND e.workspace_id = p.workspace_id AND e.native_draft_id IS NULL
        JOIN conference_publication pub ON pub.workspace_id = e.workspace_id AND pub.year = e.year
        WHERE pub.draft_id = $1 AND p.edition_id = $2 AND ($3::int IS NULL OR p.id = $3) AND NOT COALESCE(p.is_deleted, false)
            AND ($4::text IS NULL OR lower(trim(r.email)) = $4)
        FOR SHARE OF p, e, a, person, r
    ) SELECT *, ${importedUnidentified('source')} AS unidentified FROM source WHERE NOT ${importedAccountConflict('source', '$6')}
        AND NOT EXISTS (SELECT 1 FROM ${ownAddresses('$1', '$6', '$5')} own WHERE ${importedConflict('source', 'own.address')})`,
    [draftId, editionId, paperId, email, req.verifiedEmail, req.user.sub]);
    return rows;
}

async function validNomination(client, record) {
    const { rowCount } = await client.query(`SELECT 1 FROM native_import_continuation c
        JOIN LATERAL (SELECT 1 ${matchingAuthor} WHERE ${currentNomination}
            FOR SHARE OF p, a, person, r) author ON true WHERE c.id = $1`, [record.id]);
    return rowCount === 1;
}

async function submittedRecord(client, record, submissionId, authorId) {
    const { rowCount } = await client.query(`SELECT 1 FROM native_submission
        WHERE id = $1 AND draft_id = $2 AND track = $3 AND author_id = $4 FOR UPDATE`,
    [submissionId, record.draft_id, record.track, authorId]);
    if (!rowCount) throw new NotFoundError(unavailable);
    const { rows: [submission] } = await client.query(`SELECT status, author_email, abstract, file_id
        FROM native_submission_revision WHERE submission_id = $1 ORDER BY version DESC LIMIT 1`, [submissionId]);
    if (!submission || submission.author_email !== record.nominated_email) throw new NotFoundError(unavailable);
    if (submission.status !== 'submitted' || !submission.abstract ||
        (record.track === 'research' && !submission.file_id)) {
        throw new AppError('A complete, submitted native paper is required.', 409);
    }
}

function createImportContinuationRouter({ requireCreatorMfa }) {
    const router = express.Router();
    const chairAuth = [requireCreatorMfa, requireVerifiedEmail];
    async function publishedDraft(req, callback) {
        return withOwnedDraft(req, async (client, draftId) => {
            if (!await readPublication(client, draftId)) throw new NotFoundError('Published conference not found');
            return callback(client, draftId);
        });
    }

    router.get(chairPath, ...chairAuth, asyncHandler(async (req, res) => {
        res.json(await publishedDraft(req, client => chairRecords(client, req)));
    }));

    router.post(chairPath, ...chairAuth, asyncHandler(async (req, res) => {
        const { editionId, paperId, track, email: value } = req.body ?? {};
        const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
        if (![editionId, paperId].every(id => Number.isInteger(id) && id > 0 && id <= 2147483647)
            || !['research', 'demos'].includes(track) || email.length > 254 || !emailPattern.test(email)) {
            throw new ValidationError('Select an imported paper and track and enter its corresponding author email.');
        }
        const result = await publishedDraft(req, async (client, draftId) => {
            const rows = await nominationSources(client, req, draftId, editionId, { paperId, email });
            if (rows.length !== 1) throw new NotFoundError(unavailable);
            const source = rows[0];
            if (source.unidentified) throw new AppError(unidentified, 409);
            await client.query(`UPDATE native_import_continuation SET status = 'expired'
                WHERE workspace_id = $1 AND paper_id = $2 AND status = 'nominated' AND expires_at <= clock_timestamp()`,
            [source.workspace_id, paperId]);
            const { rows: [created] } = await client.query(`INSERT INTO native_import_continuation
                (draft_id, workspace_id, year, edition_id, paper_id, source_submission_id, participant_id,
                 title, track, nominated_email, nominated_by, expires_at)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,clock_timestamp() + INTERVAL '7 days')
                ON CONFLICT DO NOTHING RETURNING id`,
            [draftId, source.workspace_id, source.year, editionId, paperId, source.external_submission_id,
                source.participant_id, source.title, track, email, req.user.sub]);
            if (created) return { status: 201, record: await chairRecord(client, req, created.id) };
            const { rows: [existing] } = await client.query(`SELECT id FROM native_import_continuation
                WHERE draft_id = $1 AND paper_id = $2 AND participant_id = $3 AND track = $4 AND nominated_email = $5
                AND status IN ('nominated', 'claimed', 'linked')`, [draftId, paperId, source.participant_id, track, email]);
            if (!existing) throw new AppError('This imported paper already has a continuation.', 409);
            return { status: 200, record: await chairRecord(client, req, existing.id) };
        });
        res.status(result.status).json(result.record);
    }));

    // Nominates the corresponding author of every paper the import names exactly one for. The others
    // stay in the list, to be nominated one by one.
    router.post(`${chairPath}/all`, ...chairAuth, asyncHandler(async (req, res) => {
        const { editionId, track } = req.body ?? {};
        if (!Number.isInteger(editionId) || editionId <= 0 || editionId > 2147483647 || !['research', 'demos'].includes(track)) {
            throw new ValidationError('Select an imported edition and a track.');
        }
        const nominated = await publishedDraft(req, async (client, draftId) => {
            const sources = (await nominationSources(client, req, draftId, editionId))
                .filter(source => !source.unidentified);
            const authors = new Map();
            for (const source of sources) authors.set(source.paper_id, (authors.get(source.paper_id) ?? 0) + 1);
            const ready = sources.filter(({ paper_id: id, email }) =>
                authors.get(id) === 1 && email?.length <= 254 && emailPattern.test(email));
            if (!ready.length) return 0;
            const papers = ready.map(source => source.paper_id);
            await client.query(`UPDATE native_import_continuation SET status = 'expired'
                WHERE workspace_id = $1 AND paper_id = ANY ($2::int[]) AND status = 'nominated' AND expires_at <= clock_timestamp()`,
            [ready[0].workspace_id, papers]);
            const { rowCount } = await client.query(`INSERT INTO native_import_continuation
                (draft_id, workspace_id, year, edition_id, paper_id, source_submission_id, participant_id,
                 title, track, nominated_email, nominated_by, expires_at)
                SELECT $1, $2, $3, $4, s.paper_id, s.submission_id, s.participant_id, s.title, $5, s.email, $6,
                    clock_timestamp() + INTERVAL '7 days'
                FROM unnest($7::int[], $8::int[], $9::int[], $10::text[], $11::text[])
                    AS s(paper_id, submission_id, participant_id, title, email)
                ON CONFLICT DO NOTHING`,
            [draftId, ready[0].workspace_id, ready[0].year, editionId, track, req.user.sub, papers,
                ...['external_submission_id', 'participant_id', 'title', 'email'].map(key => ready.map(source => source[key]))]);
            return rowCount;
        });
        res.json({ nominated });
    }));

    router.get(authorPath, requireVerifiedEmail, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT c.* FROM native_import_continuation c
            JOIN conference_draft d ON d.id = c.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            WHERE (c.status = 'nominated' AND c.nominated_email = $1 AND c.expires_at > clock_timestamp()
                AND EXISTS (SELECT 1 ${matchingAuthor} WHERE ${currentNomination}))
                OR (c.claimed_by = $2 AND c.status IN ('claimed','linked'))
            ORDER BY c.created_at DESC, c.id`, [req.verifiedEmail, req.user.sub]);
        res.json(rows.map(row => project(row)));
    }));

    router.post(`${authorPath}/:id/claim`, requireVerifiedEmail, asyncHandler(async (req, res) => {
        validateId(req.params.id);
        const { submissionId } = req.body ?? {};
        validateId(submissionId);
        const result = await db.withTransaction(async client => {
            const record = await lockRecord(client, req);
            if (record.claimed_by === req.user.sub && record.submission_id === submissionId.toLowerCase() &&
                ['claimed', 'linked'].includes(record.status)) return project(record);
            if (record.status !== 'nominated' || record.nominated_email !== req.verifiedEmail ||
                !await validNomination(client, record)) throw new NotFoundError(unavailable);
            await submittedRecord(client, record, submissionId, req.user.sub);
            try {
                const { rows: [claimed] } = await client.query(`UPDATE native_import_continuation
                    SET status = 'claimed', claimed_by = $2, submission_id = $3, claimed_at = clock_timestamp()
                    WHERE id = $1 AND status = 'nominated' AND expires_at > clock_timestamp() RETURNING *`,
                [record.id, req.user.sub, submissionId]);
                if (!claimed) throw new NotFoundError(unavailable);
                return project(claimed);
            } catch (error) {
                if (error.code === '23505') throw new AppError('This submission already has a continuation.', 409);
                throw error;
            }
        });
        res.json(result);
    }));

    router.post(`${chairPath}/:id/confirm`, ...chairAuth, asyncHandler(async (req, res) => {
        validateId(req.params.id);
        res.json(await publishedDraft(req, async (client, draftId) => {
            const record = await lockRecord(client, req);
            if (record.draft_id !== draftId.toLowerCase()) throw new NotFoundError(unavailable);
            const current = await chairRecord(client, req, record.id);
            if (record.status === 'linked') return current;
            if (current.unidentifiedConflict) throw new AppError(importBlocked, 409);
            if (record.status !== 'claimed' || !await validNomination(client, record)) {
                throw new AppError('A current verified author claim is required.', 409);
            }
            await submittedRecord(client, record, record.submission_id, record.claimed_by);
            // Recheck native conflict after locking the candidate against author edits.
            await chairRecord(client, req, record.id);
            await client.query(`UPDATE native_import_continuation SET status = 'linked', linked_by = $2,
                linked_at = clock_timestamp() WHERE id = $1`, [record.id, req.user.sub]);
            return chairRecord(client, req, record.id);
        }));
    }));

    router.delete(`${chairPath}/:id`, ...chairAuth, asyncHandler(async (req, res) => {
        validateId(req.params.id);
        await publishedDraft(req, async (client, draftId) => {
            const record = await lockRecord(client, req);
            if (record.draft_id !== draftId.toLowerCase()) throw new NotFoundError(unavailable);
            const current = await chairRecord(client, req, record.id);
            if (record.status === 'linked') throw new AppError('A confirmed continuation cannot be revoked.', 409);
            // Ending the claim would reopen the paper with the question still unanswered.
            if (record.status === 'claimed' && current.unidentifiedConflict) throw new AppError(importBlocked, 409);
            await client.query(`UPDATE native_import_continuation SET status = 'revoked'
                WHERE id = $1 AND status IN ('nominated','claimed')`, [record.id]);
        });
        res.status(204).end();
    }));

    return router;
}

module.exports = { createImportContinuationRouter };

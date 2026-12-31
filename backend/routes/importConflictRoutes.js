const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { ownAddresses, personalConflictSql, withNativeChair } = require('../services/nativeAccess');
const { importedConflict, importedAccountConflict, involvedPerson, withoutIdentity } = require('../services/importedConflict');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');
const { emailPattern, uuid } = require('../utils/patterns');

const path = '/native-chair/:draftId/import-conflicts';
const LIST_LIMIT = 200;

// The imports of the conference's year. The lead chair owns the workspace and sees them all.
// An assisting chair sees one only after it was tied to this conference by a nomination or by an
// answer of the lead, because the same workspace may hold another conference of that year.
// "own" marks what concerns a paper this chair has a conflict with, and any answer that names them.
const entriesSql = `WITH ed AS (SELECT e.id FROM conference_draft d JOIN edition e ON (e.workspace_id, e.year) = (d.workspace_id, d.year) AND e.native_draft_id IS NULL
        WHERE d.id = $1 AND (d.lead_user_id = $2
            OR EXISTS (SELECT 1 FROM native_import_continuation c WHERE (c.draft_id, c.edition_id) = (d.id, e.id))
            OR EXISTS (SELECT 1 FROM import_conflict_answer a WHERE (a.draft_id, a.edition_id) = (d.id, e.id)))),
    imported AS MATERIALIZED (SELECT p.id AS paper_id, p.workspace_id, p.edition_id, p.external_submission_id
        FROM paper p JOIN ed ON ed.id = p.edition_id WHERE NOT COALESCE(p.is_deleted, false)),
    own AS MATERIALIZED (SELECT imported.paper_id FROM imported WHERE ${importedAccountConflict('imported', '$2')}
        OR EXISTS (SELECT 1 FROM ${ownAddresses('$1', '$2', '$3')} mine WHERE ${importedConflict('imported', 'mine.address')})
        OR EXISTS (SELECT 1 FROM native_import_continuation l JOIN native_submission s ON s.id = l.submission_id
            WHERE l.paper_id = imported.paper_id AND l.status IN ('claimed', 'linked') AND ${personalConflictSql('s')})),
    entry AS (SELECT 'row-' || x.id AS entry_id, x.id AS row_id, NULL::int AS participant_id, x.edition_id, x.sheet, x.row_number, x.member_number,
            CASE WHEN x.paper_id IS NOT NULL THEN ARRAY[imported.external_submission_id] END AS submissions,
            COALESCE(x.paper_id IN (SELECT paper_id FROM own), false) AS own
        FROM import_unmatched_row x JOIN ed ON ed.id = x.edition_id LEFT JOIN imported ON imported.paper_id = x.paper_id
        WHERE x.paper_id IS NULL OR imported.paper_id IS NOT NULL
        UNION ALL SELECT 'person-' || found.id, NULL, found.id, found.edition_id,
            CASE WHEN EXISTS (SELECT 1 FROM author_participant w WHERE w.participant_id = found.id) THEN 'Authors' ELSE 'Program committee' END,
            NULL, found.external_person_id::text, array_agg(DISTINCT found.submission ORDER BY found.submission), bool_or(found.own)
        FROM (SELECT person.id, person.edition_id, person.external_person_id, imported.external_submission_id AS submission,
                imported.paper_id IN (SELECT paper_id FROM own) AS own
            FROM imported CROSS JOIN LATERAL (SELECT person.* FROM ${involvedPerson('imported')} WHERE ${withoutIdentity}) person) found
        GROUP BY found.id, found.edition_id, found.external_person_id)
    SELECT entry.*, entry.own OR EXISTS (SELECT 1 FROM ${ownAddresses('$1', '$2', '$3')} mine WHERE mine.address = ANY (a.emails)) AS own, a.id AS answer_id, a.emails, a.reason, a.answered_by, a.answered_at, a.confirmed_at
    FROM entry LEFT JOIN import_conflict_answer a ON a.undone_at IS NULL
        AND (a.row_id = entry.row_id OR a.participant_id = entry.participant_id)
    ORDER BY entry.edition_id, entry.sheet NULLS LAST, entry.row_number, entry.entry_id`;

function project(row, actor) {
    return {
        id: row.entry_id, sheet: row.sheet, row: row.row_number, member: row.member_number, submissions: row.submissions,
        answer: row.answer_id && {
            id: row.answer_id, emails: row.emails, reason: row.reason, answeredAt: row.answered_at, mine: row.answered_by === actor,
            waiting: !row.confirmed_at
        }
    };
}

function readAnswer(body = {}) {
    const { entries, emails, reason } = body ?? {};
    if (!Array.isArray(entries) || !entries.length || entries.length > LIST_LIMIT || new Set(entries).size !== entries.length ||
        !entries.every(id => typeof id === 'string')) throw new ValidationError('Choose at least one entry.');
    const text = typeof reason === 'string' ? reason.trim() : '';
    if (text.length > 1000 || text.includes('\0')) throw new ValidationError('Keep the reason under 1,000 characters.');
    if (emails === null) {
        if (!text) throw new ValidationError('Give a reason why nobody is meant.');
        return { entries, emails: null, reason: text };
    }
    const addresses = Array.isArray(emails) ? [...new Set(emails.map(email => String(email).trim().toLowerCase()))] : [];
    if (!addresses.length || addresses.length > 20 || !addresses.every(email => email.length <= 254 && emailPattern.test(email))) {
        throw new ValidationError('Enter 1 to 20 valid email addresses.');
    }
    return { entries, emails: addresses, reason: text || null };
}

// Imported conflicts that name nobody. A chair sees where the workbook has the gap, never the
// paper, its title or a name, and never an entry that concerns a paper they have a conflict with.
function createImportConflictRouter({ requireCreatorMfa }) {
    const router = express.Router();
    const chairRoute = [requireCreatorMfa, requireVerifiedEmail];
    const readEntries = async (client, req) =>
        (await client.query(entriesSql, [req.params.draftId, req.user.sub, req.verifiedEmail])).rows;

    async function change(req, callback) {
        return withNativeChair(req, async (client, draftId) => {
            // Archiving locks this row, so a change is finished before it or refused after it.
            await client.query('SELECT 1 FROM conference_publication WHERE draft_id = $1 FOR KEY SHARE', [draftId]);
            const { rowCount } = await client.query('SELECT 1 FROM native_conference_archive WHERE draft_id = $1 AND reopened_at IS NULL', [draftId]);
            if (rowCount) throw new AppError('This conference is archived.', 409);
            return callback(client, (await readEntries(client, req)).filter(row => !row.own), draftId);
        });
    }

    router.get(path, ...chairRoute, asyncHandler(async (req, res) => {
        res.json(await withNativeChair(req, async client => {
            const rows = await readEntries(client, req);
            const visible = rows.filter(row => !row.own);
            // Unanswered first, then what waits for a second chair.
            const rank = row => (row.answer_id ? (row.confirmed_at ? 2 : 1) : 0);
            visible.sort((a, b) => rank(a) - rank(b));
            return {
                entries: visible.slice(0, LIST_LIMIT).map(row => project(row, req.user.sub)),
                more: Math.max(0, visible.length - LIST_LIMIT), forOtherChairs: rows.length - visible.length
            };
        }));
    }));

    router.post(`${path}/answers`, ...chairRoute, asyncHandler(async (req, res) => {
        const { entries, emails, reason } = readAnswer(req.body);
        await change(req, async (client, open, draftId) => {
            const chosen = open.filter(row => entries.includes(row.entry_id));
            if (chosen.length !== entries.length) throw new NotFoundError('An entry is no longer available. Reopen this list.');
            if (chosen.some(row => row.answer_id)) throw new AppError('Another chair has already answered one of these. Reopen this list.', 409);
            for (const row of chosen) {
                const { rowCount } = await client.query(`INSERT INTO import_conflict_answer (draft_id, edition_id, row_id, participant_id, emails, reason, answered_by)
                    VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`, [draftId, row.edition_id, row.row_id, row.participant_id, emails, reason, req.user.sub]);
                if (!rowCount) throw new AppError('Another chair has already answered one of these. Reopen this list.', 409);
            }
        });
        res.status(204).end();
    }));

    const answerRoute = (method, suffix, update) => router[method](`${path}/answers/:answerId${suffix}`, ...chairRoute, asyncHandler(async (req, res) => {
        const { answerId } = req.params;
        await change(req, async (client, open) => {
            const row = uuid.test(answerId) && open.find(candidate => candidate.answer_id === answerId.toLowerCase());
            if (!row) throw new NotFoundError('This answer is no longer available. Reopen this list.');
            await update(client, req, row);
        });
        res.status(204).end();
    }));

    answerRoute('post', '/confirmation', async (client, req, row) => {
        if (row.answered_by === req.user.sub) throw new AppError('A second chair has to confirm this answer.', 403);
        const { rowCount } = await client.query(`UPDATE import_conflict_answer SET confirmed_by = $2, confirmed_at = clock_timestamp()
            WHERE id = $1 AND confirmed_at IS NULL AND undone_at IS NULL`, [row.answer_id, req.user.sub]);
        if (!rowCount) throw new AppError('This answer needs no confirmation. Reopen this list.', 409);
    });

    answerRoute('delete', '', async (client, req, row) => {
        const { rowCount } = await client.query(`UPDATE import_conflict_answer SET undone_by = $2, undone_at = clock_timestamp()
            WHERE id = $1 AND undone_at IS NULL`, [row.answer_id, req.user.sub]);
        if (!rowCount) throw new AppError('This answer was already undone. Reopen this list.', 409);
    });

    return router;
}

module.exports = { createImportConflictRouter };

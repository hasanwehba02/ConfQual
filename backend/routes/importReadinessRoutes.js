const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError } = require('../utils/appError');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Imported email addresses are not evidence of an account claim. Legacy papers
// contain neither abstracts nor PDF files; all three items require follow-up.
function createImportReadinessRouter(requireCreatorMfa) {
    const router = express.Router();
    function requireVerifiedEmail(req, _res, next) {
        if (!req.authUser?.email_confirmed_at || typeof req.authUser.email !== 'string' || !req.authUser.email.trim()) {
            return next(new AppError('A verified email is required.', 403));
        }
        req.readinessEmail = req.authUser.email.trim().toLowerCase();
        next();
    }
    router.get('/drafts/:draftId/import-readiness', requireCreatorMfa, requireVerifiedEmail, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.draftId)) throw new NotFoundError('Conference draft not found');
        const { rows } = await db.query(`
            SELECT e.id, c.name, e.year FROM conference_draft d
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            LEFT JOIN edition e ON e.workspace_id = d.workspace_id AND e.year = d.year
            LEFT JOIN conference_series c ON c.workspace_id = e.workspace_id AND c.id = e.conference_id
            WHERE d.id = $1 AND d.lead_user_id = $2 ORDER BY e.id LIMIT 101`, [req.params.draftId, req.user.sub]);
        if (!rows.length) throw new NotFoundError('Conference draft not found');
        res.json({ editions: rows.filter(row => row.id !== null).slice(0, 100), truncated: rows.length > 100 });
    }));
    router.get('/drafts/:draftId/import-readiness/:editionId', requireCreatorMfa, requireVerifiedEmail, asyncHandler(async (req, res) => {
        const { draftId, editionId } = req.params;
        if (!uuid.test(draftId) || !/^[1-9]\d*$/.test(editionId) || Number(editionId) > 2147483647) {
            throw new NotFoundError('Imported edition not found');
        }
        const { rows } = await db.query(`
            SELECT p.id AS paper_id, p.external_submission_id, p.title
            FROM conference_draft d
            JOIN workspace_member m ON m.workspace_id = d.workspace_id
                AND m.user_id = d.lead_user_id AND m.role = 'admin'
            JOIN edition e ON e.workspace_id = d.workspace_id AND e.year = d.year AND e.id = $3
            LEFT JOIN paper p ON p.workspace_id = e.workspace_id AND p.edition_id = e.id
                AND NOT COALESCE(p.is_deleted, false)
                AND NOT EXISTS (
                    SELECT 1 FROM participant person
                    JOIN researcher r ON (r.workspace_id, r.id) = (person.workspace_id, person.researcher_id)
                    WHERE person.workspace_id = p.workspace_id AND person.edition_id = e.id
                      AND lower(trim(r.email)) = $4
                      AND (EXISTS (SELECT 1 FROM paper_author_new a WHERE a.workspace_id = p.workspace_id AND a.paper_id = p.id AND a.participant_id = person.id)
                        OR EXISTS (SELECT 1 FROM conflict c WHERE c.workspace_id = p.workspace_id AND c.paper_id = p.id AND c.participant_id = person.id)
                        OR EXISTS (SELECT 1 FROM person_conflict pc
                            JOIN paper_author_new a ON a.workspace_id = pc.workspace_id AND a.participant_id = pc.author_participant_id AND a.paper_id = p.id
                            WHERE pc.workspace_id = p.workspace_id AND pc.edition_id = e.id AND pc.evaluator_participant_id = person.id))
                )
            WHERE d.id = $1 AND d.lead_user_id = $2
            ORDER BY p.id LIMIT 101`, [draftId, req.user.sub, Number(editionId), req.readinessEmail]);
        if (!rows.length) throw new NotFoundError('Imported edition not found');
        res.json({ editionId: Number(editionId), truncated: rows.length > 100, papers: rows.filter(row => row.paper_id !== null).slice(0, 100).map(row => ({
            paperId: row.paper_id, sourceSubmissionId: row.external_submission_id, title: row.title,
            missingAbstract: true, missingPdf: true, verifiedAuthorClaim: false
        })) });
    }));
    return router;
}

module.exports = { createImportReadinessRouter };

const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { evaluateTrackPolicy } = require('../services/trackPolicy');
const { createActivationProofService } = require('../services/activationProofService');
const { staleChairInvitation, staleInvitationError } = require('../services/staleInvitation');
const { conflictSql } = require('../services/nativeAccess');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');
const { uuid } = require('../utils/patterns');
const { readPublication, withOwnedDraft } = require('../services/conferenceDraft');
const { emailsInvitation } = require('../services/invitationEmails');

const activationProofService = createActivationProofService();
const unavailable = 'Submission unavailable. If a chair has a conflict, appoint an eligible chair.';
const currentSubmissions = `FROM native_submission s
    JOIN draft_track_policy t ON (t.draft_id, t.track, t.version) = (s.draft_id, s.track, s.policy_version)
    JOIN LATERAL (SELECT * FROM native_submission_revision WHERE submission_id = s.id
        ORDER BY version DESC LIMIT 1) r ON true`;
const projection = `s.id, s.draft_id, s.track, s.policy_version, r.version, r.status,
    r.title, r.abstract, r.accepted_at, r.file_id, t.template,
    CASE WHEN t.template->>'anonymous' = 'false' THEN r.author_email END AS author_email,
    CASE WHEN t.template->>'anonymous' = 'false' THEN r.coauthors END AS coauthors,
    ${conflictSql('s')} AS conflicted`;

function createNativeChairRouter({ requireCreatorMfa }) {
    const router = express.Router();
    const chairAuth = [requireCreatorMfa, requireVerifiedEmail];
    const invitations = '/drafts/:draftId/chair-invitations';
    const submissions = '/native-chair/:draftId/submissions';
    const item = `${submissions}/:submissionId`;

    router.route(invitations)
        .get(...chairAuth, asyncHandler(async (req, res) => {
            res.json(await withOwnedDraft(req, async (client, draftId) => {
                if (!await readPublication(client, draftId)) throw new NotFoundError('Published conference not found');
                const { rows } = await client.query(`SELECT id, email, status, expires_at FROM native_chair_invitation
                    WHERE draft_id = $1 AND (status = 'accepted' OR (status = 'pending' AND expires_at > clock_timestamp()))
                    ORDER BY email`, [draftId]);
                return rows;
            }));
        }))
        .post(...chairAuth, emailsInvitation('a chair'), asyncHandler(async (req, res) => {
            const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email === req.verifiedEmail) {
                throw new ValidationError('Enter a valid assisting chair email.');
            }
            const invitation = await withOwnedDraft(req, async (client, draftId) => {
                if (!await readPublication(client, draftId)) throw new NotFoundError('Published conference not found');
                await client.query(`UPDATE native_chair_invitation SET status = 'expired', resolved_at = clock_timestamp()
                    WHERE draft_id = $1 AND email = $2 AND status = 'pending' AND expires_at <= clock_timestamp()`, [draftId, email]);
                const { rows: [created] } = await client.query(`INSERT INTO native_chair_invitation
                    (draft_id, email, invited_by, expires_at) VALUES ($1, $2, $3, clock_timestamp() + INTERVAL '7 days')
                    ON CONFLICT DO NOTHING RETURNING id, email, status, expires_at`, [draftId, email, req.user.sub]);
                if (!created) throw new AppError('This email already has an active chair invitation.', 409);
                const activationProof = await activationProofService.issue({
                    scopeKind: 'native_chair_invitation',
                    scopeId: created.id,
                    email,
                    issuerUserId: req.user.sub,
                    expiresAt: new Date(Date.now() + 60 * 60 * 1000)
                }, client);
                return { ...created, activationProof };
            });
            res.set('Cache-Control', 'no-store').status(201).json(invitation);
        }));

    router.delete(`${invitations}/:invitationId`, ...chairAuth, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.invitationId)) throw new NotFoundError('Chair invitation not found');
        await withOwnedDraft(req, async (client, draftId) => {
            const { rows: [revoked] } = await client.query(`UPDATE native_chair_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE draft_id = $1 AND id = $2 AND status IN ('pending', 'accepted') RETURNING accepted_by`, [draftId, req.params.invitationId]);
            if (!revoked) throw new NotFoundError('Chair invitation not found');
            // Also cancel pending invitations to addresses this chair accepted from before.
            // Accepting checks the account itself.
            const { rows: pending } = await client.query(`UPDATE native_chair_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE draft_id = $1 AND status = 'pending' AND email IN (
                    SELECT email FROM native_chair_invitation WHERE draft_id = $1 AND accepted_by = $2)
                RETURNING id`, [draftId, revoked.accepted_by]);
            for (const id of [req.params.invitationId, ...pending.map(row => row.id)]) {
                await activationProofService.revokeScope({ scopeKind: 'native_chair_invitation', scopeId: id }, client);
            }
            // Withdraw the reviewer invitations this chair sent that nobody has accepted, so
            // appointing them again cannot revive one. Accepted reviewers stay.
            const { rows: sent } = await client.query(`UPDATE native_reviewer_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE draft_id = $1 AND status = 'pending' AND invited_by = $2 RETURNING id`, [draftId, revoked.accepted_by]);
            for (const { id } of sent) {
                await activationProofService.revokeScope({ scopeKind: 'native_reviewer_invitation', scopeId: id }, client);
            }
            // The requests for a subreviewer they approved wait for another chair again.
            const { rows: approved } = await client.query(`UPDATE native_review_delegation SET status = 'proposed',
                    approved_by = NULL, approved_at = NULL, expires_at = NULL
                WHERE draft_id = $1 AND status = 'pending' AND approved_by = $2 RETURNING id`, [draftId, revoked.accepted_by]);
            for (const { id } of approved) {
                await activationProofService.revokeScope({ scopeKind: 'native_review_delegation', scopeId: id }, client);
            }
        });
        res.status(204).end();
    }));

    router.get('/native-chair/invitations', ...chairAuth, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT i.id, p.draft_id, p.name, p.year, i.status, i.expires_at
            FROM native_chair_invitation i JOIN conference_publication p ON p.draft_id = i.draft_id
            JOIN conference_draft d ON d.id = p.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            WHERE (i.email = $1 AND i.status = 'pending' AND i.expires_at > clock_timestamp())
                OR (i.accepted_by = $2 AND i.status = 'accepted') ORDER BY i.expires_at, i.id`, [req.verifiedEmail, req.user.sub]);
        res.json(rows);
    }));

    router.post('/native-chair/invitations/:invitationId/accept', ...chairAuth, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.invitationId)) throw new NotFoundError('Chair invitation not found');
        const refused = await db.withTransaction(async client => {
            // Locking the draft waits for any revocation in progress.
            const { rows: [invitation] } = await client.query(`SELECT i.id, d.lead_user_id FROM native_chair_invitation i
                JOIN conference_draft d ON d.id = i.draft_id
                JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
                WHERE i.id = $1 AND i.email = $2 AND i.status = 'pending' AND i.expires_at > clock_timestamp()
                FOR SHARE OF d, m`, [req.params.invitationId, req.verifiedEmail]);
            if (!invitation || invitation.lead_user_id === req.user.sub) throw new NotFoundError('Chair invitation not found');
            const { rowCount: stale } = await client.query(`UPDATE native_chair_invitation i
                SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE i.id = $1 AND i.status = 'pending' AND ${staleChairInvitation('i', '$2')}`, [invitation.id, req.user.sub]);
            if (stale) {
                await activationProofService.revokeScope({ scopeKind: 'native_chair_invitation', scopeId: invitation.id }, client);
                return true;
            }
            try {
                const { rowCount } = await client.query(`UPDATE native_chair_invitation SET status = 'accepted',
                    accepted_by = $2, resolved_at = clock_timestamp() WHERE id = $1 AND status = 'pending'
                    AND expires_at > clock_timestamp()`, [invitation.id, req.user.sub]);
                if (!rowCount) throw new NotFoundError('Chair invitation not found');
            } catch (error) {
                if (error.code === '23505') throw new AppError('This account already has chair access.', 409);
                throw error;
            }
            return false;
        });
        // Raised after the commit, so the cancellation is kept.
        if (refused) throw staleInvitationError();
        res.status(204).end();
    }));

    router.get('/native-chair/conferences', ...chairAuth, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT p.draft_id, p.name, p.year, d.demos,
            CASE WHEN d.lead_user_id = $1 THEN 'lead_chair' ELSE 'chair' END AS role
            FROM conference_publication p JOIN conference_draft d ON d.id = p.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            WHERE d.lead_user_id = $1 OR EXISTS (SELECT 1 FROM native_chair_invitation i
                WHERE i.draft_id = p.draft_id AND i.accepted_by = $1 AND i.status = 'accepted')
            ORDER BY p.name, p.year`, [req.user.sub]);
        res.json(rows);
    }));

    async function withChair(req, callback) {
        const { draftId, submissionId } = req.params;
        if (!uuid.test(draftId) || (submissionId && !uuid.test(submissionId))) throw new NotFoundError(unavailable);
        return db.withTransaction(async client => {
            const { rows: [draft] } = await client.query(`SELECT d.lead_user_id FROM conference_publication p
                JOIN conference_draft d ON d.id = p.draft_id
                JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
                WHERE p.draft_id = $1 FOR SHARE OF m`, [draftId]);
            if (!draft) throw new NotFoundError(unavailable);
            if (draft.lead_user_id !== req.user.sub) {
                const { rowCount } = await client.query(`SELECT 1 FROM native_chair_invitation
                    WHERE draft_id = $1 AND accepted_by = $2 AND status = 'accepted' FOR SHARE`, [draftId, req.user.sub]);
                if (!rowCount) throw new NotFoundError(unavailable);
            }
            if (submissionId) {
                const { rowCount } = await client.query(`SELECT 1 FROM native_submission
                    WHERE draft_id = $1 AND id = $2 FOR UPDATE`, [draftId, submissionId]);
                if (!rowCount) throw new NotFoundError(unavailable);
            }
            return callback(client, [draftId, req.user.sub, req.verifiedEmail]);
        });
    }

    function project({ template, conflicted, author_email, coauthors, ...row }) {
        if (!evaluateTrackPolicy({ track: row.track, template }, { actor: 'chair', eligible: true, conflicted }).allowed) return null;
        return { ...row, anonymous: template.anonymous, ...(template.anonymous ? {} : { author_email, coauthors }) };
    }

    router.get(submissions, ...chairAuth, asyncHandler(async (req, res) => {
        const page = req.query.page === undefined ? 1 : Number(req.query.page);
        if (!Number.isInteger(page) || page < 1 || page > 10000) throw new ValidationError('Invalid page.');
        res.json(await withChair(req, async (client, params) => {
            const { rows } = await client.query(`SELECT ${projection} ${currentSubmissions}
                WHERE s.draft_id = $1 AND r.status = 'submitted' AND NOT ${conflictSql('s')}
                ORDER BY r.accepted_at DESC, s.id LIMIT 100 OFFSET $4`, [...params, (page - 1) * 100]);
            return rows.map(project).filter(Boolean);
        }));
    }));

    async function readChairSubmission(client, params, submissionId) {
        const { rows: [row] } = await client.query(`SELECT ${projection} ${currentSubmissions}
            WHERE s.draft_id = $1 AND s.id = $4 AND r.status = 'submitted'`, [...params, submissionId]);
        const submission = row && project(row);
        if (!submission) throw new NotFoundError(unavailable);
        return submission;
    }

    router.get(item, ...chairAuth, asyncHandler(async (req, res) => {
        res.json(await withChair(req, (client, params) => readChairSubmission(client, params, req.params.submissionId)));
    }));

    router.post(`${item}/conflict`, ...chairAuth, asyncHandler(async (req, res) => {
        await withChair(req, async (client, params) => {
            const { rowCount } = await client.query(`SELECT 1 FROM native_submission_conflict
                WHERE submission_id = $1 AND account_id = $2`, [req.params.submissionId, req.user.sub]);
            if (!rowCount) await readChairSubmission(client, params, req.params.submissionId);
            await client.query(`INSERT INTO native_submission_conflict (submission_id, account_id)
                VALUES ($1, $2) ON CONFLICT DO NOTHING`, [req.params.submissionId, req.user.sub]);
        });
        res.status(204).end();
    }));

    router.get(`${item}/revisions/:version/file`, ...chairAuth, asyncHandler(async (req, res) => {
        const version = Number(req.params.version);
        const content = await withChair(req, async (client, params) => {
            const row = await readChairSubmission(client, params, req.params.submissionId);
            if (!row.file_id || row.version !== version) throw new NotFoundError(unavailable);
            const { rows: [file] } = await client.query(`SELECT content FROM native_submission_file
                WHERE id = $1 AND submission_id = $2`, [row.file_id, row.id]);
            if (!file) throw new NotFoundError(unavailable);
            return file.content;
        });
        res.type('application/pdf').attachment('submission.pdf').send(content);
    }));
    return router;
}

module.exports = { createNativeChairRouter };

const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates } = require('../services/trackPolicy');
const { createActivationProofService } = require('../services/activationProofService');
const { staleReviewerInvitation, staleInvitationError } = require('../services/staleInvitation');
const { importedConflict, importedSourceMissing } = require('../services/importedConflict');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const activationProofService = createActivationProofService();
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const unavailable = 'Review assignment unavailable.';
const revocationDenied = 'You cannot revoke reviewers on this track because you have, or may have, a conflict of interest on it. This applies to every reviewer on the track. Ask another chair who has no conflict.';
const revocationUnidentified = 'No chair can revoke reviewers on this track yet, because an imported conflict of interest does not say who it belongs to. This applies to every reviewer on the track. To fix it, ask your operator to identify the person from the original workbook and correct the record.';
const chairConflict = (alias, actor = '$2', email = '$3') => `(${alias}.author_id = ${actor} OR EXISTS (
    SELECT 1 FROM native_submission_conflict x WHERE x.submission_id = ${alias}.id AND x.account_id = ${actor}) OR EXISTS (
    SELECT 1 FROM native_submission_revision h WHERE h.submission_id = ${alias}.id AND
        (h.author_email = ${email} OR h.coauthors @> jsonb_build_array(jsonb_build_object('email', ${email}::text)))) OR EXISTS (
    SELECT 1 FROM native_import_continuation ic WHERE ic.submission_id = ${alias}.id AND ic.status IN ('claimed', 'linked') AND
        (${importedConflict('ic', email)} OR ${importedSourceMissing('ic')})))`;

function createNativeReviewerRouter({ verifiedEmail, requireCreatorMfa }) {
    const router = express.Router();
    const verifiedRoute = [(req, _res, next) => {
        req.verifiedEmail = verifiedEmail(req);
        if (!req.verifiedEmail) return next(new AppError('A verified email is required.', 403));
        next();
    }];
    const protectedRoute = [requireCreatorMfa, ...verifiedRoute];

    async function withChair(req, callback) {
        const { draftId } = req.params;
        if (!uuid.test(draftId)) throw new NotFoundError('Conference not found');
        return db.withTransaction(async client => {
            const { rows: [draft] } = await client.query(`SELECT d.lead_user_id FROM conference_publication p
                JOIN conference_draft d ON d.id = p.draft_id
                JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
                WHERE p.draft_id = $1 FOR SHARE OF m`, [draftId]);
            if (!draft) throw new NotFoundError('Conference not found');
            if (draft.lead_user_id !== req.user.sub) {
                const { rowCount } = await client.query(`SELECT 1 FROM native_chair_invitation
                    WHERE draft_id = $1 AND accepted_by = $2 AND status = 'accepted' FOR SHARE`, [draftId, req.user.sub]);
                if (!rowCount) throw new NotFoundError('Conference not found');
            }
            return callback(client, draftId);
        });
    }

    // Maps each blocked track to its reason. Any conflict blocks the whole track: checking
    // only this reviewer's papers would show the chair who reviews the conflicted one.
    // Being listed as a coauthor does not count until the chair confirms it, which records
    // a conflict: otherwise a reviewer could block their own removal by listing the chairs.
    async function revocationBlocks(client, draftId, req) {
        const { rows } = await client.query(`SELECT s.track, bool_or(x.own) AS own
            FROM native_submission s
            LEFT JOIN native_import_continuation ic ON ic.submission_id = s.id AND ic.status IN ('claimed', 'linked')
            LEFT JOIN LATERAL (SELECT import_conflict_keys(ic.id) AS live) imported ON ic.id IS NOT NULL
            CROSS JOIN LATERAL (SELECT s.author_id = $2
                OR EXISTS (SELECT 1 FROM native_submission_conflict c WHERE c.submission_id = s.id AND c.account_id = $2)
                OR EXISTS (SELECT 1 FROM native_submission_revision h WHERE h.submission_id = s.id AND h.author_email = $3)
                OR COALESCE((ic.source_conflicts || imported.live) && ARRAY[import_conflict_key(ic.id, $3), import_conflict_key(ic.id, $2::text)], false) AS own,
                -- A kept or operator-corrected record settles who was unidentified.
                ic.id IS NOT NULL AND COALESCE(array_to_string(COALESCE(ic.source_conflicts, imported.live), ' ')
                    LIKE '%unknown:%', true) AS unidentified) x
            WHERE s.draft_id = $1 AND (x.own OR x.unidentified)
            GROUP BY s.track`, [draftId, req.user.sub, req.verifiedEmail]);
        return new Map(rows.map(row => [row.track, row.own ? revocationDenied : revocationUnidentified]));
    }

    router.route('/drafts/:draftId/reviewer-invitations')
        .get(...protectedRoute, asyncHandler(async (req, res) => {
            const rows = await withChair(req, async (client, draftId) => {
                await client.query(`UPDATE native_reviewer_invitation SET status = 'expired', resolved_at = clock_timestamp()
                    WHERE draft_id = $1 AND status = 'pending' AND expires_at <= clock_timestamp()`, [draftId]);
                const { rows: invitations } = await client.query(`SELECT i.id, i.track, i.email, i.status,
                        i.expires_at, i.accepted_by, a.id AS appointment_id
                    FROM native_reviewer_invitation i
                    LEFT JOIN native_reviewer_appointment a ON a.invitation_id = i.id AND a.revoked_at IS NULL
                    WHERE i.draft_id = $1 AND i.status IN ('pending', 'accepted')
                    ORDER BY i.track, i.email`, [draftId]);
                const blocks = await revocationBlocks(client, draftId, req);
                return invitations.map(row => ({ ...row,
                    revocation_denied: (row.appointment_id && blocks.get(row.track)) || null }));
            });
            res.json(rows);
        }))
        .post(...protectedRoute, asyncHandler(async (req, res) => {
            const track = req.body?.track;
            const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            if (!Object.hasOwn(trackTemplates, track) || email.length > 254 || !emailPattern.test(email) || email === req.verifiedEmail) {
                throw new ValidationError('Enter a valid track and reviewer email.');
            }
            const invitation = await withChair(req, async (client, draftId) => {
                await client.query(`UPDATE native_reviewer_invitation SET status = 'expired', resolved_at = clock_timestamp()
                    WHERE draft_id = $1 AND track = $2 AND email = $3 AND status = 'pending' AND expires_at <= clock_timestamp()`,
                [draftId, track, email]);
                const { rows: [created] } = await client.query(`INSERT INTO native_reviewer_invitation
                    (draft_id, track, email, invited_by, expires_at)
                    VALUES ($1, $2, $3, $4, clock_timestamp() + INTERVAL '7 days')
                    ON CONFLICT DO NOTHING RETURNING id, track, email, status, expires_at`, [draftId, track, email, req.user.sub]);
                if (!created) throw new AppError('This reviewer already has an active invitation or appointment.', 409);
                const activationProof = await activationProofService.issue({
                    scopeKind: 'native_reviewer_invitation',
                    scopeId: created.id,
                    email,
                    issuerUserId: req.user.sub,
                    expiresAt: new Date(Date.now() + 60 * 60 * 1000)
                }, client);
                return { ...created, activationProof };
            });
            res.set('Cache-Control', 'no-store').status(201).json(invitation);
        }));

    router.delete('/drafts/:draftId/reviewer-invitations/:invitationId', ...protectedRoute, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.invitationId)) throw new NotFoundError('Invitation not found');
        await withChair(req, async (client, draftId) => {
            const { rowCount } = await client.query(`UPDATE native_reviewer_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE id = $1 AND draft_id = $2 AND status = 'pending'`, [req.params.invitationId, draftId]);
            if (!rowCount) throw new NotFoundError('Invitation not found');
            await activationProofService.revokeScope({
                scopeKind: 'native_reviewer_invitation',
                scopeId: req.params.invitationId
            }, client);
        });
        res.status(204).end();
    }));

    router.get('/native-reviewers/invitations', ...verifiedRoute, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT i.id, i.draft_id, p.name, p.year, i.track, i.status, i.expires_at,
                a.id AS appointment_id
            FROM native_reviewer_invitation i JOIN conference_publication p ON p.draft_id = i.draft_id
            JOIN conference_draft d ON d.id = p.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            LEFT JOIN native_reviewer_appointment a ON a.invitation_id = i.id AND a.revoked_at IS NULL
            WHERE (i.email = $1 AND i.status = 'pending' AND i.expires_at > clock_timestamp())
                OR (i.accepted_by = $2 AND i.status = 'accepted')
            ORDER BY i.expires_at, i.id`, [req.verifiedEmail, req.user.sub]);
        res.json(rows);
    }));

    router.post('/native-reviewers/invitations/:invitationId/accept', ...verifiedRoute, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.invitationId)) throw new NotFoundError('Invitation not found');
        const refused = await db.withTransaction(async client => {
            // Wait for any revocation in progress. Appointments are locked before the
            // invitation, the same order a revocation uses.
            await client.query(`SELECT 1 FROM native_reviewer_appointment a
                JOIN native_reviewer_invitation i ON i.draft_id = a.draft_id
                WHERE i.id = $1 AND i.email = $2 AND a.reviewer_id = $3
                ORDER BY a.id FOR SHARE OF a`, [req.params.invitationId, req.verifiedEmail, req.user.sub]);
            const { rows: [invitation] } = await client.query(`SELECT i.id, i.draft_id, i.track FROM native_reviewer_invitation i
                JOIN conference_draft d ON d.id = i.draft_id
                JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
                WHERE i.id = $1 AND i.email = $2 AND i.status = 'pending' AND i.expires_at > clock_timestamp()
                AND d.lead_user_id <> $3 AND (i.invited_by = d.lead_user_id OR EXISTS (
                    SELECT 1 FROM native_chair_invitation ci WHERE ci.draft_id = i.draft_id
                        AND ci.accepted_by = i.invited_by AND ci.status = 'accepted'))
                FOR UPDATE OF i FOR SHARE OF m`, [req.params.invitationId, req.verifiedEmail, req.user.sub]);
            if (!invitation) throw new NotFoundError('Invitation not found');
            const { rowCount: stale } = await client.query(`UPDATE native_reviewer_invitation i
                SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE i.id = $1 AND ${staleReviewerInvitation('i', '$2')}`, [invitation.id, req.user.sub]);
            if (stale) {
                await activationProofService.revokeScope({ scopeKind: 'native_reviewer_invitation', scopeId: invitation.id }, client);
                return true;
            }
            try {
                await client.query(`UPDATE native_reviewer_invitation SET status = 'accepted', accepted_by = $2,
                    resolved_at = clock_timestamp() WHERE id = $1`, [invitation.id, req.user.sub]);
                await client.query(`INSERT INTO native_reviewer_appointment (draft_id, track, reviewer_id, invitation_id)
                    VALUES ($1, $2, $3, $4)`, [invitation.draft_id, invitation.track, req.user.sub, invitation.id]);
            } catch (error) {
                if (error.code === '23505') throw new AppError('You already have reviewer access for this track.', 409);
                throw error;
            }
            return false;
        });
        // Raised after the commit, so the cancellation is kept.
        if (refused) throw staleInvitationError();
        res.status(204).end();
    }));

    router.post('/native-reviewers/invitations/:invitationId/decline', ...verifiedRoute, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.invitationId)) throw new NotFoundError('Invitation not found');
        await db.withTransaction(async client => {
            const { rowCount } = await client.query(`UPDATE native_reviewer_invitation i SET status = 'declined', resolved_at = clock_timestamp()
            FROM conference_draft d JOIN workspace_member m ON m.workspace_id = d.workspace_id
                AND m.user_id = d.lead_user_id AND m.role = 'admin'
            WHERE i.id = $1 AND i.draft_id = d.id AND i.email = $2 AND i.status = 'pending'
                AND i.expires_at > clock_timestamp() AND (i.invited_by = d.lead_user_id OR EXISTS (
                    SELECT 1 FROM native_chair_invitation ci WHERE ci.draft_id = i.draft_id
                        AND ci.accepted_by = i.invited_by AND ci.status = 'accepted'))`,
            [req.params.invitationId, req.verifiedEmail]);
            if (!rowCount) throw new NotFoundError('Invitation not found');
            await activationProofService.revokeScope({
                scopeKind: 'native_reviewer_invitation',
                scopeId: req.params.invitationId
            }, client);
        });
        res.status(204).end();
    }));

    router.route('/native-chair/:draftId/reviewers/:track/assignments')
        .get(...protectedRoute, asyncHandler(async (req, res) => {
            if (!Object.hasOwn(trackTemplates, req.params.track)) throw new NotFoundError(unavailable);
            const rows = await withChair(req, async (client, draftId) => {
                const { rows: assignments } = await client.query(`SELECT a.id, a.submission_id, a.track,
                    a.appointment_id, r.email, a.assigned_at FROM native_review_assignment a
                    JOIN native_reviewer_appointment p ON p.id = a.appointment_id
                    JOIN native_reviewer_invitation r ON r.id = p.invitation_id
                    JOIN native_submission s ON s.id = a.submission_id
                    JOIN conference_publication cp ON cp.draft_id = a.draft_id
                    JOIN conference_draft d ON d.id = cp.draft_id
                    JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
                    WHERE a.draft_id = $1 AND a.track = $2 AND a.revoked_at IS NULL AND p.revoked_at IS NULL
                        AND NOT ${chairConflict('s', '$3', '$4')}
                    ORDER BY a.assigned_at, a.id`, [draftId, req.params.track, req.user.sub, req.verifiedEmail]);
                return assignments;
            });
            res.json(rows);
        }))
        .post(...protectedRoute, asyncHandler(async (req, res) => {
            if (!Object.hasOwn(trackTemplates, req.params.track) || !uuid.test(req.body?.submissionId ?? '') || !uuid.test(req.body?.appointmentId ?? '')) {
                throw new ValidationError('Provide a track, submission, and reviewer appointment.');
            }
            const assignment = await withChair(req, async (client, draftId) => {
                const { rows: [submission] } = await client.query(`SELECT s.id, s.author_id, r.author_email, r.coauthors, r.status,
                    ${chairConflict('s', '$4', '$5')} AS chair_conflicted
                    FROM native_submission s JOIN LATERAL (SELECT author_email, coauthors, status FROM native_submission_revision
                        WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
                    WHERE s.id = $1 AND s.draft_id = $2 AND s.track = $3 AND r.status = 'submitted' FOR UPDATE OF s`,
                [req.body.submissionId, draftId, req.params.track, req.user.sub, req.verifiedEmail]);
                if (!submission || submission.chair_conflicted) throw new NotFoundError(unavailable);
                const { rows: [appointment] } = await client.query(`SELECT p.id, p.reviewer_id, i.email FROM native_reviewer_appointment p
                    JOIN native_reviewer_invitation i ON i.id = p.invitation_id
                    WHERE p.id = $1 AND p.draft_id = $2 AND p.track = $3 AND p.revoked_at IS NULL FOR UPDATE OF p`,
                [req.body.appointmentId, draftId, req.params.track]);
                if (!appointment) throw new NotFoundError('Reviewer appointment not found');
                const { rowCount: conflicts } = await client.query(`SELECT 1 FROM native_submission s
                    LEFT JOIN native_import_continuation c ON c.submission_id = s.id AND c.status IN ('claimed', 'linked')
                    WHERE s.id = $1 AND (s.author_id = $2 OR EXISTS (SELECT 1 FROM native_submission_conflict x
                    WHERE x.submission_id = s.id AND x.account_id = $2) OR EXISTS (
                        SELECT 1 FROM native_submission_revision h WHERE h.submission_id = s.id AND
                            (h.author_email = $3 OR h.coauthors @> jsonb_build_array(jsonb_build_object('email', $3::text)))) OR
                        (c.id IS NOT NULL AND (${importedConflict('c', '$3')} OR ${importedSourceMissing('c')})))`,
                [submission.id, appointment.reviewer_id, appointment.email]);
                if (conflicts) throw new AppError('This reviewer has a conflict with the submission.', 409);
                const { rows: [created] } = await client.query(`INSERT INTO native_review_assignment
                    (draft_id, track, submission_id, appointment_id, assigned_by) VALUES ($1, $2, $3, $4, $5)
                    ON CONFLICT (submission_id, appointment_id) WHERE revoked_at IS NULL DO NOTHING
                    RETURNING id, submission_id, appointment_id, track, assigned_at`,
                [draftId, req.params.track, submission.id, appointment.id, req.user.sub]);
                if (!created) throw new AppError('Reviewer is already assigned to this submission.', 409);
                return created;
            });
            res.status(201).json(assignment);
        }));

    router.delete('/native-chair/:draftId/review-assignments/:assignmentId', ...protectedRoute, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.assignmentId)) throw new NotFoundError(unavailable);
        await withChair(req, async (client, draftId) => {
            const { rowCount } = await client.query(`UPDATE native_review_assignment a SET revoked_at = clock_timestamp()
                FROM native_submission s WHERE a.id = $1 AND a.draft_id = $2 AND a.submission_id = s.id
                    AND a.revoked_at IS NULL AND NOT ${chairConflict('s', '$3', '$4')}`,
            [req.params.assignmentId, draftId, req.user.sub, req.verifiedEmail]);
            if (!rowCount) throw new NotFoundError(unavailable);
        });
        res.status(204).end();
    }));

    router.delete('/native-chair/:draftId/reviewer-appointments/:appointmentId', ...protectedRoute, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.appointmentId)) throw new NotFoundError('Reviewer appointment not found');
        await withChair(req, async (client, draftId) => {
            const { rows: [appointment] } = await client.query(`SELECT track FROM native_reviewer_appointment
                WHERE id = $1 AND draft_id = $2 AND revoked_at IS NULL FOR UPDATE`, [req.params.appointmentId, draftId]);
            if (!appointment) throw new NotFoundError('Reviewer appointment not found');
            const denied = (await revocationBlocks(client, draftId, req)).get(appointment.track);
            if (denied) throw new AppError(denied, 403);
            await client.query('UPDATE native_reviewer_appointment SET revoked_at = clock_timestamp() WHERE id = $1',
                [req.params.appointmentId]);
            await client.query(`UPDATE native_reviewer_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE id = (SELECT invitation_id FROM native_reviewer_appointment WHERE id = $1) AND status = 'accepted'`,
            [req.params.appointmentId]);
            // Cancel pending invitations to the addresses this reviewer is known by, on
            // every track. Accepting checks the account itself.
            const { rows: pending } = await client.query(`UPDATE native_reviewer_invitation
                SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE draft_id = $2 AND status = 'pending' AND email IN (
                    SELECT known.email FROM native_reviewer_invitation known
                    JOIN native_reviewer_appointment a ON a.draft_id = known.draft_id AND a.reviewer_id = known.accepted_by
                    WHERE a.id = $1)
                RETURNING id`, [req.params.appointmentId, draftId]);
            for (const { id } of pending) {
                await activationProofService.revokeScope({ scopeKind: 'native_reviewer_invitation', scopeId: id }, client);
            }
        });
        res.status(204).end();
    }));

    router.get('/native-reviewers/:draftId/assignments', ...protectedRoute, asyncHandler(async (req, res) => {
        const { draftId } = req.params;
        if (!uuid.test(draftId)) throw new NotFoundError(unavailable);
        const { rows } = await db.query(`SELECT s.draft_id, s.id AS submission_id, s.track, r.title,
                t.template->>'anonymous' AS anonymous
            FROM native_review_assignment a JOIN native_reviewer_appointment p ON p.id = a.appointment_id
            JOIN native_submission s ON s.id = a.submission_id
            JOIN conference_publication cp ON cp.draft_id = a.draft_id
            JOIN conference_draft d ON d.id = cp.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            JOIN LATERAL (SELECT * FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
            JOIN draft_track_policy t ON (t.draft_id, t.track, t.version) = (s.draft_id, s.track, s.policy_version)
            LEFT JOIN native_import_continuation c ON c.submission_id = s.id AND c.status IN ('claimed', 'linked')
            WHERE a.draft_id = $1 AND a.revoked_at IS NULL AND p.reviewer_id = $2 AND p.revoked_at IS NULL
                AND r.status = 'submitted' AND s.author_id <> $2
                AND NOT EXISTS (SELECT 1 FROM native_submission_conflict x WHERE x.submission_id = s.id AND x.account_id = $2)
                AND NOT EXISTS (SELECT 1 FROM native_submission_revision h WHERE h.submission_id = s.id AND
                    (h.author_email = $3 OR h.coauthors @> jsonb_build_array(jsonb_build_object('email', $3::text))))
                AND (c.id IS NULL OR NOT (${importedConflict('c', '$3')} OR ${importedSourceMissing('c')}))
            ORDER BY r.title, s.id`, [draftId, req.user.sub, req.verifiedEmail]);
        res.json(rows);
    }));

    router.get('/native-reviewers/:draftId/assignments/:submissionId', ...protectedRoute, asyncHandler(async (req, res) => {
        const { draftId, submissionId } = req.params;
        if (!uuid.test(draftId) || !uuid.test(submissionId)) throw new NotFoundError(unavailable);
        const { rows: [row] } = await db.query(`SELECT s.id, s.draft_id, s.track, r.version, r.status, r.title, r.abstract,
            r.author_email, r.coauthors, r.file_id, t.template,
            EXISTS (SELECT 1 FROM native_submission_conflict c WHERE c.submission_id = s.id AND c.account_id = $3)
                OR s.author_id = $3 OR EXISTS (SELECT 1 FROM native_submission_revision h WHERE h.submission_id = s.id AND
                    (h.author_email = $4 OR h.coauthors @> jsonb_build_array(jsonb_build_object('email', $4::text)))) OR
                (ic.id IS NOT NULL AND (${importedConflict('ic', '$4')} OR ${importedSourceMissing('ic')})) AS conflicted
            FROM native_review_assignment a JOIN native_reviewer_appointment p ON p.id = a.appointment_id
            JOIN native_submission s ON s.id = a.submission_id
            JOIN conference_publication cp ON cp.draft_id = a.draft_id
            JOIN conference_draft d ON d.id = cp.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            JOIN LATERAL (SELECT * FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
            JOIN draft_track_policy t ON (t.draft_id, t.track, t.version) = (s.draft_id, s.track, s.policy_version)
            LEFT JOIN native_import_continuation ic ON ic.submission_id = s.id AND ic.status IN ('claimed', 'linked')
            WHERE a.draft_id = $1 AND a.submission_id = $2 AND a.revoked_at IS NULL AND p.reviewer_id = $3 AND p.revoked_at IS NULL
                AND r.status = 'submitted'`, [draftId, submissionId, req.user.sub, req.verifiedEmail]);
        if (!row || row.conflicted) throw new NotFoundError(unavailable);
        const { template, author_email, coauthors, ...submission } = row;
        delete submission.conflicted;
        res.json({ ...submission, anonymous: template.anonymous, ...(template.anonymous ? {} : { author_email, coauthors }) });
    }));

    router.get('/native-reviewers/:draftId/assignments/:submissionId/file', ...protectedRoute, asyncHandler(async (req, res) => {
        const { draftId, submissionId } = req.params;
        if (!uuid.test(draftId) || !uuid.test(submissionId)) throw new NotFoundError(unavailable);
        const { rows: [row] } = await db.query(`SELECT r.file_id, s.id, s.track, t.template, f.content,
            EXISTS (SELECT 1 FROM native_submission_conflict c WHERE c.submission_id = s.id AND c.account_id = $3)
                OR s.author_id = $3 OR lower(r.author_email) = $4 OR
            EXISTS (SELECT 1 FROM native_submission_revision h WHERE h.submission_id = s.id AND
                (h.author_email = $4 OR h.coauthors @> jsonb_build_array(jsonb_build_object('email', $4::text)))) OR
                (ic.id IS NOT NULL AND (${importedConflict('ic', '$4')} OR ${importedSourceMissing('ic')})) AS conflicted
            FROM native_review_assignment a JOIN native_reviewer_appointment p ON p.id = a.appointment_id
            JOIN native_submission s ON s.id = a.submission_id
            JOIN conference_publication cp ON cp.draft_id = a.draft_id
            JOIN conference_draft d ON d.id = cp.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            JOIN LATERAL (SELECT * FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
            JOIN native_submission_file f ON f.id = r.file_id AND f.submission_id = s.id
            JOIN draft_track_policy t ON (t.draft_id, t.track, t.version) = (s.draft_id, s.track, s.policy_version)
            LEFT JOIN native_import_continuation ic ON ic.submission_id = s.id AND ic.status IN ('claimed', 'linked')
            WHERE a.draft_id = $1 AND a.submission_id = $2 AND a.revoked_at IS NULL AND p.reviewer_id = $3 AND p.revoked_at IS NULL
                AND r.status = 'submitted'`, [draftId, submissionId, req.user.sub, req.verifiedEmail]);
        if (!row || row.conflicted || !row.file_id) throw new NotFoundError(unavailable);
        res.type('application/pdf').attachment('submission.pdf').send(row.content);
    }));

    return router;
}

module.exports = { createNativeReviewerRouter };

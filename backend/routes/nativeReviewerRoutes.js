const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates } = require('../services/trackPolicy');
const { createActivationProofService } = require('../services/activationProofService');
const { staleReviewerInvitation, staleInvitationError } = require('../services/staleInvitation');
const {
    conflictSql, personalConflictSql, confirmedConflictSql, unidentifiedConflictSql, importBlockSql, importPendingSql, importWithoutAuthorsSql,
    withNativeChair, requireAssignable
} = require('../services/nativeAccess');
const { reviewProgress, reviewProgressJoin, canTakeMore } = require('../services/nativeReview');
const { couldReadReviewsSql } = require('../services/nativeDecisions');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');
const { emailPattern, uuid } = require('../utils/patterns');
const { emailsInvitation } = require('../services/invitationEmails');

const activationProofService = createActivationProofService();
const unavailable = 'Review assignment unavailable.';
const revocationDenied = 'You cannot revoke reviewers on this track because you have, or may have, a conflict of interest on it. This applies to every reviewer on the track. Ask another chair who has no conflict.';
const revocationUnidentified = 'No chair can revoke reviewers on this track yet, because an imported conflict of interest does not say who it belongs to. This applies to every reviewer on the track. To fix it, ask your operator to identify the person from the original workbook and correct the record.';

// The papers a reviewer may open: $1 conference, $2 account, $3 current email. The email they
// were invited under is checked too, so changing the account email cannot hide a conflict.
const assignedPapers = `FROM native_review_assignment a
    JOIN native_reviewer_appointment p ON p.id = a.appointment_id
    JOIN native_reviewer_invitation i ON i.id = p.invitation_id
    JOIN native_submission s ON s.id = a.submission_id
    JOIN conference_publication cp ON cp.draft_id = a.draft_id
    JOIN conference_draft d ON d.id = cp.draft_id
    JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
    JOIN LATERAL (SELECT * FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
    JOIN draft_track_policy t ON (t.draft_id, t.track, t.version) = (s.draft_id, s.track, s.policy_version)
    ${reviewProgressJoin}
    WHERE a.draft_id = $1 AND a.revoked_at IS NULL AND p.reviewer_id = $2 AND p.revoked_at IS NULL
        AND r.status = 'submitted' AND NOT ${conflictSql('s')} AND NOT ${personalConflictSql('s', '$2', 'i.email')}`;

function createNativeReviewerRouter({ requireCreatorMfa }) {
    const router = express.Router();
    const verifiedRoute = [requireVerifiedEmail];
    const protectedRoute = [requireCreatorMfa, ...verifiedRoute];

    // Without this, a chair who reviews a paper could end that assignment to read the other
    // reviews before writing their own. `filter` matches the assignment "a" or appointment "p".
    async function refuseOwnPending(client, req, filter, id) {
        const { rowCount } = await client.query(`SELECT 1 FROM native_review_assignment a
            JOIN native_reviewer_appointment p ON p.id = a.appointment_id
            WHERE ${filter} = $1 AND a.draft_id = $2 AND p.reviewer_id = $3 AND a.revoked_at IS NULL AND p.revoked_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM native_submitted_review v WHERE v.assignment_id = a.id)`, [id, req.params.draftId, req.user.sub]);
        if (rowCount) throw new AppError('You cannot end your own review before you submit it. Ask another chair, or report a conflict.', 403);
    }

    // Maps each blocked track to its reason. Any conflict blocks the whole track: checking
    // only this reviewer's papers would show the chair who reviews the conflicted one.
    // Being listed as a coauthor does not count until the chair confirms it, which records
    // a conflict: otherwise a reviewer could block their own removal by listing the chairs.
    async function revocationBlocks(client, draftId, req) {
        const { rows } = await client.query(`SELECT s.track, bool_or(x.own) AS own
            FROM native_submission s
            CROSS JOIN LATERAL (SELECT ${confirmedConflictSql('s')} AS own, ${unidentifiedConflictSql('s')} AS unidentified) x
            WHERE s.draft_id = $1 AND (x.own OR x.unidentified)
            GROUP BY s.track`, [draftId, req.user.sub, req.verifiedEmail]);
        return new Map(rows.map(row => [row.track, row.own ? revocationDenied : revocationUnidentified]));
    }

    async function invite(client, draftId, req, body) {
        const track = body?.track;
        const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!Object.hasOwn(trackTemplates, track) || email.length > 254 || !emailPattern.test(email) || email === req.verifiedEmail) {
            throw new ValidationError('Enter a valid track and reviewer email.');
        }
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
    }

    async function revokePending(client, draftId, invitationId) {
        const { rows: [invitation] } = await client.query(`UPDATE native_reviewer_invitation SET status = 'revoked', resolved_at = clock_timestamp()
            WHERE id = $1 AND draft_id = $2 AND status = 'pending' RETURNING track, email`, [invitationId, draftId]);
        if (!invitation) throw new NotFoundError('Invitation not found');
        await activationProofService.revokeScope({ scopeKind: 'native_reviewer_invitation', scopeId: invitationId }, client);
        return invitation;
    }

    router.route('/drafts/:draftId/reviewer-invitations')
        .get(...protectedRoute, asyncHandler(async (req, res) => {
            const rows = await withNativeChair(req, async (client, draftId) => {
                await client.query(`UPDATE native_reviewer_invitation SET status = 'expired', resolved_at = clock_timestamp()
                    WHERE draft_id = $1 AND status = 'pending' AND expires_at <= clock_timestamp() AND NOT EXISTS (
                        SELECT 1 FROM native_conference_archive x WHERE x.draft_id = $1 AND x.reopened_at IS NULL)`, [draftId]);
                const { rows: invitations } = await client.query(`SELECT i.id, i.track, i.email, i.status,
                        i.expires_at, i.accepted_by, a.id AS appointment_id
                    FROM native_reviewer_invitation i
                    LEFT JOIN native_reviewer_appointment a ON a.invitation_id = i.id AND a.revoked_at IS NULL
                    WHERE i.draft_id = $1 AND (i.status = 'accepted' OR (i.status = 'pending' AND i.expires_at > clock_timestamp()))
                    ORDER BY i.track, i.email`, [draftId]);
                const blocks = await revocationBlocks(client, draftId, req);
                return invitations.map(row => ({ ...row,
                    revocation_denied: (row.appointment_id && blocks.get(row.track)) || null }));
            });
            res.json(rows);
        }))
        .post(...protectedRoute, emailsInvitation('a reviewer'), asyncHandler(async (req, res) => {
            const invitation = await withNativeChair(req, (client, draftId) => invite(client, draftId, req, req.body));
            res.set('Cache-Control', 'no-store').status(201).json(invitation);
        }));

    // A new invitation, so the old link and code stop working and the seven days start again.
    router.post('/drafts/:draftId/reviewer-invitations/:invitationId/resend', ...protectedRoute, emailsInvitation('a reviewer'), asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.invitationId)) throw new NotFoundError('Invitation not found');
        const invitation = await withNativeChair(req, async (client, draftId) =>
            invite(client, draftId, req, await revokePending(client, draftId, req.params.invitationId)));
        res.set('Cache-Control', 'no-store').status(201).json(invitation);
    }));

    router.delete('/drafts/:draftId/reviewer-invitations/:invitationId', ...protectedRoute, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.invitationId)) throw new NotFoundError('Invitation not found');
        await withNativeChair(req, async (client, draftId) => {
            await revokePending(client, draftId, req.params.invitationId);
        });
        res.status(204).end();
    }));

    router.get('/native-reviewers/invitations', ...verifiedRoute, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT i.id, i.draft_id, p.name, p.year, i.track, i.status, i.expires_at,
                a.id AS appointment_id, a.available, a.capacity, a.expertise,
                EXISTS (SELECT 1 FROM native_review_bidding b WHERE (b.draft_id, b.track) = (i.draft_id, i.track)) AS bidding_open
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

    // Tells chairs that papers are closed or on hold without saying which, or whose conflict it is.
    // Held papers a chair has a conflict with are not counted: closed ones may be anyone's.
    router.get('/native-chair/:draftId/import-notices', ...protectedRoute, asyncHandler(async (req, res) => {
        const notices = await withNativeChair(req, async (client, draftId) => (await client.query(`SELECT s.track,
                count(*) FILTER (WHERE x.blocked)::int AS blocked, count(*) FILTER (WHERE NOT x.blocked)::int AS on_hold,
                count(*) FILTER (WHERE x.blocked AND ${importWithoutAuthorsSql('s')})::int AS without_authors
            FROM native_submission s CROSS JOIN LATERAL (SELECT ${importBlockSql('s')} AS blocked) x
            WHERE s.draft_id = $1 AND (SELECT status FROM native_submission_revision WHERE submission_id = s.id
                ORDER BY version DESC LIMIT 1) = 'submitted'
                AND (x.blocked OR (${importPendingSql('s')} AND NOT ${personalConflictSql('s')}))
            GROUP BY s.track ORDER BY s.track`, [draftId, req.user.sub, req.verifiedEmail])).rows);
        res.json(notices.map(({ without_authors: count, ...row }) => count ? { ...row, without_authors: count } : row));
    }));

    router.route('/native-chair/:draftId/reviewers/:track/assignments')
        .get(...protectedRoute, asyncHandler(async (req, res) => {
            if (!Object.hasOwn(trackTemplates, req.params.track)) throw new NotFoundError(unavailable);
            const rows = await withNativeChair(req, async (client, draftId) => {
                const { rows: assignments } = await client.query(`SELECT a.id, a.submission_id, a.track,
                    a.appointment_id, i.email, a.assigned_at, ${reviewProgress},
                    ${conflictSql('s', 'p.reviewer_id', 'i.email')} AS reviewer_conflicted
                    FROM native_review_assignment a
                    JOIN native_reviewer_appointment p ON p.id = a.appointment_id
                    JOIN native_reviewer_invitation i ON i.id = p.invitation_id
                    ${reviewProgressJoin}
                    JOIN native_submission s ON s.id = a.submission_id
                    JOIN conference_publication cp ON cp.draft_id = a.draft_id
                    JOIN conference_draft d ON d.id = cp.draft_id
                    JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
                    WHERE a.draft_id = $1 AND a.track = $2 AND a.revoked_at IS NULL AND p.revoked_at IS NULL
                        AND (SELECT status FROM native_submission_revision WHERE submission_id = s.id
                            ORDER BY version DESC LIMIT 1) = 'submitted'
                        AND NOT ${conflictSql('s', '$3', '$4')}
                    ORDER BY a.assigned_at, a.id`, [draftId, req.params.track, req.user.sub, req.verifiedEmail]);
                return assignments;
            });
            res.json(rows);
        }))
        .post(...protectedRoute, asyncHandler(async (req, res) => {
            if (!Object.hasOwn(trackTemplates, req.params.track) || !uuid.test(req.body?.submissionId ?? '') || !uuid.test(req.body?.appointmentId ?? '')) {
                throw new ValidationError('Provide a track, submission, and reviewer appointment.');
            }
            const assignment = await withNativeChair(req, async (client, draftId) => {
                await requireAssignable(client, req, [req.body.submissionId]);
                const { rows: [submission] } = await client.query(`SELECT s.id, s.author_id, r.author_email, r.coauthors, r.status,
                    ${conflictSql('s', '$4', '$5')} AS chair_conflicted
                    FROM native_submission s JOIN LATERAL (SELECT author_email, coauthors, status FROM native_submission_revision
                        WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
                    WHERE s.id = $1 AND s.draft_id = $2 AND s.track = $3 AND r.status = 'submitted' FOR UPDATE OF s`,
                [req.body.submissionId, draftId, req.params.track, req.user.sub, req.verifiedEmail]);
                if (!submission || submission.chair_conflicted) throw new NotFoundError(unavailable);
                const { rows: [appointment] } = await client.query(`SELECT p.id, p.reviewer_id FROM native_reviewer_appointment p
                    WHERE p.id = $1 AND p.draft_id = $2 AND p.track = $3 AND p.revoked_at IS NULL FOR UPDATE OF p`,
                [req.body.appointmentId, draftId, req.params.track]);
                if (!appointment) throw new NotFoundError('Reviewer appointment not found');
                // Check every address this account accepted an invitation with, not only this appointment's.
                const { rowCount: conflicts } = await client.query(`SELECT 1 FROM native_submission s
                    JOIN native_reviewer_invitation known ON known.draft_id = s.draft_id AND known.accepted_by = $2
                    WHERE s.id = $1 AND ${conflictSql('s', '$2', 'known.email')}`, [submission.id, appointment.reviewer_id]);
                if (conflicts) throw new AppError('This reviewer has a conflict with the submission.', 409);
                const { rows: [chair] } = await client.query(`SELECT ${couldReadReviewsSql('$1::uuid', '$2::uuid')} AS informed`,
                    [submission.id, appointment.reviewer_id]);
                if (chair.informed) throw new AppError('This person could already read the submitted reviews of this paper as a chair, so they cannot review it. Choose another reviewer.', 409);

                const { rows: [limits] } = await client.query(`SELECT ${canTakeMore} AS open, EXISTS (
                        SELECT 1 FROM native_possible_conflict x WHERE x.submission_id = $2 AND x.reviewer_id = p.reviewer_id
                            AND x.resolution IS NULL) AS undecided
                    FROM native_reviewer_appointment p WHERE p.id = $1`, [appointment.id, submission.id]);
                if (limits.undecided) throw new AppError('This reviewer reported a possible conflict with the submission. Decide on it first.', 409);
                // One message for both causes: a separate "at capacity" would reveal assignments hidden from this chair.
                if (!limits.open) throw new AppError('This reviewer is not taking more papers.', 409);
                const { rows: [created] } = await client.query(`INSERT INTO native_review_assignment
                    (draft_id, track, submission_id, appointment_id, assigned_by) VALUES ($1, $2, $3, $4, $5)
                    ON CONFLICT (submission_id, appointment_id) WHERE revoked_at IS NULL DO NOTHING
                    RETURNING id, submission_id, appointment_id, track, assigned_at`,
                [draftId, req.params.track, submission.id, appointment.id, req.user.sub]);
                if (!created) throw new AppError('Reviewer is already assigned to this submission.', 409);
                return created;
            }, { assigning: true });
            res.status(201).json(assignment);
        }));

    router.delete('/native-chair/:draftId/review-assignments/:assignmentId', ...protectedRoute, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.assignmentId)) throw new NotFoundError(unavailable);
        await withNativeChair(req, async (client, draftId) => {
            await refuseOwnPending(client, req, 'a.id', req.params.assignmentId);
            const { rowCount } = await client.query(`UPDATE native_review_assignment a SET revoked_at = clock_timestamp()
                FROM native_submission s WHERE a.id = $1 AND a.draft_id = $2 AND a.submission_id = s.id
                    AND a.revoked_at IS NULL AND NOT ${conflictSql('s', '$3', '$4')}`,
            [req.params.assignmentId, draftId, req.user.sub, req.verifiedEmail]);
            if (!rowCount) throw new NotFoundError(unavailable);
        });
        res.status(204).end();
    }));

    router.delete('/native-chair/:draftId/reviewer-appointments/:appointmentId', ...protectedRoute, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.appointmentId)) throw new NotFoundError('Reviewer appointment not found');
        await withNativeChair(req, async (client, draftId) => {
            const { rows: [appointment] } = await client.query(`SELECT track FROM native_reviewer_appointment
                WHERE id = $1 AND draft_id = $2 AND revoked_at IS NULL FOR UPDATE`, [req.params.appointmentId, draftId]);
            if (!appointment) throw new NotFoundError('Reviewer appointment not found');
            const denied = (await revocationBlocks(client, draftId, req)).get(appointment.track);
            if (denied) throw new AppError(denied, 403);
            await refuseOwnPending(client, req, 'p.id', req.params.appointmentId);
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
                t.template->>'anonymous' AS anonymous, ${reviewProgress}
            ${assignedPapers} ORDER BY r.title, s.id`, [draftId, req.user.sub, req.verifiedEmail]);
        res.json(rows);
    }));

    router.get('/native-reviewers/:draftId/assignments/:submissionId', ...protectedRoute, asyncHandler(async (req, res) => {
        const { draftId, submissionId } = req.params;
        if (!uuid.test(draftId) || !uuid.test(submissionId)) throw new NotFoundError(unavailable);
        const { rows: [row] } = await db.query(`SELECT s.id, s.draft_id, s.track, r.version, r.status, r.title, r.abstract,
                r.author_email, r.coauthors, r.file_id, t.template
            ${assignedPapers} AND s.id = $4`, [draftId, req.user.sub, req.verifiedEmail, submissionId]);
        if (!row) throw new NotFoundError(unavailable);
        const { template, author_email, coauthors, ...submission } = row;
        res.json({ ...submission, anonymous: template.anonymous, ...(template.anonymous ? {} : { author_email, coauthors }) });
    }));

    router.get('/native-reviewers/:draftId/assignments/:submissionId/file', ...protectedRoute, asyncHandler(async (req, res) => {
        const { draftId, submissionId } = req.params;
        if (!uuid.test(draftId) || !uuid.test(submissionId)) throw new NotFoundError(unavailable);
        const { rows: [row] } = await db.query(`SELECT (SELECT f.content FROM native_submission_file f
                WHERE f.id = r.file_id AND f.submission_id = s.id) AS content
            ${assignedPapers} AND s.id = $4`, [draftId, req.user.sub, req.verifiedEmail, submissionId]);
        if (!row?.content) throw new NotFoundError(unavailable);
        res.type('application/pdf').attachment('submission.pdf').send(row.content);
    }));

    return router;
}

module.exports = { createNativeReviewerRouter };

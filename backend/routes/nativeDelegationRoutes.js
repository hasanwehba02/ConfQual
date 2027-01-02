const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates } = require('../services/trackPolicy');
const { createActivationProofService } = require('../services/activationProofService');
const { conflictSql, withNativeChair, requireReviewerAssignment } = require('../services/nativeAccess');
const { ownReviewPendingSql, refuseTrackConflict } = require('../services/nativeDecisions');
const {
    delegations, usable, ineligible, helpsAnother, subreviewerAccess, delegationStatus, holdForNewReader
} = require('../services/nativeDelegation');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');
const { emailPattern, uuid } = require('../utils/patterns');
const { emailsInvitation } = require('../services/invitationEmails');

const activationProofService = createActivationProofService();
const scopeKind = 'native_review_delegation';
const notFound = 'Delegation not found.';
const paperUnavailable = 'This paper is not available to you.';
const maxText = 20000;
const isCount = value => Number.isSafeInteger(value) && value >= 0;

function readText(value) {
    if (typeof value !== 'string' || value.length > maxText || value.includes('\0') || !value.isWellFormed()) {
        throw new ValidationError(`The contribution must be text of at most ${maxText} characters.`);
    }
    return value;
}

// Locked first by everything that uses a limit, so requests that arrive together are counted one by one.
async function lockPolicy(client, draftId, submissionId) {
    const { rows: [policy] } = await client.query(`SELECT o.per_reviewer, o.per_paper FROM native_delegation_policy o
        JOIN native_submission s ON (s.draft_id, s.track) = (o.draft_id, o.track)
        WHERE s.id = $1 AND s.draft_id = $2 FOR UPDATE OF o`, [submissionId, draftId]);
    return policy;
}

// One message for both limits: a separate one would tell a reviewer about the others on the paper.
async function requireRoom(client, policy, { assignmentId, delegationId = null, statuses }) {
    const { rows: [used] } = await client.query(`SELECT count(*) FILTER (WHERE p.reviewer_id = mine.reviewer_id)::int AS reviewer,
            count(*) FILTER (WHERE a.submission_id = mine.submission_id)::int AS paper
        FROM (SELECT x.draft_id, x.track, x.submission_id, y.reviewer_id FROM native_review_assignment x
            JOIN native_reviewer_appointment y ON y.id = x.appointment_id WHERE x.id = $1) mine, ${delegations}
        WHERE dg.draft_id = mine.draft_id AND a.track = mine.track AND dg.id IS DISTINCT FROM $2 AND dg.status = ANY($3)
            AND (dg.expires_at IS NULL OR dg.expires_at > clock_timestamp()) AND ${usable}`, [assignmentId, delegationId, statuses]);
    if (used.reviewer >= policy.per_reviewer || used.paper >= policy.per_paper) {
        throw new AppError('The limit on subreviewers for this reviewer or this paper is reached.', 409);
    }
}

function createNativeDelegationRouter({ requireCreatorMfa }) {
    const router = express.Router();
    const verifiedRoute = [requireVerifiedEmail];
    const protectedRoute = [requireCreatorMfa, ...verifiedRoute];
    router.param('delegationId', (_req, _res, next, id) => next(uuid.test(id) ? undefined : new NotFoundError(notFound)));

    // The assigned reviewer. They see only what they and the subreviewer did, never that the
    // system found a problem with an address: on a blind paper that could name an author.
    const ownDelegations = '/native-reviewers/:draftId/assignments/:submissionId/delegations';
    router.route(ownDelegations)
        .get(...protectedRoute, asyncHandler(async (req, res) => {
            res.json(await db.withTransaction(async client => {
                const assignment = await requireReviewerAssignment(client, req);
                const { rows: [policy] } = await client.query(`SELECT per_reviewer, per_paper FROM native_delegation_policy
                    WHERE draft_id = $1 AND track = $2`, [assignment.draft_id, assignment.track]);
                const { rows } = await client.query(`SELECT dg.id, dg.email, ${delegationStatus} AS status, dg.proposed_at, dg.expires_at,
                        dg.contribution, dg.contribution_paper_version, dg.contributed_at
                    FROM ${delegations} WHERE a.submission_id = $1 AND p.reviewer_id = $2 ORDER BY dg.proposed_at DESC, dg.id`,
                [assignment.submission_id, req.user.sub]);
                return { policy: policy ?? null, delegations: rows };
            }));
        }))
        .post(...protectedRoute, asyncHandler(async (req, res) => {
            const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            if (email.length > 254 || !emailPattern.test(email) || email === req.verifiedEmail) {
                throw new ValidationError('Enter the email of the person you want to help you.');
            }
            const created = await db.withTransaction(async client => {
                const { draftId, submissionId } = req.params;
                const policy = uuid.test(draftId) && uuid.test(submissionId) && await lockPolicy(client, draftId, submissionId);
                const assignment = await requireReviewerAssignment(client, req);
                if (!policy) throw new AppError('Subreviewers are turned off for this track.', 403);
                await client.query(`UPDATE native_review_delegation SET status = 'expired', ended_at = expires_at
                    WHERE assignment_id = $1 AND status IN ('pending', 'accepted') AND expires_at <= clock_timestamp()`, [assignment.id]);
                const { rowCount: repeated } = await client.query(`SELECT 1 FROM native_review_delegation WHERE assignment_id = $1
                    AND email = $2 AND status IN ('proposed', 'pending', 'accepted')`, [assignment.id, email]);
                if (repeated) throw new AppError('You already have an open request for this person.', 409);
                await requireRoom(client, policy, { assignmentId: assignment.id, statuses: ['proposed', 'pending', 'accepted'] });
                // The address is not checked here. Only chairs are told that it cannot be approved.
                const { rows: [row] } = await client.query(`INSERT INTO native_review_delegation (draft_id, assignment_id, email)
                    VALUES ($1, $2, $3) RETURNING id, email, status, proposed_at`, [assignment.draft_id, assignment.id, email]);
                return row;
            });
            res.status(201).json(created);
        }));

    async function end(client, id, actor, status = 'withdrawn') {
        await client.query(`UPDATE native_review_delegation SET status = $3, ended_by = $2, ended_at = clock_timestamp()
            WHERE id = $1`, [id, actor, status]);
        await activationProofService.revokeScope({ scopeKind, scopeId: id }, client);
    }

    router.delete(`${ownDelegations}/:delegationId`, ...protectedRoute, asyncHandler(async (req, res) => {
        await db.withTransaction(async client => {
            const assignment = await requireReviewerAssignment(client, req);
            const { rowCount } = await client.query(`SELECT 1 FROM native_review_delegation WHERE id = $1 AND assignment_id = $2
                AND status IN ('proposed', 'pending', 'accepted') FOR UPDATE`, [req.params.delegationId, assignment.id]);
            if (!rowCount) throw new NotFoundError(notFound);
            await end(client, req.params.delegationId, req.user.sub);
        });
        res.status(204).end();
    }));

    // Chairs. A chair sees only delegations on papers they have no conflict with.
    router.get('/native-chair/:draftId/delegations', ...protectedRoute, asyncHandler(async (req, res) => {
        res.json(await withNativeChair(req, async (client, draftId) => {
            const { rows: policies } = await client.query(`SELECT track, per_reviewer, per_paper FROM native_delegation_policy
                WHERE draft_id = $1 ORDER BY track`, [draftId]);
            const { rows } = await client.query(`SELECT dg.id, a.track, r.title, i.email AS reviewer_email, dg.email,
                    ${delegationStatus} AS status, dg.proposed_at, dg.expires_at, p.reviewer_id = $2 AS mine,
                    (${ineligible} OR dg.email = $3) AS ineligible, own.pending AS own_review_pending,
                    CASE WHEN NOT own.pending THEN dg.contribution END AS contribution,
                    CASE WHEN NOT own.pending THEN dg.contributed_at END AS contributed_at,
                    CASE WHEN NOT own.pending THEN dg.contribution_paper_version END AS contribution_paper_version
                FROM ${delegations} CROSS JOIN LATERAL (SELECT ${ownReviewPendingSql} AS pending) own
                WHERE dg.draft_id = $1 AND r.status = 'submitted' AND NOT ${conflictSql('s')}
                ORDER BY dg.proposed_at DESC, dg.id`, [draftId, req.user.sub, req.verifiedEmail]);
            return { policies, delegations: rows };
        }));
    }));

    router.route('/native-chair/:draftId/delegation-policy/:track')
        .put(...protectedRoute, asyncHandler(async (req, res) => {
            const { perReviewer, perPaper } = req.body ?? {};
            if (!Object.hasOwn(trackTemplates, req.params.track)) throw new NotFoundError('Track not found');
            if (![perReviewer, perPaper].every(limit => Number.isInteger(limit) && limit >= 1 && limit <= 20)) {
                throw new ValidationError('Each limit must be a whole number from 1 to 20.');
            }
            res.json(await withNativeChair(req, async (client, draftId) => {
                await refuseTrackConflict(client, req, draftId, req.params.track, 'change its subreviewer limits');
                const { rows: [saved] } = await client.query(`INSERT INTO native_delegation_policy (draft_id, track, per_reviewer, per_paper, set_by)
                    VALUES ($1, $2, $3, $4, $5) ON CONFLICT (draft_id, track) DO UPDATE SET per_reviewer = EXCLUDED.per_reviewer,
                        per_paper = EXCLUDED.per_paper, set_by = EXCLUDED.set_by, set_at = clock_timestamp()
                    RETURNING track, per_reviewer, per_paper`, [draftId, req.params.track, perReviewer, perPaper, req.user.sub]);
                return saved;
            }));
        }))
        .delete(...protectedRoute, asyncHandler(async (req, res) => {
            if (!Object.hasOwn(trackTemplates, req.params.track)) throw new NotFoundError('Track not found');
            await withNativeChair(req, async (client, draftId) => {
                await refuseTrackConflict(client, req, draftId, req.params.track, 'turn its subreviewers off');
                await client.query('DELETE FROM native_delegation_policy WHERE draft_id = $1 AND track = $2', [draftId, req.params.track]);
            });
            res.status(204).end();
        }));

    // Locks an open delegation for a chair who may handle its paper.
    async function lockForChair(client, req, draftId) {
        const { rows: [row] } = await client.query(`SELECT dg.id, dg.email, dg.status, dg.assignment_id, p.reviewer_id
            FROM ${delegations} WHERE dg.id = $1 AND dg.draft_id = $4 AND dg.status IN ('proposed', 'pending', 'accepted')
                AND NOT ${conflictSql('s')} FOR UPDATE OF dg`, [req.params.delegationId, req.user.sub, req.verifiedEmail, draftId]);
        if (!row) throw new NotFoundError(notFound);
        return row;
    }

    router.post('/native-chair/:draftId/delegations/:delegationId/approve', ...protectedRoute, emailsInvitation('a helper for a review'), asyncHandler(async (req, res) => {
        // "assigning" makes withNativeChair take its locks in the order holdForNewReader needs.
        const approved = await withNativeChair(req, async (client, draftId) => {
            const { rows: [found] } = await client.query(`SELECT a.submission_id FROM native_review_delegation dg
                JOIN native_review_assignment a ON a.id = dg.assignment_id WHERE dg.id = $1 AND dg.draft_id = $2`, [req.params.delegationId, draftId]);
            if (!found) throw new NotFoundError(notFound);
            const policy = await lockPolicy(client, draftId, found.submission_id);
            await holdForNewReader(client, req, draftId, found.submission_id);
            const row = await lockForChair(client, req, draftId);
            if (row.reviewer_id === req.user.sub) throw new AppError('Another chair must decide on your own request.', 403);
            if (row.status !== 'proposed') throw new AppError('This request was already approved.', 409);
            if (!policy) throw new AppError('Subreviewers are turned off for this track.', 409);
            const { rows: [state] } = await client.query(`SELECT ${usable} AS usable, ${ineligible} AS ineligible
                FROM ${delegations} WHERE dg.id = $1`, [row.id]);
            if (!state.usable) throw new AppError('The reviewer no longer has this paper.', 409);
            if (state.ineligible || row.email === req.verifiedEmail) {
                throw new AppError('This person has a conflict with the paper or another role on it. Refuse the request without giving the reviewer a reason.', 409);
            }
            await requireRoom(client, policy, { assignmentId: row.assignment_id, delegationId: row.id, statuses: ['pending', 'accepted'] });
            const { rows: [saved] } = await client.query(`UPDATE native_review_delegation SET status = 'pending', approved_by = $2,
                    approved_at = clock_timestamp(), expires_at = clock_timestamp() + INTERVAL '7 days'
                WHERE id = $1 RETURNING id, email, status, expires_at`, [row.id, req.user.sub]);
            const activationProof = await activationProofService.issue({
                scopeKind, scopeId: row.id, email: row.email, issuerUserId: req.user.sub, expiresAt: new Date(Date.now() + 60 * 60 * 1000)
            }, client);
            return { ...saved, activationProof };
        }, { assigning: true });
        res.set('Cache-Control', 'no-store').json(approved);
    }));

    // Refuses a request, or withdraws one that was approved.
    router.delete('/native-chair/:draftId/delegations/:delegationId', ...protectedRoute, asyncHandler(async (req, res) => {
        await withNativeChair(req, async (client, draftId) => {
            const row = await lockForChair(client, req, draftId);
            await end(client, row.id, req.user.sub, row.status === 'proposed' ? 'refused' : 'withdrawn');
        });
        res.status(204).end();
    }));

    // The subreviewer. An invitation names no paper, so a person who may not have it learns nothing.
    router.get('/native-subreviewers/delegations', ...verifiedRoute, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT dg.id, cp.name, cp.year, a.track, dg.status, dg.expires_at, dg.contributed_at
            ${subreviewerAccess()} ORDER BY dg.expires_at, dg.id`, [req.user.sub, req.verifiedEmail]);
        res.json(rows);
    }));

    router.post('/native-subreviewers/delegations/:delegationId/accept', ...verifiedRoute, asyncHandler(async (req, res) => {
        await db.withTransaction(async client => {
            const { rows: [found] } = await client.query(`SELECT dg.draft_id, a.submission_id FROM native_review_delegation dg
                JOIN native_review_assignment a ON a.id = dg.assignment_id WHERE dg.id = $1 AND dg.email = $2`,
            [req.params.delegationId, req.verifiedEmail]);
            if (!found) throw new NotFoundError('Invitation not found');
            await holdForNewReader(client, req, found.draft_id, found.submission_id).catch(error => {
                throw error instanceof AppError ? new NotFoundError('Invitation not found') : error;
            });
            const { rowCount } = await client.query(`UPDATE native_review_delegation SET status = 'accepted', accepted_by = $1,
                    accepted_at = clock_timestamp(), expires_at = clock_timestamp() + INTERVAL '30 days'
                WHERE id = $3 AND status = 'pending' AND expires_at > clock_timestamp()
                    AND EXISTS (SELECT 1 ${subreviewerAccess()} AND dg.id = $3 AND NOT ${helpsAnother('$1')})`,
            [req.user.sub, req.verifiedEmail, req.params.delegationId]);
            // One answer for every cause: another could tell an author that a reviewer of their paper asked for them.
            if (!rowCount) throw new NotFoundError('Invitation not found');
        });
        res.status(204).end();
    }));

    // Declines an invitation, or gives up one that was accepted, for example after finding a conflict.
    router.post('/native-subreviewers/delegations/:delegationId/decline', ...verifiedRoute, asyncHandler(async (req, res) => {
        await db.withTransaction(async client => {
            const { rowCount } = await client.query(`SELECT 1 FROM native_review_delegation WHERE id = $1 AND expires_at > clock_timestamp()
                AND ((status = 'pending' AND email = $3) OR (status = 'accepted' AND accepted_by = $2)) FOR UPDATE`,
            [req.params.delegationId, req.user.sub, req.verifiedEmail]);
            if (!rowCount) throw new NotFoundError('Invitation not found');
            await end(client, req.params.delegationId, req.user.sub, 'declined');
        });
        res.status(204).end();
    }));

    const accepted = `${subreviewerAccess()} AND dg.status = 'accepted' AND dg.id = $3`;
    const actor = req => [req.user.sub, req.verifiedEmail, req.params.delegationId];

    // The same projection a reviewer gets, and nothing about reviews, discussion or decisions.
    router.get('/native-subreviewers/delegations/:delegationId/paper', ...protectedRoute, asyncHandler(async (req, res) => {
        const { rows: [row] } = await db.query(`SELECT a.track, r.version, r.title, r.abstract, r.file_id IS NOT NULL AS has_file,
                (SELECT t.template->>'anonymous' = 'false' FROM draft_track_policy t
                    WHERE (t.draft_id, t.track, t.version) = (s.draft_id, s.track, s.policy_version)) AS named,
                r.author_email, r.coauthors, dg.expires_at,
                dg.draft, dg.draft_version, dg.contribution, dg.contribution_paper_version, dg.contributed_at
            ${accepted}`, actor(req));
        if (!row) throw new NotFoundError(paperUnavailable);
        const { named, author_email, coauthors, ...paper } = row;
        res.json({ ...paper, anonymous: !named, ...(named ? { author_email, coauthors } : {}) });
    }));

    router.get('/native-subreviewers/delegations/:delegationId/file', ...protectedRoute, asyncHandler(async (req, res) => {
        const { rows: [row] } = await db.query(`SELECT (SELECT f.content FROM native_submission_file f
            WHERE f.id = r.file_id AND f.submission_id = s.id) AS content ${accepted}`, actor(req));
        if (!row?.content) throw new NotFoundError(paperUnavailable);
        res.type('application/pdf').attachment('submission.pdf').send(row.content);
    }));

    // Holds the paper and the delegation, so a withdrawal or a conflict lands before or after the write.
    const writeContribution = (req, callback) => db.withTransaction(async client => {
        await client.query(`SELECT 1 FROM native_submission WHERE id = (SELECT a.submission_id FROM native_review_delegation dg
            JOIN native_review_assignment a ON a.id = dg.assignment_id WHERE dg.id = $1) FOR SHARE`, [req.params.delegationId]);
        const { rows: [row] } = await client.query(`SELECT dg.*, r.version AS paper_version ${accepted}
            FOR UPDATE OF dg FOR SHARE OF a, p`, actor(req));
        if (!row) throw new NotFoundError(paperUnavailable);
        return callback(client, row);
    });
    const changedElsewhere = 'Your contribution was changed in another window. Nothing was overwritten. Copy your text, then open the paper again.';

    router.route('/native-subreviewers/delegations/:delegationId/contribution')
        .put(...protectedRoute, asyncHandler(async (req, res) => {
            const { draftVersion } = req.body ?? {};
            const text = readText(req.body?.text);
            if (!isCount(draftVersion)) throw new ValidationError('Invalid draft version.');
            res.json(await writeContribution(req, async (client, row) => {
                if (row.draft_version !== draftVersion) {
                    // A repeat of a save whose response was lost.
                    if (row.draft === text) return { draft_version: row.draft_version };
                    throw new AppError(changedElsewhere, 409);
                }
                const { rows: [saved] } = await client.query(`UPDATE native_review_delegation SET draft = $2, draft_version = draft_version + 1
                    WHERE id = $1 RETURNING draft_version`, [row.id, text]);
                return saved;
            }));
        }))
        .post(...protectedRoute, asyncHandler(async (req, res) => {
            const { draftVersion, paperVersion } = req.body ?? {};
            const text = readText(req.body?.text);
            if (!text.trim()) throw new ValidationError('Write your contribution first.');
            if (!isCount(draftVersion) || !isCount(paperVersion)) throw new ValidationError('Invalid contribution.');
            res.json(await writeContribution(req, async (client, row) => {
                if (row.draft_version !== draftVersion) {
                    if (row.draft === null && row.contribution === text && row.contribution_paper_version === paperVersion) {
                        return { draft_version: row.draft_version, contributed_at: row.contributed_at };
                    }
                    throw new AppError(changedElsewhere, 409);
                }
                if (row.paper_version !== paperVersion) {
                    throw new AppError('The author has revised this paper. Copy your text, then open the new version before you submit.', 409);
                }
                const { rows: [saved] } = await client.query(`UPDATE native_review_delegation SET contribution = $2, contribution_paper_version = $3,
                        contributed_at = clock_timestamp(), draft = NULL, draft_version = draft_version + 1
                    WHERE id = $1 RETURNING draft_version, contributed_at`, [row.id, text, paperVersion]);
                return saved;
            }));
        }));

    return router;
}

module.exports = { createNativeDelegationRouter };

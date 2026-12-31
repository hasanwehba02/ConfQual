const { randomUUID } = require('node:crypto');
const express = require('express');
const db = require('../config/database');
const uploadWorkbook = require('../middleware/workbookUpload');
const actionQueue = require('../services/actionQueueService');
const analytics = require('../services/analyticsService');
const { createActivationProofService } = require('../services/activationProofService');
const { staleConferenceInvitation, staleAuthorInvitation, staleInvitationError } = require('../services/staleInvitation');
const { trackTemplates, isUtcInstant, evaluateTrackPolicy, rehearseTrackPolicy, validatePublicationPolicies } = require('../services/trackPolicy');
const imports = require('../controllers/analyticsController');
const { createImportReadinessRouter } = require('./importReadinessRoutes');
const { createImportContinuationRouter } = require('./importContinuationRoutes');
const { createImportConflictRouter } = require('./importConflictRoutes');
const { createNativeSubmissionRouter } = require('./nativeSubmissionRoutes');
const { createNativeDeadlineRouter } = require('./nativeDeadlineRoutes');
const { createNativeChairRouter } = require('./nativeChairRoutes');
const { createNativeReviewerRouter } = require('./nativeReviewerRoutes');
const { createNativeDecisionRouter } = require('./nativeDecisionRoutes');
const { createNativeReviewRouter } = require('./nativeReviewRoutes');
const { createNativeProgramRouter } = require('./nativeProgramRoutes');
const { createNativeReviewerPoolRouter } = require('./nativeReviewerPoolRoutes');
const { createNativeDiscussionRouter } = require('./nativeDiscussionRoutes');
const { createNativeOperationsRouter } = require('./nativeOperationsRoutes');
const { createNativeSuggestionRouter } = require('./nativeSuggestionRoutes');
const { createNativeRecordsRouter } = require('./nativeRecordsRoutes');
const { createNativeDelegationRouter } = require('./nativeDelegationRoutes');
const { recordChairAddress } = require('../services/nativeAccess');
const { getMissingAuthors } = require('../repositories/analytics/integrityQueries');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const activationProofService = createActivationProofService();

function verifiedEmail(req) {
    const user = req.authUser;
    return user?.email_confirmed_at && typeof user.email === 'string' ? user.email.toLowerCase() : null;
}

async function lockLead(client, conferenceId, actorId) {
    const { rows: [lead] } = await client.query(`
        SELECT workspace_id FROM conference_member
        WHERE conference_id = $1 AND user_id = $2 AND role = 'lead_chair'
        FOR UPDATE`, [conferenceId, actorId]);
    if (!lead) throw new NotFoundError('Conference members not found');
    return lead.workspace_id;
}

function readId(value) {
    const id = Number(value);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(id) || id > 2147483647) {
        throw new ValidationError('Invalid conference or edition ID');
    }
    return id;
}

function createConferenceAccessRouter(requirePrivilegedMfa) {
    const router = express.Router();

    // These queries join directly to the signed-in user's grants. They do not put
    // a conference member into the wider workspace scope used by legacy routes.
    router.get('/', asyncHandler(async (req, _res, next) => {
        const { rows } = await db.query(`
            SELECT c.id, c.name, c.acronym AS short_name, m.role
            FROM conference_member m
            JOIN conference_series c ON (c.workspace_id, c.id) = (m.workspace_id, m.conference_id)
            WHERE m.user_id = $1
            ORDER BY c.name, c.id`, [req.user.sub]);
        req.conferenceGrants = rows;
        req.workspaceRole = rows.some(grant => grant.role !== 'viewer') ? 'chair' : 'viewer';
        next();
    }), requirePrivilegedMfa, (req, res) => res.json(req.conferenceGrants));

    const requireCreatorMfa = [(req, res, next) => {
        req.workspaceRole = 'admin';
        return requirePrivilegedMfa(req, res, next);
    }, asyncHandler(async (req, _res, next) => {
        if (/^\/(drafts|native-chair)\//.test(req.path)) await recordChairAddress(req.params.draftId, req.user.sub, verifiedEmail(req));
        next();
    })];

    router.use(createImportReadinessRouter(requireCreatorMfa));

    router.get('/drafts', requireCreatorMfa, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`
            SELECT d.id, d.workspace_id, d.name, d.year, d.created_at
            FROM conference_draft d
            JOIN workspace_member admin ON admin.workspace_id = d.workspace_id
                AND admin.user_id = d.lead_user_id AND admin.role = 'admin'
            WHERE d.lead_user_id = $1
            ORDER BY d.created_at DESC, d.id`, [req.user.sub]);
        res.json(rows);
    }));

    router.post('/drafts', requireCreatorMfa, asyncHandler(async (req, res) => {
        const { workspaceId, name, year } = req.body ?? {};
        const title = typeof name === 'string' ? name.trim() : '';
        if (typeof workspaceId !== 'string' || !uuid.test(workspaceId) || !title || title.length > 160 ||
            !Number.isInteger(year) || year < 1900 || year > 9999) {
            throw new ValidationError('Enter a workspace, a conference name of up to 160 characters, and a valid year');
        }
        const { rows: [draft] } = await db.query(`
            INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
            SELECT $1, admin.workspace_id, admin.user_id, $4, $5
            FROM workspace_member admin
            WHERE admin.workspace_id = $2 AND admin.user_id = $3 AND admin.role = 'admin'
            FOR SHARE OF admin
            RETURNING id, workspace_id, name, year, created_at`,
        [randomUUID(), workspaceId, req.user.sub, title, year]);
        if (!draft) throw new AppError('Workspace administrator access is required to create a conference', 403);
        res.status(201).json(draft);
    }));

    router.get('/draft-workspaces', requireCreatorMfa, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`
            SELECT w.id, w.name FROM workspace w
            JOIN workspace_member m ON m.workspace_id = w.id
            WHERE m.user_id = $1 AND m.role = 'admin'
            ORDER BY w.name, w.id`, [req.user.sub]);
        res.json(rows);
    }));

    async function withOwnedDraft(req, callback) {
        const { draftId } = req.params;
        if (!uuid.test(draftId)) throw new NotFoundError('Conference draft not found');
        return db.withTransaction(async client => {
            const { rowCount } = await client.query(`
                SELECT 1 FROM conference_draft d
                JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id
                WHERE d.id = $1 AND d.lead_user_id = $2 AND m.role = 'admin'
                FOR UPDATE OF d FOR SHARE OF m`, [draftId, req.user.sub]);
            if (!rowCount) throw new NotFoundError('Conference draft not found');
            return callback(client, draftId);
        });
    }

    async function latestDraftTrackPolicies(client, draftId) {
        const { rows } = await client.query(`
            SELECT DISTINCT ON (track) track, version, deadline, time_zone, template
            FROM draft_track_policy WHERE draft_id = $1
            ORDER BY track, version DESC`, [draftId]);
        return rows;
    }

    async function readPublication(client, draftId) {
        const { rows: [publication] } = await client.query(`
            SELECT draft_id, published_at, research_version, demos_version
            FROM conference_publication WHERE draft_id = $1`, [draftId]);
        return publication ?? null;
    }

    router.get('/drafts/:draftId/tracks', requireCreatorMfa, asyncHandler(async (req, res) => {
        res.json(await withOwnedDraft(req, latestDraftTrackPolicies));
    }));

    router.get('/drafts/:draftId/publication-validation', requireCreatorMfa, asyncHandler(async (req, res) => {
        const validation = await withOwnedDraft(req, async (client, draftId) => {
            return validatePublicationPolicies(await latestDraftTrackPolicies(client, draftId));
        });
        res.json(validation);
    }));

    router.get('/drafts/:draftId/publication', requireCreatorMfa, asyncHandler(async (req, res) => {
        res.json(await withOwnedDraft(req, readPublication));
    }));

    router.post('/drafts/:draftId/publication', requireCreatorMfa, asyncHandler(async (req, res) => {
        const { researchVersion, demosVersion } = req.body ?? {};
        if (![researchVersion, demosVersion].every(version =>
            Number.isInteger(version) && version > 0 && version <= 2147483647)) {
            throw new ValidationError('Provide both validated policy revision numbers');
        }
        const result = await withOwnedDraft(req, async (client, draftId) => {
            const existing = await readPublication(client, draftId);
            if (existing) {
                if (existing.research_version !== researchVersion || existing.demos_version !== demosVersion) {
                    throw new AppError('This draft has already been published with different revisions.', 409);
                }
                return { publication: existing, created: false };
            }
            const policies = await latestDraftTrackPolicies(client, draftId);
            const validation = validatePublicationPolicies(policies);
            if (!validation.ready) throw new AppError(validation.errors.join(' '), 409);
            if (policies.find(policy => policy.track === 'research').version !== researchVersion ||
                policies.find(policy => policy.track === 'demos').version !== demosVersion) {
                throw new AppError('Track policies changed. Validate the saved revisions again.', 409);
            }
            const { rows: [publication] } = await client.query(`
                INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
                SELECT d.id, d.workspace_id, d.name, d.year, $2, $3 FROM conference_draft d
                WHERE d.id = $1 AND NOT EXISTS (
                    SELECT 1 FROM conference_series c
                    WHERE c.workspace_id = d.workspace_id AND lower(c.name) = lower(d.name)
                )
                ON CONFLICT DO NOTHING
                RETURNING draft_id, published_at, research_version, demos_version`, [draftId, researchVersion, demosVersion]);
            if (!publication) {
                throw new AppError('A conference with this name already exists in the workspace, or this edition has been published.', 409);
            }
            return { publication, created: true };
        });
        // The check before this route found no conference yet.
        await recordChairAddress(req.params.draftId, req.user.sub, verifiedEmail(req));
        res.status(result.created ? 201 : 200).json(result.publication);
    }));

    async function readPublishedTrack(client, draftId, track) {
        const { rows: [policy] } = await client.query(`
            SELECT t.track, t.version, t.deadline, t.template, clock_timestamp() AS at
            FROM conference_publication p
            JOIN conference_draft d ON d.id = p.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id
                AND m.role = 'admin'
            JOIN native_published_track t ON t.draft_id = p.draft_id AND t.track = $2
            WHERE p.draft_id = $1 FOR SHARE OF m`, [draftId, track]);
        if (!policy) throw new NotFoundError('Published track not found');
        return policy;
    }

    router.route('/drafts/:draftId/author-invitations')
        .get(requireCreatorMfa, asyncHandler(async (req, res) => {
            const invitations = await withOwnedDraft(req, async (client, draftId) => {
                await readPublishedTrack(client, draftId, 'demos');
                const { rows } = await client.query(`
                    SELECT id, email, status, expires_at FROM native_author_invitation
                    WHERE draft_id = $1 AND (status = 'accepted' OR
                        (status = 'pending' AND expires_at > clock_timestamp())) ORDER BY email`, [draftId]);
                return rows;
            });
            res.json(invitations);
        }))
        .post(requireCreatorMfa, asyncHandler(async (req, res) => {
            const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                throw new ValidationError('Enter a valid email address');
            }
            const invitation = await withOwnedDraft(req, async (client, draftId) => {
                const policy = await readPublishedTrack(client, draftId, 'demos');
                if (policy.template.admission !== 'invited') throw new AppError('This track uses open admission.', 409);
                if (!evaluateTrackPolicy(policy, { actor: 'author', at: policy.at, invited: true }).allowed) {
                    throw new AppError('The invitation-only submission deadline has passed.', 409);
                }
                await client.query(`UPDATE native_author_invitation SET status = 'expired', resolved_at = clock_timestamp()
                    WHERE draft_id = $1 AND email = $2 AND status = 'pending' AND expires_at <= clock_timestamp()`, [draftId, email]);
                const { rows: [created] } = await client.query(`
                    INSERT INTO native_author_invitation (draft_id, email, invited_by, expires_at)
                    SELECT $1, $2, $3, LEAST(clock_timestamp() + INTERVAL '7 days', $4::timestamptz)
                    WHERE $4::timestamptz > clock_timestamp()
                    ON CONFLICT DO NOTHING RETURNING id, email, expires_at, status`, [draftId, email, req.user.sub, policy.deadline]);
                if (!created) throw new AppError('The deadline has passed or this email already has an active author invitation.', 409);
                return created;
            });
            res.status(201).json(invitation);
        }));

    router.delete('/drafts/:draftId/author-invitations/:invitationId', requireCreatorMfa, asyncHandler(async (req, res) => {
        if (!uuid.test(req.params.invitationId)) throw new NotFoundError('Author invitation not found');
        await withOwnedDraft(req, async (client, draftId) => {
            const { rowCount } = await client.query(`
                UPDATE native_author_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE draft_id = $1 AND id = $2 AND status IN ('pending', 'accepted')`, [draftId, req.params.invitationId]);
            if (!rowCount) throw new NotFoundError('Author invitation not found');
        });
        res.status(204).end();
    }));

    router.get('/native-author/invitations', asyncHandler(async (req, res) => {
        const email = verifiedEmail(req);
        if (!email) throw new AppError('A verified email is required.', 403);
        const { rows } = await db.query(`
            SELECT i.id, p.draft_id, p.name, p.year, i.status, i.expires_at
            FROM native_author_invitation i JOIN conference_publication p ON p.draft_id = i.draft_id
            JOIN conference_draft d ON d.id = p.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            WHERE (i.email = $1 AND i.status = 'pending' AND i.expires_at > clock_timestamp())
                OR (i.accepted_by = $2 AND i.status = 'accepted') ORDER BY i.expires_at, i.id`, [email, req.user.sub]);
        res.json(rows);
    }));

    router.post('/native-author/invitations/:invitationId/accept', asyncHandler(async (req, res) => {
        const email = verifiedEmail(req);
        const { invitationId } = req.params;
        if (!email || !uuid.test(invitationId)) throw new NotFoundError('Author invitation not found');
        const refused = await db.withTransaction(async client => {
            // Locking the draft waits for any revocation in progress.
            const { rows: [invitation] } = await client.query(`
                SELECT i.draft_id FROM native_author_invitation i JOIN conference_draft d ON d.id = i.draft_id
                WHERE i.id = $1 AND i.email = $2 AND i.status = 'pending' AND i.expires_at > clock_timestamp()
                FOR SHARE OF d`, [invitationId, email]);
            if (!invitation) throw new NotFoundError('Author invitation not found');
            const policy = await readPublishedTrack(client, invitation.draft_id, 'demos');
            if (policy.template.admission !== 'invited') throw new NotFoundError('Author invitation not found');
            const { rowCount: stale } = await client.query(`
                UPDATE native_author_invitation i SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE i.id = $1 AND i.email = $2 AND i.status = 'pending'
                    AND ${staleAuthorInvitation('i', '$3')}`, [invitationId, email, req.user.sub]);
            if (stale) return true;
            try {
                const { rowCount } = await client.query(`
                    UPDATE native_author_invitation SET status = 'accepted', accepted_by = $3, resolved_at = clock_timestamp()
                    WHERE id = $1 AND email = $2 AND status = 'pending' AND expires_at > clock_timestamp()
                        AND $4::timestamptz > clock_timestamp()`, [invitationId, email, req.user.sub, policy.deadline]);
                if (!rowCount) throw new NotFoundError('Author invitation not found');
            } catch (error) {
                if (error.code === '23505') throw new AppError('This account already has an accepted invitation for this track.', 409);
                throw error;
            }
            return false;
        });
        // Raised after the commit, so the cancellation is kept.
        if (refused) throw staleInvitationError();
        res.status(204).end();
    }));

    router.get('/native-author/:draftId/tracks/:track/admission', asyncHandler(async (req, res) => {
        if (!verifiedEmail(req)) throw new AppError('A verified email is required.', 403);
        const { draftId, track } = req.params;
        if (!uuid.test(draftId) || !Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Published track not found');
        const result = await db.withTransaction(async client => {
            const policy = await readPublishedTrack(client, draftId, track);
            const { rowCount } = await client.query(`SELECT 1 FROM native_author_invitation
                WHERE draft_id = $1 AND accepted_by = $2 AND status = 'accepted'`, [draftId, req.user.sub]);
            const { rows: [clock] } = await client.query('SELECT clock_timestamp() AS at');
            return { version: policy.version, ...evaluateTrackPolicy(policy, {
                actor: 'author', at: clock.at, invited: track === 'demos' && rowCount > 0
            }) };
        });
        res.json(result);
    }));

    router.use('/native-author', createNativeSubmissionRouter({ verifiedEmail, readPublishedTrack }));
    router.use(createImportConflictRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeDeadlineRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeChairRouter({ verifiedEmail, requireCreatorMfa, withOwnedDraft, readPublication }));
    router.use(createNativeReviewerRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeDecisionRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeReviewRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeProgramRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeReviewerPoolRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeDiscussionRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeOperationsRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeSuggestionRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeDelegationRouter({ verifiedEmail, requireCreatorMfa }));
    router.use(createNativeRecordsRouter({ verifiedEmail, requireCreatorMfa, withOwnedDraft }));
    router.use(createImportContinuationRouter({ verifiedEmail, requireCreatorMfa, withOwnedDraft, readPublication }));

    router.get('/drafts/:draftId/tracks/:track/rehearsal', requireCreatorMfa, asyncHandler(async (req, res) => {
        const { track } = req.params;
        if (!Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Track template not found');
        const rehearsal = await withOwnedDraft(req, async (client, draftId) => {
            const { rows: [policy] } = await client.query(`
                SELECT track, version, deadline, template FROM draft_track_policy
                WHERE draft_id = $1 AND track = $2 ORDER BY version DESC LIMIT 1`, [draftId, track]);
            if (!policy) throw new NotFoundError('Save the track policy before running a rehearsal');
            return rehearseTrackPolicy(policy);
        });
        res.json(rehearsal);
    }));

    router.put('/drafts/:draftId/tracks/:track', requireCreatorMfa, asyncHandler(async (req, res) => {
        const { track } = req.params;
        if (!Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Track template not found');
        const template = trackTemplates[track];
        const { version, deadline, timeZone } = req.body ?? {};
        if (!Number.isInteger(version) || version < 0 || version >= 2147483647 ||
            !isUtcInstant(deadline) || typeof timeZone !== 'string' ||
            !/^[A-Za-z_]+(?:[\w+/-]*)$/.test(timeZone) || timeZone.length > 100) {
            throw new ValidationError('Enter a valid UTC deadline and IANA time zone');
        }
        try {
            new Intl.DateTimeFormat('en', { timeZone });
        } catch {
            throw new ValidationError('Enter a valid IANA time zone');
        }
        const policy = await withOwnedDraft(req, async (client, draftId) => {
            if (await readPublication(client, draftId)) {
                throw new AppError('Policies are locked once the conference setup is published.', 409);
            }
            const { rows: [current] } = await client.query(`
                SELECT version, deadline, time_zone, template FROM draft_track_policy
                WHERE draft_id = $1 AND track = $2 ORDER BY version DESC LIMIT 1`, [draftId, track]);
            if ((current?.version ?? 0) !== version) {
                throw new AppError('This track was updated. Reopen the draft before saving again.', 409);
            }
            if (current?.deadline.toISOString() === deadline && current.time_zone === timeZone &&
                Object.keys(template).every(key => current.template[key] === template[key])) {
                return { track, ...current };
            }
            const { rows: [saved] } = await client.query(`
                INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
                VALUES ($1, $2, $3, $4, $5, $6)
                RETURNING track, version, deadline, time_zone, template`, [draftId, track, version + 1, deadline, timeZone, template]);
            return saved;
        });
        res.json(policy);
    }));

    router.get('/lead-chair-setup', asyncHandler(async (req, _res, next) => {
        const { rows } = await db.query(`
            SELECT c.id, c.name
            FROM conference_series c
            JOIN workspace_member admin ON admin.workspace_id = c.workspace_id
            WHERE admin.user_id = $1 AND admin.role = 'admin'
              AND NOT EXISTS (
                SELECT 1 FROM conference_member lead
                WHERE (lead.workspace_id, lead.conference_id) = (c.workspace_id, c.id)
                  AND lead.role = 'lead_chair'
              )
            ORDER BY c.name, c.id`, [req.user.sub]);
        req.leadChairSetup = rows;
        req.workspaceRole = rows.length ? 'admin' : 'viewer';
        next();
    }), requirePrivilegedMfa, (req, res) => res.json(req.leadChairSetup));

    router.post('/:conferenceId/lead-chair', (req, _res, next) => {
        req.workspaceRole = 'admin';
        next();
    }, requirePrivilegedMfa, asyncHandler(async (req, res) => {
        const conferenceId = readId(req.params.conferenceId);
        const actorId = req.user.sub;
        await db.withTransaction(async client => {
            const { rows: [conference] } = await client.query(`
                SELECT c.workspace_id
                FROM conference_series c
                JOIN workspace_member admin ON admin.workspace_id = c.workspace_id
                WHERE c.id = $1 AND admin.user_id = $2 AND admin.role = 'admin'
                FOR UPDATE OF c FOR SHARE OF admin`, [conferenceId, actorId]);
            if (!conference) throw new NotFoundError('Conference not found');

            const key = [conference.workspace_id, conferenceId];
            const { rows: [lead] } = await client.query(`
                SELECT user_id FROM conference_member
                WHERE workspace_id = $1 AND conference_id = $2 AND role = 'lead_chair'`, key);
            if (lead?.user_id === actorId) return;
            if (lead) throw new AppError('This conference already has a lead chair', 409);

            await client.query(`
                INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
                VALUES ($1, $2, $3, 'lead_chair')
                ON CONFLICT (workspace_id, conference_id, user_id)
                DO UPDATE SET role = EXCLUDED.role`, [...key, actorId]);
        });
        res.status(204).end();
    }));

    const requireLeadChair = asyncHandler(async (req, _res, next) => {
        const conferenceId = readId(req.params.conferenceId);
        const { rowCount } = await db.query(`
            SELECT 1 FROM conference_member
            WHERE conference_id = $1 AND user_id = $2 AND role = 'lead_chair'`,
        [conferenceId, req.user.sub]);
        if (!rowCount) throw new NotFoundError('Conference members not found');
        req.workspaceRole = 'chair';
        next();
    });

    router.get('/invitations', asyncHandler(async (req, res) => {
        const email = verifiedEmail(req);
        if (!email) return res.json([]);
        const { rows } = await db.query(`
            SELECT i.id, i.role, i.expires_at, c.name AS conference_name
            FROM conference_invitation i
            JOIN conference_series c ON (c.workspace_id, c.id) = (i.workspace_id, i.conference_id)
            JOIN conference_member lead ON (lead.workspace_id, lead.conference_id) = (i.workspace_id, i.conference_id)
              AND lead.user_id = i.invited_by AND lead.role = 'lead_chair'
            WHERE i.email = $1 AND i.status = 'pending' AND i.expires_at > now()
            ORDER BY i.expires_at, i.id`, [email]);
        res.json(rows);
    }));

    router.post('/invitations/:invitationId/accept', asyncHandler(async (req, res) => {
        const { invitationId } = req.params;
        if (!uuid.test(invitationId)) throw new ValidationError('Invalid invitation ID');
        const email = verifiedEmail(req);
        if (!email) throw new NotFoundError('Invitation not found');
        const refused = await db.withTransaction(async client => {
            // Wait for any removal or demotion in progress, which holds the lead's row,
            // so the check below sees its result.
            await client.query(`
                SELECT 1 FROM conference_member lead
                JOIN conference_invitation i
                  ON (lead.workspace_id, lead.conference_id, lead.user_id) = (i.workspace_id, i.conference_id, i.invited_by)
                WHERE i.id = $1 AND i.email = $2 AND lead.role = 'lead_chair'
                FOR SHARE OF lead`, [invitationId, email]);
            const { rowCount: stale } = await client.query(`
                UPDATE conference_invitation i SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE i.id = $1 AND i.email = $2 AND i.status = 'pending'
                  AND ${staleConferenceInvitation('i', '$3')}`, [invitationId, email, req.user.sub]);
            if (stale) {
                await activationProofService.revokeScope({ scopeKind: 'conference_invitation', scopeId: invitationId }, client);
                return true;
            }
            const { rows: [invite] } = await client.query(`
                UPDATE conference_invitation i
                SET status = 'accepted', resolved_at = clock_timestamp(), accepted_by = $3
                WHERE i.id = $1 AND i.email = $2 AND i.status = 'pending'
                  AND i.expires_at > clock_timestamp()
                  AND EXISTS (
                    SELECT 1 FROM conference_member lead
                    WHERE (lead.workspace_id, lead.conference_id) = (i.workspace_id, i.conference_id)
                      AND lead.user_id = i.invited_by AND lead.role = 'lead_chair'
                  )
                RETURNING i.workspace_id, i.conference_id, i.role, i.invited_by`,
            [invitationId, email, req.user.sub]);
            if (!invite) throw new NotFoundError('Invitation not found');
            const result = await client.query(`
                INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
                VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
            [invite.workspace_id, invite.conference_id, req.user.sub, invite.role]);
            if (result.rowCount) return false;
            const member = [invite.workspace_id, invite.conference_id, req.user.sub];
            const upgraded = invite.role === 'chair' && (await client.query(`
                UPDATE conference_member SET role = 'chair'
                WHERE workspace_id = $1 AND conference_id = $2 AND user_id = $3 AND role = 'viewer'`, member)).rowCount;
            if (!upgraded) throw new AppError('You already have a role in this conference', 409);
            await client.query(`
                INSERT INTO conference_member_change
                    (workspace_id, conference_id, member_user_id, actor_user_id, previous_role, new_role)
                VALUES ($1, $2, $3, $4, 'viewer', 'chair')`, [...member, invite.invited_by]);
            return false;
        });
        // Raised after the commit, so the cancellation is kept.
        if (refused) throw staleInvitationError();
        res.status(204).end();
    }));

    router.route('/:conferenceId/invitations')
        .get(requireLeadChair, requirePrivilegedMfa, asyncHandler(async (req, res) => {
            const { rows } = await db.query(`
                SELECT i.id, i.email, i.role, i.expires_at
                FROM conference_invitation i
                JOIN conference_member lead ON (lead.workspace_id, lead.conference_id) = (i.workspace_id, i.conference_id)
                WHERE i.conference_id = $1 AND lead.user_id = $2 AND lead.role = 'lead_chair'
                  AND i.status = 'pending' AND i.expires_at > now()
                ORDER BY i.expires_at, i.id`, [readId(req.params.conferenceId), req.user.sub]);
            res.json(rows);
        }))
        .post(requireLeadChair, requirePrivilegedMfa, asyncHandler(async (req, res) => {
            const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            const role = req.body?.role;
            if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                throw new ValidationError('Enter a valid email address');
            }
            if (!['chair', 'viewer'].includes(role)) throw new ValidationError('Choose chair or viewer');
            if (email === verifiedEmail(req)) throw new ValidationError('Choose another account');
            const conferenceId = readId(req.params.conferenceId);
            const actorId = req.user.sub;
            let activationProof = null;
            let invitationId = null;
            await db.withTransaction(async client => {
                const workspaceId = await lockLead(client, conferenceId, actorId);
                const key = [workspaceId, conferenceId, email];
                await client.query(`
                    UPDATE conference_invitation SET status = 'expired', resolved_at = clock_timestamp()
                    WHERE workspace_id = $1 AND conference_id = $2 AND email = $3
                      AND status = 'pending' AND expires_at <= clock_timestamp()`, key);
                const result = await client.query(`
                    INSERT INTO conference_invitation (workspace_id, conference_id, email, role, invited_by)
                    VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`, [...key, role, actorId]);
                if (!result.rowCount) throw new AppError('This email already has a pending invitation', 409);
                invitationId = result.rows[0].id;
                if (role === 'chair') {
                    activationProof = await activationProofService.issue({
                        scopeKind: 'conference_invitation',
                        scopeId: invitationId,
                        email,
                        issuerUserId: actorId,
                        expiresAt: new Date(Date.now() + 60 * 60 * 1000)
                    }, client);
                }
            });
            if (activationProof) {
                res.set('Cache-Control', 'no-store').status(201).json({ id: invitationId, role, activationProof });
            } else {
                res.status(204).end();
            }
        }));

    router.delete('/:conferenceId/invitations/:invitationId', requireLeadChair, requirePrivilegedMfa,
        asyncHandler(async (req, res) => {
            const { invitationId } = req.params;
            if (!uuid.test(invitationId)) throw new ValidationError('Invalid invitation ID');
            const conferenceId = readId(req.params.conferenceId);
            await db.withTransaction(async client => {
                const workspaceId = await lockLead(client, conferenceId, req.user.sub);
                const { rowCount } = await client.query(`
                    UPDATE conference_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                    WHERE id = $1 AND workspace_id = $2 AND conference_id = $3
                      AND status = 'pending' AND expires_at > clock_timestamp()`,
                [invitationId, workspaceId, conferenceId]);
                if (!rowCount) throw new NotFoundError('Invitation not found');
                await activationProofService.revokeScope({
                    scopeKind: 'conference_invitation',
                    scopeId: invitationId
                }, client);
            });
            res.status(204).end();
        }));

    router.get('/:conferenceId/members', requireLeadChair, requirePrivilegedMfa, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`
            SELECT member.user_id, member.role, member.user_id = lead.user_id AS is_current_user
            FROM conference_member lead
            JOIN conference_member member
                ON (member.workspace_id, member.conference_id) = (lead.workspace_id, lead.conference_id)
            WHERE lead.conference_id = $1 AND lead.user_id = $2 AND lead.role = 'lead_chair'
            ORDER BY member.role <> 'lead_chair', member.role, member.user_id`,
        [readId(req.params.conferenceId), req.user.sub]);
        if (!rows.length) throw new NotFoundError('Conference members not found');
        res.json(rows);
    }));

    // A role change or removal settles the member's access. Cancel invitations sent
    // before it, so accepting an old one cannot restore the previous role. This finds
    // the addresses the member is known by; accepting checks the account itself.
    async function revokePendingInvitations(client, target) {
        const { rows } = await client.query(`
            UPDATE conference_invitation SET status = 'revoked', resolved_at = clock_timestamp()
            WHERE workspace_id = $1 AND conference_id = $2 AND status = 'pending' AND email IN (
                SELECT email FROM conference_invitation
                WHERE workspace_id = $1 AND conference_id = $2 AND accepted_by = $3 AND status = 'accepted'
            ) RETURNING id`, target);
        // An unfinished code from an accepted invitation must not work again after a later promotion.
        const { rows: accepted } = await client.query(`
            SELECT id FROM conference_invitation
            WHERE workspace_id = $1 AND conference_id = $2 AND accepted_by = $3 AND status = 'accepted'`, target);
        for (const { id } of [...rows, ...accepted]) {
            await activationProofService.revokeScope({ scopeKind: 'conference_invitation', scopeId: id }, client);
        }
    }

    // A promoted viewer needs the same one-time code as an invited chair to bind
    // their authenticator. Record the promotion as an accepted chair invitation so
    // activation rechecks the lead's authority and the member's current role.
    async function issuePromotionProof(client, target, actorId) {
        const { rows: [invitation] } = await client.query(`
            INSERT INTO conference_invitation
                (workspace_id, conference_id, email, role, invited_by, status, accepted_by, resolved_at)
            SELECT workspace_id, conference_id, email, 'chair', $4, 'accepted', accepted_by, clock_timestamp()
            FROM conference_invitation
            WHERE workspace_id = $1 AND conference_id = $2 AND accepted_by = $3 AND status = 'accepted'
            ORDER BY resolved_at DESC LIMIT 1
            RETURNING id, email`, [...target, actorId]);
        if (!invitation) return null;
        return activationProofService.issue({
            scopeKind: 'conference_invitation',
            scopeId: invitation.id,
            email: invitation.email,
            issuerUserId: actorId,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000)
        }, client);
    }

    const changeMember = asyncHandler(async (req, res) => {
        const conferenceId = readId(req.params.conferenceId);
        const memberId = req.params.userId;
        const actorId = req.user.sub;
        if (!uuid.test(memberId)) {
            throw new ValidationError('Invalid member ID');
        }
        const removing = req.method === 'DELETE';
        const role = removing ? null : req.body?.role;
        if (!removing && !['chair', 'viewer'].includes(role)) {
            throw new ValidationError('Choose chair or viewer');
        }

        const activationProof = await db.withTransaction(async client => {
            // Serialize decisions by locking the lead grant before reading the target.
            const workspaceId = await lockLead(client, conferenceId, actorId);
            const target = [workspaceId, conferenceId, memberId];
            const { rows: [member] } = await client.query(`
                SELECT role FROM conference_member
                WHERE workspace_id = $1 AND conference_id = $2 AND user_id = $3
                  AND role IN ('chair', 'viewer') FOR UPDATE`, target);
            if (!member) throw new NotFoundError('Changeable conference member not found');
            if (member.role === role) return null;

            if (removing) {
                await client.query(`
                    DELETE FROM conference_member
                    WHERE workspace_id = $1 AND conference_id = $2 AND user_id = $3`, target);
            } else {
                await client.query(`
                    UPDATE conference_member SET role = $4
                    WHERE workspace_id = $1 AND conference_id = $2 AND user_id = $3`, [...target, role]);
            }
            await client.query(`
                INSERT INTO conference_member_change
                    (workspace_id, conference_id, member_user_id, actor_user_id, previous_role, new_role, changed_at)
                VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())`, [...target, actorId, member.role, role]);
            await revokePendingInvitations(client, target);
            return role === 'chair' ? issuePromotionProof(client, target, actorId) : null;
        });
        if (!activationProof) return res.status(204).end();
        res.set('Cache-Control', 'no-store').json({ activationProof });
    });

    router.route('/:conferenceId/members/:userId')
        .patch(requireLeadChair, requirePrivilegedMfa, changeMember)
        .delete(requireLeadChair, requirePrivilegedMfa, changeMember);

    const requireConferenceGrant = asyncHandler(async (req, _res, next) => {
        const conferenceId = readId(req.params.conferenceId);
        const { rows: [grant] } = await db.query(`
            SELECT m.role, m.workspace_id, c.name
            FROM conference_member m
            JOIN conference_series c ON (c.workspace_id, c.id) = (m.workspace_id, m.conference_id)
            WHERE m.user_id = $1 AND m.conference_id = $2`,
        [req.user.sub, conferenceId]);
        if (!grant) throw new NotFoundError('Conference edition not found');
        req.conferenceGrant = { conferenceId, ...grant };
        req.workspaceRole = grant.role === 'viewer' ? 'viewer' : 'chair';
        next();
    });

    const scopeConferenceImport = (req, res, next) => {
        const { conferenceId, role, workspace_id: workspaceId, name } = req.conferenceGrant;
        if (role === 'viewer') return res.status(403).json({ error: 'Only chairs can manage conference imports' });
        req.workspaceId = workspaceId;
        req.importConference = { id: conferenceId, name, base: `/api/conference-access/${conferenceId}` };
        db.withWorkspace(workspaceId, next);
    };
    router.use('/:conferenceId/preview-import', requireConferenceGrant, requirePrivilegedMfa, scopeConferenceImport);
    router.use('/:conferenceId/process-conference', requireConferenceGrant, requirePrivilegedMfa, scopeConferenceImport);
    router.use('/:conferenceId/import-status', requireConferenceGrant, requirePrivilegedMfa, scopeConferenceImport);
    router.post('/:conferenceId/preview-import', uploadWorkbook, imports.previewUpload);
    router.post('/:conferenceId/process-conference', uploadWorkbook, imports.processUpload);
    router.get('/:conferenceId/import-status', imports.listImportRuns);
    router.get('/:conferenceId/import-status/:id', imports.getImportStatus);
    router.delete('/:conferenceId/import-status/:id', imports.cancelImport);

    const actionCenter = '/:conferenceId/editions/:editionId/action-center';

    function scopedAction(handler) {
        return asyncHandler(async (req, res) => {
            const { conferenceId, role, workspace_id: workspaceId } = req.conferenceGrant;
            if (role === 'viewer') throw new AppError('Only chairs can manage conference actions', 403);
            const editionId = readId(req.params.editionId);
            const result = await db.withTransaction(async (client, enterWorkspace) => {
                const { rowCount } = await client.query(`
                    SELECT 1
                    FROM conference_member m
                    JOIN edition e ON (e.workspace_id, e.conference_id) = (m.workspace_id, m.conference_id)
                    WHERE m.user_id = $1 AND m.conference_id = $2 AND m.role = $3 AND e.id = $4 AND m.workspace_id = $5
                    FOR SHARE OF m`, [req.user.sub, conferenceId, role, editionId, workspaceId]);
                if (!rowCount) throw new NotFoundError('Conference edition not found');
                const needsAssignees = !req.params.id || (req.method === 'PATCH' && req.body.action === 'assign');
                const assignees = needsAssignees
                    ? await actionQueue.listConferenceAssignees(req.user.sub, workspaceId, conferenceId) : [];
                await enterWorkspace(workspaceId);
                if (req.params.id) {
                    const occurrenceId = Number(req.params.id);
                    if (!Number.isSafeInteger(occurrenceId) || occurrenceId < 1) {
                        throw new ValidationError('A valid action item id is required');
                    }
                    const occurrence = await client.query(
                        'SELECT 1 FROM alert_occurrence WHERE id = $1 AND edition_id = $2',
                        [occurrenceId, editionId]
                    );
                    if (!occurrence.rowCount) throw new NotFoundError('Action item not found');
                }
                return handler(req, editionId, assignees);
            });
            res.json(result);
        });
    }

    router.get(actionCenter, requireConferenceGrant, requirePrivilegedMfa, scopedAction(async (_req, editionId, assignees) => {
        const revision = await actionQueue.getRuleRevision(editionId);
        const alerts = await analytics.getAlerts(null, editionId);
        const current = await actionQueue.syncCurrentAlerts(editionId, alerts, { expectedRuleRevision: revision });
        return {
            alerts: current.map(alert => ({ ...alert, canManageActionQueue: true })),
            assignees
        };
    }));
    router.get(`${actionCenter}/:id/history`, requireConferenceGrant, requirePrivilegedMfa,
        scopedAction(req => actionQueue.getHistory(req.params.id)));
    router.patch(`${actionCenter}/:id`, requireConferenceGrant, requirePrivilegedMfa,
        scopedAction((req, _editionId, assignees) => actionQueue.transition(req.params.id, req.body.action, {
            actorUserId: req.user.sub,
            assigneeUserId: req.body.assigneeUserId,
            conferenceAssignees: assignees
        })));

    router.get('/:conferenceId/editions', requireConferenceGrant, requirePrivilegedMfa, asyncHandler(async (req, res) => {
        const { conferenceId, role } = req.conferenceGrant;
        const { rows: [conference] } = await db.query(`
            SELECT COALESCE(json_agg(json_build_object('id', e.id, 'year', e.year)
                ORDER BY e.year DESC, e.id DESC) FILTER (WHERE e.id IS NOT NULL), '[]'::json) AS editions
            FROM conference_member m
            LEFT JOIN edition e ON (e.workspace_id, e.conference_id) = (m.workspace_id, m.conference_id)
            WHERE m.user_id = $1 AND m.conference_id = $2 AND m.role = $3
            GROUP BY m.workspace_id, m.conference_id`, [req.user.sub, conferenceId, role]);
        if (!conference) throw new NotFoundError('Conference not found');
        res.json(conference.editions);
    }));

    router.get('/:conferenceId/editions/:editionId/papers', requireConferenceGrant, requirePrivilegedMfa,
        asyncHandler(async (req, res) => {
            const { conferenceId, role } = req.conferenceGrant;
            const editionId = readId(req.params.editionId);
            const after = req.query.after === undefined ? 0 : readId(req.query.after);
            const { rows: [data] } = await db.query(`
                WITH allowed AS (
                    SELECT e.workspace_id, e.id
                    FROM conference_member m JOIN edition e
                        ON (e.workspace_id, e.conference_id) = (m.workspace_id, m.conference_id)
                    WHERE m.user_id = $1 AND m.conference_id = $2 AND e.id = $3 AND m.role = $4
                ), fields AS (
                    SELECT f.name, f.paper_values
                    FROM allowed a JOIN submission_custom_field f
                        ON (f.workspace_id, f.edition_id) = (a.workspace_id, a.id)
                    WHERE (f.visibility = 'workspace' OR $4 <> 'viewer')
                      AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.workspace_id = a.workspace_id AND s.is_anonymized)
                ), page AS (
                    SELECT p.id, p.external_submission_id AS submission_id, p.title
                    FROM allowed a JOIN paper p ON (p.workspace_id, p.edition_id) = (a.workspace_id, a.id)
                    WHERE NOT p.is_deleted AND p.id > $5
                    ORDER BY p.id LIMIT 101
                )
                SELECT
                    ARRAY(SELECT name FROM fields ORDER BY name) AS fields,
                    ARRAY(SELECT json_build_object(
                        'id', p.id, 'submission_id', p.submission_id, 'title', p.title,
                        'values', ARRAY(SELECT paper_values -> p.submission_id::text FROM fields ORDER BY name)
                    ) FROM page p ORDER BY p.id) AS papers
                FROM allowed`, [req.user.sub, conferenceId, editionId, role, after]);
            if (!data) throw new NotFoundError('Conference edition not found');
            const papers = data.papers.slice(0, 100);
            res.json({ fields: data.fields, papers, next: data.papers.length > 100 ? papers.at(-1).id : null });
        }));

    router.get('/:conferenceId/editions/:editionId', requireConferenceGrant, requirePrivilegedMfa, asyncHandler(async (req, res) => {
        const { conferenceId, role } = req.conferenceGrant;
        const editionId = readId(req.params.editionId);
        const { rows: [edition] } = await db.query(`
            SELECT e.id, e.year,
                (SELECT count(*)::int FROM paper p
                 WHERE p.workspace_id = e.workspace_id AND p.edition_id = e.id
                   AND NOT p.is_deleted) AS total_papers,
                (SELECT count(*)::int FROM review r
                 JOIN paper p ON (p.workspace_id, p.id) = (r.workspace_id, r.paper_id)
                 WHERE p.workspace_id = e.workspace_id AND p.edition_id = e.id
                   AND NOT p.is_deleted AND NOT r.is_superseded) AS total_reviews
            FROM conference_member m
            JOIN edition e ON (e.workspace_id, e.conference_id) = (m.workspace_id, m.conference_id)
            WHERE m.user_id = $1 AND m.conference_id = $2 AND e.id = $3 AND m.role = $4`,
        [req.user.sub, conferenceId, editionId, role]);
        if (!edition) throw new NotFoundError('Conference edition not found');
        const { message } = await getMissingAuthors(editionId);
        res.json({ ...edition, ...(message ? { author_warning: message } : {}) });
    }));

    return router;
}

module.exports = { createConferenceAccessRouter };

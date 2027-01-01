const { randomUUID } = require('node:crypto');
const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { verifiedEmail } = require('../middleware/verifiedEmail');
const { readPublication, readPublishedTrack, withOwnedDraft } = require('../services/conferenceDraft');
const { recordChairAddress } = require('../services/nativeAccess');
const { staleAuthorInvitation, staleInvitationError } = require('../services/staleInvitation');
const { trackTemplates, isUtcInstant, evaluateTrackPolicy, rehearseTrackPolicy, validatePublicationPolicies } = require('../services/trackPolicy');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { emailPattern, uuid } = require('../utils/patterns');

// Setting up a conference: drafts, track policies, publication and the invitations of authors.
function createConferenceDraftRouter({ requireCreatorMfa }) {
    const router = express.Router();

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

    async function latestDraftTrackPolicies(client, draftId) {
        const { rows } = await client.query(`
            SELECT DISTINCT ON (track) track, version, deadline, time_zone, template
            FROM draft_track_policy WHERE draft_id = $1
            ORDER BY track, version DESC`, [draftId]);
        return rows;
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
            // An imported edition of the same year is the one this conference continues.
            const { rows: [publication] } = await client.query(`
                INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
                SELECT d.id, d.workspace_id, d.name, d.year, $2, $3 FROM conference_draft d
                WHERE d.id = $1 AND NOT EXISTS (
                    SELECT 1 FROM conference_series c
                    WHERE c.workspace_id = d.workspace_id AND lower(c.name) = lower(d.name)
                        AND NOT EXISTS (SELECT 1 FROM edition e WHERE e.conference_id = c.id
                            AND (e.native_draft_id IS NOT NULL OR e.year = d.year))
                )
                ON CONFLICT DO NOTHING
                RETURNING draft_id, published_at, research_version, demos_version`, [draftId, researchVersion, demosVersion]);
            if (!publication) {
                throw new AppError('A conference with this name already exists in the workspace, or this edition has been published.', 409);
            }
            return { publication, created: true };
        });
        // The check before this route found no conference yet.
        await recordChairAddress(req.params.draftId, req.user.sub, verifiedEmail(req.authUser));
        res.status(result.created ? 201 : 200).json(result.publication);
    }));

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
            if (email.length > 254 || !emailPattern.test(email)) {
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
        const email = verifiedEmail(req.authUser);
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
        const email = verifiedEmail(req.authUser);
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
        if (!verifiedEmail(req.authUser)) throw new AppError('A verified email is required.', 403);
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

    return router;
}

module.exports = { createConferenceDraftRouter };

const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { verifiedEmail } = require('../middleware/verifiedEmail');
const { createActivationProofService } = require('../services/activationProofService');
const { staleConferenceInvitation, staleInvitationError } = require('../services/staleInvitation');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { emailPattern, uuid } = require('../utils/patterns');
const readId = require('../utils/readId');
const { emailsInvitation } = require('../services/invitationEmails');

const activationProofService = createActivationProofService();

async function lockLead(client, conferenceId, actorId) {
    const { rows: [lead] } = await client.query(`
        SELECT workspace_id FROM conference_member
        WHERE conference_id = $1 AND user_id = $2 AND role = 'lead_chair'
        FOR UPDATE`, [conferenceId, actorId]);
    if (!lead) throw new NotFoundError('Conference members not found');
    return lead.workspace_id;
}

// Who belongs to an imported conference: its lead chair, invitations and members.
function createConferenceMemberRouter({ requirePrivilegedMfa }) {
    const router = express.Router();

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
        const email = verifiedEmail(req.authUser);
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
        const email = verifiedEmail(req.authUser);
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
        .post(requireLeadChair, requirePrivilegedMfa, emailsInvitation('a member'), asyncHandler(async (req, res) => {
            const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            const role = req.body?.role;
            if (email.length > 254 || !emailPattern.test(email)) {
                throw new ValidationError('Enter a valid email address');
            }
            if (!['chair', 'viewer'].includes(role)) throw new ValidationError('Choose chair or viewer');
            if (email === verifiedEmail(req.authUser)) throw new ValidationError('Choose another account');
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
            res.set('Cache-Control', 'no-store').status(201).json({ id: invitationId, role, ...(activationProof && { activationProof }) });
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

    return router;
}

module.exports = { createConferenceMemberRouter };

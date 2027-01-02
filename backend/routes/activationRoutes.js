const { createHash } = require('node:crypto');
const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError } = require('../utils/appError');
const { staleConferenceInvitation, staleChairInvitation, staleReviewerInvitation } = require('../services/staleInvitation');
const { createActivationProofService } = require('../services/activationProofService');
const { approverIsChair, subreviewerAccess } = require('../services/nativeDelegation');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function verifiedEmail(req) {
    if (!req.authUser?.email_confirmed_at || typeof req.authUser.email !== 'string') return null;
    const email = req.authUser.email.trim().toLowerCase();
    return email.length >= 3 && email.length <= 254 && email.includes('@') ? email : null;
}

function digestProof(proof) {
    if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return null;
    const bytes = Buffer.from(proof, 'base64url');
    if (bytes.length !== 32 || bytes.toString('base64url') !== proof) return null;
    return createHash('sha256').update(bytes).digest();
}

function invalidActivation() {
    return new NotFoundError('Activation proof not found or no longer valid.');
}

async function liveScope(client, scope, email, subjectUserId) {
    let sql;
    let params;
    switch (scope.scope_kind) {
        case 'conference_invitation':
            // Member decisions lock the lead first, so wait for them here.
            await client.query(`SELECT 1 FROM public.conference_member lead
                JOIN public.conference_invitation i
                  ON (lead.workspace_id, lead.conference_id, lead.user_id) = (i.workspace_id, i.conference_id, i.invited_by)
                WHERE i.id = $1 AND lead.role = 'lead_chair' FOR SHARE OF lead`, [scope.scope_id]);
            sql = `SELECT i.id, i.invited_by AS issuer_user_id
                FROM public.conference_invitation i
                JOIN public.conference_member lead ON
                  (lead.workspace_id, lead.conference_id) = (i.workspace_id, i.conference_id)
                  AND lead.user_id = i.invited_by AND lead.role = 'lead_chair'
                WHERE i.id = $1 AND i.email = $2
                  AND i.role = 'chair'
                  AND i.invited_by = $4
                  AND ((i.status = 'pending' AND i.expires_at > clock_timestamp()
                      AND NOT ${staleConferenceInvitation('i', '$3')})
                    OR (i.status = 'accepted' AND i.accepted_by = $3 AND EXISTS (
                        SELECT 1 FROM public.conference_member member
                        WHERE (member.workspace_id, member.conference_id) = (i.workspace_id, i.conference_id)
                          AND member.user_id = $3 AND member.role IN ('lead_chair', 'chair')
                    )))
                FOR SHARE OF i, lead`;
            params = [scope.scope_id, email, subjectUserId, scope.issuer_user_id];
            break;
        case 'native_chair_invitation':
            sql = `SELECT i.id, i.invited_by AS issuer_user_id
                FROM public.native_chair_invitation i
                JOIN public.conference_draft d ON d.id = i.draft_id
                JOIN public.workspace_member owner ON owner.workspace_id = d.workspace_id
                  AND owner.user_id = d.lead_user_id AND owner.role = 'admin'
                WHERE i.id = $1 AND i.email = $2
                  AND i.invited_by = d.lead_user_id AND i.invited_by = $4
                  AND ((i.status = 'pending' AND i.expires_at > clock_timestamp()
                      AND NOT ${staleChairInvitation('i', '$3')})
                    OR (i.status = 'accepted' AND i.accepted_by = $3))
                FOR SHARE OF i, owner`;
            params = [scope.scope_id, email, subjectUserId, scope.issuer_user_id];
            break;
        case 'native_reviewer_invitation':
            sql = `SELECT i.id, i.invited_by AS issuer_user_id
                FROM public.native_reviewer_invitation i
                JOIN public.conference_draft d ON d.id = i.draft_id
                JOIN public.workspace_member owner ON owner.workspace_id = d.workspace_id
                  AND owner.user_id = d.lead_user_id AND owner.role = 'admin'
                WHERE i.id = $1 AND i.email = $2
                  AND i.invited_by = $4
                  AND ((i.status = 'pending' AND i.expires_at > clock_timestamp()
                      AND NOT ${staleReviewerInvitation('i', '$3')})
                    OR (i.status = 'accepted' AND i.accepted_by = $3 AND EXISTS (
                        SELECT 1 FROM public.native_reviewer_appointment a
                        WHERE a.invitation_id = i.id AND a.reviewer_id = $3 AND a.revoked_at IS NULL
                    )))
                  AND (i.invited_by = d.lead_user_id OR EXISTS (
                    SELECT 1 FROM public.native_chair_invitation chair
                    WHERE chair.draft_id = i.draft_id AND chair.accepted_by = i.invited_by
                      AND chair.status = 'accepted'
                  ))
                FOR SHARE OF i, owner`;
            params = [scope.scope_id, email, subjectUserId, scope.issuer_user_id];
            break;
        case 'native_review_delegation':
            sql = `SELECT dg.id, dg.approved_by AS issuer_user_id ${subreviewerAccess()}
                  AND dg.id = $3 AND dg.email = $2 AND dg.approved_by = $4 AND ${approverIsChair}
                FOR SHARE OF dg, m`;
            params = [subjectUserId, email, scope.scope_id, scope.issuer_user_id];
            break;
        case 'workspace_provision':
            // This scope is issued only by the trusted local provisioning CLI.
            // The live admin membership is still checked so a removed grant cannot finish activation.
            sql = `SELECT wm.workspace_id AS id, $2::uuid AS issuer_user_id
                FROM public.workspace_member wm
                JOIN public.workspace w ON w.id = wm.workspace_id
                WHERE wm.workspace_id = $1 AND wm.user_id = $3 AND wm.role = 'admin'
                  AND w.owner_user_id = $3
                FOR SHARE OF wm, w`;
            params = [scope.scope_id, scope.issuer_user_id, subjectUserId];
            break;
        case 'support_grant':
            sql = `SELECT g.id, g.created_by_user_id AS issuer_user_id
                FROM public.support_grant g
                JOIN public.workspace_member issuer ON issuer.workspace_id = g.workspace_id
                  AND issuer.user_id = g.created_by_user_id AND issuer.role = 'admin'
                WHERE g.id = $1 AND g.support_user_id = $2
                  AND g.created_by_user_id = $3
                  AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
                FOR SHARE OF g, issuer`;
            params = [scope.scope_id, subjectUserId, scope.issuer_user_id];
            break;
        case 'own_enrollment':
            // Started by the person, or issued by an operator after a lost authenticator.
            return scope.scope_id === subjectUserId ? { issuer_user_id: scope.issuer_user_id } : null;
        default:
            return null;
    }
    const { rows: [live] } = await client.query(sql, params);
    if (!live || live.issuer_user_id !== scope.issuer_user_id) return null;
    return live;
}

// An account that ever had an authenticator gets a new one only from an operator, who checks the person.
// Approvals from before codes existed are kept in the account's metadata, also after a recovery.
async function refuseReplacement(client, req) {
    const { rowCount } = await client.query('SELECT 1 FROM public.trusted_user_factor WHERE user_id = $1 LIMIT 1', [req.user.sub]);
    const { confqual_access_approved: approved, confqual_approved_totp_factor_id: factorId } = req.authUser.app_metadata ?? {};
    // "false" and null are what a recovery leaves behind.
    if (rowCount || approved === false || factorId === null) {
        throw new AppError('This account already had an authenticator. Ask your operator to restore your access.', 409);
    }
}

// Only these codes come from an operator. All others are made by people inside the application.
const operatorScopes = ['workspace_provision', 'own_enrollment'];

function createActivationRouter({
    database = db,
    activationService = createActivationProofService({ database }),
    getSessionFactorId = (sessionId, userId) => database.getSessionFactorId(sessionId, userId)
} = {}) {
    const router = express.Router();

    // Everyone sets up an authenticator, and the first one needs no code: a confirmed address and a live
    // session are enough. An account that ever had one needs a code from an operator, so that whoever
    // takes over a mailbox cannot replace it.
    router.post('/start', asyncHandler(async (req, res) => {
        const email = verifiedEmail(req);
        const subjectUserId = req.user?.sub;
        if (!email || typeof subjectUserId !== 'string' || !uuid.test(subjectUserId)) throw new AppError('A verified identity is required.', 403);
        await database.withTransaction(async client => {
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`own-enrollment:${subjectUserId}`]);
            await refuseReplacement(client, req);
            if (req.authUser.app_metadata?.confqual_access_approved) throw new AppError('This account already has an authenticator.', 409);
            const scope = { scopeKind: 'own_enrollment', scopeId: subjectUserId, email };
            const { proof } = await activationService.issue({ ...scope, issuerUserId: subjectUserId, expiresAt: new Date(Date.now() + 5 * 60 * 1000) }, client);
            const { claimed } = await activationService.claim({ ...scope, subjectUserId, sessionId: req.user.session_id, proof }, client);
            if (!claimed) throw invalidActivation();
        });
        res.json({ started: true });
    }));

    router.post('/claim', asyncHandler(async (req, res) => {
        const email = verifiedEmail(req);
        const subjectUserId = req.user?.sub;
        const proof = req.body?.proof;
        const digest = digestProof(proof);
        if (!email || typeof subjectUserId !== 'string' || !uuid.test(subjectUserId)) {
            throw new AppError('A verified identity is required.', 403);
        }
        if (!digest) throw invalidActivation();

        // Lock the grant before the proof, the order revocations use, so a claim cannot
        // deadlock one. The service locks the proof and rechecks it.
        const result = await database.withTransaction(async client => {
            const { rows: [scope] } = await client.query(`SELECT id, scope_kind, scope_id, issuer_user_id
                FROM public.trusted_activation_proof
                WHERE recipient_email = $1 AND proof_digest = $2 AND revoked_at IS NULL`, [email, digest]);
            if (!scope) throw invalidActivation();
            if (!await liveScope(client, scope, email, subjectUserId)) throw invalidActivation();
            if (!operatorScopes.includes(scope.scope_kind)) await refuseReplacement(client, req);
            const claimed = await activationService.claim({
                scopeKind: scope.scope_kind,
                scopeId: scope.scope_id,
                email,
                subjectUserId,
                sessionId: req.user.session_id,
                proof
            }, client);
            if (!claimed.claimed) throw invalidActivation();
            return claimed;
        });
        res.json({ claimed: true, alreadyClaimed: result.alreadyClaimed, completed: result.completed });
    }));

    router.post('/complete', asyncHandler(async (req, res) => {
        const subjectUserId = req.user?.sub;
        const email = verifiedEmail(req);
        const factorId = req.body?.factorId;
        const hasTotpEvidence = req.user?.aal === 'aal2' && Array.isArray(req.user.amr) &&
            req.user.amr.some(method => method?.method === 'totp');
        if (!email || typeof subjectUserId !== 'string' || !uuid.test(subjectUserId)) {
            throw new AppError('A verified identity is required.', 403);
        }
        if (!hasTotpEvidence || typeof factorId !== 'string' || !uuid.test(factorId)) {
            throw new AppError('A verified authenticator session is required.', 403);
        }
        const sessionFactorId = await getSessionFactorId(req.user.session_id, subjectUserId);
        if (sessionFactorId !== factorId) throw new AppError('A verified authenticator session is required.', 403);

        const completed = await database.withTransaction(async client => {
            const pending = await activationService.getPending(subjectUserId, req.user.session_id, client);
            for (const scope of pending) {
                if (scope.recipient_email !== email || !await liveScope(client, scope, email, subjectUserId)) {
                    await activationService.revokeScope({ scopeKind: scope.scope_kind, scopeId: scope.scope_id }, client);
                    continue;
                }
                const result = await activationService.complete({
                    scopeKind: scope.scope_kind,
                    scopeId: scope.scope_id,
                    subjectUserId,
                    sessionId: req.user.session_id,
                    factorId
                }, client);
                if (result.completed) return true;
            }
            return false;
        });
        if (!completed) throw invalidActivation();
        res.json({ completed: true });
    }));

    return router;
}

module.exports = { createActivationRouter, digestProof, liveScope, verifiedEmail };

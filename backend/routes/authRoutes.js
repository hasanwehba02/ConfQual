const workspaceService = require('../services/workspaceService');
const db = require('../config/database');
const aiUsePolicy = require('../services/aiUsePolicy');
const { createActivationProofService } = require('../services/activationProofService');

const activationProofService = createActivationProofService({ database: db });

function getConfig(req, res) {
    const url = process.env.SUPABASE_URL;
    const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;

    if (!url || !publishableKey) {
        return res.status(503).json({ error: 'Authentication is not configured' });
    }

    res.json({ url, publishableKey });
}

async function getAuthContext(req, res, next) {
    try {
        const context = await workspaceService.resolveAuthContext(req.user, req.authUser);
        const supportAccess = context.supportOnly === true ||
            await workspaceService.hasActiveSupportGrant(req.user, req.authUser);
        const mfaRequired = context.mfaRequired || supportAccess;
        const trustedSetupApproved = req.authUser?.app_metadata?.confqual_access_approved === true;
        const metadataFactorId = trustedSetupApproved
            ? req.authUser?.app_metadata?.confqual_approved_totp_factor_id
            : null;
        const databaseFactorId = mfaRequired
            ? await activationProofService.getPinnedFactorId(req.user.sub)
            : null;
        const hasMetadataFactor = typeof metadataFactorId === 'string' && metadataFactorId;
        const hasDatabaseFactor = typeof databaseFactorId === 'string' && databaseFactorId;
        const factorConflict = hasMetadataFactor && hasDatabaseFactor && metadataFactorId !== databaseFactorId;
        const approvedFactorId = factorConflict
            ? null
            : (hasMetadataFactor ? metadataFactorId : databaseFactorId);
        const hasTotpEvidence = req.user?.aal === 'aal2' &&
            Array.isArray(req.user.amr) && req.user.amr.some(method => method?.method === 'totp');
        const sessionFactorId = mfaRequired && hasTotpEvidence && typeof approvedFactorId === 'string'
            ? await db.getSessionFactorId(req.user.session_id, req.user.sub)
            : null;
        const pendingActivation = mfaRequired && !approvedFactorId && !factorConflict
            ? await activationProofService.getPending(req.user.sub, req.user.session_id)
            : [];
        res.json({
            id: req.user.sub,
            email: req.authUser?.email || req.user.email || null,
            role: context.role,
            conferenceOnly: context.conferenceOnly,
            analyticsOnly: await workspaceService.isAnalyticsOnly(context, req.user, req.authUser),
            supportOnly: context.supportOnly === true,
            supportAccess,
            accessUnavailable: context.accessUnavailable,
            mfaRequired,
            approvedFactorVerified: Boolean(mfaRequired && hasTotpEvidence &&
                typeof approvedFactorId === 'string' && sessionFactorId === approvedFactorId),
            aal: req.user.aal || 'aal1',
            totpVerified: Array.isArray(req.user.amr) && req.user.amr.some(method => method?.method === 'totp'),
            trustedSetupApproved,
            selfServiceActivationPending: pendingActivation.length > 0,
            mfaSetupAuthorized: !factorConflict && (
                req.authUser?.app_metadata?.confqual_mfa_setup_authorized === true || pendingActivation.length > 0
            ),
            approvedTotpFactorId: approvedFactorId || null,
            aiUsePolicyAccepted: await aiUsePolicy.hasAccepted(req.user.sub, req.authUser?.user_metadata?.ai_use_policy_version)
        });
    } catch (error) {
        next(error);
    }
}

function getCurrentUser(req, res) {
    res.json({
        id: req.user.sub,
        email: req.user.email || null,
        role: req.workspaceRole,
        aal: req.user.aal || 'aal1',
        totpVerified: Array.isArray(req.user.amr) && req.user.amr.some(method => method?.method === 'totp'),
        trustedSetupApproved: req.authUser?.app_metadata?.confqual_access_approved === true,
        mfaSetupAuthorized: req.authUser?.app_metadata?.confqual_mfa_setup_authorized === true,
        approvedTotpFactorId: req.authUser?.app_metadata?.confqual_approved_totp_factor_id || null
    });
}

function getAiUsePolicy(_req, res) {
    res.json(aiUsePolicy.AI_USE_POLICY);
}

async function acceptAiUsePolicy(req, res, next) {
    try {
        // The text may have changed while the page was open.
        if (req.body?.version !== aiUsePolicy.AI_USE_POLICY.version) {
            return res.status(409).json({ error: 'The policy has changed. Reload the page and read it again.' });
        }
        await aiUsePolicy.accept(req.user.sub);
        res.status(204).end();
    } catch (error) {
        next(error);
    }
}

module.exports = { acceptAiUsePolicy, getAiUsePolicy, getAuthContext, getConfig, getCurrentUser };

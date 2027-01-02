const { createHash } = require('node:crypto');
const { createClient } = require('@supabase/supabase-js');
const db = require('../config/database');
const { createActivationProofService } = require('../services/activationProofService');

let supabase;
const activationProofService = createActivationProofService({ database: db });

function getSupabase() {
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_PUBLISHABLE_KEY) {
        return null;
    }

    if (!supabase) {
        supabase = createClient(
            process.env.SUPABASE_URL,
            process.env.SUPABASE_PUBLISHABLE_KEY,
            {
                auth: {
                    autoRefreshToken: false,
                    persistSession: false,
                    detectSessionInUrl: false
                }
            }
        );
    }

    return supabase;
}

// A provider outage or rate limit is not evidence about the session: deny with 503 so browsers keep it.
const providerUnavailable = error => error?.name === 'AuthRetryableFetchError' ||
    error?.status === 429 || error?.status >= 500;

// A page sends several requests at once. Those that arrive while the same token is being checked share
// that answer. Nothing is kept afterwards, so a signed-out session is refused on the next request.
function shareWhileRunning(check) {
    const running = new Map();
    return token => {
        const key = createHash('sha256').update(token).digest('base64');
        let answer = running.get(key);
        if (!answer) {
            answer = Promise.resolve(check(token)).finally(() => running.delete(key));
            running.set(key, answer);
        }
        return answer;
    };
}

function createAuthMiddleware(getClaims, getUser) {
    return async function requireAuth(req, res, next) {
        const header = req.get('authorization');
        const token = header?.startsWith('Bearer ') ? header.slice(7) : null;

        if (!token) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        try {
            const { data, error } = await getClaims(token);
            const claims = data?.claims;

            if (providerUnavailable(error)) {
                return res.status(503).json({ error: 'The sign-in service is temporarily unavailable. Try again shortly.' });
            }

            const sessionId = claims?.session_id;
            if (error || !claims?.sub || typeof sessionId !== 'string' ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId) ||
                sessionId === '00000000-0000-0000-0000-000000000000') {
                return res.status(401).json({ error: 'Invalid or expired session' });
            }

            // getClaims verifies the JWT but cannot detect a signed-out session.
            // Supabase's user endpoint checks the session against its auth store.
            const verifiedUser = await getUser(token);
            if (providerUnavailable(verifiedUser.error)) {
                return res.status(503).json({ error: 'The sign-in service is temporarily unavailable. Try again shortly.' });
            }
            if (verifiedUser.error || verifiedUser.data?.user?.id !== claims.sub) {
                return res.status(401).json({ error: 'Invalid or expired session' });
            }

            req.user = claims;
            req.authUser = verifiedUser.data.user;
            next();
        } catch (error) {
            next(error);
        }
    };
}

const checkSession = createAuthMiddleware(
    shareWhileRunning(token => getSupabase().auth.getClaims(token)),
    shareWhileRunning(token => getSupabase().auth.getUser(token))
);

const requireAuth = (req, res, next) => {
    if (!getSupabase()) return res.status(503).json({ error: 'Authentication is not configured' });
    return checkSession(req, res, next);
};

function getRole(claims) {
    return claims?.workspaceRole || claims?.app_metadata?.role || 'viewer';
}

function requireRole(...allowedRoles) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        const roleSource = req.workspaceRole
            ? { workspaceRole: req.workspaceRole }
            : req.user;
        if (!allowedRoles.includes(getRole(roleSource))) {
            return res.status(403).json({ error: 'Forbidden' });
        }

        next();
    };
}

function hasVerifiedTotp(user) {
    return Array.isArray(user?.amr) && user.amr.some(method => method?.method === 'totp');
}

function createPrivilegedMfaMiddleware(
    getSessionFactorId = ({ sessionId, userId }) => db.getSessionFactorId(sessionId, userId),
    getPinnedFactorId = userId => activationProofService.getPinnedFactorId(userId)
) {
    return async function requirePrivilegedMfa(req, res, next) {
        if (!['admin', 'chair', 'viewer'].includes(req.workspaceRole)) {
            return res.status(403).json({ error: 'Workspace access required' });
        }
        // Every account needs its authenticator. One check is enough for each request.
        if (req.factorVerified) return next();

        if (req.user?.aal !== 'aal2' || !hasVerifiedTotp(req.user)) {
            return res.status(403).json({ error: 'Multi-factor authentication required', code: 'mfa_required' });
        }

        try {
            const trustedSetupApproved = req.authUser?.app_metadata?.confqual_access_approved === true;
            const metadataFactorId = trustedSetupApproved
                ? req.authUser?.app_metadata?.confqual_approved_totp_factor_id
                : null;
            const databaseFactorId = await getPinnedFactorId(req.user.sub);
            const hasMetadataFactor = typeof metadataFactorId === 'string' && metadataFactorId;
            const hasDatabaseFactor = typeof databaseFactorId === 'string' && databaseFactorId;
            const approvedFactorId = hasMetadataFactor && hasDatabaseFactor && metadataFactorId !== databaseFactorId
                ? null
                : (hasMetadataFactor ? metadataFactorId : databaseFactorId);
            if (typeof approvedFactorId !== 'string' || !approvedFactorId) {
                return res.status(403).json({ error: 'Multi-factor authentication required', code: 'mfa_required' });
            }
            const sessionFactorId = await getSessionFactorId({ sessionId: req.user.session_id, userId: req.user.sub });
            if (sessionFactorId !== approvedFactorId) {
                return res.status(403).json({ error: 'Multi-factor authentication required', code: 'mfa_required' });
            }
            req.factorVerified = true;
            return next();
        } catch (error) {
            return next(error);
        }
    };
}

// The signed-in account, for the history of alerts and rules. Null when it has no account ID.
function auditActorId(req) {
    const value = req.user?.sub || req.authUser?.id;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''))
        ? value
        : null;
}

module.exports = {
    auditActorId,
    createAuthMiddleware,
    getRole,
    hasVerifiedTotp,
    requireAuth,
    requireRole,
    createPrivilegedMfaMiddleware
};

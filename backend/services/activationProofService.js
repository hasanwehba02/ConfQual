const { createHash, randomBytes } = require('node:crypto');
const db = require('../config/database');

const ACTIVATION_SCOPES = Object.freeze([
    'conference_invitation',
    'native_chair_invitation',
    'native_reviewer_invitation',
    'native_review_delegation',
    'workspace_provision',
    'support_grant',
    'own_enrollment'
]);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeEmail(value) {
    if (typeof value !== 'string') throw new TypeError('A recipient email is required');
    const email = value.trim().toLowerCase();
    if (email.length < 3 || email.length > 254 || !email.includes('@')) {
        throw new TypeError('A valid recipient email is required');
    }
    return email;
}

function validateScope(scopeKind, scopeId) {
    if (!ACTIVATION_SCOPES.includes(scopeKind)) throw new TypeError('Unsupported activation scope');
    if (typeof scopeId !== 'string' || !uuidPattern.test(scopeId)) throw new TypeError('A valid activation scope ID is required');
}

function validateUserId(userId, label) {
    if (typeof userId !== 'string' || !uuidPattern.test(userId)) throw new TypeError(`A valid ${label} is required`);
}

function parseExpiry(expiresAt, now) {
    const expiry = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
    if (Number.isNaN(expiry.getTime()) || expiry <= now) throw new TypeError('Activation proof expiry must be in the future');
    return expiry;
}

function proofDigest(proof) {
    if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return null;
    const bytes = Buffer.from(proof, 'base64url');
    if (bytes.length !== 32 || bytes.toString('base64url') !== proof) return null;
    return createHash('sha256').update(bytes).digest();
}

// Callers must recheck issuer authority and the live grant in their own
// transaction. Completing a proof records a factor binding; route policy still
// decides whether that binding permits the requested action.
function createActivationProofService({
    database = db,
    now = () => new Date(),
    randomBytes: makeRandomBytes = randomBytes,
    activationWindowMs = 15 * 60 * 1000,
    maxProofLifetimeMs = 60 * 60 * 1000
} = {}) {
    if (!Number.isFinite(activationWindowMs) || activationWindowMs <= 0 ||
        !Number.isFinite(maxProofLifetimeMs) || maxProofLifetimeMs <= 0 || activationWindowMs > maxProofLifetimeMs) {
        throw new TypeError('Activation window must be a positive duration');
    }
    const withClient = (client, callback) => {
        if (client) return callback(client);
        const transact = database.withUnscopedServiceTransaction || database.withTransaction;
        return transact.call(database, callback);
    };

    async function issue({ scopeKind, scopeId, email, issuerUserId, expiresAt }, client = null) {
        validateScope(scopeKind, scopeId);
        const recipientEmail = normalizeEmail(email);
        validateUserId(issuerUserId, 'issuer user ID');
        const currentTime = now();
        const expiry = parseExpiry(expiresAt, currentTime);
        if (expiry.getTime() - currentTime.getTime() > maxProofLifetimeMs) {
            throw new TypeError('Activation proof lifetime cannot exceed one hour');
        }
        const bytes = makeRandomBytes(32);
        if (!Buffer.isBuffer(bytes) || bytes.length !== 32) throw new Error('Activation proof generator returned invalid data');
        const proof = bytes.toString('base64url');
        const digest = createHash('sha256').update(bytes).digest();

        const id = await withClient(client, async executor => {
            await executor.query(`UPDATE public.trusted_activation_proof
                SET revoked_at = clock_timestamp()
                WHERE scope_kind = $1 AND scope_id = $2 AND recipient_email = $3
                  AND completed_at IS NULL AND revoked_at IS NULL`, [scopeKind, scopeId, recipientEmail]);
            const { rows: [row] } = await executor.query(`INSERT INTO public.trusted_activation_proof
                (scope_kind, scope_id, recipient_email, issuer_user_id, proof_digest, expires_at)
                VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [scopeKind, scopeId, recipientEmail, issuerUserId, digest, expiry]);
            return row?.id;
        });
        if (!id) throw new Error('Activation proof could not be stored');
        return { id, proof, expiresAt: expiry };
    }

    async function claim({ scopeKind, scopeId, email, subjectUserId, sessionId, proof }, client = null) {
        validateScope(scopeKind, scopeId);
        const recipientEmail = normalizeEmail(email);
        validateUserId(subjectUserId, 'subject user ID');
        validateUserId(sessionId, 'session ID');
        const digest = proofDigest(proof);
        if (!digest) return { claimed: false, alreadyClaimed: false, completed: false };

        return withClient(client, async executor => {
            const { rows: [row] } = await executor.query(`SELECT id, expires_at, claimed_by, claimed_at,
                    activation_expires_at, completed_factor_id, completed_at, revoked_at
                FROM public.trusted_activation_proof
                WHERE scope_kind = $1 AND scope_id = $2 AND recipient_email = $3 AND proof_digest = $4
                FOR UPDATE`, [scopeKind, scopeId, recipientEmail, digest]);
            if (!row || row.revoked_at) return { claimed: false, alreadyClaimed: false, completed: false };
            if (row.claimed_at) {
                const isSubject = row.claimed_by === subjectUserId;
                const isCompleted = Boolean(row.completed_at);
                const isOpen = !isCompleted && new Date(row.activation_expires_at) > now();
                // Presenting the code again after signing in moves the activation to
                // this session. It never extends the activation window.
                if (isSubject && isOpen) {
                    await executor.query(`UPDATE public.trusted_activation_proof
                        SET claimed_session_id = $2 WHERE id = $1`, [row.id, sessionId]);
                }
                return {
                    claimed: isSubject && (isCompleted || isOpen),
                    alreadyClaimed: isSubject,
                    completed: isSubject && isCompleted
                };
            }
            if (new Date(row.expires_at) <= now()) return { claimed: false, alreadyClaimed: false, completed: false };
            const activationExpiresAt = new Date(now().getTime() + activationWindowMs);
            const { rowCount } = await executor.query(`UPDATE public.trusted_activation_proof
                SET claimed_by = $2, claimed_at = clock_timestamp(), activation_expires_at = $3, claimed_session_id = $4
                WHERE id = $1 AND claimed_at IS NULL AND completed_at IS NULL AND revoked_at IS NULL`,
            [row.id, subjectUserId, activationExpiresAt, sessionId]);
            return { claimed: rowCount === 1, alreadyClaimed: false, completed: false };
        });
    }

    async function getPending(subjectUserId, sessionId, client = null) {
        validateUserId(subjectUserId, 'subject user ID');
        validateUserId(sessionId, 'session ID');
        const sql = `SELECT id, scope_kind, scope_id, recipient_email,
                issuer_user_id, claimed_at, activation_expires_at
            FROM public.trusted_activation_proof
            WHERE claimed_by = $1 AND claimed_at IS NOT NULL AND completed_at IS NULL
              AND revoked_at IS NULL AND activation_expires_at > $2 AND claimed_session_id = $3
            ORDER BY claimed_at, id`;
        const params = [subjectUserId, now(), sessionId];
        const { rows } = await withClient(client, executor => executor.query(sql, params));
        return rows;
    }

    async function complete({ scopeKind, scopeId, subjectUserId, sessionId, factorId }, client = null) {
        validateScope(scopeKind, scopeId);
        validateUserId(subjectUserId, 'subject user ID');
        validateUserId(sessionId, 'session ID');
        validateUserId(factorId, 'factor ID');
        const completeWith = async executor => {
            const { rows: [row] } = await executor.query(`SELECT id, activation_expires_at,
                    completed_factor_id, completed_at, revoked_at
                FROM public.trusted_activation_proof
                WHERE scope_kind = $1 AND scope_id = $2 AND claimed_by = $3 AND revoked_at IS NULL
                  AND claimed_session_id = $4
                ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [scopeKind, scopeId, subjectUserId, sessionId]);
            if (!row || row.revoked_at) return { completed: false, alreadyCompleted: false };
            if (row.completed_at) {
                const sameFactor = row.completed_factor_id === factorId;
                return { completed: sameFactor, alreadyCompleted: sameFactor };
            }
            if (new Date(row.activation_expires_at) <= now()) return { completed: false, alreadyCompleted: false };
            const { rows: [activeFactor] } = await executor.query(`SELECT factor_id, activation_proof_id
                FROM public.trusted_user_factor WHERE user_id = $1 AND revoked_at IS NULL FOR UPDATE`, [subjectUserId]);
            if (activeFactor) {
                if (activeFactor.activation_proof_id !== row.id || activeFactor.factor_id !== factorId) {
                    return { completed: false, alreadyCompleted: false };
                }
            } else {
                const { rowCount } = await executor.query(`INSERT INTO public.trusted_user_factor
                    (user_id, factor_id, activation_proof_id) VALUES ($1, $2, $3)
                    ON CONFLICT DO NOTHING`, [subjectUserId, factorId, row.id]);
                if (rowCount !== 1) return { completed: false, alreadyCompleted: false };
            }
            const { rowCount } = await executor.query(`UPDATE public.trusted_activation_proof
                SET completed_factor_id = $2, completed_at = clock_timestamp()
                WHERE id = $1 AND claimed_by = $3 AND completed_at IS NULL AND revoked_at IS NULL`,
            [row.id, factorId, subjectUserId]);
            return { completed: rowCount === 1, alreadyCompleted: false };
        };
        return withClient(client, completeWith);
    }

    async function getPinnedFactorId(subjectUserId, client = null) {
        validateUserId(subjectUserId, 'subject user ID');
        const query = executor => executor.query(`SELECT factor_id FROM public.trusted_user_factor
            WHERE user_id = $1 AND revoked_at IS NULL`, [subjectUserId]);
        const { rows: [row] } = await withClient(client, query);
        return row?.factor_id || null;
    }

    // Unfinished activations are revoked too, so an outstanding code cannot restore
    // access after recovery without a new authorization.
    async function revokeUserFactor(subjectUserId, reason, { email = null } = {}, client = null) {
        validateUserId(subjectUserId, 'subject user ID');
        if (typeof reason !== 'string') throw new TypeError('A factor revocation reason is required');
        const normalizedReason = reason.trim().toLowerCase();
        if (normalizedReason.length < 3 || normalizedReason.length > 100) {
            throw new TypeError('Factor revocation reason must be 3 to 100 characters');
        }
        const recipientEmail = email === null ? null : normalizeEmail(email);
        return withClient(client, async executor => {
            await executor.query(`UPDATE public.trusted_activation_proof
                SET revoked_at = clock_timestamp()
                WHERE completed_at IS NULL AND revoked_at IS NULL
                  AND (claimed_by = $1 OR recipient_email = $2)`, [subjectUserId, recipientEmail]);
            const { rowCount } = await executor.query(`UPDATE public.trusted_user_factor
                SET revoked_at = clock_timestamp(), revocation_reason = $2
                WHERE user_id = $1 AND revoked_at IS NULL`, [subjectUserId, normalizedReason]);
            return rowCount;
        });
    }

    async function revokeScope({ scopeKind, scopeId }, client = null) {
        validateScope(scopeKind, scopeId);
        return withClient(client, async executor => {
            const { rowCount } = await executor.query(`UPDATE public.trusted_activation_proof
                SET revoked_at = clock_timestamp()
                WHERE scope_kind = $1 AND scope_id = $2 AND completed_at IS NULL AND revoked_at IS NULL`,
            [scopeKind, scopeId]);
            return rowCount;
        });
    }

    return { issue, claim, consume: claim, getPending, complete, getPinnedFactorId, revokeUserFactor, revokeScope };
}

module.exports = { ACTIVATION_SCOPES, createActivationProofService };

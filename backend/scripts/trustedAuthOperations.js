const { createClient } = require('@supabase/supabase-js');
const { createActivationProofService } = require('../services/activationProofService');

const activationProofService = createActivationProofService();

function createTrustedAuthAdmin() {
    const { SUPABASE_URL, SUPABASE_SECRET_KEY } = process.env;
    if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
        throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY in your local environment.');
    }
    return createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
        auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
    }).auth.admin;
}

class TrustedAuthError extends Error {}

async function loadAccount(admin, userId) {
    const { data, error } = await admin.getUserById(userId);
    if (error) throw error;
    if (!data?.user) throw new TrustedAuthError('Account not found.');
    const { data: factorData, error: factorError } = await admin.mfa.listFactors({ userId });
    if (factorError) throw factorError;
    return { user: data.user, factors: factorData?.factors || [] };
}

function verifiedTotp(factors) {
    return factors.filter(factor => factor.factor_type === 'totp' && factor.status === 'verified');
}

function accountStatus(user) {
    if (user.app_metadata?.confqual_access_approved === true) return 'approved';
    if (user.app_metadata?.confqual_mfa_setup_authorized === true) return 'setup_authorized';
    return 'needs_setup';
}

async function changeTrustedAuth(admin, { action, userId, factorId, confirmIdentity, activationService = activationProofService }) {
    const { user, factors } = await loadAccount(admin, userId);
    const status = accountStatus(user);
    if (action === 'setup' && await activationService.getPinnedFactorId(userId)) {
        throw new TrustedAuthError('A trusted authenticator is already bound to this account. Use recover only for a verified lost-factor recovery.');
    }
    if (action === 'setup' && status !== 'needs_setup') {
        throw new TrustedAuthError('Account is already approved or setup is already authorized. Use recover only for a verified lost-factor recovery.');
    }
    if (action === 'approve' && status === 'approved') {
        return 'Account is already approved; no changes made.';
    }
    if (action === 'approve' && status !== 'setup_authorized') {
        throw new TrustedAuthError('Authenticator setup has not been authorized for this account.');
    }

    const factor = action === 'approve' ? verifiedTotp(factors).find(item => item.id === factorId) : null;
    if (action === 'approve' && !factor) {
        throw new TrustedAuthError('The specified factor is not a verified TOTP factor for this user; no changes were made.');
    }
    await confirmIdentity(user, factor);

    // Recovery revokes both authorization records before deleting Auth factors.
    // Continue through all revocations if one provider call fails, then report
    // failure so the operator can retry; setup remains closed until cleanup ends.
    const recoveryFailures = [];
    if (action === 'recover') {
        try {
            await updateApproval(false, false, null);
        } catch (error) {
            recoveryFailures.push(error);
        }
        try {
            await activationService.revokeUserFactor(userId, 'operator_factor_recovery', { email: user.email || null });
        } catch (error) {
            recoveryFailures.push(error);
        }
    }
    if (action === 'setup' || action === 'recover') {
        for (const existingFactor of factors) {
            try {
                const { error } = await admin.mfa.deleteFactor({ userId, id: existingFactor.id });
                if (error) throw error;
            } catch (error) {
                if (action === 'setup') throw error;
                recoveryFailures.push(error);
            }
        }
    }

    if (action === 'setup') {
        await updateApproval(false, true, null);
        return 'Setup authorized and existing factors cleared. Supervise the user enrolling and verifying a fresh authenticator, then approve its verified factor.';
    }
    if (action === 'recover') {
        if (recoveryFailures.length) {
            throw new AggregateError(recoveryFailures, 'Could not revoke every trusted factor authorization. Retry recovery before authorizing setup.');
        }
        return 'Approval and setup authorization cleared; all remaining authenticator factors were removed. Verify the user again before authorizing replacement setup.';
    }

    await updateApproval(true, false, factor.id);
    return 'Access approved. The user should sign in again before opening the workspace.';

    async function updateApproval(approved, setupAuthorized, approvedFactorId) {
        const { error } = await admin.updateUserById(userId, {
            app_metadata: {
                ...(user.app_metadata || {}),
                confqual_access_approved: approved,
                confqual_mfa_setup_authorized: setupAuthorized,
                confqual_approved_totp_factor_id: approvedFactorId
            }
        });
        if (error) throw error;
    }
}

module.exports = { createTrustedAuthAdmin, loadAccount, verifiedTotp, accountStatus, changeTrustedAuth, TrustedAuthError };

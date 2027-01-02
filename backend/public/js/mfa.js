import { getSession, getSupabase, getWorkspaceAccount, needsMfa, sessionEnded, signOut } from './auth.js';

const description = document.getElementById('mfa-description');
const message = document.getElementById('mfa-message');
const enrollSection = document.getElementById('mfa-enroll');
const activationSection = document.getElementById('mfa-activation');
const activationForm = document.getElementById('mfa-activation-form');
const setupSection = document.getElementById('mfa-setup');
const form = document.getElementById('mfa-form');
const enrollButton = document.getElementById('mfa-enroll-btn');
let supabase;
let factorId;
let finishSignIn;

document.getElementById('mfa-signout').addEventListener('click', signOut);

const sessionIsGone = error => error.status === 401 || error.name === 'AuthSessionMissingError';

export async function initializeMfa(account, onVerified) {
    finishSignIn = onVerified;
    try {
        await initialize(account);
    } catch (error) {
        if (sessionIsGone(error)) return sessionEnded();
        description.textContent = 'Authenticator setup is unavailable.';
        message.textContent = error.message || 'Please try again later.';
    }
}

async function initialize(account) {
    const pinnedFactorId = account.approvedTotpFactorId;
    if (!pinnedFactorId && !account.trustedSetupApproved &&
        !account.selfServiceActivationPending && !account.mfaSetupAuthorized) {
        // The first authenticator needs no code. The server refuses if there was one before.
        const session = await getSession();
        const response = await fetch('/api/auth/activation/start', { method: 'POST', headers: { Authorization: `Bearer ${session.access_token}` } });
        if (response.ok) return initialize(await getWorkspaceAccount(session));
        const { error } = await response.json().catch(() => ({}));
        description.textContent = error || 'A one-time activation code is required to set up your authenticator.';
        activationSection.hidden = false;
        return;
    }
    if (!needsMfa(account) && account.mfaSetupAuthorized) {
        description.textContent = 'Your authenticator is verified. Workspace access is waiting for operator approval.';
        return;
    }

    supabase = await getSupabase();
    const { data, error } = await supabase.auth.mfa.listFactors();
    if (error) throw error;
    const verified = pinnedFactorId || account.trustedSetupApproved
        ? data.totp?.find(factor => factor.id === pinnedFactorId)
        : data.totp?.[0];
    if (verified) {
        factorId = verified.id;
        description.textContent = 'Enter the code from your authenticator app.';
        form.hidden = false;
        form.elements.code.focus();
    } else {
        if (pinnedFactorId || account.trustedSetupApproved) {
            description.textContent = 'The authenticator approved for this account is unavailable. Contact the operator to begin account recovery.';
            return;
        }
        if (!account.mfaSetupAuthorized) {
            description.textContent = 'No verified authenticator is available. Contact the operator to begin account recovery.';
            return;
        }
        description.textContent = 'Every account is protected with an authenticator app, such as Google Authenticator or Apple Passwords.';
        enrollSection.hidden = false;
    }
}

activationForm.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = activationForm.querySelector('button[type="submit"]');
    const proof = activationForm.elements.proof.value.trim();
    if (!proof) return;
    submit.disabled = true;
    message.textContent = '';
    try {
        const session = await getSession();
        if (!session) throw new Error('Sign in again to activate your account.');
        const response = await fetch('/api/auth/activation/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
            body: JSON.stringify({ proof })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || 'Activation code could not be accepted.');
        activationForm.reset();
        activationSection.hidden = true;
        const account = await getWorkspaceAccount(session);
        if (!account.selfServiceActivationPending) throw new Error('Activation could not be confirmed. Request a new code.');
        await initialize(account);
    } catch (error) {
        message.textContent = error.message || 'Activation failed';
    } finally {
        submit.disabled = false;
    }
});

enrollButton.addEventListener('click', async () => {
    enrollButton.disabled = true;
    message.textContent = '';
    try {
        const factors = await supabase.auth.mfa.listFactors();
        if (factors.error) throw factors.error;
        for (const factor of factors.data.all.filter(f => f.factor_type === 'totp' && f.status === 'unverified')) {
            const { error } = await supabase.auth.mfa.unenroll({ factorId: factor.id });
            if (error) throw error;
        }
        const { data, error } = await supabase.auth.mfa.enroll({ factorType: 'totp' });
        if (error) throw error;
        if (!data.totp?.qr_code?.startsWith('data:image/svg+xml')) {
            throw new Error('Authenticator setup code unavailable');
        }
        factorId = data.id;
        document.getElementById('mfa-qr').src = data.totp.qr_code;
        document.getElementById('mfa-secret').textContent = data.totp.secret;
        enrollSection.hidden = true;
        setupSection.hidden = false;
        form.hidden = false;
        description.textContent = 'Finish setting up your authenticator.';
        form.elements.code.focus();
    } catch (error) {
        message.textContent = error.message || 'Authenticator setup failed';
        enrollButton.disabled = false;
    }
});

form.addEventListener('submit', async (event) => {
    event.preventDefault();
    message.textContent = '';
    const code = form.elements.code.value.trim();
    if (!/^[0-9]{6}$/.test(code)) {
        message.textContent = 'Enter the six-digit code.';
        form.elements.code.focus();
        return;
    }
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
        const challenge = await supabase.auth.mfa.challenge({ factorId });
        if (challenge.error) throw challenge.error;
        const verified = await supabase.auth.mfa.verify({ factorId, challengeId: challenge.data.id, code });
        if (verified.error) throw verified.error;
        const session = await getSession();
        let account = await getWorkspaceAccount(session);
        if (account.selfServiceActivationPending) {
            const response = await fetch('/api/auth/activation/complete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
                body: JSON.stringify({ factorId })
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result.error || 'Authenticator activation could not be completed.');
            account = await getWorkspaceAccount(session);
        }
        if (account.selfServiceActivationPending || needsMfa(account)) {
            throw new Error('Verification did not approve this authenticator for the account. Try again.');
        }
        form.reset();
        setupSection.hidden = true;
        document.getElementById('mfa-qr').removeAttribute('src');
        document.getElementById('mfa-secret').textContent = '';
        if (!account.approvedFactorVerified && !account.trustedSetupApproved) {
            description.textContent = 'Your authenticator is verified. Workspace access is waiting for operator approval.';
            form.hidden = true;
            return;
        }
        await finishSignIn(session);
    } catch (error) {
        if (sessionIsGone(error)) return sessionEnded();
        message.textContent = error.message || 'Verification failed';
        form.elements.code.value = '';
        form.elements.code.focus();
    } finally {
        submit.disabled = false;
    }
});

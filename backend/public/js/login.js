import { getSupabase, getWorkspaceAccount } from './auth.js';

export function wireLogin(onSignedIn) {
    const form = document.getElementById('login-form');
    const message = document.getElementById('login-message');
    const submit = form.querySelector('button[type="submit"]');
    const signupForm = document.getElementById('signup-form');
    const signupMessage = document.getElementById('signup-message');

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        message.textContent = '';

        submit.disabled = true;

        try {
            const supabase = await getSupabase();
            const { data, error } = await supabase.auth.signInWithPassword({
                email: form.elements.email.value,
                password: form.elements.password.value
            });

            if (error) throw error;
            const account = await getWorkspaceAccount(data.session);
            form.reset();
            await onSignedIn(data.session, account);
        } catch (error) {
            message.textContent = error.message || 'Sign in failed';
        } finally {
            submit.disabled = false;
        }
    });

    signupForm.addEventListener('submit', async event => {
        event.preventDefault();
        signupMessage.textContent = '';
        const signupButton = signupForm.querySelector('button[type="submit"]');
        const email = signupForm.elements.email.value.trim();
        const password = signupForm.elements.password.value;
        if (password !== signupForm.elements.confirmPassword.value) {
            signupMessage.textContent = 'Passwords do not match.';
            return;
        }

        signupButton.disabled = true;
        try {
            const supabase = await getSupabase();
            const { data, error } = await supabase.auth.signUp({
                email,
                password,
                options: { emailRedirectTo: `${window.location.origin}/login.html` }
            });
            if (error) throw error;
            signupForm.reset();
            if (data.session) {
                const account = await getWorkspaceAccount(data.session);
                await onSignedIn(data.session, account);
                return;
            }
            signupMessage.textContent = 'If registration is enabled, check this email for a confirmation link. After confirming, ask your conference chair to invite this exact address before signing in.';
        } catch (error) {
            signupMessage.textContent = error.message || 'Account creation failed.';
        } finally {
            signupButton.disabled = false;
        }
    });

    submit.disabled = false;
    getSupabase().then(async supabase => {
        try {
            const session = await consumeAuthCallback(supabase, window.location.href, () => {
                window.history.replaceState(null, '', '/login.html');
            });
            if (!session) return;
            const account = await getWorkspaceAccount(session);
            await onSignedIn(session, account);
        } catch (error) {
            message.textContent = error.message || 'Email confirmation failed.';
        }
    }).catch(error => {
        message.textContent = error.message;
    });
}

export async function consumeAuthCallback(supabase, currentUrl, clearUrl) {
    const url = new URL(currentUrl);
    const fragment = new URLSearchParams(url.hash.slice(1));
    const hasCallback = url.searchParams.has('code') || url.searchParams.has('token_hash') ||
        fragment.has('access_token') || url.searchParams.has('error') || fragment.has('error');
    if (!hasCallback) return null;

    let result;
    const errorSource = fragment.has('error') ? fragment : url.searchParams;
    if (errorSource.has('error')) {
        const reason = errorSource.get('error_description') || errorSource.get('error');
        clearUrl();
        throw new Error(reason.replaceAll('+', ' '));
    }
    try {
        if (url.searchParams.has('code')) {
            result = await supabase.auth.exchangeCodeForSession(url.searchParams.get('code'));
        } else if (url.searchParams.has('token_hash') && url.searchParams.has('type')) {
            result = await supabase.auth.verifyOtp({
                token_hash: url.searchParams.get('token_hash'),
                type: url.searchParams.get('type')
            });
        } else if (fragment.has('access_token') && fragment.has('refresh_token')) {
            result = await supabase.auth.setSession({
                access_token: fragment.get('access_token'),
                refresh_token: fragment.get('refresh_token')
            });
        } else {
            throw new Error('Confirmation link is incomplete. Request a new email and try again.');
        }
    } finally {
        clearUrl();
    }
    if (result?.error) throw result.error;
    return result?.data?.session || null;
}

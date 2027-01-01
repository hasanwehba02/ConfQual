import { authMessage, getSupabase } from './auth.js';
import { markInvalid } from './a11y.js';
import { loadAiUsePolicy } from './aiUsePolicy.js';

// Left is signing in, right is signing up. The arrow keys work as in every set of tabs.
function wireSwitch() {
    const tabs = ['login', 'signup'].map(name => document.getElementById(`${name}-tab`));
    const panels = ['login', 'signup'].map(name => document.getElementById(`${name}-panel`));
    const choose = chosen => {
        document.getElementById('login-title').textContent = ['Sign in', 'Create an account'][chosen];
        tabs.forEach((tab, index) => {
            tab.ariaSelected = String(index === chosen);
            tab.tabIndex = index === chosen ? 0 : -1;
            panels[index].hidden = index !== chosen;
        });
    };
    tabs.forEach((tab, index) => {
        tab.addEventListener('click', () => choose(index));
        tab.addEventListener('keydown', event => {
            if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
            choose(1 - index);
            tabs[1 - index].focus();
        });
    });
}

export function wireLogin(openSession) {
    wireSwitch();
    const form = document.getElementById('login-form');
    const message = document.getElementById('login-message');
    const submit = form.querySelector('button[type="submit"]');
    const signupForm = document.getElementById('signup-form');
    const signupMessage = document.getElementById('signup-message');

    const policyDetails = signupForm.querySelector('details');
    policyDetails.addEventListener('toggle', () => {
        if (policyDetails.open) loadAiUsePolicy().catch(error => { signupMessage.textContent = error.message; });
    });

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
            form.reset();
            await openSession(data.session);
        } catch (error) {
            message.textContent = authMessage(error, 'Sign in failed');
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
            markInvalid(signupForm.elements.confirmPassword, signupMessage);
            return;
        }

        signupButton.disabled = true;
        try {
            const supabase = await getSupabase();
            const { data, error } = await supabase.auth.signUp({
                email,
                password,
                options: {
                    emailRedirectTo: `${window.location.origin}/login.html`,
                    data: { ai_use_policy_version: await loadAiUsePolicy() }
                }
            });
            if (error) throw error;
            signupForm.reset();
            if (data.session) {
                await openSession(data.session);
                return;
            }
            signupMessage.textContent = 'If registration is enabled, check this email for a confirmation link. After confirming, ask your conference chair to invite this exact address before signing in.';
        } catch (error) {
            signupMessage.textContent = authMessage(error, 'Account creation failed.');
        } finally {
            signupButton.disabled = false;
        }
    });

    submit.disabled = false;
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
        clearUrl();
        // The address is untrusted, so never show its text.
        throw new Error('Invalid or expired link. If you have not confirmed your account yet, create it again with the same email to get a new link.');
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

const nativeFetch = window.fetch.bind(window);
let clientPromise;
let supportToken = null;

const supportApiPath = url => url === '/api/analytics' || url.startsWith('/api/analytics/') ||
    url === '/api/settings' || url.startsWith('/api/settings/');

export function setSupportToken(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
        throw new Error('Enter a valid support grant token.');
    }
    supportToken = token;
}

export function clearSupportToken() {
    supportToken = null;
}

export async function getSupabase() {
    if (!clientPromise) {
        clientPromise = nativeFetch('/api/auth/config')
            .then(async (response) => {
                if (!response.ok) {
                    const body = await response.json().catch(() => ({}));
                    throw new Error(body.error || 'Authentication is not configured');
                }

                const config = await response.json();
                // Remove the session left behind by older releases of this app.
                const storageKey = `sb-${new URL(config.url).hostname.split('.')[0]}-auth-token`;
                try {
                    window.localStorage.removeItem(storageKey);
                } catch {
                    // The browser may already disallow access to local storage.
                }
                return window.supabase.createClient(config.url, config.publishableKey, {
                    auth: { persistSession: false, detectSessionInUrl: false }
                });
            });
    }

    return clientPromise;
}

export async function getSession() {
    const supabase = await getSupabase();
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    return data.session;
}

export async function getWorkspaceAccount(session) {
    const response = await nativeFetch('/api/auth/context', {
        headers: { Authorization: `Bearer ${session.access_token}` }
    });
    const account = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(account.error || 'Unable to verify workspace access');
    if (account.accessUnavailable) throw new Error('No active conference access. Ask your chair or administrator to set up your access.');
    return account;
}

export function needsMfa(account) {
    const verified = account.approvedFactorVerified === true ||
        (!account.selfServiceActivationPending && !account.trustedSetupApproved &&
            account.mfaSetupAuthorized && account.aal === 'aal2' && account.totpVerified === true);
    return (account.mfaSetupAuthorized || account.mfaRequired || ['admin', 'chair'].includes(account.role)) && !verified;
}

// A browser can restore an old document from its back/forward cache with memory intact.
window.addEventListener('pageshow', event => {
    if (event.persisted) window.location.reload();
});

export async function signOut() {
    clearSupportToken();
    const supabase = await getSupabase();
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
    window.location.replace('/login.html');
}

export function installAuthenticatedFetch() {
    window.fetch = async (input, init = {}) => {
        const url = typeof input === 'string' ? input : input.url;
        if (!url.startsWith('/api/') || url === '/api/auth/config') {
            return nativeFetch(input, init);
        }

        const session = await getSession();
        const headers = new window.Headers(
            init.headers || (input instanceof window.Request ? input.headers : undefined)
        );
        if (session?.access_token) {
            headers.set('Authorization', `Bearer ${session.access_token}`);
        }
        const method = (init.method || input.method || 'GET').toUpperCase();
        if (supportToken && supportApiPath(url) && ['GET', 'HEAD'].includes(method)) {
            headers.set('x-support-token', supportToken);
        }

        const response = await nativeFetch(input, { ...init, headers });
        if (response.status === 401 && window.location.pathname !== '/login.html') {
            window.location.replace('/login.html');
        }
        return response;
    };
}

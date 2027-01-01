const nativeFetch = window.fetch.bind(window);
let clientPromise;
let supportToken = null;
let leaving = false;
const SESSION_KEY = 'confqual-session';

// sessionStorage belongs to one tab: a reload keeps it, closing the tab drops it.
// shortcut: a duplicated tab copies the session, and if it sleeps through two refreshes the provider
// ends both; share rotated tokens between tabs if people hit this.
function tabStorage() {
    try {
        return window.sessionStorage;
    } catch {
        return undefined;
    }
}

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

// Pass persist: false where a session must not outlive the page, such as password recovery.
export async function getSupabase({ persist = true } = {}) {
    if (!clientPromise) {
        clientPromise = nativeFetch('/api/auth/config')
            .then(async (response) => {
                if (!response.ok) {
                    const body = await response.json().catch(() => ({}));
                    throw Object.assign(new Error(body.error || 'Authentication is not configured'), { status: response.status });
                }

                const config = await response.json();
                // Remove the session left behind by older releases of this app.
                const storageKey = `sb-${new URL(config.url).hostname.split('.')[0]}-auth-token`;
                try {
                    window.localStorage.removeItem(storageKey);
                } catch {
                    // The browser may already disallow access to local storage.
                }
                const storage = tabStorage();
                if (!persist) storage?.removeItem(SESSION_KEY);
                // Without explicit storage the client would persist to localStorage.
                return window.supabase.createClient(config.url, config.publishableKey, {
                    auth: { persistSession: Boolean(persist && storage), storage, storageKey: SESSION_KEY, detectSessionInUrl: false }
                });
            })
            .catch(error => {
                clientPromise = undefined;
                throw error;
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
    if (!response.ok) {
        throw Object.assign(new Error(account.error || 'Unable to verify workspace access'), { status: response.status });
    }
    if (account.accessUnavailable) {
        throw Object.assign(new Error('No active conference access. Ask your chair or administrator to set up your access.'), { status: 403 });
    }
    return account;
}

export function hasStoredSession() {
    return Boolean(tabStorage()?.getItem(SESSION_KEY));
}

// An outage or rate limit says nothing about the session, so it must not end it.
export function isTransient(error) {
    return !error.status || error.status === 429 || error.status >= 500;
}

export function authMessage(error, fallback) {
    if (error.status === 429) return 'Too many attempts. Wait a few minutes and try again. Email limits can last up to an hour.';
    if (error.code === 'signup_disabled') return 'New accounts on this site are by invitation only. Ask the person who runs your conference.';
    return error.message || fallback;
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

// Always forgets the session in this tab. Returns whether the provider confirmed it is revoked.
export async function forgetSession(scope) {
    clearSupportToken();
    try {
        const supabase = await getSupabase();
        const { error } = await supabase.auth.signOut({ scope });
        return !error;
    } catch {
        return false;
    } finally {
        tabStorage()?.removeItem(SESSION_KEY);
    }
}

async function leave(scope, reason) {
    if (leaving) return;
    leaving = true;
    const confirmed = await forgetSession(scope);
    const notice = reason || (confirmed ? '' : 'unconfirmed');
    window.location.replace(`/login.html${notice && `?reason=${notice}`}`);
}

export function signOut() {
    return leave('global');
}

export function sessionEnded() {
    return leave('local', 'expired');
}

export function installAuthenticatedFetch() {
    window.fetch = async (input, init = {}) => {
        const url = typeof input === 'string' ? input : input.url;
        if (!url.startsWith('/api/') || url === '/api/auth/config') {
            return nativeFetch(input, init);
        }

        let session;
        try {
            session = await getSession();
        } catch (error) {
            if (!isTransient(error)) await sessionEnded();
            throw error;
        }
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
            await sessionEnded();
        }
        return response;
    };
}

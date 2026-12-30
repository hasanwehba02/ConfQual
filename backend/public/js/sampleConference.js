// The sample conference lives in a workspace of its own on the server. This tab asks for it with a
// header until the person leaves it.
const KEY = 'confqual-sample';
// These open or change real conferences, which the sample promises not to touch.
const realData = ['chair-portal-btn', 'reviewer-portal-btn', 'author-portal-btn', 'shared-conferences-btn',
    'conference-setup-btn', 'members-btn', 'support-access-btn', 'upload-btn', 'reset-btn'];

const inSample = () => window.sessionStorage.getItem(KEY) === '1';

function show(on) {
    if (on) window.sessionStorage.setItem(KEY, '1');
    else window.sessionStorage.removeItem(KEY);
    window.location.assign('/');
}

function askForSample() {
    const next = window.fetch;
    window.fetch = async (input, init = {}) => {
        if (typeof input !== 'string' || !/^\/api\/(analytics|settings)\b/.test(input)) return next(input, init);
        const headers = new window.Headers(init.headers);
        headers.set('x-confqual-sample', '1');
        const response = await next(input, { ...init, headers });
        // The sample was removed, or belongs to someone who used this tab before.
        if (response.status === 404 && (await response.clone().json().catch(() => null))?.code === 'sample_missing') show(false);
        return response;
    };
}

// Has to run before the first request for data.
export function wireSampleConference({ canCreate }) {
    const banner = document.getElementById('sample-banner');
    const status = document.getElementById('sample-status');
    const open = document.getElementById('sample-open-btn');
    const menu = document.getElementById('sample-menu-btn');
    const start = [open, menu];
    const active = inSample();
    if (active) askForSample();
    banner.hidden = !active;
    for (const button of start) button.hidden = active || !canCreate;
    document.getElementById('sample-offer').hidden = active || !canCreate;
    document.getElementById('sample-reset-btn').hidden = !canCreate;
    if (active) for (const id of realData) document.getElementById(id).hidden = true;

    async function create(event) {
        const button = event.currentTarget;
        button.disabled = true;
        status.textContent = 'Preparing the sample conference. This takes a few seconds…';
        try {
            const response = await fetch('/api/analytics/sample-conference', { method: 'POST' });
            if (!response.ok) throw new Error((await response.json().catch(() => null))?.error);
            show(true);
        } catch (error) {
            status.textContent = error.message || 'The sample conference could not be prepared. Try again.';
            button.disabled = false;
        }
    }
    for (const button of [...start, document.getElementById('sample-reset-btn')]) button.addEventListener('click', create);
    document.getElementById('sample-leave-btn').addEventListener('click', () => show(false));
}


import { clearSupportToken, setSupportToken, signOut } from './auth.js';

export function wireSupportPortal() {
    const form = document.getElementById('support-access-form');
    const status = document.getElementById('support-access-status');
    const result = document.getElementById('support-access-result');

    document.getElementById('support-signout').addEventListener('click', async () => {
        clearSupportToken();
        await signOut();
    });

    form.addEventListener('submit', async event => {
        event.preventDefault();
        const submit = form.querySelector('button[type="submit"]');
        const token = form.elements.token.value.trim();
        const endpoint = form.elements.scope.value === 'settings:read'
            ? '/api/settings'
            : '/api/analytics/conferences';
        submit.disabled = true;
        status.textContent = '';
        result.hidden = true;
        result.textContent = '';
        try {
            setSupportToken(token);
            form.reset();
            const response = await fetch(endpoint);
            const body = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw new Error(body.error || 'Support access could not be verified. Check the token and its scope.');
            }
            result.textContent = JSON.stringify(body, null, 2);
            result.hidden = false;
            status.textContent = 'Authorized read completed. The grant remains temporary and read-only.';
        } catch (error) {
            clearSupportToken();
            status.textContent = error.message || 'Support access could not be verified.';
        } finally {
            form.reset();
            submit.disabled = false;
        }
    });
}

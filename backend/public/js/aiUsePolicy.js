let policy;

// The text comes from the server, so what a person reads always matches the version that is recorded.
export async function loadAiUsePolicy() {
    policy ??= window.fetch('/api/auth/ai-use-policy').then(response => {
        if (!response.ok) throw new Error('The AI-use policy could not be loaded. Try again.');
        return response.json();
    }).catch(error => { policy = undefined; throw error; });
    const { points, version } = await policy;
    for (const list of document.querySelectorAll('[data-ai-policy]')) {
        list.replaceChildren(...points.map(point => Object.assign(document.createElement('li'), { textContent: point })));
    }
    return version;
}

export async function askForAiUsePolicy(onAccepted) {
    const message = document.getElementById('policy-message');
    const button = document.getElementById('policy-accept');
    const attempt = async task => {
        message.textContent = '';
        button.disabled = true;
        try {
            await task();
        } catch (error) {
            message.textContent = error.message;
        } finally {
            button.disabled = false;
        }
    };
    let shown = false;
    const show = async () => { await loadAiUsePolicy(); shown = true; button.textContent = 'Accept and continue'; };
    button.textContent = 'Load the policy';
    button.onclick = () => attempt(async () => {
        if (!shown) return show();
        const response = await window.fetch('/api/auth/ai-use-policy', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: await loadAiUsePolicy() })
        });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Your answer could not be saved. Try again.');
        await onAccepted();
    });
    await attempt(show);
}

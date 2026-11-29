let activeEdition;
let timer;
let requestVersion = 0;
let lastStatus;

function renderSentiment(data, edition) {
    const panel = document.getElementById('local-sentiment');
    const notice = document.getElementById('sentiment-notice');
    if (!panel || !notice) return;
    const status = document.getElementById('local-sentiment-status');
    const toggle = document.getElementById('toggle-local-sentiment');
    const retry = document.getElementById('retry-local-sentiment');
    panel.classList.toggle('hidden', !data?.permitted);
    notice.classList.add('hidden');
    if (!data?.permitted) return;

    const messages = {
        idle: 'Analysis has not run for this edition.',
        running: 'Analyzing reviews locally.',
        done: `Analysis finished. ${data.reviewed} reviews checked and ${data.abstained} without a score in the last run.`,
        fallback: 'The primary model was unavailable. ConfQual used local text rules.',
        error: 'Local analysis failed. Existing results were preserved.',
        interrupted: 'Analysis was interrupted. You can retry it.'
    };
    const fallbackCount = data.fallback_reviews > 0 ? ` Local fallback evaluated ${data.fallback_reviews} reviews.` : '';
    status.textContent = data.enabled ? `${messages[data.status]}${fallbackCount}` : 'Analysis is disabled for this edition.';
    if (data.enabled && ['fallback', 'error', 'interrupted'].includes(data.status)) {
        notice.textContent = `${messages[data.status]} Open Settings to retry.`;
        notice.classList.remove('hidden');
    }
    toggle.textContent = data.enabled ? 'Disable' : 'Enable';
    retry.textContent = data.status === 'idle' ? 'Analyze reviews' : 'Retry analysis';
    retry.disabled = !data.enabled || data.status === 'running';

    async function update(suffix, options) {
        retry.disabled = true;
        toggle.disabled = true;
        try {
            await refreshSentiment(edition, suffix, options);
            if (String(activeEdition) === String(edition)) window.loadDashboardData?.();
        } catch (error) {
            if (String(activeEdition) !== String(edition)) return;
            retry.disabled = !data.enabled || data.status === 'running';
            status.textContent = error.message;
        } finally {
            toggle.disabled = false;
        }
    }
    toggle.onclick = () => update('', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !data.enabled })
    });
    retry.onclick = () => update('/retry', { method: 'POST' });
    if (data.status === 'running') {
        timer = setTimeout(() => refreshSentiment(edition).catch(() => {}), 3000);
    }
}

async function refreshSentiment(edition, suffix = '', options) {
    clearTimeout(timer);
    const version = ++requestVersion;
    const response = await fetch(`/api/analytics/local-sentiment${suffix}?conferenceId=${encodeURIComponent(edition)}`, options);
    if (!response.ok) throw new Error('Local sentiment status could not be updated. Try again.');
    const data = await response.json();
    if (version !== requestVersion || String(activeEdition) !== String(edition)) return;
    const finished = !options && lastStatus === 'running' && ['done', 'fallback'].includes(data.status);
    lastStatus = data.status;
    renderSentiment(data, edition);
    if (finished) window.loadDashboardData?.();
}

export function showSentimentStatus(edition) {
    if (String(activeEdition) !== String(edition)) {
        lastStatus = null;
        renderSentiment(null, edition);
    }
    activeEdition = edition;
    if (edition) refreshSentiment(edition).catch(() => {});
    else clearTimeout(timer);
}

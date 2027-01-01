import { createPortalDialog } from './portalDialog.js';
import { loadConferences } from './conferences.js';

export function wireRecordsView() {
    const get = id => document.getElementById(id);
    const status = get('records-status');
    const conference = get('records-conference');
    const actions = get('records-actions');
    const archive = get('records-archive');
    const analytics = get('records-analytics');
    const { send, run, openFrom, download } = createPortalDialog(get('records-dialog'), status);
    const base = () => `/drafts/${encodeURIComponent(conference.value)}`;
    let archived;
    let shown;

    function show(state) {
        archived = state.archived;
        get('records-state').textContent = archived
            ? `Archived on ${new Date(state.history[0].archived_at).toLocaleString()}. Nothing can be changed.` : 'This conference is open.';
        archive.textContent = archived ? 'Reopen conference' : 'Archive conference';
        actions.hidden = false;
    }

    function showAnalytics(state) {
        shown = state.shown;
        get('records-analytics-state').textContent = shown
            ? `${shown.papers} ${shown.papers === 1 ? 'paper' : 'papers'} shown, as of ${new Date(shown.updated_at).toLocaleString()}.` : 'Not shown in the analytics yet.';
        analytics.textContent = shown ? 'Update analytics' : 'Show in analytics';
    }

    async function loadConference() {
        actions.hidden = true;
        if (conference.value) {
            showAnalytics(await send(`${base()}/analytics`));
            show(await send(`${base()}/archive`));
        } else status.textContent = 'Only the lead chair can use these actions.';
    }

    openFrom('chair-portal-dialog', 'Analytics, archive and export', async () => {
        actions.hidden = true;
        const rows = (await send('/native-chair/conferences')).filter(row => row.role === 'lead_chair');
        conference.replaceChildren(...rows.map(row => new window.Option(`${row.name} (${row.year})`, row.draft_id)));
        const preferred = get('chair-conference').value;
        if (rows.some(row => row.draft_id === preferred)) conference.value = preferred;
        await loadConference();
    });
    conference.addEventListener('change', () => void run(loadConference));
    analytics.addEventListener('click', () => void run(async () => {
        if (shown && !window.confirm('Update the analytics? This replaces the records shown now, with their action items, changed decisions, and notes about single papers and people. Thresholds and general notes stay.')) return;
        const result = await send(`${base()}/analytics`, 'POST');
        showAnalytics(result);
        await loadConferences();
        status.textContent = `Analytics updated.${result.leftOut ? ` ${result.leftOut} ${result.leftOut === 1 ? 'paper was' : 'papers were'} left out.` : ''} Choose the conference in the analytics to open it.`;
    }));
    archive.addEventListener('click', () => void run(async () => {
        if (!archived && !window.confirm('Archive this conference? Nobody can submit, review, decide or change it until you reopen it.')) return;
        show(await send(`${base()}/${archived ? 'reopen' : 'archive'}`, 'POST'));
        status.textContent = archived ? 'Conference archived.' : 'Conference reopened.';
    }));
    get('records-export').addEventListener('click', () => void run(async () => {
        status.textContent = 'Preparing the export…';
        await download(`${base()}/export`, 'conference-export.tar');
        status.textContent = 'Export downloaded.';
    }));
}

import { createPortalDialog } from './portalDialog.js';

export function wireRecordsView() {
    const get = id => document.getElementById(id);
    const status = get('records-status');
    const conference = get('records-conference');
    const actions = get('records-actions');
    const archive = get('records-archive');
    const { send, run, openFrom, download } = createPortalDialog(get('records-dialog'), status);
    const base = () => `/drafts/${encodeURIComponent(conference.value)}`;
    let archived;

    function show(state) {
        archived = state.archived;
        get('records-state').textContent = archived
            ? `Archived on ${new Date(state.history[0].archived_at).toLocaleString()}. Nothing can be changed.` : 'This conference is open.';
        archive.textContent = archived ? 'Reopen conference' : 'Archive conference';
        actions.hidden = false;
    }

    async function loadConference() {
        actions.hidden = true;
        if (conference.value) show(await send(`${base()}/archive`));
        else status.textContent = 'Only the lead chair can archive or export a conference.';
    }

    openFrom('chair-portal-dialog', 'Archive and export', async () => {
        actions.hidden = true;
        const rows = (await send('/native-chair/conferences')).filter(row => row.role === 'lead_chair');
        conference.replaceChildren(...rows.map(row => new window.Option(`${row.name} (${row.year})`, row.draft_id)));
        const preferred = get('chair-conference').value;
        if (rows.some(row => row.draft_id === preferred)) conference.value = preferred;
        await loadConference();
    });
    conference.addEventListener('change', () => void run(loadConference));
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

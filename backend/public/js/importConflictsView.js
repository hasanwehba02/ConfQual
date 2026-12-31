import { createPortalDialog, actionButton } from './portalDialog.js';
import { el, prose } from './decisionDom.js';

function describe({ sheet, row, member, submissions }) {
    const place = [sheet ? `sheet “${sheet}”` : 'row not recorded', row && `row ${row}`, member && `person or member number ${member}`].filter(Boolean).join(', ');
    const papers = !submissions ? 'could concern any submission'
        : `submission ${submissions.slice(0, 10).map(number => `#${number}`).join(', ')}${submissions.length > 10 ? ` and ${submissions.length - 10} more` : ''}`;
    return `${papers}: ${place}`;
}

export function wireImportConflictsView() {
    const get = id => document.getElementById(id);
    const status = get('import-conflicts-status');
    const conference = get('import-conflicts-conference');
    const form = get('import-conflicts-form');
    const openList = get('import-conflicts-open');
    const answered = get('import-conflicts-answered');
    const { send, run, openFrom } = createPortalDialog(get('import-conflicts-dialog'), status);
    const base = () => `/native-chair/${encodeURIComponent(conference.value)}/import-conflicts`;

    async function load(done = '') {
        form.hidden = true;
        openList.replaceChildren();
        answered.replaceChildren();
        if (!conference.value) { status.textContent = 'You chair no published conference.'; return; }
        const { entries, more, forOtherChairs } = await send(base());
        const open = entries.filter(entry => !entry.answer);
        form.hidden = !open.length;
        form.reset();
        for (const entry of open) {
            const label = Object.assign(el('label', describe(entry)), { className: 'checkbox-label' });
            const box = Object.assign(document.createElement('input'), { type: 'checkbox', value: entry.id });
            label.prepend(box);
            const item = el('li');
            item.append(label);
            openList.append(item);
        }
        for (const { answer, ...entry } of entries.filter(row => row.answer)) {
            const item = el('li');
            const verdict = answer.emails ? `Named: ${answer.emails.join(', ')}`
                : answer.waiting ? 'Nobody here. A second chair has to confirm this before the paper opens.' : 'Nobody here, confirmed by a second chair';
            item.append(el('p', describe(entry)), el('p', `${verdict} (${answer.mine ? 'you' : 'another chair'}, ${new Date(answer.answeredAt).toLocaleString()})`));
            if (answer.reason) item.append(prose(answer.reason));
            if (answer.waiting && !answer.mine) item.append(actionButton('Confirm nobody', () => void run(async () => {
                await send(`${base()}/answers/${answer.id}/confirmation`, 'POST');
                await load('Confirmed.');
            })));
            item.append(actionButton('Undo', () => void run(async () => {
                if (!window.confirm('Undo this answer? The paper closes again for every chair and reviewer until it is answered.')) return;
                await send(`${base()}/answers/${answer.id}`, 'DELETE');
                await load('Answer undone.');
            })));
            answered.append(item);
        }
        const notes = [done, !entries.length && 'No imported conflict is waiting for an answer.', more && `${more} more are shown once these are answered.`,
            forOtherChairs && `${forOtherChairs} ${forOtherChairs === 1 ? 'entry concerns' : 'entries concern'} a paper you have a conflict with. Another chair has to answer.`];
        status.textContent = notes.filter(Boolean).join(' ');
    }

    openFrom('chair-portal-dialog', 'Unnamed imported conflicts', async () => {
        const rows = await send('/native-chair/conferences');
        conference.replaceChildren(...rows.map(row => new window.Option(`${row.name} (${row.year})`, row.draft_id)));
        const preferred = get('chair-conference').value;
        if (rows.some(row => row.draft_id === preferred)) conference.value = preferred;
        await load();
    });
    conference.addEventListener('change', () => void run(() => load()));
    form.addEventListener('submit', event => {
        event.preventDefault();
        const nobody = event.submitter?.value === 'nobody';
        void run(async () => {
            const entries = [...openList.querySelectorAll('input:checked')].map(box => box.value);
            const emails = nobody ? null : form.elements.emails.value.split(/[\s,;]+/).filter(Boolean);
            await send(`${base()}/answers`, 'POST', { entries, emails, reason: form.elements.reason.value });
            await load(nobody ? 'Saved. A second chair has to confirm it.' : 'Saved.');
        });
    });
}

import { markInvalid } from './a11y.js';
import { actionButton, createPortalDialog } from './portalDialog.js';

const bidNames = { want: 'wants to review it', can: 'can review it', avoid: 'would rather not' };
const get = id => document.getElementById(id);
const item = (text, ...children) => {
    const node = document.createElement('li');
    node.append(text, ...children);
    return node;
};

export function wireOperationsView() {
    const status = get('operations-status');
    const conference = get('operations-conference');
    const papers = get('operations-papers');
    const registration = get('operations-registration');
    const registerForm = get('operations-register-form');
    const settings = get('operations-settings-form');
    const attendees = get('operations-attendees');
    const chairArea = get('operations-chair');
    const { send, run, openFrom, download } = createPortalDialog(get('operations-dialog'), status);
    const draft = () => encodeURIComponent(conference.value);
    let chaired = new Set();

    const versionButtons = (paper, base) => paper.versions.map(({ version, uploaded_at: at }) => {
        const button = actionButton(`Version ${version}`, () => void run(() => download(`${base}/${paper.submission_id}/${version}`, `camera-ready-${version}.pdf`)));
        button.setAttribute('aria-label', `Download ${paper.title}, version ${version}, uploaded ${new Date(at).toLocaleString()}`);
        return button;
    });

    function paperItem(paper) {
        const base = `/native-camera-ready/${draft()}`;
        const entry = item(`${paper.title}${paper.eligible ? ' ' : ' · No longer accepted '}`, ...versionButtons(paper, base));
        if (!paper.can_upload || !paper.eligible) return entry;
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'application/pdf';
        label.append(`New final PDF for ${paper.title} (maximum 10 MiB) `, input);
        const upload = actionButton('Upload', () => void run(async () => {
            if (!input.files[0]) {
                markInvalid(input, status);
                throw new Error('Choose a PDF first.');
            }
            const body = new FormData();
            body.append('version', String(paper.versions[0]?.version ?? 0));
            body.append('file', input.files[0]);
            const saved = await send(`${base}/${paper.submission_id}`, 'POST', body);
            await loadConference();
            status.textContent = `Version ${saved.version} uploaded.`;
        }));
        upload.ariaLabel = `Upload final PDF for ${paper.title}`;
        entry.append(label, upload);
        return entry;
    }

    function showRegistration(state) {
        registerForm.hidden = Boolean(state.mine) || !state.is_open || state.full;
        registration.replaceChildren(state.mine ? `You are registered as ${state.mine.name}. `
            : !state.is_open ? 'Registration is not open.' : state.full ? 'This conference is full.' : 'Registration is open.');
        if (state.mine) registration.append(actionButton('Cancel registration', () => void run(async () => {
            if (!window.confirm('Cancel your registration? Your place goes to someone else.')) return;
            await send(`/native-registration/${draft()}`, 'DELETE');
            await loadConference();
            status.textContent = 'Registration cancelled.';
        })));
    }

    function showChair(cameraReady, state) {
        get('operations-camera-ready').replaceChildren(...cameraReady.map(paper =>
            item(`${paper.title}${paper.versions.length ? ' ' : ' · Not uploaded yet'}`, ...versionButtons(paper, `/native-chair/${draft()}/camera-ready`))));
        if (!settings.hasAttribute('data-dirty')) {
            settings.elements.capacity.value = state.capacity ?? '';
            settings.elements.isOpen.checked = state.is_open;
        }
        get('operations-count').textContent = `${state.count} registered${state.capacity ? ` of ${state.capacity}` : ''}.`;
        attendees.replaceChildren(...state.attendees.map(person => item(`${person.name} (${person.email})`)));
    }

    async function loadConference() {
        chairArea.hidden = registerForm.hidden = true;
        papers.replaceChildren();
        registration.replaceChildren();
        if (!conference.value) {
            status.textContent = 'You are not part of a published conference yet.';
            return;
        }
        const own = await send(`/native-camera-ready/${draft()}`);
        papers.replaceChildren(...own.map(paperItem));
        if (!own.length) papers.textContent = 'You have no accepted papers here.';
        showRegistration(await send(`/native-registration/${draft()}`));
        if (!chaired.has(conference.value)) return;
        showChair(await send(`/native-chair/${draft()}/camera-ready`), await send(`/native-chair/${draft()}/registration`));
        chairArea.hidden = false;
    }

    for (const host of ['chair-portal-dialog', 'reviewer-portal-dialog', 'author-portal-dialog']) {
        openFrom(host, 'Final papers and registration', async () => {
            const rows = await send('/native-operations');
            chaired = new Set(host === 'chair-portal-dialog' ? rows.filter(row => row.is_chair).map(row => row.draft_id) : []);
            conference.replaceChildren(...rows.map(row => new window.Option(`${row.name} (${row.year})`, row.draft_id)));
            const preferred = host === 'chair-portal-dialog' && get('chair-conference').value;
            if (rows.some(row => row.draft_id === preferred)) conference.value = preferred;
            await loadConference();
        });
    }
    conference.addEventListener('change', () => void run(loadConference));
    registerForm.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            await send(`/native-registration/${draft()}`, 'POST', { name: registerForm.elements.name.value });
            registerForm.reset();
            await loadConference();
            status.textContent = 'You are registered.';
        });
    });
    settings.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            await send(`/native-chair/${draft()}/registration`, 'PUT',
                { capacity: Number(settings.elements.capacity.value), isOpen: settings.elements.isOpen.checked });
            settings.removeAttribute('data-dirty');
            await loadConference();
            status.textContent = 'Registration settings saved.';
        });
    });
}

export function wireSuggestionsView() {
    const status = get('suggestions-status');
    const form = get('suggestions-form');
    const list = get('suggestions-list');
    const unmet = get('suggestions-unmet');
    const apply = get('suggestions-apply');
    const { send, run, openFrom } = createPortalDialog(get('suggestions-dialog'), status);
    let path;
    let maxPerReviewer;

    function clear() {
        list.replaceChildren();
        unmet.replaceChildren();
        apply.hidden = true;
    }
    openFrom('chair-portal-dialog', 'Suggest reviewers', async () => {
        clear();
        if (!get('chair-conference').value) throw new Error('Choose a conference first.');
    });
    form.addEventListener('change', clear);
    form.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            clear();
            path = `/native-chair/${encodeURIComponent(get('chair-conference').value)}/reviewers/${form.elements.track.value}/suggestions`;
            maxPerReviewer = Number(form.elements.maxPerReviewer.value);
            const result = await send(path, 'POST', { reviewersPerPaper: Number(form.elements.reviewersPerPaper.value), maxPerReviewer });
            list.replaceChildren(...result.suggestions.map(row => {
                const label = document.createElement('label');
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.checked = true;
                box.dataset.submissionId = row.submission_id;
                box.dataset.appointmentId = row.appointment_id;
                label.append(box, ` ${row.title} → ${row.email}. ${row.reason} Bid: ${bidNames[row.bid] ?? 'none'}. Expertise: ${row.expertise || 'not given'}`);
                return item(label);
            }));
            unmet.replaceChildren(...result.unmet.map(row => item(`${row.title} still needs ${row.missing} reviewer${row.missing === 1 ? '' : 's'}. ${row.reason}`)));
            apply.hidden = !result.suggestions.length;
            status.textContent = `${result.suggestions.length ? 'Nothing is assigned yet. Untick what you do not want, then confirm.' : 'There is nothing to suggest.'}${
                result.on_hold ? ` Left out because of an imported record: ${result.on_hold}.` : ''}`;
        });
    });
    apply.addEventListener('click', () => void run(async () => {
        const assignments = [...list.querySelectorAll('input:checked')].map(({ dataset }) => ({ submissionId: dataset.submissionId, appointmentId: dataset.appointmentId }));
        if (!assignments.length) throw new Error('Tick at least one suggestion.');
        if (!window.confirm(`Assign ${assignments.length} review${assignments.length === 1 ? '' : 's'}?`)) return;
        const result = await send(`${path}/apply`, 'POST', { maxPerReviewer, assignments });
        clear();
        window.dispatchEvent(new CustomEvent('reviewers-assigned'));
        status.textContent = `${result.assigned} review${result.assigned === 1 ? '' : 's'} assigned.`;
    }));
}

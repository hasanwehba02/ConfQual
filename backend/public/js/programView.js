const root = '/api/conference-access';

const when = row => {
    const [date, start] = row.starts_local.split('T');
    const [endDate, end] = row.ends_local.split('T');
    return `${date} ${start}–${endDate === date ? '' : `${endDate} `}${end}`;
};

function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function programCsv(program) {
    const header = ['Session', 'Room', 'Session chair', 'Session start', 'Session end', 'Paper', 'Authors', 'Presenter',
        'Start', 'End', 'Time zone', 'Start (UTC)', 'End (UTC)'];
    const rows = program.sessions.flatMap(session => (session.papers.length ? session.papers : [null]).map(paper => [
        session.title, session.room, session.session_chair, session.starts_local, session.ends_local,
        paper?.title, paper?.authors.join('; '), paper?.presenter, (paper ?? session).starts_local, (paper ?? session).ends_local,
        program.time_zone, (paper ?? session).starts_at, (paper ?? session).ends_at
    ]));
    return '\uFEFF' + [header, ...rows].map(row => row.map(window.csvCell).join(',')).join('\r\n') + '\r\n';
}

function save(content, type, extension) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `conference-program.${extension}`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderProgram(container, program) {
    container.replaceChildren(element('p', `All times are in the ${program.time_zone} time zone.`));
    for (const session of program.sessions) {
        const papers = document.createElement('ul');
        for (const paper of session.papers) {
            papers.append(element('li', `${when(paper)} · ${paper.title} · ${paper.authors.join(', ')} · Presenter: ${paper.presenter}`));
        }
        container.append(element('h4', session.title), element('p', [when(session), session.room,
            session.session_chair && `Session chair: ${session.session_chair}`].filter(Boolean).join(' · ')), papers);
    }
}

export function wireProgramView() {
    const get = id => document.getElementById(id);
    const dialog = get('program-dialog');
    const status = get('program-status');
    const conference = get('program-conference');
    const editor = get('program-editor');
    const rooms = get('program-rooms');
    const schedule = get('program-schedule');
    const roomForm = get('program-room-form');
    const sessionForm = get('program-session-form');
    const slotForm = get('program-slot-form');
    const preview = get('program-preview');
    const publish = get('program-publish');
    const published = get('program-published');
    const downloads = get('program-downloads');
    let session;
    let busy = false;
    let chairs = new Set();
    let state;
    let current;

    async function send(path, method = 'GET', body) {
        const signal = session.signal;
        const response = await fetch(root + path, { signal, method,
            ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
        const data = response.status === 204 ? null : await response.json();
        signal.throwIfAborted();
        if (!response.ok) throw Object.assign(new Error(data?.error || 'Program request failed.'), { status: response.status, field: data?.field });
        return data;
    }
    const base = () => `/native-chair/${encodeURIComponent(conference.value)}/program`;

    function clearError(form) {
        get(`${form.id}-error`)?.remove();
        for (const input of form.elements) {
            input.removeAttribute('aria-invalid');
            input.removeAttribute('aria-describedby');
        }
    }

    // Puts the server's message beside the field it names, and moves focus there.
    function showError(form, error) {
        const input = form?.elements[error.field];
        if (!input) {
            status.textContent = error.message;
            return;
        }
        const note = element('p', error.message, 'text-danger');
        note.id = `${form.id}-error`;
        note.setAttribute('role', 'alert');
        input.closest('label').after(note);
        input.setAttribute('aria-invalid', 'true');
        input.setAttribute('aria-describedby', note.id);
        input.focus();
    }

    async function run(task, form) {
        if (busy) return;
        const active = session;
        busy = true;
        status.textContent = 'Working…';
        if (form) clearError(form);
        try {
            await task();
            if (active === session && status.textContent === 'Working…') status.textContent = '';
        } catch (error) {
            if (active === session) status.textContent = '';
            if (!active.signal.aborted) showError(form, error);
        } finally {
            if (active === session) busy = false;
        }
    }

    function action(label, name, task, form) {
        const button = element('button', label, 'btn btn-sm');
        button.type = 'button';
        button.setAttribute('aria-label', `${label} ${name}`);
        button.addEventListener('click', () => void run(task, form));
        return button;
    }

    // Editing replaces what is typed in the form, so it asks first.
    function editAction(name, form, task) {
        const button = action('Edit', name, task);
        button.dataset.discards = form.id;
        return button;
    }

    const remove = (kind, row, name, form) => action('Remove', name, async () => {
        if (!window.confirm(`Remove ${name} from the program draft?`)) return;
        await send(`${base()}/${kind}/${row.id}`, 'DELETE');
        await loadEditor();
        status.textContent = `Removed ${name}.`;
    }, form);

    function edit(form, row, values) {
        stopEditing(form);
        form.dataset.itemId = row.id;
        if (form === slotForm) {
            fillPapers(row);
            form.elements.submissionId.value = row.submission_id;
            fillPresenters();
        }
        for (const [name, value] of Object.entries(values)) form.elements[name].value = value;
        form.querySelector('[type="submit"]').textContent = 'Save changes';
        form.querySelector('[type="reset"]').hidden = false;
        form.elements[0].focus();
    }

    function stopEditing(form) {
        clearError(form);
        delete form.dataset.itemId;
        form.querySelector('[type="submit"]').textContent = form === sessionForm ? 'Add session' : 'Schedule paper';
        form.querySelector('[type="reset"]').hidden = true;
        if (form === slotForm && state) fillPapers();
    }

    function fillPresenters() {
        const paper = state.papers.find(row => row.id === slotForm.elements.submissionId.value);
        slotForm.elements.presenter.replaceChildren(...(paper ? ['Submitting author', ...paper.coauthors] : [])
            .map((name, index) => new window.Option(name, index)));
        get('program-author-contact').textContent = paper?.author_email
            ? `Submissions record only the submitting author’s email: ${paper.author_email}` : '';
    }

    function fillPapers(editing) {
        const scheduled = new Set(state.sessions.flatMap(row => row.slots).map(slot => slot.submission_id));
        const papers = state.papers.filter(paper => !scheduled.has(paper.id) || paper.id === editing?.submission_id);
        const { presenter } = slotForm.elements;
        const chosen = presenter.value;
        refill(slotForm.elements.submissionId, [
            new window.Option(papers.length ? 'Choose a paper' : 'No accepted papers left to schedule', ''),
            ...papers.map(paper => new window.Option(paper.title, paper.id))]);
        fillPresenters();
        if ([...presenter.options].some(option => option.value === chosen)) presenter.value = chosen;
    }

    // Rebuilds a list without losing the choice already made in it.
    function refill(select, options) {
        const chosen = select.value;
        select.replaceChildren(...options);
        if (options.some(option => option.value === chosen)) select.value = chosen;
    }

    // Keeps what is typed in the forms. A form is reset only once its own save succeeds.
    async function loadEditor() {
        preview.replaceChildren();
        publish.hidden = true;
        state = await send(base());
        get('program-time-zone').textContent = `Enter all times in the conference time zone, ${state.time_zone}.`;
        rooms.replaceChildren(...state.rooms.map(room => {
            const item = element('li', `${room.name} `);
            item.append(remove('rooms', room, room.name, roomForm));
            return item;
        }));
        refill(sessionForm.elements.roomId, [new window.Option('Choose a room', ''), ...state.rooms.map(room => new window.Option(room.name, String(room.id)))]);
        refill(slotForm.elements.sessionId, [new window.Option('Choose a session', ''),
            ...state.sessions.map(row => new window.Option(`${row.title} (${when(row)})`, String(row.id)))]);
        const slots = state.sessions.flatMap(row => row.slots);
        for (const [form, rows] of [[sessionForm, state.sessions], [slotForm, slots]]) {
            if (form.dataset.itemId && !rows.some(row => String(row.id) === form.dataset.itemId)) form.reset();
        }
        fillPapers(slots.find(slot => String(slot.id) === slotForm.dataset.itemId));
        schedule.replaceChildren();
        for (const row of state.sessions) {
            const item = element('li', `${row.title} · ${when(row)} · ${row.room}${row.chair_name ? ` · Session chair: ${row.chair_name}` : ''} `);
            item.append(editAction(row.title, sessionForm, () => edit(sessionForm, row, { title: row.title, roomId: row.room_id,
                chairName: row.chair_name, startsAt: row.starts_local, endsAt: row.ends_local })), ' ', remove('sessions', row, row.title));
            const list = document.createElement('ul');
            for (const slot of row.slots) {
                const entry = element('li', `${when(slot)} · ${slot.title}${slot.withheld ? '' : ` · Presenter: ${slot.presenter_name}`} `);
                list.append(entry);
                if (slot.withheld) {
                    entry.append('Hidden until you submit your own review of it, or until your operator checks its imported record. A paper waiting for that check stays in the published program only if it is already there.');
                    continue;
                }
                if (slot.eligible) {
                    entry.append(editAction(slot.title, slotForm, () => {
                        edit(slotForm, slot, { sessionId: row.id, startsAt: slot.starts_local, endsAt: slot.ends_local, authorName: slot.author_name });
                        slotForm.elements.presenter.value = slot.presenter ?? '';
                    }), ' ');
                } else {
                    entry.append(element('strong', 'No longer eligible, left out of the published program. ', 'text-danger'));
                }
                entry.append(remove('slots', slot, slot.title));
            }
            item.append(list);
            schedule.append(item);
        }
        if (!state.sessions.length) schedule.textContent = 'No sessions yet.';
        const flagged = slots.filter(slot => !slot.eligible && !slot.withheld).length;
        get('program-state').textContent = [
            state.published ? `Version ${state.published.version} is published. ${state.published.current ? 'It matches this draft.' : 'This draft has unpublished changes.'}` : 'Not published yet.',
            flagged && `${flagged} scheduled ${flagged === 1 ? 'paper is' : 'papers are'} no longer eligible.`].filter(Boolean).join(' ');
    }

    async function loadPublished() {
        current = null;
        downloads.hidden = true;
        try {
            current = await send(`/native-program/${encodeURIComponent(conference.value)}`);
        } catch (error) {
            if (error.status !== 404) throw error;
            published.textContent = 'The program has not been published yet.';
            return;
        }
        renderProgram(published, current);
        downloads.hidden = false;
    }

    async function loadConference() {
        state = null;
        editor.hidden = true;
        if (!conference.value) {
            published.textContent = 'No published program for your conferences yet.';
            downloads.hidden = true;
            return;
        }
        await loadPublished();
        if (!chairs.has(conference.value)) return;
        for (const form of [roomForm, sessionForm, slotForm]) form.reset();
        await loadEditor();
        editor.hidden = false;
    }

    async function open(preferred) {
        // Someone who is not a chair may have no authenticator, which this list refuses.
        const chaired = await send('/native-chair/conferences').catch(error => {
            if (error.status !== 403) throw error;
            return [];
        });
        chairs = new Set(chaired.map(row => row.draft_id));
        const rows = [...chaired, ...(await send('/native-program')).filter(row => !chairs.has(row.draft_id))];
        conference.replaceChildren(...rows.map(row => new window.Option(`${row.name} (${row.year})`, row.draft_id)));
        if (rows.some(row => row.draft_id === preferred)) conference.value = preferred;
        await loadConference();
    }

    for (const id of ['chair-portal-dialog', 'reviewer-portal-dialog', 'author-portal-dialog']) {
        const button = element('button', 'Conference program', 'btn btn-outline');
        button.type = 'button';
        button.addEventListener('click', () => {
            session?.abort();
            session = new AbortController();
            busy = false;
            editor.hidden = downloads.hidden = true;
            published.replaceChildren();
            dialog.showModal();
            void run(() => open(id === 'chair-portal-dialog' ? get('chair-conference').value : undefined));
        });
        get(id).querySelector('.portal-links').append(button);
    }
    dialog.addEventListener('close', () => session?.abort());
    conference.addEventListener('change', () => void run(loadConference));
    slotForm.elements.submissionId.addEventListener('change', fillPresenters);
    for (const [form, kind] of [[roomForm, 'rooms'], [sessionForm, 'sessions'], [slotForm, 'slots']]) {
        if (form !== roomForm) form.addEventListener('reset', () => stopEditing(form));
        form.addEventListener('submit', event => {
            event.preventDefault();
            void run(async () => {
                const body = Object.fromEntries(new FormData(form));
                if (body.presenter !== undefined) body.presenter = Number(body.presenter);
                const id = form.dataset.itemId;
                await send(`${base()}/${kind}${id ? `/${id}` : ''}`, id ? 'PUT' : 'POST', body);
                form.reset();
                await loadEditor();
                status.textContent = 'Program draft saved.';
            }, form);
        });
    }
    get('program-preview-btn').addEventListener('click', () => void run(async () => {
        await loadEditor();
        renderProgram(preview, state.preview);
        publish.hidden = !state.sessions.length;
        status.textContent = 'This is exactly what publishing will show.';
    }));
    publish.addEventListener('click', () => void run(async () => {
        if (!window.confirm('Publish this program to everyone in the conference?')) return;
        await send(`${base()}/publication`, 'POST', { digest: state.digest });
        await loadPublished();
        await loadEditor();
        status.textContent = 'Program published.';
    }));
    get('program-csv').addEventListener('click', () => save(programCsv(current), 'text/csv;charset=utf-8', 'csv'));
    get('program-json').addEventListener('click', () => save(JSON.stringify(current, null, 2), 'application/json', 'json'));
}

import { submissionLink } from './invitationStatus.js';
import { state } from './state.js';

const base = '/api/conference-access';
const AOE = 'Etc/GMT+12';
const zoneName = zone => zone === AOE ? 'Anywhere on Earth, AoE' : zone.replaceAll('_', ' ');

// The same moment as a wall clock in that zone shows it, as "2027-03-01T23:59".
export function toLocal(instant, timeZone) {
    return new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(new Date(instant)).replace(' ', 'T');
}

// The moment at which a wall clock in that zone shows this time. Repeated once for a clock change in between.
export function toInstant(local, timeZone) {
    const wanted = Date.parse(`${local}Z`);
    const shift = instant => Date.parse(`${toLocal(instant, timeZone)}Z`) - instant;
    const first = wanted - shift(wanted);
    return new Date(wanted - shift(first)).toISOString();
}

// Creates a conference in three steps. Each step is saved, so the chair can stop and continue later.
export function wireNewConference({ email, openSetup }) {
    const get = name => document.getElementById(`new-conference-${name}`);
    const dialog = get('dialog');
    const status = get('status');
    const basics = get('basics');
    const submissions = get('submissions');
    const unfinished = get('unfinished');
    let draft;
    let policies = {};
    let session;

    async function send(path, method = 'GET', body) {
        const { signal } = session;
        const response = await fetch(base + path, { signal, method,
            ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
        const data = response.status === 204 ? null : await response.json();
        signal.throwIfAborted();
        if (!response.ok) throw new Error(data.error || 'This could not be saved. Try again.');
        return data;
    }

    async function run(task) {
        const { signal } = session;
        const buttons = [...dialog.querySelectorAll('[data-new-step] button')];
        for (const button of buttons) button.disabled = true;
        status.textContent = '';
        try {
            await task();
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        } finally {
            for (const button of buttons) button.disabled = false;
        }
    }

    function show(step) {
        for (const part of dialog.querySelectorAll('[data-new-step]')) part.hidden = part.dataset.newStep !== String(step);
        for (const item of dialog.querySelectorAll('.steps li')) item.ariaCurrent = item.dataset.step === String(step) ? 'step' : null;
        unfinished.hidden = step !== 1 || Boolean(draft) || !unfinished.querySelector('li');
        get('title').textContent = draft ? `${draft.short_name || draft.name} ${draft.year}` : 'New conference';
        dialog.querySelector(`[data-new-step="${step}"]`).querySelector('input:not([type="hidden"]), button')?.focus();
        dialog.scrollTop = 0;
    }

    function fillBasics(values) {
        const fields = basics.elements;
        fields.name.value = values.name ?? '';
        fields.shortName.value = values.short_name ?? '';
        fields.year.value = values.year ?? new Date().getFullYear();
        fields.contactEmail.value = values.contact_email ?? email ?? '';
        fields.website.value = values.website ?? '';
        fields.place.value = values.place ?? '';
        fields.startsOn.value = values.starts_on ?? '';
        fields.endsOn.value = values.ends_on ?? '';
        // After submissions have opened only the details can change.
        fields.name.readOnly = fields.year.readOnly = Boolean(values.published);
        dialog.querySelector('.steps').hidden = Boolean(values.published);
        basics.querySelector('button').textContent = values.published ? 'Save' : 'Save and continue';
        delete basics.dataset.dirty;
    }

    function fillSubmissions() {
        const fields = submissions.elements;
        const { research, demos } = policies;
        const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const zone = research?.time_zone ?? own;
        const zones = [...new Set([zone, own, AOE, 'UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])])];
        fields.timeZone.replaceChildren(...zones.map(name => new window.Option(zoneName(name), name)));
        fields.timeZone.value = zone;
        fields.deadline.value = research ? toLocal(research.deadline, zone) : '';
        fields.demos.checked = draft.demos;
        fields.demosDeadline.value = draft.demos && demos ? toLocal(demos.deadline, zone) : '';
        fields.anonymous.value = research?.template.anonymous === false ? 'no' : 'yes';
        showDemos();
        showLocalTime();
        delete submissions.dataset.dirty;
    }

    function showDemos() {
        const { demos, demosDeadline } = submissions.elements;
        get('demos').hidden = !demos.checked;
        demosDeadline.required = demos.checked;
    }

    function showLocalTime() {
        const { deadline, timeZone } = submissions.elements;
        const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
        get('local').textContent = deadline.value && timeZone.value !== own
            ? `For you that is ${new Date(toInstant(deadline.value, timeZone.value)).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' })}.` : '';
    }

    const details = (demos = draft?.demos ?? false) => {
        const fields = basics.elements;
        return {
            name: fields.name.value, year: Number(fields.year.value), shortName: fields.shortName.value, contactEmail: fields.contactEmail.value,
            website: fields.website.value, place: fields.place.value, startsOn: fields.startsOn.value, endsOn: fields.endsOn.value, demos
        };
    };

    function showCheck() {
        const { research, demos } = policies;
        const when = policy => `${toLocal(policy.deadline, policy.time_zone).replace('T', ', ')} (${zoneName(policy.time_zone)})`;
        const rows = [
            ['Conference', `${draft.name} (${draft.year})`], ['Short name', draft.short_name], ['Contact', draft.contact_email],
            ['Website', draft.website], ['Place', draft.place],
            ['Dates', draft.starts_on && (draft.ends_on && draft.ends_on !== draft.starts_on ? `${draft.starts_on} to ${draft.ends_on}` : draft.starts_on)],
            ['Submission deadline', when(research)],
            ['Review', research.template.anonymous ? 'Double-blind: reviewers do not see the authors' : 'Single-blind: reviewers see the authors'],
            ['Demos', draft.demos ? `By invitation, until ${when(demos)}` : 'No']
        ];
        get('summary').replaceChildren(...rows.flatMap(([label, value]) => [
            Object.assign(document.createElement('dt'), { textContent: label }),
            Object.assign(document.createElement('dd'), { textContent: value || 'Not given yet' })]));
        show(3);
    }

    async function continueWith(chosen) {
        draft = chosen;
        fillBasics(draft);
        if (draft.published) {
            get('workspace').hidden = true;
            return show(1);
        }
        policies = Object.fromEntries((await send(`/drafts/${draft.id}/tracks`)).map(policy => [policy.track, policy]));
        fillSubmissions();
        get('workspace').hidden = true;
        show(draft.short_name && draft.contact_email ? 2 : 1);
    }

    function listUnfinished(drafts) {
        unfinished.querySelector('ul').replaceChildren(...drafts.map(item => {
            const row = document.createElement('li');
            const resume = Object.assign(document.createElement('button'), { type: 'button', className: 'btn btn-sm', textContent: 'Continue' });
            const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'btn btn-sm btn-outline', textContent: 'Delete' });
            resume.ariaLabel = `Continue setting up ${item.name} (${item.year})`;
            remove.ariaLabel = `Delete the unfinished ${item.name} (${item.year})`;
            resume.addEventListener('click', () => void run(() => continueWith(item)));
            remove.addEventListener('click', () => void run(async () => {
                if (!window.confirm(`Delete the unfinished conference ${item.name} (${item.year})?`)) return;
                await send(`/drafts/${item.id}`, 'DELETE');
                row.remove();
                unfinished.hidden = !unfinished.querySelector('li');
            }));
            row.append(`${item.name} (${item.year}) `, resume, ' ', remove);
            return row;
        }));
    }

    async function open(chosenId) {
        session?.abort();
        session = new AbortController();
        draft = undefined;
        policies = {};
        for (const part of dialog.querySelectorAll('[data-new-step]')) part.hidden = true;
        unfinished.hidden = true;
        get('title').textContent = 'New conference';
        dialog.showModal();
        await run(async () => {
            const [workspaces, drafts] = await Promise.all([send('/draft-workspaces'), send('/drafts')]);
            if (!workspaces.length) throw new Error('Only a workspace administrator can create a conference.');
            const { workspaceId } = basics.elements;
            workspaceId.replaceChildren(...workspaces.map(item => new window.Option(item.name, item.id)));
            get('workspace').hidden = workspaces.length < 2;
            const chosen = drafts.find(item => item.id === chosenId);
            if (chosen) return continueWith(chosen);
            listUnfinished(drafts.filter(item => !item.published));
            const source = state.loadedConferences?.find(item => item.id == state.activeConferenceId);
            const isNew = source?.year && !drafts.some(item => item.year === Number(source.year) &&
                item.name.toLowerCase() === source.conference_name.toLowerCase());
            fillBasics(isNew ? { name: source.conference_name, short_name: source.short_name, year: source.year } : {});
            get('source').hidden = !isNew;
            show(1);
        });
    }

    basics.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            if (draft?.published) {
                await send(`/drafts/${draft.id}`, 'PUT', details());
                delete basics.dataset.dirty;
                status.textContent = 'Saved. Authors see it in My submissions.';
                return;
            }
            draft = draft ? await send(`/drafts/${draft.id}`, 'PUT', details())
                : await send('/drafts', 'POST', { workspaceId: basics.elements.workspaceId.value, ...details() });
            delete basics.dataset.dirty;
            get('workspace').hidden = true;
            fillSubmissions();
            show(2);
        });
    });
    submissions.addEventListener('input', () => { showDemos(); showLocalTime(); });
    submissions.addEventListener('submit', event => {
        event.preventDefault();
        const fields = submissions.elements;
        const timeZone = fields.timeZone.value;
        const deadline = toInstant(fields.deadline.value, timeZone);
        const demosDeadline = fields.demos.checked && toInstant(fields.demosDeadline.value, timeZone);
        void run(async () => {
            if (new Date(deadline) <= new Date()) throw new Error('The submission deadline has to be in the future.');
            if (demosDeadline && demosDeadline <= deadline) throw new Error('The deadline for demos has to be later than the one for papers.');
            if (draft.demos !== fields.demos.checked) draft = await send(`/drafts/${draft.id}`, 'PUT', details(fields.demos.checked));
            policies.research = await send(`/drafts/${draft.id}/tracks/research`, 'PUT',
                { version: policies.research?.version ?? 0, deadline, timeZone, anonymous: fields.anonymous.value === 'yes' });
            if (demosDeadline) {
                policies.demos = await send(`/drafts/${draft.id}/tracks/demos`, 'PUT',
                    { version: policies.demos?.version ?? 0, deadline: demosDeadline, timeZone });
            }
            delete submissions.dataset.dirty;
            showCheck();
        });
    });
    for (const back of dialog.querySelectorAll('[data-new-back]')) {
        back.addEventListener('click', () => show(Number(back.closest('[data-new-step]').dataset.newStep) - 1));
    }
    get('open').addEventListener('click', () => void run(async () => {
        await send(`/drafts/${draft.id}/publication`, 'POST', { researchVersion: policies.research.version,
            ...(draft.demos && { demosVersion: policies.demos.version }) });
        get('link').textContent = submissionLink(draft.id);
        show(4);
    }));
    get('reviewers').addEventListener('click', () => {
        dialog.close();
        document.getElementById('chair-portal-btn').click();
    });
    get('chairs').addEventListener('click', () => {
        const { id } = draft;
        dialog.close();
        openSetup(id);
    });
    dialog.addEventListener('close', () => session?.abort());
    return open;
}

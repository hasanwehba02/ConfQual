const states = { waiting: 'waiting to be sent', sending: 'being sent', sent: 'sent', unclear: 'probably sent', cancelled: 'not needed any more', failed: 'could not be sent' };
const when = value => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

// Who still owes a review, the email they would get, and when it is sent.
export function wireReminderEmails({ send, conferenceId }) {
    const section = document.getElementById('chair-reminder-emails');
    const form = document.getElementById('chair-reminder-form');
    const status = document.getElementById('chair-reminder-status');
    const recipients = document.getElementById('chair-reminder-recipients');
    const example = document.getElementById('chair-reminder-example');
    const sendNow = document.getElementById('chair-reminder-send');
    const { track, days } = form.elements;
    days.replaceChildren(new window.Option('Off', ''), ...Array.from({ length: 14 }, (_, index) =>
        new window.Option(`${index + 1} ${index ? 'days' : 'day'} before the deadline`, String(index + 1))));
    const path = () => `/native-chair/${encodeURIComponent(conferenceId())}/review-reminder-emails/${track.value}`;
    let latest = 0;

    async function load(message = '') {
        const request = ++latest;
        recipients.hidden = example.hidden = sendNow.hidden = true;
        if (!section.open || !conferenceId()) return;
        status.textContent = 'Loading…';
        const data = await send(path());
        if (request !== latest) return;
        days.value = data.daysBefore ?? '';
        recipients.querySelectorAll('label').forEach(label => label.remove());
        for (const person of data.recipients) {
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.value = person.appointment_id;
            box.disabled = person.emails.some(email => !email.automatic);
            box.checked = !box.disabled;
            const past = person.emails.map(email => ` · ${email.automatic ? 'automatic email' : 'email'} ${states[email.status]} ${when(email.at)}`).join('');
            label.append(box, ` ${person.email} · ${person.reviews} due ${when(person.deadline)}${past}`);
            recipients.append(label);
        }
        recipients.hidden = !data.recipients.length;
        example.hidden = !data.example;
        if (data.example) example.textContent = `${data.example.subject}\n\n${data.example.body}`;
        sendNow.hidden = !data.configured || !recipients.querySelector('input:not(:disabled)');
        status.textContent = [message, !data.configured && 'Email is not set up on this server, so nothing can be sent.',
            !data.deadline ? 'Set a review deadline for this track first.' : !data.recipients.length && 'No review is missing, or the deadline has passed.'].filter(Boolean).join(' ');
    }
    async function run(task) {
        const buttons = [sendNow, form.querySelector('button')];
        for (const button of buttons) button.disabled = true;
        try {
            await task();
        } catch (error) {
            status.textContent = error.message;
        } finally {
            for (const button of buttons) button.disabled = false;
        }
    }

    const refresh = () => void run(() => load());
    section.addEventListener('toggle', refresh);
    track.addEventListener('change', refresh);
    form.addEventListener('submit', event => {
        event.preventDefault();
        void run(async () => {
            await send(path(), 'PUT', { daysBefore: days.value ? Number(days.value) : null });
            await load(days.value ? 'Automatic email saved.' : 'Automatic email is off.');
        });
    });
    sendNow.addEventListener('click', () => void run(async () => {
        const appointments = [...new Set([...recipients.querySelectorAll('input:checked')].map(box => box.value))];
        if (!appointments.length) {
            status.textContent = 'Choose at least one reviewer.';
            return;
        }
        if (!window.confirm(`Send this email to ${appointments.length} ${appointments.length === 1 ? 'reviewer' : 'reviewers'}?`)) return;
        const { queued } = await send(path(), 'POST', { appointments });
        await load(`${queued} ${queued === 1 ? 'email' : 'emails'} will be sent within a few minutes.`);
    }));
    return { refresh };
}

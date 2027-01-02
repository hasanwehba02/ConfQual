const base = '/api/access-requests';

async function send(path = '', method = 'GET', body) {
    const response = await fetch(base + path, { method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'This did not work. Try again.');
    return data;
}

const states = {
    pending: 'Your request to run conferences is waiting for an answer.',
    declined: 'Your last request to run conferences was declined. You can ask again.',
    approved: 'Your request was approved. Sign out and in again to start.'
};

// For someone without a conference: ask for access. For operators: decide about the requests.
export async function wireAccessRequests({ email, noConference }) {
    const get = id => document.getElementById(id);
    const state = get('access-request-state');
    const ask = get('access-request-btn');
    const form = get('access-request-form');
    const show = request => {
        state.textContent = states[request?.status] ?? '';
        ask.hidden = ['pending', 'approved'].includes(request?.status);
    };
    get('no-conference').hidden = !noConference;
    get('no-conference-email').textContent = email;
    ask.addEventListener('click', () => get('access-request-dialog').showModal());
    form.addEventListener('submit', async event => {
        event.preventDefault();
        const button = form.querySelector('button');
        button.disabled = true;
        try {
            const { name, organisation, message } = form.elements;
            const { request } = await send('', 'POST', { name: name.value, organisation: organisation.value, message: message.value });
            form.reset();
            get('access-request-dialog').close();
            show(request);
        } catch (error) {
            get('access-request-status').textContent = error.message;
        } finally {
            button.disabled = false;
        }
    });

    const list = get('access-requests-list');
    const status = get('access-requests-status');
    async function load() {
        const requests = await send();
        list.replaceChildren(...requests.map(item => {
            const row = document.createElement('li');
            row.append(`${item.name} · ${item.organisation} · ${item.email} · ${new Date(item.created_at).toLocaleDateString()}${item.message ? ` · “${item.message}”` : ''} `);
            if (item.status !== 'pending') {
                row.append(`· ${item.status}`);
                return row;
            }
            for (const [decision, label] of [['approve', 'Approve'], ['decline', 'Decline']]) {
                const button = Object.assign(document.createElement('button'), { type: 'button', className: 'btn btn-sm', textContent: label });
                button.ariaLabel = `${label} ${item.email}`;
                button.addEventListener('click', async () => {
                    button.disabled = true;
                    try {
                        const { emailed } = await send(`/${item.id}/${decision}`, 'POST');
                        await load();
                        status.textContent = decision === 'decline' ? `Declined ${item.email}. They see it when they sign in.`
                            : `${item.email} can now create conferences.${emailed ? ' They got an email.' : ' No email was sent, so tell them.'}`;
                    } catch (error) {
                        status.textContent = error.message;
                        button.disabled = false;
                    }
                });
                row.append(button, ' ');
            }
            return row;
        }));
        if (!requests.length) status.textContent = 'No requests yet.';
    }
    const open = get('access-requests-btn');
    open.addEventListener('click', () => {
        get('access-requests-dialog').showModal();
        load().catch(error => { status.textContent = error.message; });
    });
    try {
        const { request, operator } = await send('/own');
        open.hidden = !operator;
        show(request);
    } catch {
        ask.hidden = false;
    }
}

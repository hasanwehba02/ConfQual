// Requests and status for one dialog. Closing or reopening it drops whatever is still loading.
export function createPortalDialog(dialog, status) {
    let session;
    let busy = false;

    async function send(path, method = 'GET', body) {
        const signal = session.signal;
        const json = body && !(body instanceof FormData);
        const response = await fetch(`/api/conference-access${path}`, { signal, method,
            ...(json ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : body ? { body } : {}) });
        if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || 'Request failed.');
        const data = response.status === 204 ? null
            : response.headers.get('content-type').includes('json') ? await response.json() : await response.blob();
        signal.throwIfAborted();
        return data;
    }

    async function run(task) {
        if (busy) return;
        const active = session;
        busy = true;
        status.textContent = 'Working…';
        try {
            await task();
            if (active === session && status.textContent === 'Working…') status.textContent = '';
        } catch (error) {
            if (!active.signal.aborted) status.textContent = error.message;
        } finally {
            if (active === session) busy = false;
        }
    }

    // Adds a button that opens this dialog to another one's row of links.
    function openFrom(hostId, label, task) {
        const button = actionButton(label, () => {
            session?.abort();
            session = new AbortController();
            busy = false;
            dialog.showModal();
            void run(task);
        }, 'btn btn-outline');
        document.getElementById(hostId).querySelector('.portal-links').append(button);
    }

    async function download(path, name) {
        const url = URL.createObjectURL(await send(path));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    dialog.addEventListener('close', () => session?.abort());
    return { send, run, openFrom, download };
}

export function actionButton(label, onClick, className = 'btn btn-sm') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
}

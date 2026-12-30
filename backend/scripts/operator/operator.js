const byId = id => document.getElementById(id);
const launchToken = location.hash.slice(1);
if (launchToken) {
    sessionStorage.setItem('confqualOperatorToken', launchToken);
    history.replaceState(null, '', location.pathname);
}
const token = sessionStorage.getItem('confqualOperatorToken');
window.addEventListener('hashchange', () => {
    if (location.hash) location.reload();
});
const accounts = byId('accounts');
const form = byId('approval-form');
const status = byId('status');
const actionStatus = byId('action-status');
const factor = byId('factor');
const identity = byId('identity');
const statusLabels = {
    needs_setup: 'Needs setup authorization',
    setup_authorized: 'Setup authorized',
    approved: 'Access approved'
};

let page = 1;
let nextPage = null;
let selected = null;
let busy = false;

async function request(path, fields) {
    const headers = { 'X-Operator-Token': token };
    const options = { headers };
    if (fields) {
        headers['Content-Type'] = 'application/json';
        options.method = 'POST';
        options.body = JSON.stringify(fields);
    }
    const response = await fetch('/api' + path, options);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
}

function updateControls() {
    byId('refresh').disabled = busy;
    byId('previous').disabled = busy || page === 1;
    byId('next').disabled = busy || !nextPage;
    byId('submit').disabled = busy;
    for (const button of accounts.querySelectorAll('button')) button.disabled = busy;
}

async function perform(work, feedback = status) {
    if (busy) return;
    busy = true;
    feedback.textContent = '';
    updateControls();
    try {
        await work();
    } catch (error) {
        feedback.textContent = error.message || 'Could not complete the request.';
    } finally {
        busy = false;
        updateControls();
    }
}

async function loadPage(target) {
    const data = await request('/users?page=' + target);
    page = target;
    nextPage = data.nextPage;
    byId('page').textContent = 'Page ' + page;
    accounts.replaceChildren();
    const users = [...data.users].sort((a, b) => Number(a.status === 'approved') - Number(b.status === 'approved'));
    for (const user of users) {
        const item = document.createElement('li');
        const button = document.createElement('button');
        const email = document.createElement('span');
        const state = document.createElement('span');
        button.type = 'button';
        button.className = 'account';
        button.dataset.id = user.id;
        button.setAttribute('aria-pressed', String(selected?.id === user.id));
        email.textContent = user.email || user.id;
        state.textContent = statusLabels[user.status];
        button.append(email, state);
        button.addEventListener('click', () => perform(async () => {
            await loadAccount(user.id);
            byId('selected-email').focus();
        }));
        item.append(button);
        accounts.append(item);
    }
    status.textContent = users.length ? '' : 'No accounts on this page.';
}

async function loadAccount(id) {
    selected = await request('/users/' + id);
    for (const button of accounts.querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button.dataset.id === selected.id));
    }
    byId('selected-email').textContent = selected.email || selected.id;
    const showFactors = selected.status === 'setup_authorized' && selected.factors.length > 0;
    byId('selected-status').textContent = selected.status === 'setup_authorized'
        ? showFactors ? 'Approve the authenticator you observed the user enroll.' : 'Waiting for the user to enroll and verify an authenticator. Refresh after enrollment.'
        : selected.status === 'needs_setup' ? 'Authorizing setup clears any existing authenticators for this account.' : statusLabels[selected.status];

    factor.replaceChildren();
    if (showFactors && selected.factors.length > 1) {
        const placeholder = new Option('Choose an authenticator', '');
        placeholder.disabled = true;
        placeholder.selected = true;
        factor.add(placeholder);
    }
    for (const item of selected.factors) factor.add(new Option(item.name + ' · ' + item.id, item.id));
    byId('factor-choice').hidden = !showFactors;
    factor.required = showFactors;
    identity.checked = false;
    byId('submit').textContent = showFactors ? 'Approve authenticator' : 'Authorize setup';
    form.hidden = selected.status !== 'needs_setup' && !showFactors;
    actionStatus.textContent = '';
    byId('details').hidden = false;
}

byId('refresh').addEventListener('click', () => perform(async () => {
    await loadPage(page);
    if (selected) await loadAccount(selected.id);
}));
for (const [id, target] of [['previous', () => page - 1], ['next', () => nextPage]]) {
    byId(id).addEventListener('click', () => perform(async () => {
        await loadPage(target());
        selected = null;
        byId('details').hidden = true;
    }));
}
form.addEventListener('submit', event => {
    event.preventDefault();
    if (!selected || !identity.checked) return;
    perform(async () => {
        const action = selected.status === 'needs_setup' ? 'setup' : 'approve';
        const data = await request('/users/' + selected.id + '/' + action, {
            identityVerified: true,
            factorId: factor.value
        });
        form.hidden = true;
        await loadAccount(selected.id);
        await loadPage(page);
        actionStatus.textContent = data.message;
    }, actionStatus);
});
if (token) perform(() => loadPage(page));
else {
    status.textContent = 'Open the complete launch link printed in Terminal.';
    byId('refresh').hidden = true;
    updateControls();
}

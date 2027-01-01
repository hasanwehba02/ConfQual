const roleLabels = { lead_chair: 'Lead chair', chair: 'Chair', viewer: 'Viewer' };

function activationStatus(result, outcome) {
    const proof = result?.activationProof;
    if (!proof?.proof) return outcome;
    const expiry = new Date(proof.expiresAt).toLocaleString();
    return `${outcome} Share this one-time activation code with the chair through a separate trusted channel: ${proof.proof}. It expires ${expiry}. This code is shown only once.`;
}

export function wireMembersView({ conferenceOnly = false } = {}) {
    const dialog = document.getElementById('members-dialog');
    const picker = document.getElementById('members-conference');
    const label = document.getElementById('members-conference-label');
    const status = document.getElementById('members-status');
    const roster = document.getElementById('members-roster');
    const bootstrap = document.getElementById('members-bootstrap');
    const inviteForm = document.getElementById('member-invite-form');
    const pending = document.getElementById('members-pending');
    const pendingList = document.getElementById('members-pending-list');
    const incoming = document.getElementById('members-incoming');
    const incomingList = document.getElementById('members-incoming-list');
    const incomingStatus = document.getElementById('members-incoming-status');
    let request;
    let incomingRequest;

    function start(message) {
        request?.abort();
        request = new AbortController();
        status.textContent = message;
        roster.replaceChildren();
        return request.signal;
    }

    async function send(url, options) {
        const response = await fetch(url, options);
        if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw new Error(body.error || 'The members request failed.');
        }
        if (response.status !== 204) return response.json();
    }

    async function changeMember(member, role, button) {
        if (!role && !window.confirm('Remove this account from the conference?')) return;
        const signal = request.signal;
        const url = `/api/conference-access/${picker.value}/members/${encodeURIComponent(member.user_id)}`;
        const controls = [...roster.querySelectorAll('button'), picker];
        controls.forEach(control => { control.disabled = true; });
        status.textContent = 'Saving…';
        try {
            const result = await send(url, role ? {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ role })
            } : { method: 'DELETE' });
            if (!signal.aborted) {
                await loadRoster();
                if (role === 'chair') status.textContent = activationStatus(result, 'Role updated. Chair access requires MFA.');
                if (dialog.open) picker.focus();
            }
        } catch (error) {
            if (!signal.aborted) {
                status.textContent = error.message;
                button.focus();
            }
        } finally {
            controls.forEach(control => { control.disabled = false; });
        }
    }

    function invitationRow(list, text, action, handler) {
        const item = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-outline';
        button.textContent = action;
        button.setAttribute('aria-label', `${action} · ${text}`);
        button.addEventListener('click', () => handler(button));
        item.append(text, ' ', button);
        list.append(item);
    }

    async function loadIncoming() {
        incomingRequest?.abort();
        incomingRequest = new AbortController();
        const { signal } = incomingRequest;
        incoming.hidden = false;
        incomingStatus.textContent = 'Loading invitations…';
        incomingList.replaceChildren();
        try {
            const invites = await send('/api/conference-access/invitations', { signal });
            if (signal.aborted) return;
            incoming.hidden = invites.length === 0;
            incomingStatus.textContent = '';
            for (const invite of invites) {
                invitationRow(incomingList, `${invite.conference_name} · ${roleLabels[invite.role]} · Imported conference`, 'Accept', async button => {
                    button.disabled = true;
                    try {
                        await send(`/api/conference-access/invitations/${invite.id}/accept`, { method: 'POST' });
                        if (signal.aborted) return;
                        await loadIncoming();
                        if (!inviteForm.hidden) await loadRoster();
                        incoming.hidden = false;
                        incomingStatus.textContent = invite.role === 'chair'
                            ? 'Invitation accepted. Chair access requires MFA.'
                            : 'Invitation accepted.';
                    } catch (error) {
                        if (signal.aborted) return;
                        await loadIncoming();
                        incoming.hidden = false;
                        incomingStatus.textContent = error.message;
                    } finally {
                        button.disabled = false;
                    }
                });
            }
        } catch (error) {
            if (!signal.aborted) incomingStatus.textContent = error.message;
        }
    }

    async function updateInvitation(url, options, button) {
        const signal = request.signal;
        button.disabled = true;
        try {
            const result = await send(url, options);
            if (!signal.aborted) {
                if (options.method === 'POST') inviteForm.reset();
                await loadRoster();
                if (options.method === 'POST') status.textContent = activationStatus(result, 'Invitation created. ConfQual does not email it, so ask them to sign in with this address.');
            }
        } catch (error) {
            // The invitation may have changed since the list loaded, so reload it too.
            if (!signal.aborted) {
                await loadRoster();
                status.textContent = error.message;
            }
        } finally {
            button.disabled = false;
        }
    }

    async function loadRoster() {
        const signal = start('Loading members…');
        const url = `/api/conference-access/${picker.value}`;
        bootstrap.hidden = true;
        inviteForm.hidden = true;
        pending.hidden = true;
        pendingList.replaceChildren();
        if (picker.selectedOptions[0]?.dataset.setup) {
            bootstrap.hidden = false;
            status.textContent = 'This conference needs its first lead chair.';
            return;
        }
        try {
            const [members, invitations] = await Promise.all([
                send(`${url}/members`, { signal }),
                send(`${url}/invitations`, { signal })
            ]);
            if (signal.aborted) return;
            for (const member of members) {
                const item = document.createElement('li');
                item.textContent = `${member.is_current_user ? 'You' : member.user_id} · ${roleLabels[member.role]}`;
                if (member.role !== 'lead_chair') {
                    const nextRole = member.role === 'chair' ? 'viewer' : 'chair';
                    const actions = document.createElement('div');
                    actions.className = 'member-actions';
                    for (const [label, role] of [[`Make ${nextRole}`, nextRole], ['Remove', null]]) {
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.className = 'btn btn-outline';
                        button.textContent = label;
                        button.setAttribute('aria-label', `${label} for account ${member.user_id}`);
                        button.addEventListener('click', () => changeMember(member, role, button));
                        actions.append(button);
                    }
                    item.append(actions);
                }
                roster.append(item);
            }
            for (const invite of invitations) {
                const text = `${invite.email} · ${roleLabels[invite.role]} of ${picker.selectedOptions[0].textContent} · Expires ${new Date(invite.expires_at).toLocaleDateString()}`;
                invitationRow(pendingList, text, 'Revoke', button => updateInvitation(
                    `${url}/invitations/${invite.id}`, { method: 'DELETE' }, button
                ));
            }
            inviteForm.hidden = false;
            pending.hidden = invitations.length === 0;
            status.textContent = '';
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        }
    }

    document.getElementById('members-btn').addEventListener('click', async () => {
        const signal = start('Loading conferences…');
        label.hidden = true;
        bootstrap.hidden = true;
        inviteForm.hidden = true;
        inviteForm.reset();
        pending.hidden = true;
        const previous = picker.value;
        picker.replaceChildren();
        dialog.showModal();
        loadIncoming();
        try {
            const grantsPromise = send('/api/conference-access', { signal });
            const setupPromise = conferenceOnly
                ? Promise.resolve([])
                : send('/api/conference-access/lead-chair-setup', { signal });
            const [grants, setup] = await Promise.all([grantsPromise, setupPromise]);
            if (signal.aborted) return;
            const conferences = [
                ...grants.filter(item => item.role === 'lead_chair'),
                ...setup.map(item => ({ ...item, needsLead: true }))
            ];
            for (const grant of conferences) {
                const option = document.createElement('option');
                option.value = grant.id;
                option.textContent = grant.name;
                if (grant.needsLead) option.dataset.setup = 'true';
                picker.append(option);
            }
            if (picker.options.length === 0) {
                status.textContent = 'You have no conferences to manage.';
                return;
            }
            if (conferences.some(item => String(item.id) === previous)) picker.value = previous;
            label.hidden = false;
            await loadRoster();
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        }
    });
    bootstrap.addEventListener('click', async () => {
        const option = picker.selectedOptions[0];
        const signal = request.signal;
        bootstrap.disabled = true;
        picker.disabled = true;
        try {
            await send(`/api/conference-access/${option.value}/lead-chair`, { method: 'POST' });
            if (!signal.aborted) {
                delete option.dataset.setup;
                await loadRoster();
                if (dialog.open) picker.focus();
            }
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        } finally {
            bootstrap.disabled = false;
            picker.disabled = false;
        }
    });
    inviteForm.addEventListener('submit', event => {
        event.preventDefault();
        updateInvitation(`/api/conference-access/${picker.value}/invitations`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: inviteForm.elements.email.value, role: inviteForm.elements.role.value })
        }, inviteForm.querySelector('button[type="submit"]'));
    });
    picker.addEventListener('change', () => {
        inviteForm.reset();
        loadRoster();
    });
    dialog.addEventListener('close', () => {
        request?.abort();
        incomingRequest?.abort();
    });
    window.addEventListener('pagehide', () => {
        request?.abort();
        incomingRequest?.abort();
        roster.replaceChildren();
        incomingList.replaceChildren();
        pendingList.replaceChildren();
        inviteForm.reset();
        if (dialog.open) dialog.close();
    });
}

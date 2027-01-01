import { state } from './state.js';

const rehearsalReasons = {
    deadline_closed: 'Submission deadline reached',
    invitation_required: 'Invitation required',
    conflict: 'Conflict of interest'
};

const templates = [
    { id: 'research', name: 'Research Papers', description: 'Open submissions with a title, abstract, and blind PDF.' },
    { id: 'demos', name: 'Invited Demos', description: 'Invitation-only submissions with a title and short abstract.' }
];

function invitationStatus(result) {
    const proof = result?.activationProof;
    if (!proof?.proof) return 'Invitation created.';
    const expiry = new Date(proof.expiresAt).toLocaleString();
    return `Invitation created. Send this one-time activation code to the invitee through a separate trusted channel: ${proof.proof}. It expires ${expiry}. This code is shown only once.`;
}

export function wireConferenceSetup() {
    const dialog = document.getElementById('conference-setup-dialog');
    const status = document.getElementById('conference-setup-status');
    const createForm = document.getElementById('conference-draft-form');
    const createCard = document.getElementById('conference-create');
    const workspace = createForm.elements.workspaceId;
    const draftLabel = document.getElementById('conference-draft-label');
    const draftSelect = document.getElementById('conference-draft-select');
    const tracks = document.getElementById('conference-track-policies');
    const template = document.getElementById('conference-track-template');
    const base = '/api/conference-access';
    let session;
    let trackRequest;

    async function send(path, signal, method = 'GET', body) {
        const response = await fetch(base + path, {
            signal, method,
            ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        });
        const data = response.status === 204 ? null : await response.json();
        signal.throwIfAborted();
        if (!response.ok) throw new Error(data.error || 'Conference setup request failed.');
        return data;
    }

    async function loadTracks() {
        trackRequest?.abort();
        trackRequest = new AbortController();
        const { signal } = trackRequest;
        tracks.replaceChildren();
        tracks.hidden = true;
        const draftId = draftSelect.value;
        if (!draftId) return;
        status.textContent = 'Loading tracks…';
        try {
            const path = `/drafts/${draftId}/tracks`;
            const publicationPath = `/drafts/${draftId}/publication`;
            const [saved, publication] = await Promise.all([send(path, signal), send(publicationPath, signal)]);
            const policies = publication ? await send(`/drafts/${draftId}/deadlines`, signal) : saved;
            const validate = document.createElement('button');
            validate.type = 'button';
            validate.className = 'btn';
            validate.textContent = 'Validate saved policies for publication';
            const publish = document.createElement('button');
            publish.type = 'button';
            publish.className = 'btn btn-primary';
            publish.textContent = 'Publish conference setup';
            publish.dataset.discards = 'conference-track-policies';
            publish.disabled = true;
            const validationStatus = document.createElement('p');
            validationStatus.setAttribute('role', 'status');
            let validationSequence = 0;
            let validatedVersions;
            function resetValidation() {
                validationSequence += 1;
                validatedVersions = null;
                publish.disabled = true;
                validationStatus.textContent = '';
            }
            for (const track of templates) {
                let policy = policies.find(entry => entry.track === track.id);
                const form = template.content.firstElementChild.cloneNode(true);
                const fieldset = form.querySelector('fieldset');
                form.querySelector('legend').textContent = track.name;
                form.querySelector('[data-template-description]').textContent = track.description;
                const deadline = form.elements.deadline;
                const timeZone = form.elements.timeZone;
                const feedback = form.querySelector('[data-track-status]');
                const rehearse = form.querySelector('[data-track-rehearse]');
                const save = form.querySelector('button:not([type="button"])');
                const rehearsalResult = form.querySelector('[data-track-rehearsal]');
                function showPolicy() {
                    rehearsalResult.replaceChildren();
                    rehearse.disabled = !policy;
                    if (!policy) return;
                    deadline.value = policy.deadline.slice(0, 16);
                    timeZone.value = policy.time_zone;
                    const localTime = value => new Intl.DateTimeFormat(undefined, {
                        dateStyle: 'medium', timeStyle: 'short', timeZone: policy.time_zone
                    }).format(new Date(value));
                    feedback.textContent = `Version ${policy.version} · ${localTime(policy.deadline)} (${policy.time_zone})`;
                    if (policy.extensions?.length) {
                        const earlier = policy.extensions.map(extension => localTime(extension.previous_deadline));
                        feedback.textContent += ` · Extended. Earlier deadlines: ${earlier.join('; ')}`;
                    }
                }
                showPolicy();
                if (publication) {
                    timeZone.readOnly = true;
                    save.textContent = 'Extend deadline';
                }
                for (const button of [save, rehearse]) button.ariaLabel = `${button.textContent}: ${track.name}`;
                form.addEventListener('submit', async event => {
                    event.preventDefault();
                    if (publication) {
                        if (!window.confirm(`Extend the ${track.name} deadline to ${deadline.value.replace('T', ' ')} UTC? Authors see it immediately. A closed track reopens for submissions, edits and withdrawals. You cannot move a deadline earlier.`)) return;
                        fieldset.disabled = true;
                        try {
                            policy = await send(`${path}/${track.id}/deadline-extension`, signal, 'POST', {
                                currentDeadline: policy.deadline, deadline: new Date(`${deadline.value}Z`).toISOString()
                            });
                            showPolicy();
                            delete form.dataset.dirty;
                        } catch (error) {
                            if (!signal.aborted) feedback.textContent = error.message;
                        } finally {
                            fieldset.disabled = false;
                        }
                        return;
                    }
                    fieldset.disabled = true;
                    resetValidation();
                    try {
                        policy = await send(`${path}/${track.id}`, signal, 'PUT', {
                            version: policy?.version ?? 0,
                            deadline: new Date(`${deadline.value}Z`).toISOString(),
                            timeZone: timeZone.value.trim()
                        });
                        showPolicy();
                        delete form.dataset.dirty;
                    } catch (error) {
                        if (!signal.aborted) feedback.textContent = error.message;
                    } finally {
                        resetValidation();
                        fieldset.disabled = false;
                    }
                });
                rehearse.addEventListener('click', async () => {
                    fieldset.disabled = true;
                    rehearsalResult.textContent = 'Checking the saved policy…';
                    try {
                        const result = await send(`${path}/${track.id}/rehearsal`, signal);
                        const heading = document.createElement('p');
                        heading.textContent = `Test cases only, no real accounts · Saved policy version ${result.version}`;
                        const outcomes = document.createElement('ul');
                        for (const { label, allowed, reason } of result.scenarios) {
                            const item = document.createElement('li');
                            const explanation = rehearsalReasons[reason] ?? 'Access denied';
                            item.textContent = `${label} — ${allowed ? 'Allowed' : explanation}`;
                            outcomes.append(item);
                        }
                        rehearsalResult.replaceChildren(heading, outcomes);
                    } catch (error) {
                        if (!signal.aborted) rehearsalResult.textContent = error.message;
                    } finally {
                        fieldset.disabled = false;
                    }
                });
                tracks.append(form);
            }
            validate.addEventListener('click', async () => {
                validate.disabled = true;
                resetValidation();
                const sequence = validationSequence;
                validationStatus.textContent = 'Validating saved policies…';
                try {
                    const result = await send(`/drafts/${draftId}/publication-validation`, signal);
                    if (sequence !== validationSequence) return;
                    const revisions = result.revisions.map(({ track, version }) =>
                        `${templates.find(template => template.id === track).name} (version ${version})`);
                    const outcome = result.ready ? 'Saved policies pass publication validation.' : result.errors.join(' ');
                    validationStatus.textContent = [outcome, revisions.length ? `Checked ${revisions.join(' and ')}.` : ''].join(' ').trim();
                    if (result.ready) {
                        validatedVersions = {
                            researchVersion: result.revisions.find(item => item.track === 'research').version,
                            demosVersion: result.revisions.find(item => item.track === 'demos').version
                        };
                        publish.disabled = false;
                        validationStatus.textContent += ' Publication locks these revisions. After that you can only extend a deadline and manage invitations.';
                    }
                } catch (error) {
                    if (!signal.aborted && sequence === validationSequence) validationStatus.textContent = error.message;
                } finally {
                    validate.disabled = false;
                }
            });
            publish.addEventListener('click', async () => {
                if (!validatedVersions) return;
                publish.disabled = true;
                validate.disabled = true;
                try {
                    await send(publicationPath, signal, 'POST', validatedVersions);
                    await loadTracks();
                } catch (error) {
                    if (!signal.aborted) {
                        resetValidation();
                        validationStatus.textContent = error.message;
                    }
                } finally {
                    validate.disabled = false;
                }
            });
            if (publication) {
                validationStatus.textContent = `Conference setup published: Research Papers version ${publication.research_version}, Invited Demos version ${publication.demos_version}. You can extend a deadline and manage invitations.`;
                tracks.append(validationStatus);
                async function manageInvitations(kind, heading) {
                    const invitationSection = document.createElement('section');
                    invitationSection.innerHTML = '<h3></h3><p data-scope></p><form class="auth-form"><label>Email <input name="email" type="email" required maxlength="254"></label><button class="btn btn-primary"></button></form><p role="status"></p><ul></ul>';
                    invitationSection.querySelector('h3').textContent = `${heading} · ${draftSelect.selectedOptions[0].textContent}`;
                    invitationSection.querySelector('[data-scope]').textContent = 'For this conference only. Imported conferences are managed in Members.';
                    invitationSection.querySelector('button').textContent = `Invite ${kind}`;
                    const inviteForm = invitationSection.querySelector('form');
                    const inviteStatus = invitationSection.querySelector('[role="status"]');
                    const inviteList = invitationSection.querySelector('ul');
                    const invitationPath = `/drafts/${draftId}/${kind}-invitations`;
                    async function refreshInvitations() {
                        const invitations = await send(invitationPath, signal);
                        inviteList.replaceChildren();
                        for (const invitation of invitations) {
                            const item = document.createElement('li');
                            const active = invitation.status === 'accepted';
                            item.textContent = `${invitation.email} · ${active ? `Accepted, ${kind} access active` : `Pending, expires ${new Date(invitation.expires_at).toLocaleString()}`} `;
                            const revoke = document.createElement('button');
                            revoke.type = 'button';
                            revoke.className = 'btn btn-sm';
                            revoke.textContent = active ? `Revoke ${kind} access` : 'Revoke invitation';
                            revoke.ariaLabel = `${revoke.textContent} for ${invitation.email}`;
                            revoke.addEventListener('click', async () => {
                                revoke.disabled = true;
                                try {
                                    await send(`${invitationPath}/${invitation.id}`, signal, 'DELETE');
                                    await refreshInvitations();
                                    inviteStatus.textContent = active ? `Access revoked for ${invitation.email}.` : 'Invitation revoked.';
                                } catch (error) {
                                    revoke.disabled = false;
                                    await showInvitationError(error);
                                }
                            });
                            item.append(revoke);
                            inviteList.append(item);
                        }
                    }
                    // The invitation may have changed since the list loaded, so reload it too.
                    async function showInvitationError(error) {
                        await refreshInvitations().catch(() => {});
                        if (!signal.aborted) inviteStatus.textContent = error.message;
                    }
                    inviteForm.addEventListener('submit', async event => {
                        event.preventDefault();
                        const button = inviteForm.querySelector('button');
                        button.disabled = true;
                        try {
                            const created = await send(invitationPath, signal, 'POST', { email: inviteForm.elements.email.value });
                            inviteForm.reset();
                            await refreshInvitations();
                            inviteStatus.textContent = invitationStatus(created);
                        } catch (error) {
                            await showInvitationError(error);
                        } finally {
                            button.disabled = false;
                        }
                    });
                    tracks.append(invitationSection);
                    try {
                        await refreshInvitations();
                    } catch (error) {
                        if (!signal.aborted) inviteStatus.textContent = error.message;
                    }
                }
                await manageInvitations('author', 'Invited Demos author invitations');
                await manageInvitations('chair', 'Assisting chair invitations');
            } else {
                const actions = document.createElement('div');
                actions.className = 'member-actions';
                actions.append(validate, publish);
                tracks.append(actions, validationStatus);
            }
            const readiness = document.createElement('section');
            readiness.innerHTML = '<h3>Imported submission readiness</h3><label>Imported edition <select></select></label><p role="status"></p><p class="import-preview-warning" role="status"></p><ul></ul>';
            const edition = readiness.querySelector('select');
            const [readinessStatus, readinessWarning] = readiness.querySelectorAll('p');
            const paperList = readiness.querySelector('ul');
            const readinessPath = `/drafts/${draftId}/import-readiness`;
            const continuation = document.createElement('section');
            continuation.innerHTML = '<h3>Continue imported submissions</h3><form class="auth-form"><label>Imported paper <select name="paperId" required></select></label><label>Track <select name="track"><option value="research">Research Papers</option><option value="demos">Invited Demos</option></select></label><label>Corresponding author email <input name="email" type="email" maxlength="254" required></label><button class="btn btn-primary">Nominate verified author</button><button type="button" class="btn" data-nominate-all>Nominate all authors named in the import</button></form><p role="status"></p><ul></ul>';
            const continuationForm = continuation.querySelector('form');
            const continuationStatus = continuation.querySelector('p');
            const continuationList = continuation.querySelector('ul');
            const continuationPath = `/drafts/${draftId}/import-continuations`;
            const sourcePaper = continuationForm.elements.paperId;
            const nominate = continuationForm.querySelector('button');
            const nominateAll = continuationForm.querySelector('[data-nominate-all]');
            nominate.disabled = nominateAll.disabled = true;
            let continued = new Map();
            let papers = [];

            // The import itself never holds an abstract, PDF or claim, so a paper being
            // continued shows what its native submission still lacks.
            function showPapers() {
                const open = papers.filter(paper => !continued.has(paper.paperId));
                sourcePaper.replaceChildren(...open.map(paper =>
                    new window.Option(`${paper.sourceSubmissionId ?? paper.paperId} · ${paper.title}`, String(paper.paperId))));
                nominate.disabled = nominateAll.disabled = !sourcePaper.value;
                paperList.replaceChildren(...papers.map(paper => {
                    const active = continued.get(paper.paperId);
                    const state = active ?? paper;
                    const missing = [
                        state.missingAbstract && 'Abstract',
                        state.missingPdf && 'PDF (Research Papers)',
                        !state.verifiedAuthorClaim && 'Verified author claim'
                    ].filter(Boolean);
                    const item = document.createElement('li');
                    item.textContent = `Source ${paper.sourceSubmissionId ?? paper.paperId} · ${paper.title}${active ? ` · ${active.status}` : ''} · Missing: ${missing.join(', ') || 'None'}`;
                    return item;
                }));
            }

            async function loadContinuations() {
                const rows = await send(continuationPath, signal);
                continued = new Map(rows.filter(row => ['nominated', 'claimed', 'linked'].includes(row.status))
                    .map(row => [row.paperId, row]));
                showPapers();
                continuationList.replaceChildren();
                for (const item of rows) {
                    const row = document.createElement('li');
                    row.textContent = `${item.title || 'Imported paper ' + item.paperId} · ${item.track === 'research' ? 'Research Papers' : 'Invited Demos'} · ${item.status}${item.nativeStatus === 'withdrawn' ? ' · withdrawn by the author' : ''}${item.unidentifiedConflict && ['nominated', 'claimed', 'linked'].includes(item.status) ? ' · An imported conflict of interest does not say who it belongs to, or the import has no author list for this paper. Ask your operator to correct the record. Until then, no chair or reviewer can open the paper' : ''} `;
                    if (item.status === 'claimed' && !item.unidentifiedConflict) {
                        const confirm = document.createElement('button');
                        confirm.type = 'button';
                        confirm.className = 'btn btn-sm';
                        confirm.textContent = 'Confirm link';
                        confirm.ariaLabel = `Confirm link for ${item.title || 'imported paper ' + item.paperId}`;
                        confirm.addEventListener('click', async () => {
                            confirm.disabled = true;
                            try {
                                await send(`${continuationPath}/${item.id}/confirm`, signal, 'POST');
                                continuationStatus.textContent = 'Imported submission linked to the author’s submission.';
                                await loadContinuations();
                            } catch (error) {
                                if (!signal.aborted) continuationStatus.textContent = error.message;
                                confirm.disabled = false;
                            }
                        });
                        row.append(confirm);
                    }
                    if (item.status === 'nominated' || (item.status === 'claimed' && !item.unidentifiedConflict)) {
                        const revoke = document.createElement('button');
                        revoke.type = 'button';
                        revoke.className = 'btn btn-sm';
                        revoke.textContent = 'Revoke nomination';
                        revoke.ariaLabel = `Revoke nomination of ${item.title || 'imported paper ' + item.paperId}`;
                        revoke.addEventListener('click', async () => {
                            revoke.disabled = true;
                            try {
                                await send(`${continuationPath}/${item.id}`, signal, 'DELETE');
                                await loadContinuations();
                                continuationStatus.textContent = 'Nomination revoked.';
                            } catch (error) {
                                if (!signal.aborted) continuationStatus.textContent = error.message;
                                revoke.disabled = false;
                            }
                        });
                        row.append(revoke);
                    }
                    continuationList.append(row);
                }
            }
            continuationForm.addEventListener('submit', async event => {
                event.preventDefault();
                nominate.disabled = true;
                try {
                    await send(continuationPath, signal, 'POST', {
                        editionId: Number(edition.value), paperId: Number(sourcePaper.value),
                        track: continuationForm.elements.track.value, email: continuationForm.elements.email.value
                    });
                    continuationForm.elements.email.value = '';
                    delete continuationForm.dataset.dirty;
                    continuationStatus.textContent = 'Nomination sent in-app. The verified author must claim the record.';
                    await loadContinuations();
                } catch (error) {
                    if (!signal.aborted) continuationStatus.textContent = error.message;
                } finally {
                    nominate.disabled = !sourcePaper.value;
                }
            });
            nominateAll.addEventListener('click', async () => {
                const { track } = continuationForm.elements;
                if (!window.confirm(`Nominate the corresponding author of every paper of ${edition.selectedOptions[0].textContent} for ${track.selectedOptions[0].textContent}? Each author sees it in ConfQual for seven days. Papers without exactly one corresponding author stay in the list.`)) return;
                nominateAll.disabled = true;
                try {
                    const { nominated } = await send(`${continuationPath}/all`, signal, 'POST', { editionId: Number(edition.value), track: track.value });
                    await loadContinuations();
                    continuationStatus.textContent = `${nominated} ${nominated === 1 ? 'paper' : 'papers'} nominated. ConfQual sends no email: tell the authors to sign in with the address in the import.`;
                } catch (error) {
                    if (!signal.aborted) continuationStatus.textContent = error.message;
                } finally {
                    nominateAll.disabled = !sourcePaper.value;
                }
            });
            async function loadReadiness() {
                papers = [];
                readinessWarning.textContent = '';
                showPapers();
                if (!edition.value) return;
                edition.disabled = true;
                readinessStatus.textContent = 'Checking imported submissions…';
                try {
                    const result = await send(`${readinessPath}/${edition.value}`, signal);
                    papers = result.papers;
                    showPapers();
                    readinessStatus.textContent = result.truncated
                        ? 'Showing the first 100 visible imported submissions.'
                        : `${result.papers.length} visible imported submissions. No account access is granted by this preview.`;
                    if (result.withheld) readinessStatus.textContent += ` ${result.withheld} more cannot be shown or nominated yet, because an imported conflict of interest does not say who it belongs to${result.authorWarning ? ', or the import has no author list for them' : ''}. Ask your operator to correct the record.`;
                    if (result.authorWarning) readinessWarning.textContent = `Warning: ${result.authorWarning}`;
                } catch (error) {
                    if (!signal.aborted) readinessStatus.textContent = error.message;
                } finally {
                    edition.disabled = false;
                }
            }
            edition.addEventListener('change', () => void loadReadiness());
            tracks.append(readiness);
            if (publication) {
                tracks.append(continuation);
                try {
                    await loadContinuations();
                } catch (error) {
                    if (!signal.aborted) continuationStatus.textContent = error.message;
                }
            }
            try {
                const result = await send(readinessPath, signal);
                edition.replaceChildren(...result.editions.map(item =>
                    new window.Option(`${item.name} (${item.year})`, String(item.id))));
                const own = [...edition.options].find(option => option.text === draftSelect.selectedOptions[0]?.text);
                if (own) own.selected = true;
                if (result.editions.length) await loadReadiness();
                else readinessStatus.textContent = 'No imported editions match this workspace and year.';
                if (result.truncated) readinessStatus.textContent += ' Edition list limited to 100 matches.';
            } catch (error) {
                if (!signal.aborted) readinessStatus.textContent = error.message;
            }
            tracks.hidden = false;
            status.textContent = '';
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        }
    }

    document.getElementById('conference-setup-btn').addEventListener('click', async () => {
        session?.abort();
        session = new AbortController();
        const { signal } = session;
        createForm.hidden = createCard.hidden = true;
        draftLabel.hidden = true;
        tracks.hidden = true;
        status.textContent = 'Loading conference setup…';
        dialog.showModal();
        try {
            const [workspaces, drafts] = await Promise.all([
                send('/draft-workspaces', signal), send('/drafts', signal)
            ]);
            workspace.replaceChildren(...workspaces.map(item => new window.Option(item.name, item.id)));
            const previous = draftSelect.value;
            draftSelect.replaceChildren(...drafts.map(item => new window.Option(`${item.name} (${item.year})`, item.id)));
            if (drafts.some(item => item.id === previous)) draftSelect.value = previous;
            createForm.hidden = createCard.hidden = !workspaces.length;
            const source = state.loadedConferences?.find(item => item.id == state.activeConferenceId);
            const isNew = source?.year && !drafts.some(item => item.year === Number(source.year) && item.name.toLowerCase() === source.conference_name.toLowerCase());
            if (!createForm.dataset.dirty) {
                createForm.elements.name.value = isNew ? source.conference_name : '';
                createForm.elements.year.value = isNew ? source.year : '';
            }
            document.getElementById('conference-draft-source').hidden = !isNew;
            createCard.open = !drafts.length;
            draftLabel.hidden = !drafts.length;
            status.textContent = workspaces.length ? '' : 'Workspace administrator access is required.';
            if (drafts.length) await loadTracks();
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        }
    });

    createForm.addEventListener('submit', async event => {
        event.preventDefault();
        const { signal } = session;
        const submit = createForm.querySelector('button');
        submit.disabled = true;
        try {
            const draft = await send('/drafts', signal, 'POST', {
                workspaceId: workspace.value,
                name: createForm.elements.name.value,
                year: Number(createForm.elements.year.value)
            });
            createForm.elements.name.value = '';
            delete createForm.dataset.dirty;
            draftSelect.prepend(new window.Option(`${draft.name} (${draft.year})`, draft.id, true, true));
            draftLabel.hidden = false;
            createCard.open = false;
            await loadTracks();
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        } finally {
            submit.disabled = false;
        }
    });

    draftSelect.addEventListener('change', loadTracks);
    dialog.addEventListener('close', () => {
        session?.abort();
        trackRequest?.abort();
    });
}

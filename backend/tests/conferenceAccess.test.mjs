import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import ExcelJS from 'exceljs';
import appModule from '../app.js';
import db from '../config/database.js';
import auth from '../middleware/auth.js';

const { createPrivilegedMfaMiddleware } = auth;

// These editions hold one paper and no authors.
const author_warning = 'This import has no author list, so author conflicts could not be checked for 1 paper. ' +
    'Export your conference again with the Authors sheet and import that file, after deleting this edition if it is already imported, or check conflicts yourself before assigning reviewers.';

test('conference access is grant-scoped across workspaces, MFA, and revocation', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' &&
        'Requires a disposable migrated PostgreSQL database'
}, async (t) => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' &&
        target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Conference access tests require the designated disposable database');

    const chairUserId = randomUUID();
    const viewerUserId = randomUUID();
    const chairSessionId = randomUUID();
    const viewerSessionId = randomUUID();
    const approvedFactorId = randomUUID();
    const privateWorkspaceId = randomUUID();
    const sharedWorkspaceId = randomUUID();
    const otherWorkspaceId = randomUUID();
    const workspaceIds = [privateWorkspaceId, sharedWorkspaceId, otherWorkspaceId];
    const marker = `conference-access-${randomUUID()}`;
    let server;

    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM conference_invitation WHERE workspace_id = ANY($1::uuid[])', [workspaceIds]);
        await db.query('DELETE FROM conference_member_change WHERE workspace_id = ANY($1::uuid[])', [workspaceIds]);
        await db.query('DELETE FROM workspace WHERE id = ANY($1::uuid[])', [workspaceIds]);
        await db.end();
    });

    await db.query(
        `INSERT INTO workspace (id, owner_user_id, name)
         VALUES ($1, $2, $3), ($4, NULL, $5), ($6, NULL, $7)`,
        [
            privateWorkspaceId, chairUserId, `${marker}-private`,
            sharedWorkspaceId, `${marker}-shared`,
            otherWorkspaceId, `${marker}-other`
        ]
    );
    await db.query(
        `INSERT INTO workspace_member (workspace_id, user_id, role)
         VALUES ($1, $2, 'admin')`,
        [privateWorkspaceId, chairUserId]
    );

    async function createConference(workspaceId, suffix, year) {
        return db.withWorkspace(workspaceId, async () => {
            const { rows: [conference] } = await db.query(
                `INSERT INTO conference_series (name, acronym)
                 VALUES ($1, $2) RETURNING id, name, acronym`,
                [`${marker}-${suffix}`, suffix.toUpperCase()]
            );
            const { rows: [edition] } = await db.query(
                'INSERT INTO edition (conference_id, year) VALUES ($1, $2) RETURNING id, year',
                [conference.id, year]
            );
            const { rows: [researcher] } = await db.query(
                `INSERT INTO researcher (first_name, last_name)
                 VALUES ('Synthetic', $1) RETURNING id`,
                [suffix]
            );
            const { rows: [participant] } = await db.query(
                `INSERT INTO participant (researcher_id, edition_id)
                 VALUES ($1, $2) RETURNING id`,
                [researcher.id, edition.id]
            );
            const { rows: papers } = await db.query(
                `INSERT INTO paper (edition_id, title, is_deleted, external_submission_id)
                 VALUES ($1, $2, false, 1), ($1, $3, true, 2)
                 RETURNING id, is_deleted`,
                [edition.id, `${suffix} active`, `${suffix} deleted`]
            );
            const activePaper = papers.find(row => !row.is_deleted);
            const deletedPaper = papers.find(row => row.is_deleted);
            await db.query(
                `INSERT INTO review (paper_id, participant_id, is_superseded)
                 VALUES ($1, $3, false), ($1, $3, false), ($1, $3, true), ($2, $3, false)`,
                [activePaper.id, deletedPaper.id, participant.id]
            );
            return {
                conferenceId: conference.id,
                editionId: edition.id,
                year: edition.year,
                name: conference.name,
                shortName: conference.acronym,
                totalPapers: 1,
                totalReviews: 2
            };
        });
    }

    const privateConference = await createConference(privateWorkspaceId, 'private', 2023);
    const primary = await createConference(sharedWorkspaceId, 'primary', 2024);
    const sibling = await createConference(sharedWorkspaceId, 'sibling', 2025);
    const ungrantedSibling = await createConference(sharedWorkspaceId, 'ungranted', 2027);
    const other = await createConference(otherWorkspaceId, 'other', 2026);

    await db.query(
        `INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
         VALUES ($1, $2, $3, 'lead_chair'),
                ($1, $4, $3, 'viewer'),
                ($5, $6, $7, 'viewer'),
                ($1, $2, $7, 'chair')`,
        [
            sharedWorkspaceId, primary.conferenceId, chairUserId,
            sibling.conferenceId,
            otherWorkspaceId, other.conferenceId, viewerUserId
        ]
    );

    const factorLookups = [];
    const privilegedMfaMiddleware = createPrivilegedMfaMiddleware(async input => {
        factorLookups.push(input);
        return approvedFactorId;
    }, async () => null);
    const actors = {
        chair: { id: chairUserId, sessionId: chairSessionId },
        viewer: { id: viewerUserId, sessionId: viewerSessionId }
    };
    const app = appModule.createApp({
        privilegedMfaMiddleware,
        authMiddleware(req, res, next) {
            const token = req.get('authorization')?.match(/^Bearer (chair|viewer)$/)?.[1];
            if (!token) return res.status(401).json({ error: 'Authentication required' });
            const actor = actors[token];
            const approved = req.get('x-test-approved') !== 'false';
            const aal2 = req.get('x-test-aal') === 'aal2';
            req.user = {
                sub: actor.id,
                session_id: actor.sessionId,
                aal: aal2 ? 'aal2' : 'aal1',
                amr: aal2 ? [{ method: 'totp' }] : [],
                app_metadata: { confqual_access_approved: approved }
            };
            req.authUser = {
                id: actor.id,
                email: `${token}@example.test`,
                email_confirmed_at: req.get('x-test-unconfirmed') ? null : '2026-11-30T00:00:00Z',
                app_metadata: {
                    confqual_access_approved: approved,
                    confqual_approved_totp_factor_id: approvedFactorId
                }
            };
            next();
        },
        workspaceMiddleware(req, _res, next) {
            req.workspaceId = privateWorkspaceId;
            req.workspaceRole = 'admin';
            db.withWorkspace(privateWorkspaceId, () => next());
        }
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const accessUrl = `${origin}/api/conference-access`;
    const headers = (actor, options = {}) => ({
        authorization: `Bearer ${actor}`,
        ...(options.aal2 ?? actor === 'viewer' ? { 'x-test-aal': 'aal2' } : {}),
        ...(options.approved === false ? { 'x-test-approved': 'false' } : {})
    });
    const editionPath = record =>
        `${accessUrl}/${record.conferenceId}/editions/${record.editionId}`;

    const draftUrl = `${accessUrl}/drafts`;
    const createDraft = (actor, workspaceId, options, name = ' Synthetic conference ') => fetch(draftUrl, {
        method: 'POST',
        headers: { ...headers(actor, options), 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId, name, year: 2028 })
    });
    const approvedMfa = { aal2: true };
    assert.equal((await createDraft('chair', privateWorkspaceId, {})).status, 403);
    assert.equal((await createDraft('chair', privateWorkspaceId, { ...approvedMfa, approved: false })).status, 403);
    assert.equal((await createDraft('chair', sharedWorkspaceId, approvedMfa)).status, 403);
    const createdDraft = await createDraft('chair', privateWorkspaceId, approvedMfa);
    assert.equal(createdDraft.status, 201);
    const draft = await createdDraft.json();
    assert.equal(draft.name, 'Synthetic conference');
    assert.equal(draft.year, 2028);
    const ownDrafts = await fetch(draftUrl, { headers: headers('chair', approvedMfa) });
    assert.equal(ownDrafts.status, 200);
    assert.deepEqual(await ownDrafts.json(), [{ ...draft, published: false }]);

    const trackUrl = `${draftUrl}/${draft.id}/tracks`;
    const creatorHeaders = headers('chair', approvedMfa);
    const policy = { version: 0, deadline: '2028-04-02T17:00:00.000Z', timeZone: 'Europe/Istanbul' };
    const saveTrack = (track, body, actor = creatorHeaders) => fetch(`${trackUrl}/${track}`, {
        method: 'PUT', headers: { ...actor, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const rehearse = (track, actor = creatorHeaders) =>
        fetch(`${trackUrl}/${track}/rehearsal`, { headers: actor });
    const validatePublication = (actor = creatorHeaders) =>
        fetch(`${draftUrl}/${draft.id}/publication-validation`, { headers: actor });
    const publicationPath = id => `${draftUrl}/${id}/publication`;
    const publish = (id, body, actor = creatorHeaders) => fetch(publicationPath(id), {
        method: 'POST', headers: { ...actor, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const readPublished = (id, actor = creatorHeaders) => fetch(publicationPath(id), { headers: actor });
    const initialVersions = { researchVersion: 1, demosVersion: 1 };
    assert.equal((await publish(draft.id, initialVersions, headers('viewer', approvedMfa))).status, 404);
    assert.equal((await publish(draft.id, initialVersions, headers('chair'))).status, 403);
    assert.equal((await publish(draft.id, initialVersions, headers('chair', { ...approvedMfa, approved: false }))).status, 403);
    assert.equal((await publish(draft.id, { researchVersion: 0, demosVersion: 1 })).status, 400);
    assert.equal((await publish(draft.id, initialVersions)).status, 409);
    assert.equal(await (await readPublished(draft.id)).json(), null);
    assert.equal((await validatePublication(headers('viewer', approvedMfa))).status, 404);
    assert.equal((await validatePublication(headers('chair'))).status, 403);
    assert.equal((await validatePublication(headers('chair', { ...approvedMfa, approved: false }))).status, 403);
    const emptyValidation = await validatePublication();
    assert.equal(emptyValidation.status, 200);
    assert.equal((await emptyValidation.json()).errors.length, 2);
    assert.equal((await rehearse('research')).status, 404);
    assert.equal((await saveTrack('research', { ...policy, timeZone: 'Invalid/Zone' })).status, 400);
    assert.equal((await saveTrack('research', policy, headers('viewer', approvedMfa))).status, 404);
    const initialTrack = await saveTrack('research', policy);
    assert.equal(initialTrack.status, 200);
    const savedResearch = await initialTrack.json();
    assert.equal(savedResearch.version, 1);
    assert.deepEqual(savedResearch.template, { admission: 'open', form: 'blind_pdf', anonymous: true });
    const incomplete = await validatePublication();
    assert.equal(incomplete.status, 200);
    assert.deepEqual(await incomplete.json(), {
        ready: false,
        revisions: [{ track: 'research', version: 1 }],
        errors: ['Save the Invited Demos policy.']
    });
    const demo = { ...policy, deadline: '2028-04-09T17:00:00.000Z' };
    const savedDemo = await saveTrack('demos', {
        ...demo, template: { admission: 'open', form: 'blind_pdf', anonymous: true }
    });
    assert.equal(savedDemo.status, 200);
    assert.deepEqual((await savedDemo.json()).template, { admission: 'invited', form: 'short_abstract', anonymous: false });
    const revisions = await Promise.all([
        saveTrack('research', { ...policy, version: 1, timeZone: 'UTC' }),
        saveTrack('research', { ...policy, version: 1, timeZone: 'Europe/London' })
    ]);
    assert.deepEqual(revisions.map(response => response.status).sort(), [200, 409]);
    const policies = await fetch(trackUrl, { headers: creatorHeaders });
    assert.equal(policies.status, 200);
    assert.deepEqual((await policies.json()).map(item => [item.track, item.version, item.deadline]), [
        ['demos', 1, demo.deadline], ['research', 2, policy.deadline]
    ]);

    assert.equal((await rehearse('research', headers('viewer', approvedMfa))).status, 404);
    assert.equal((await rehearse('research', headers('chair'))).status, 403);
    for (const [track, version, open] of [['research', 2, true], ['demos', 1, false]]) {
        const response = await rehearse(track);
        assert.equal(response.status, 200);
        const rehearsal = await response.json();
        assert.equal(rehearsal.version, version);
        assert.deepEqual(rehearsal.template, track === 'research' ? savedResearch.template :
            { admission: 'invited', form: 'short_abstract', anonymous: false });
        assert.deepEqual(rehearsal.scenarios.map(result => result.allowed), [
            open, true, false, false, true, false
        ]);
    }

    const completeValidation = await validatePublication();
    assert.equal(completeValidation.status, 200);
    assert.deepEqual(await completeValidation.json(), {
        ready: true,
        revisions: [{ track: 'demos', version: 1 }, { track: 'research', version: 2 }],
        errors: []
    });
    assert.equal((await saveTrack('demos', { ...demo, version: 1, deadline: policy.deadline })).status, 200);
    const conflictingValidation = await validatePublication();
    assert.equal(conflictingValidation.status, 200);
    assert.deepEqual(await conflictingValidation.json(), {
        ready: false,
        revisions: [{ track: 'demos', version: 2 }, { track: 'research', version: 2 }],
        errors: ['The Invited Demos deadline must be later than the Research Papers deadline.']
    });
    assert.equal((await publish(draft.id, { researchVersion: 2, demosVersion: 2 })).status, 409);
    assert.equal((await saveTrack('demos', { ...demo, version: 2 })).status, 200);
    assert.equal((await (await validatePublication()).json()).ready, true);
    const { rows: historicalPolicies } = await db.query(`
        SELECT track, version, template FROM draft_track_policy WHERE draft_id = $1 ORDER BY track, version`, [draft.id]);
    assert.deepEqual(historicalPolicies.map(({ track, version }) => [track, version]), [
        ['demos', 1], ['demos', 2], ['demos', 3], ['research', 1], ['research', 2]
    ]);
    for (const { track, template } of historicalPolicies) {
        assert.deepEqual(template, track === 'research' ? savedResearch.template :
            { admission: 'invited', form: 'short_abstract', anonymous: false });
    }
    await db.query(`INSERT INTO workspace_member (workspace_id, user_id, role)
        VALUES ($1, $2, 'admin')`, [privateWorkspaceId, viewerUserId]);
    assert.equal((await validatePublication(headers('viewer', approvedMfa))).status, 404);
    await db.query(`DELETE FROM workspace_member WHERE workspace_id = $1 AND user_id = $2`,
        [privateWorkspaceId, viewerUserId]);
    await db.query(`UPDATE workspace_member SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2`,
        [privateWorkspaceId, chairUserId]);
    assert.equal((await validatePublication()).status, 404);
    assert.equal((await publish(draft.id, { researchVersion: 2, demosVersion: 3 })).status, 404);
    await db.query(`UPDATE workspace_member SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2`,
        [privateWorkspaceId, chairUserId]);

    const latestVersions = { researchVersion: 2, demosVersion: 3 };
    assert.equal((await publish(draft.id, initialVersions)).status, 409);
    const published = await Promise.all([publish(draft.id, latestVersions), publish(draft.id, latestVersions)]);
    assert.deepEqual(published.map(response => response.status).sort(), [200, 201]);
    const [firstPublication, secondPublication] = await Promise.all(published.map(response => response.json()));
    assert.deepEqual(firstPublication, secondPublication);
    assert.equal(firstPublication.draft_id, draft.id);
    assert.equal(firstPublication.research_version, 2);
    assert.equal(firstPublication.demos_version, 3);
    assert.deepEqual(await (await readPublished(draft.id)).json(), firstPublication);
    assert.equal((await readPublished(draft.id, headers('viewer', approvedMfa))).status, 404);
    assert.equal((await readPublished(draft.id, headers('chair'))).status, 403);
    assert.equal((await publish(draft.id, initialVersions)).status, 409);
    assert.equal((await saveTrack('demos', { ...demo, version: 3, timeZone: 'UTC' })).status, 409);
    assert.equal((await rehearse('demos')).status, 200);

    async function readyDraft(name, researchPolicy = policy, demosPolicy = demo) {
        const response = await createDraft('chair', privateWorkspaceId, approvedMfa, name);
        assert.equal(response.status, 201);
        const { id } = await response.json();
        for (const [track, body] of [['research', researchPolicy], ['demos', demosPolicy]]) {
            const saved = await fetch(`${draftUrl}/${id}/tracks/${track}`, {
                method: 'PUT', headers: { ...creatorHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
            });
            assert.equal(saved.status, 200);
        }
        return id;
    }
    const duplicate = await readyDraft(draft.name.toUpperCase());
    assert.equal((await publish(duplicate, initialVersions)).status, 409);
    const legacyCollision = await readyDraft(privateConference.name);
    assert.equal((await publish(legacyCollision, initialVersions)).status, 409);
    const [candidateA, candidateB] = await Promise.all([readyDraft('Native race'), readyDraft('Native race')]);
    const competing = await Promise.all([publish(candidateA, initialVersions), publish(candidateB, initialVersions)]);
    assert.deepEqual(competing.map(response => response.status).sort(), [201, 409]);
    const editRace = await readyDraft('Native edit race');
    const [racePublish, raceSave] = await Promise.all([
        publish(editRace, initialVersions),
        fetch(`${draftUrl}/${editRace}/tracks/research`, {
            method: 'PUT', headers: { ...creatorHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...policy, version: 1, timeZone: 'UTC' })
        })
    ]);
    assert.ok((racePublish.status === 201 && raceSave.status === 409) ||
        (racePublish.status === 409 && raceSave.status === 200));
    if (raceSave.status === 200) {
        assert.equal(await (await readPublished(editRace)).json(), null);
        assert.equal((await publish(editRace, { researchVersion: 2, demosVersion: 1 })).status, 201);
    }
    await db.query(`INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')`,
        [otherWorkspaceId, viewerUserId]);
    const otherActor = headers('viewer', approvedMfa);
    const otherDraftResponse = await createDraft('viewer', otherWorkspaceId, approvedMfa, draft.name);
    assert.equal(otherDraftResponse.status, 201);
    const otherDraft = await otherDraftResponse.json();
    for (const [track, body] of [['research', policy], ['demos', demo]]) {
        const saved = await fetch(`${draftUrl}/${otherDraft.id}/tracks/${track}`, {
            method: 'PUT', headers: { ...otherActor, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        assert.equal(saved.status, 200);
    }
    assert.equal((await publish(otherDraft.id, initialVersions, otherActor)).status, 201);
    assert.equal((await readPublished(otherDraft.id)).status, 404);
    await db.query(`DELETE FROM workspace_member WHERE workspace_id = $1 AND user_id = $2`,
        [otherWorkspaceId, viewerUserId]);
    assert.equal((await readPublished(otherDraft.id, otherActor)).status, 404);
    const { rows: [legacyCount] } = await db.query(`SELECT count(*)::int AS count FROM conference_series
        WHERE workspace_id = $1 AND (name = $2 OR name = 'Native race')`, [privateWorkspaceId, draft.name]);
    assert.equal(legacyCount.count, 0);

    const authorHeaders = headers('viewer');
    const admission = (id, track, actor = authorHeaders, query = '') =>
        fetch(`${accessUrl}/native-author/${id}/tracks/${track}/admission${query}`, { headers: actor });
    const invitations = (actor = authorHeaders) => fetch(`${accessUrl}/native-author/invitations`, { headers: actor });
    const inviteAuthor = (id, email, actor = creatorHeaders) => fetch(`${draftUrl}/${id}/author-invitations`, {
        method: 'POST', headers: { ...actor, 'Content-Type': 'application/json' }, body: JSON.stringify({ email })
    });
    const acceptAuthor = (id, actor = authorHeaders) => fetch(`${accessUrl}/native-author/invitations/${id}/accept`, {
        method: 'POST', headers: actor
    });
    const revokeAuthor = (id, invitationId, actor = creatorHeaders) => fetch(`${draftUrl}/${id}/author-invitations/${invitationId}`, {
        method: 'DELETE', headers: actor
    });
    assert.deepEqual(await (await admission(draft.id, 'research')).json(), { version: 2, allowed: true });
    assert.deepEqual(await (await admission(draft.id, 'demos')).json(), {
        version: 3, allowed: false, reason: 'invitation_required'
    });
    assert.equal((await admission(duplicate, 'research')).status, 404);
    assert.equal((await admission(draft.id, 'research', { ...authorHeaders, 'x-test-unconfirmed': 'true' })).status, 403);
    const unapprovedAdmission = await admission(draft.id, 'research', headers('viewer', { approved: false }));
    assert.deepEqual([unapprovedAdmission.status, (await unapprovedAdmission.json()).code], [403, 'mfa_required'], 'authors need an approved authenticator as well');
    assert.equal((await admission(draft.id, 'research', {})).status, 401);
    assert.equal((await inviteAuthor(draft.id, 'viewer@example.test', headers('viewer', { aal2: false }))).status, 403);
    assert.equal((await inviteAuthor(draft.id, 'viewer@example.test', headers('viewer', approvedMfa))).status, 404);
    assert.equal((await inviteAuthor(draft.id, 'invalid')).status, 400);
    assert.equal((await inviteAuthor(duplicate, 'viewer@example.test')).status, 404);
    const authorInvite = await inviteAuthor(draft.id, ' VIEWER@example.test ');
    assert.equal(authorInvite.status, 201);
    const invitedAuthor = await authorInvite.json();
    assert.equal(invitedAuthor.email, 'viewer@example.test');
    assert.equal((await inviteAuthor(draft.id, invitedAuthor.email)).status, 409);
    assert.equal((await invitations({ ...authorHeaders, 'x-test-unconfirmed': 'true' })).status, 403);
    assert.deepEqual(await (await invitations(headers('chair', approvedMfa))).json(), []);
    assert.deepEqual((await (await invitations()).json()).map(item => [item.id, item.status]), [[invitedAuthor.id, 'pending']]);
    assert.equal((await acceptAuthor(invitedAuthor.id, headers('chair', approvedMfa))).status, 404);
    assert.equal((await acceptAuthor(invitedAuthor.id, { ...authorHeaders, 'x-test-unconfirmed': 'true' })).status, 404);
    assert.equal((await admission(draft.id, 'demos')).status, 200);
    assert.equal((await (await admission(draft.id, 'demos')).json()).allowed, false);
    const acceptance = await Promise.all([acceptAuthor(invitedAuthor.id), acceptAuthor(invitedAuthor.id)]);
    assert.deepEqual(acceptance.map(response => response.status).sort(), [204, 404]);
    assert.deepEqual(await (await admission(draft.id, 'demos')).json(), { version: 3, allowed: true });
    assert.equal((await (await admission(editRace, 'demos')).json()).allowed, false);
    assert.deepEqual((await (await invitations()).json()).map(item => [item.id, item.status]), [[invitedAuthor.id, 'accepted']]);
    assert.equal((await revokeAuthor(draft.id, invitedAuthor.id, headers('viewer', approvedMfa))).status, 404);
    assert.equal((await revokeAuthor(editRace, invitedAuthor.id)).status, 404);
    assert.equal((await revokeAuthor(draft.id, invitedAuthor.id)).status, 204);
    assert.equal((await (await admission(draft.id, 'demos')).json()).allowed, false);
    const expiring = await (await inviteAuthor(draft.id, invitedAuthor.email)).json();
    await db.query(`UPDATE native_author_invitation SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id = $1`, [expiring.id]);
    assert.equal((await acceptAuthor(expiring.id)).status, 404);
    assert.deepEqual(await (await invitations()).json(), []);
    assert.equal((await inviteAuthor(draft.id, invitedAuthor.email)).status, 201);
    const closed = await readyDraft('Closed native', policy, demo);
    assert.equal((await publish(closed, initialVersions)).status, 201);
    await db.query("UPDATE draft_track_policy SET deadline = deadline - INTERVAL '28 years' WHERE draft_id = $1", [closed]);
    assert.deepEqual(await (await admission(closed, 'research', authorHeaders, '?at=1999-01-01T00:00:00Z')).json(), {
        version: 1, allowed: false, reason: 'deadline_closed'
    });
    assert.equal((await inviteAuthor(closed, invitedAuthor.email)).status, 409);

    const unauthenticated = await fetch(accessUrl);
    assert.equal(unauthenticated.status, 401);

    const unapproved = await fetch(accessUrl, {
        headers: headers('chair', { aal2: true, approved: false })
    });
    assert.equal(unapproved.status, 403);
    assert.equal((await unapproved.json()).code, 'mfa_required');

    const chairAtAal1 = await fetch(accessUrl, { headers: headers('chair') });
    assert.equal(chairAtAal1.status, 403);
    assert.equal((await chairAtAal1.json()).code, 'mfa_required');

    const chairList = await fetch(accessUrl, { headers: headers('chair', { aal2: true }) });
    assert.equal(chairList.status, 200);
    assert.deepEqual(await chairList.json(), [
        {
            id: primary.conferenceId,
            name: primary.name,
            short_name: primary.shortName,
            role: 'lead_chair'
        },
        {
            id: sibling.conferenceId,
            name: sibling.name,
            short_name: sibling.shortName,
            role: 'viewer'
        }
    ]);
    assert.deepEqual(factorLookups.at(-1), { sessionId: chairSessionId, userId: chairUserId });
    const rosterPath = id => `${accessUrl}/${id}/members`;
    const roster = await fetch(rosterPath(primary.conferenceId), { headers: headers('chair', { aal2: true }) });
    assert.equal(roster.status, 200);
    assert.deepEqual(await roster.json(), [
        { user_id: chairUserId, role: 'lead_chair', is_current_user: true },
        { user_id: viewerUserId, role: 'chair', is_current_user: false }
    ]);
    assert.equal((await fetch(rosterPath(primary.conferenceId), { headers: headers('chair') })).status, 403);
    assert.equal((await fetch(rosterPath(primary.conferenceId), { headers: headers('viewer', { aal2: true }) })).status, 404);
    assert.equal((await fetch(rosterPath(sibling.conferenceId), { headers: headers('chair', { aal2: true }) })).status, 404);

    const primaryCount = await fetch(editionPath(primary), {
        headers: headers('chair', { aal2: true })
    });
    assert.equal(primaryCount.status, 200);
    const editionsPath = record => `${accessUrl}/${record.conferenceId}/editions`;
    const scopedEditions = await fetch(editionsPath(primary), { headers: headers('chair', { aal2: true }) });
    assert.equal(scopedEditions.status, 200);
    assert.deepEqual(await scopedEditions.json(), [{ id: primary.editionId, year: primary.year }]);
    assert.equal((await fetch(editionsPath(primary), { headers: headers('chair') })).status, 403);
    assert.equal((await fetch(editionsPath(ungrantedSibling), { headers: headers('chair', { aal2: true }) })).status, 404);
    const viewerEditions = await fetch(editionsPath(other), { headers: headers('viewer') });
    assert.equal(viewerEditions.status, 200);
    assert.deepEqual(await viewerEditions.json(), [{ id: other.editionId, year: other.year }]);
    assert.deepEqual(await primaryCount.json(), {
        id: primary.editionId,
        year: primary.year,
        total_papers: primary.totalPapers,
        total_reviews: primary.totalReviews,
        author_warning
    });

    const queuePath = (record, editionId = record.editionId) =>
        `${editionsPath(record)}/${editionId}/action-center`;
    assert.equal((await fetch(queuePath(other), { headers: headers('viewer') })).status, 403);
    assert.equal((await fetch(queuePath(primary, sibling.editionId), { headers: headers('chair', { aal2: true }) })).status, 404);
    assert.equal((await fetch(queuePath(primary), { headers: headers('chair', { aal2: true }) })).status, 200);

    async function seedAction(record) {
        const { rows: [item] } = await db.withWorkspace(sharedWorkspaceId, () => db.query(
            `INSERT INTO alert_occurrence
                (edition_id, fingerprint, severity, category, title, message, action_label)
             VALUES ($1, $2, 'HIGH', 'TEST', 'Test alert', 'Test message', 'Review') RETURNING id`,
            [record.editionId, 'a'.repeat(64)]
        ));
        return item.id;
    }

    const itemId = await seedAction(primary);
    const siblingItemId = await seedAction(sibling);
    const actionHeaders = { ...headers('chair', { aal2: true }), 'Content-Type': 'application/json' };
    const transition = (id, action, assigneeUserId) => fetch(`${queuePath(primary)}/${id}`, {
        method: 'PATCH', headers: actionHeaders, body: JSON.stringify({ action, assigneeUserId })
    });
    assert.equal((await transition(siblingItemId, 'resolve')).status, 404);
    assert.equal((await fetch(`${queuePath(primary)}/${siblingItemId}/history`, { headers: actionHeaders })).status, 404);
    assert.equal((await transition(itemId, 'assign', randomUUID())).status, 400);
    assert.equal((await transition(itemId, 'assign', chairUserId)).status, 200);
    assert.equal((await (await transition(itemId, 'resolve')).json()).status, 'resolved');
    assert.equal((await (await transition(itemId, 'reopen')).json()).status, 'assigned');
    const actionHistory = await fetch(`${queuePath(primary)}/${itemId}/history`, { headers: actionHeaders });
    assert.equal(actionHistory.status, 200);
    assert.deepEqual((await actionHistory.json()).events.map(event => event.type), ['assigned', 'resolved', 'reopened']);

    for (const [actor, record] of [['chair', sibling], ['viewer', other]]) {
        const response = await fetch(editionPath(record), { headers: headers(actor, approvedMfa) });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
            id: record.editionId,
            year: record.year,
            total_papers: record.totalPapers,
            total_reviews: record.totalReviews,
            author_warning
        });
    }
    const withoutFactor = await fetch(editionPath(other), { headers: headers('viewer', { aal2: false }) });
    assert.equal(withoutFactor.status, 403, 'viewers need their authenticator as well');

    const viewerList = await fetch(accessUrl, { headers: headers('viewer', { aal2: false }) });
    assert.equal(viewerList.status, 403, 'an account with a chair grant needs MFA to list grants');

    for (const url of [
        `${accessUrl}/${primary.conferenceId}/editions/${sibling.editionId}`,
        editionPath(ungrantedSibling),
        editionPath(other),
        `${accessUrl}/2147483647/editions/2147483647`
    ]) {
        const response = await fetch(url, { headers: headers('chair', { aal2: true }) });
        assert.equal(response.status, 404, url);
    }
    for (const url of [
        `${accessUrl}/abc/editions/${primary.editionId}`,
        `${accessUrl}/${primary.conferenceId}/editions/0`,
        `${accessUrl}/2147483648/editions/${primary.editionId}`
    ]) {
        const response = await fetch(url, { headers: headers('chair', { aal2: true }) });
        assert.equal(response.status, 400, url);
    }

    const legacyList = await fetch(`${origin}/api/analytics/conferences`, {
        headers: headers('chair', { aal2: true })
    });
    assert.equal(legacyList.status, 200);
    const legacyRows = await legacyList.json();
    assert.ok(legacyRows.some(row => row.id === privateConference.editionId));
    assert.ok(!legacyRows.some(row =>
        [primary.editionId, sibling.editionId, ungrantedSibling.editionId, other.editionId].includes(row.id)));

    await db.query(
        'DELETE FROM conference_member WHERE workspace_id = $1 AND conference_id = $2 AND user_id = $3',
        [sharedWorkspaceId, sibling.conferenceId, chairUserId]
    );
    const afterRevoke = await fetch(accessUrl, { headers: headers('chair', { aal2: true }) });
    assert.equal(afterRevoke.status, 200);
    assert.deepEqual((await afterRevoke.json()).map(row => row.id), [primary.conferenceId]);
    const revokedDirect = await fetch(editionPath(sibling), { headers: headers('chair', { aal2: true }) });
    assert.equal(revokedDirect.status, 404);
    assert.equal((await fetch(editionsPath(sibling), { headers: headers('chair', { aal2: true }) })).status, 404);

    const edit = (conference, target, method, role, actor = 'chair', aal2 = true) => fetch(
        `${rosterPath(conference.conferenceId)}/${target}`, {
            method,
            headers: { ...headers(actor, { aal2 }), 'Content-Type': 'application/json' },
            body: method === 'PATCH' ? JSON.stringify({ role }) : undefined
        }
    );
    assert.equal((await edit(primary, viewerUserId, 'PATCH', 'lead_chair')).status, 400);
    assert.equal((await edit(primary, chairUserId, 'DELETE')).status, 404);
    assert.equal((await edit(primary, viewerUserId, 'DELETE', null, 'viewer')).status, 404);
    assert.equal((await edit(primary, viewerUserId, 'DELETE', null, 'chair', false)).status, 403);
    assert.equal((await edit(other, viewerUserId, 'DELETE')).status, 404);
    assert.equal((await edit(primary, viewerUserId, 'PATCH', 'viewer')).status, 204);
    assert.equal((await edit(primary, viewerUserId, 'PATCH', 'viewer')).status, 204);
    assert.equal((await fetch(editionPath(primary), { headers: headers('viewer') })).status, 200);
    assert.equal((await edit(primary, viewerUserId, 'DELETE')).status, 204);
    assert.equal((await fetch(editionPath(primary), { headers: headers('viewer') })).status, 404);
    assert.equal((await fetch(editionPath(other), { headers: headers('viewer') })).status, 200);
    const { rows: changes } = await db.query(`
        SELECT actor_user_id, member_user_id, previous_role, new_role FROM conference_member_change
        WHERE workspace_id = $1 AND conference_id = $2 ORDER BY changed_at`,
    [sharedWorkspaceId, primary.conferenceId]);
    assert.deepEqual(changes, [
        { actor_user_id: chairUserId, member_user_id: viewerUserId, previous_role: 'chair', new_role: 'viewer' },
        { actor_user_id: chairUserId, member_user_id: viewerUserId, previous_role: 'viewer', new_role: null }
    ]);

    const outgoing = `${accessUrl}/${primary.conferenceId}/invitations`;
    const incoming = `${accessUrl}/invitations`;
    const leadHeaders = headers('chair', { aal2: true });
    const createInvite = (authHeaders, role = 'viewer') => fetch(outgoing, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: ' Viewer@Example.Test ', role })
    });
    const accept = (id, authHeaders = headers('viewer')) =>
        fetch(`${incoming}/${id}/accept`, { method: 'POST', headers: authHeaders });
    const listIncoming = () => fetch(incoming, { headers: headers('viewer') }).then(r => r.json());
    assert.equal((await createInvite(headers('chair'))).status, 403);
    assert.equal((await createInvite(leadHeaders, 'lead_chair')).status, 400);
    assert.equal((await createInvite(leadHeaders)).status, 201);
    assert.equal((await createInvite(leadHeaders)).status, 409);
    const [expired] = await listIncoming();
    assert.equal(expired.conference_name, primary.name);
    assert.equal((await accept(expired.id, leadHeaders)).status, 404);
    assert.equal((await accept(expired.id, { ...headers('viewer'), 'x-test-unconfirmed': 'true' })).status, 404);
    await db.query("UPDATE conference_invitation SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired.id]);
    assert.deepEqual(await listIncoming(), []);
    assert.equal((await accept(expired.id)).status, 404);
    assert.equal((await createInvite(leadHeaders)).status, 201);
    const [revoked] = await listIncoming();
    assert.notEqual(revoked.id, expired.id);
    const pendingResponse = await fetch(outgoing, { headers: leadHeaders });
    assert.equal(pendingResponse.status, 200);
    assert.deepEqual((await pendingResponse.json()).map(row => row.id), [revoked.id]);
    assert.equal((await fetch(`${outgoing}/${revoked.id}`, { method: 'DELETE', headers: leadHeaders })).status, 204);
    assert.equal((await accept(revoked.id)).status, 404);
    assert.equal((await createInvite(leadHeaders)).status, 201);
    const [current] = await listIncoming();
    const attempts = await Promise.all([accept(current.id), accept(current.id)]);
    assert.deepEqual(attempts.map(r => r.status).sort(), [204, 404]);
    assert.deepEqual(await listIncoming(), []);
    assert.equal((await fetch(editionPath(primary), { headers: headers('viewer') })).status, 200);

    // Promotion must hand the member a usable activation code; losing the role must cancel it.
    const claimCode = proof => fetch(`${origin}/api/auth/activation/claim`, {
        method: 'POST',
        headers: { ...headers('viewer'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof })
    });
    const promoted = await edit(primary, viewerUserId, 'PATCH', 'chair');
    assert.equal(promoted.status, 200);
    assert.equal(promoted.headers.get('cache-control'), 'no-store');
    const { activationProof: promotionProof } = await promoted.json();
    assert.match(promotionProof.proof, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await edit(primary, viewerUserId, 'PATCH', 'viewer')).status, 204);
    assert.equal((await claimCode(promotionProof.proof)).status, 404);
    const { activationProof: secondProof } = await (await edit(primary, viewerUserId, 'PATCH', 'chair')).json();
    const claimedPromotion = await claimCode(secondProof.proof);
    assert.equal(claimedPromotion.status, 200);
    assert.equal((await claimedPromotion.json()).claimed, true);
    assert.equal((await edit(primary, viewerUserId, 'PATCH', 'viewer')).status, 204);

    const chairInviteResponse = await createInvite(leadHeaders, 'chair');
    assert.equal(chairInviteResponse.status, 201);
    const chairInvite = await chairInviteResponse.json();
    assert.equal(chairInvite.role, 'chair');
    assert.match(chairInvite.activationProof.proof, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(new Date(chairInvite.activationProof.expiresAt).getTime() - Date.now() > 59 * 60 * 1000);
    const listedChairInvite = await fetch(outgoing, { headers: leadHeaders }).then(response => response.json());
    assert.equal(Object.hasOwn(listedChairInvite.find(row => row.id === chairInvite.id), 'activationProof'), false);
    // An existing viewer who accepts a chair invitation is upgraded, with an audit record.
    assert.equal((await accept(chairInvite.id)).status, 204);
    const memberRole = async () => (await db.query(`SELECT role FROM conference_member
        WHERE workspace_id = $1 AND conference_id = $2 AND user_id = $3`,
    [sharedWorkspaceId, primary.conferenceId, viewerUserId])).rows[0].role;
    assert.equal(await memberRole(), 'chair');
    const { rows: [upgrade] } = await db.query(`SELECT actor_user_id, previous_role, new_role FROM conference_member_change
        WHERE workspace_id = $1 AND conference_id = $2 AND member_user_id = $3 ORDER BY changed_at DESC LIMIT 1`,
    [sharedWorkspaceId, primary.conferenceId, viewerUserId]);
    assert.deepEqual(upgrade, { actor_user_id: chairUserId, previous_role: 'viewer', new_role: 'chair' });
    assert.equal((await createInvite(leadHeaders, 'viewer')).status, 201);
    const [downgrade] = await listIncoming();
    assert.equal((await accept(downgrade.id)).status, 409);
    assert.equal(await memberRole(), 'chair');
    assert.equal((await fetch(`${outgoing}/${downgrade.id}`, { method: 'DELETE', headers: leadHeaders })).status, 204);
    assert.equal((await edit(primary, viewerUserId, 'PATCH', 'viewer')).status, 204);

    // A role decision cancels invitations sent before it, so an old one cannot undo it.
    for (const [method, role] of [['PATCH', 'viewer'], ['DELETE', null]]) {
        const stale = await (await createInvite(leadHeaders, 'chair')).json();
        assert.equal((await edit(primary, viewerUserId, 'PATCH', 'chair')).status, 200);
        assert.equal((await edit(primary, viewerUserId, method, role)).status, 204);
        assert.deepEqual(await listIncoming(), []);
        assert.equal((await accept(stale.id)).status, 404, `stale invitation after ${method}`);
        assert.equal((await claimCode(stale.activationProof.proof)).status, 404);
    }
    assert.equal((await createInvite(leadHeaders)).status, 201);
    const [rejoin] = await listIncoming();
    assert.equal((await accept(rejoin.id)).status, 204);

    const revocable = await (await createInvite(leadHeaders, 'chair')).json();
    assert.equal((await fetch(`${outgoing}/${revocable.id}`, { method: 'DELETE', headers: leadHeaders })).status, 204);
    const { rows: [revokedChairProof] } = await db.query(`SELECT revoked_at FROM trusted_activation_proof
        WHERE scope_kind = 'conference_invitation' AND scope_id = $1`, [revocable.id]);
    assert.ok(revokedChairProof.revoked_at instanceof Date);

    const setupUrl = `${accessUrl}/lead-chair-setup`;
    const claimLead = (conference, authHeaders) => fetch(
        `${accessUrl}/${conference.conferenceId}/lead-chair`, { method: 'POST', headers: authHeaders }
    );
    assert.deepEqual(await (await fetch(setupUrl, { headers: leadHeaders })).json(), [
        { id: privateConference.conferenceId, name: privateConference.name }
    ]);
    assert.deepEqual(await (await fetch(setupUrl, { headers: headers('viewer') })).json(), []);
    assert.equal((await claimLead(privateConference, headers('chair'))).status, 403);
    assert.equal((await claimLead(privateConference, headers('viewer', { aal2: true }))).status, 404);
    assert.equal((await claimLead(ungrantedSibling, leadHeaders)).status, 404);

    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')",
        [privateWorkspaceId, viewerUserId]);
    const competingHeaders = [leadHeaders, headers('viewer', { aal2: true })];
    const claims = await Promise.all(competingHeaders.map(authHeaders => claimLead(privateConference, authHeaders)));
    assert.deepEqual(claims.map(response => response.status).sort(), [204, 409]);
    const winner = competingHeaders[claims.findIndex(response => response.status === 204)];
    assert.equal((await claimLead(privateConference, winner)).status, 204);
    assert.equal((await fetch(rosterPath(privateConference.conferenceId), { headers: winner })).status, 200);
    assert.deepEqual(await (await fetch(setupUrl, { headers: leadHeaders })).json(), []);

    await db.query(`
        INSERT INTO submission_custom_field (workspace_id, edition_id, name, type, visibility, paper_values)
        VALUES ($1, $2, 'Internal', 'text', 'chairs', '{"1":"private"}'),
               ($1, $2, 'Public', 'text', 'workspace', '{"1":"=1+1"}')`,
    [sharedWorkspaceId, primary.editionId]);
    const paperPath = `${editionPath(primary)}/papers`;
    const chairPaperResponse = await fetch(paperPath, { headers: leadHeaders });
    assert.equal(chairPaperResponse.status, 200);
    const chairPapers = await chairPaperResponse.json();
    assert.deepEqual(chairPapers.fields, ['Internal', 'Public']);
    assert.deepEqual(chairPapers.papers.map(paper => paper.values), [['private', '=1+1']]);
    const viewerPaperResponse = await fetch(paperPath, { headers: headers('viewer') });
    assert.equal(viewerPaperResponse.status, 200);
    const viewerPapers = await viewerPaperResponse.json();
    assert.deepEqual(viewerPapers.fields, ['Public']);
    assert.deepEqual(viewerPapers.papers.map(paper => paper.values), [['=1+1']]);
    assert.equal((await fetch(`${editionPath(ungrantedSibling)}/papers`, { headers: leadHeaders })).status, 404);
    assert.equal((await fetch(paperPath, { headers: headers('chair') })).status, 403);

    await db.query(`
        INSERT INTO settings (workspace_id, is_anonymized) VALUES ($1, true)
        ON CONFLICT (workspace_id) DO UPDATE SET is_anonymized = true`, [sharedWorkspaceId]);
    const anonymized = await fetch(paperPath, { headers: leadHeaders });
    assert.deepEqual((await anonymized.json()).fields, []);
    await db.query(`
        INSERT INTO paper (workspace_id, edition_id, title)
        SELECT $1, $2, 'Pagination fixture' FROM generate_series(1, 100)`, [sharedWorkspaceId, primary.editionId]);
    const first = await fetch(paperPath, { headers: leadHeaders }).then(r => r.json());
    assert.equal(first.papers.length, 100);
    const next = await fetch(`${paperPath}?after=${first.next}`, { headers: leadHeaders }).then(r => r.json());
    assert.equal(next.papers.length, 1);
    assert.ok(next.papers[0].id > first.next);
    assert.equal(next.next, null);

    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Submissions').addRows([
        ['#', 'Title', 'Internal note'],
        [71, 'A scoped import', 'Chair note']
    ]);
    const buffer = await workbook.xlsx.writeBuffer();
    const upload = (mapping) => {
        const data = new FormData();
        data.append('excelFile', new Blob([buffer], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        }), 'scoped.xlsx');
        if (mapping) data.append('mapping', JSON.stringify(mapping));
        data.append('conferenceName', ungrantedSibling.name);
        data.append('conferenceYear', '2090');
        return data;
    };
    const importBase = record => `${accessUrl}/${record.conferenceId}`;
    const previewAt = (record, authHeaders) => fetch(`${importBase(record)}/preview-import`, {
        method: 'POST', headers: authHeaders, body: upload()
    });
    assert.equal((await previewAt(primary, headers('viewer'))).status, 403);
    assert.equal((await previewAt(ungrantedSibling, leadHeaders)).status, 404);
    const preview = await previewAt(primary, leadHeaders);
    assert.equal(preview.status, 200);
    const mapping = await preview.json();
    assert.equal(mapping.canImport, true);
    assert.deepEqual(mapping.savedMappings, []);
    const confirmation = await fetch(`${importBase(primary)}/process-conference`, {
        method: 'POST', headers: leadHeaders, body: upload(mapping.mapping)
    });
    assert.equal(confirmation.status, 202, await confirmation.clone().text());
    const { pollUrl, importId } = await confirmation.json();
    assert.equal(pollUrl, `/api/conference-access/${primary.conferenceId}/import-status/${importId}`);
    let run;
    for (let attempt = 0; attempt < 100; attempt++) {
        const status = await fetch(origin + pollUrl, { headers: leadHeaders });
        assert.equal(status.status, 200);
        run = await status.json();
        if (!['queued', 'running'].includes(run.status)) break;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(run.status, 'done', run.error);
    const { rows: [imported] } = await db.query('SELECT conference_id, year FROM edition WHERE id = $1', [run.editionId]);
    assert.deepEqual(imported, { conference_id: primary.conferenceId, year: 2090 });
    await db.query(`
        INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
        VALUES ($1, $2, $3, 'chair')`, [sharedWorkspaceId, ungrantedSibling.conferenceId, chairUserId]);
    const siblingHistory = await fetch(`${importBase(ungrantedSibling)}/import-status`, { headers: leadHeaders });
    assert.deepEqual(await siblingHistory.json(), { runs: [] });
    assert.equal((await fetch(`${importBase(ungrantedSibling)}/import-status/${importId}`, { headers: leadHeaders })).status, 404);
    const history = await fetch(`${importBase(primary)}/import-status`, { headers: leadHeaders });
    assert.deepEqual((await history.json()).runs.map(item => item.id), [importId]);
});

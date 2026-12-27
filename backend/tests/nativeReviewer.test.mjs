import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import http from 'node:http';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import appModule from '../app.js';

test('native reviewer invitation, assignment, conflict denial, and assigned-only reads', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' &&
        ((target.port === '55442' && target.pathname === '/confqual_phase3_trial') ||
            (target.port === '55439' && target.pathname === '/confqual_support_trial'));
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const workspace = randomUUID();
    const chair = randomUUID();
    const reviewer = randomUUID();
    const alternate = randomUUID();
    const author = randomUUID();
    const draft = randomUUID();
    const sibling = randomUUID();
    const factor = randomUUID();
    const paper = randomUUID();
    const secondPaper = randomUUID();
    const coauthorPaper = randomUUID();
    const declaredConflictPaper = randomUUID();
    const chairPaper = randomUUID();
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });

    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [workspace, chair, `reviewer-${workspace}`]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspace, chair]);
    await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
        VALUES ($1, $2, $3, 'Reviewer test', 2028)`, [draft, workspace, chair]);
    const deadline = new Date(Date.now() + 60 * 60 * 1000);
    await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
        VALUES ($1, 'research', 1, $2, 'UTC', $3)`, [draft, deadline, { admission: 'open', form: 'blind_pdf', anonymous: true }]);
    await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
        VALUES ($1, 'demos', 1, $2, 'UTC', $3)`, [draft, new Date(deadline.getTime() + 60 * 60 * 1000),
        { admission: 'invited', form: 'short_abstract', anonymous: false }]);
    await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
        VALUES ($1, $2, 'Reviewer test', 2028, 1, 1)`, [draft, workspace]);
    await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
        VALUES ($1, $2, $3, 'Sibling reviewer test', 2029)`, [sibling, workspace, chair]);
    await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
        VALUES ($1, 'research', 1, $2, 'UTC', $3), ($1, 'demos', 1, $4, 'UTC', $5)`,
    [sibling, deadline, { admission: 'open', form: 'blind_pdf', anonymous: true }, new Date(deadline.getTime() + 60 * 60 * 1000),
        { admission: 'invited', form: 'short_abstract', anonymous: false }]);
    await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
        VALUES ($1, $2, 'Sibling reviewer test', 2029, 1, 1)`, [sibling, workspace]);

    const insertPaper = async (id, email, coauthors = [], ownerId = author, draftId = draft) => {
        await db.query(`INSERT INTO native_submission (id, draft_id, track, policy_version, author_id)
            VALUES ($1, $2, 'research', 1, $3)`, [id, draftId, ownerId]);
        const { rows: [file] } = await db.query(`INSERT INTO native_submission_file (submission_id, content)
            VALUES ($1, $2) RETURNING id`, [id, Buffer.from('%PDF-1.4 synthetic')]);
        await db.query(`INSERT INTO native_submission_revision
            (submission_id, version, request_id, request_hash, accepted_at, status, author_email, title, abstract, coauthors, file_id)
            VALUES ($1, 1, $2, $3, clock_timestamp(), 'submitted', $4, $5, 'Synthetic abstract', $6, $7)`,
        [id, randomUUID(), 'a'.repeat(64), email, `Paper ${id}`, JSON.stringify(coauthors), file.id]);
    };
    await insertPaper(paper, 'author@example.test');
    await insertPaper(secondPaper, 'author@example.test');
    await insertPaper(coauthorPaper, 'author@example.test', [{ email: 'reviewer@example.test', name: 'Reviewer' }]);
    await insertPaper(declaredConflictPaper, 'author@example.test');
    await insertPaper(chairPaper, 'chair@example.test', [], chair);
    await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [declaredConflictPaper, reviewer]);

    const unapproved = randomUUID();
    const actors = { chair, reviewer, alternate, unapproved, unassigned: randomUUID(), assistant: randomUUID(), otherAdmin: randomUUID() };
    const emails = { chair: 'chair@example.test', reviewer: 'reviewer@example.test', alternate: 'alternate@example.test' };
    const app = appModule.createApp({
        authMiddleware(req, res, next) {
            const actor = req.get('authorization')?.slice('Bearer '.length);
            if (!actors[actor]) return res.status(401).end();
            const aal2 = req.get('x-mfa') === 'true';
            const approved = actor !== 'unapproved' && req.get('x-unapproved') !== 'true';
            req.user = { sub: actors[actor], session_id: randomUUID(), aal: aal2 ? 'aal2' : 'aal1',
                amr: aal2 ? [{ method: 'totp' }] : [], app_metadata: { confqual_access_approved: approved } };
            req.authUser = { id: actors[actor], email: emails[actor] ?? `${actor}@example.test`,
                email_confirmed_at: req.get('x-unverified') ? null : '2026-01-01',
                app_metadata: { confqual_access_approved: approved, confqual_approved_totp_factor_id: factor } };
            next();
        },
        privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factor, async () => factor)
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/conference-access`;
    const request = (url, { actor = 'chair', method = 'GET', body, mfa = true, extra = {} } = {}) => fetch(base + url, {
        method,
        headers: { Authorization: `Bearer ${actor}`, 'x-mfa': String(mfa), ...extra,
            ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
    });

    let invitation;
    let appointmentId;
    let assignmentId;
    let reissuedAppointment;
    const route = `/native-chair/${draft}/reviewers/research/assignments`;
    await t.test('invitation security, expiry, and acceptance', async () => {
        const inviteRes = await request(`/drafts/${draft}/reviewer-invitations`, {
            method: 'POST', body: { track: 'research', email: emails.reviewer }
        });
        assert.equal(inviteRes.status, 201);
        assert.equal(inviteRes.headers.get('cache-control'), 'no-store');
        invitation = await inviteRes.json();
        assert.match(invitation.activationProof.proof, /^[A-Za-z0-9_-]{43}$/);
        assert.ok(new Date(invitation.activationProof.expiresAt).getTime() - Date.now() > 59 * 60 * 1000);
        assert.ok(new Date(invitation.expires_at).getTime() - Date.now() > 6 * 24 * 60 * 60 * 1000);
        const unapprovedInvitations = await request('/native-reviewers/invitations', { actor: 'unapproved' });
        assert.equal(unapprovedInvitations.status, 200);
        assert.deepEqual(await unapprovedInvitations.json(), []);
        assert.equal((await request(`/drafts/${draft}/reviewer-invitations`, { actor: 'alternate', method: 'POST',
            body: { track: 'research', email: emails.reviewer } })).status, 404);
        assert.equal((await request(`/drafts/${draft}/reviewer-invitations`, { method: 'POST', mfa: false,
            body: { track: 'research', email: emails.alternate } })).status, 403);
        const invitations = await (await request('/native-reviewers/invitations', { actor: 'reviewer' })).json();
        assert.equal(invitations[0].id, invitation.id);
        assert.equal(Object.hasOwn(invitations[0], 'activationProof'), false);
        assert.equal((await request(`/native-reviewers/invitations/${invitation.id}/accept`, { actor: 'alternate', method: 'POST' })).status, 404);
        assert.equal((await request(`/native-reviewers/invitations/${invitation.id}/accept`, { actor: 'alternate', method: 'POST',
            extra: { 'x-email': emails.reviewer } })).status, 404);
        assert.equal((await request(`/native-reviewers/invitations/${invitation.id}/decline`, { actor: 'reviewer', method: 'POST', mfa: false })).status, 204);
        assert.equal((await request(`/native-reviewers/invitations/${invitation.id}/accept`, { actor: 'reviewer', method: 'POST', mfa: false })).status, 404);
        const secondInvite = await request(`/drafts/${draft}/reviewer-invitations`, {
            method: 'POST', body: { track: 'research', email: emails.reviewer }
        });
        assert.equal(secondInvite.status, 201);
        invitation = await secondInvite.json();
        assert.equal((await request(`/native-reviewers/invitations/${invitation.id}/accept`, { actor: 'reviewer', method: 'POST', mfa: false })).status, 204);
        assert.equal((await request(`/native-reviewers/invitations/${invitation.id}/accept`, { actor: 'reviewer', method: 'POST' })).status, 404);
        const accepted = await (await request('/native-reviewers/invitations', { actor: 'reviewer' })).json();
        appointmentId = accepted[0].appointment_id;
        assert.ok(appointmentId);

        const expired = await (await request(`/drafts/${draft}/reviewer-invitations`, {
            method: 'POST', body: { track: 'research', email: emails.alternate }
        })).json();
        await db.query(`UPDATE native_reviewer_invitation SET expires_at = clock_timestamp() - INTERVAL '1 minute'
            WHERE id = $1`, [expired.id]);
        assert.equal((await request(`/native-reviewers/invitations/${expired.id}/accept`, { actor: 'alternate', method: 'POST' })).status, 404);
        assert.equal((await request(`/drafts/${draft}/reviewer-invitations`)).status, 200);
        const expiredStatus = await db.query('SELECT status FROM native_reviewer_invitation WHERE id = $1', [expired.id]);
        assert.equal(expiredStatus.rows[0].status, 'expired');

        const decline = await (await request(`/drafts/${draft}/reviewer-invitations`, {
            method: 'POST', body: { track: 'research', email: emails.alternate }
        })).json();
        assert.equal((await request(`/native-reviewers/invitations/${decline.id}/decline`, { actor: 'alternate', method: 'POST' })).status, 204);
        const { rows: [declinedProof] } = await db.query(`SELECT revoked_at FROM trusted_activation_proof
            WHERE scope_kind = 'native_reviewer_invitation' AND scope_id = $1`, [decline.id]);
        assert.ok(declinedProof.revoked_at instanceof Date);

        const chairInviteResponse = await request(`/drafts/${draft}/chair-invitations`, {
            method: 'POST', body: { email: 'assistant-chair@example.test' }
        });
        assert.equal(chairInviteResponse.status, 201);
        const chairInvitation = await chairInviteResponse.json();
        assert.match(chairInvitation.activationProof.proof, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(Object.hasOwn((await (await request(`/drafts/${draft}/chair-invitations`)).json())[0], 'activationProof'), false);
        assert.equal((await request(`/drafts/${draft}/chair-invitations/${chairInvitation.id}`, { method: 'DELETE' })).status, 204);
        const { rows: [revokedChairProof] } = await db.query(`SELECT revoked_at FROM trusted_activation_proof
            WHERE scope_kind = 'native_chair_invitation' AND scope_id = $1`, [chairInvitation.id]);
        assert.ok(revokedChairProof.revoked_at instanceof Date);
    });

    await t.test('manual assignment enforces reviewer and chair conflicts', async () => {
        const assignmentRes = await request(route, { method: 'POST', body: { submissionId: paper, appointmentId } });
        const assignment = await assignmentRes.json();
        assert.equal(assignmentRes.status, 201, JSON.stringify(assignment));
        assignmentId = assignment.id;
        assert.equal((await request(route, { method: 'POST', body: { submissionId: coauthorPaper, appointmentId } })).status, 409);
        assert.equal((await request(route, { method: 'POST', body: { submissionId: declaredConflictPaper, appointmentId } })).status, 409);
        assert.equal((await request(route, { method: 'POST', body: { submissionId: chairPaper, appointmentId } })).status, 404);
        assert.equal((await request(route, { actor: 'alternate', method: 'POST', body: { submissionId: paper, appointmentId } })).status, 404);
        assert.equal((await request(route, { actor: 'unapproved', method: 'POST', body: { submissionId: paper, appointmentId } })).status, 404);
        assert.equal((await request(`/drafts/${draft}/reviewer-invitations`)).status, 200);
        await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [paper, chair]);
        assert.deepEqual(await (await request(route)).json(), []);
        assert.equal((await request(`/native-chair/${draft}/review-assignments/${assignmentId}`, { method: 'DELETE' })).status, 404);
        assert.equal((await request(`/native-chair/${draft}/reviewer-appointments/${appointmentId}`, { method: 'DELETE' })).status, 403);
        assert.equal((await request(`/native-chair/${draft}/reviewer-appointments/${randomUUID()}`, { method: 'DELETE' })).status, 404);
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${paper}`, { actor: 'reviewer' })).status, 200);
        await db.query('DELETE FROM native_submission_conflict WHERE submission_id = $1 AND account_id = $2', [paper, chair]);
        await db.query('DELETE FROM native_submission WHERE id = $1', [chairPaper]);
    });

    await t.test('a conflict blocks a chair from revoking any reviewer on that track only', async () => {
        const appoint = async (actor, track) => {
            const invited = await (await request(`/drafts/${sibling}/reviewer-invitations`, {
                method: 'POST', body: { track, email: `${actor}@example.test` } })).json();
            assert.equal((await request(`/native-reviewers/invitations/${invited.id}/accept`, { actor, method: 'POST' })).status, 204);
            return (await (await request(`/drafts/${sibling}/reviewer-invitations`)).json()).find(row => row.id === invited.id).appointment_id;
        };
        const revoke = async (actor, id) => {
            const response = await request(`/native-chair/${sibling}/reviewer-appointments/${id}`, { actor, method: 'DELETE' });
            return { status: response.status, body: response.status === 204 ? null : await response.json() };
        };
        const denials = async actor => Object.fromEntries((await (await request(`/drafts/${sibling}/reviewer-invitations`, { actor })).json())
            .map(row => [row.appointment_id, row.revocation_denied]));
        const declare = async (actor, id) => assert.equal((await request(
            `/native-chair/${sibling}/submissions/${id}/conflict`, { actor, method: 'POST' })).status, 204);
        const conflicted = randomUUID();
        const otherPaper = randomUUID();
        for (const id of [conflicted, otherPaper]) await insertPaper(id, 'author@example.test', [], author, sibling);
        const assigned = await appoint('reviewer', 'research');
        const unassigned = await appoint('unassigned', 'research');
        const demos = await appoint('unassigned', 'demos');
        assert.equal((await request(`/native-chair/${sibling}/reviewers/research/assignments`, {
            method: 'POST', body: { submissionId: conflicted, appointmentId: assigned } })).status, 201);
        assert.deepEqual(await denials('chair'), { [assigned]: null, [unassigned]: null, [demos]: null });

        // The lead is the only chair. Assigned and unassigned reviewers get one answer.
        await declare('chair', conflicted);
        const denied = await revoke('chair', assigned);
        assert.equal(denied.status, 403);
        assert.deepEqual(await revoke('chair', unassigned), denied);
        assert.deepEqual(await denials('chair'), { [assigned]: denied.body.error, [unassigned]: denied.body.error, [demos]: null });
        assert.equal((await request(`/native-reviewers/${sibling}/assignments/${conflicted}`, { actor: 'reviewer' })).status, 200);
        assert.equal((await revoke('chair', demos)).status, 204, 'the other track is independent');

        // Nobody else can step in until the lead appoints an assisting chair.
        await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspace, actors.otherAdmin]);
        assert.equal((await revoke('otherAdmin', assigned)).status, 404);
        const invited = await (await request(`/drafts/${sibling}/chair-invitations`, {
            method: 'POST', body: { email: 'assistant@example.test' } })).json();
        assert.equal((await revoke('assistant', assigned)).status, 404);
        assert.equal((await request(`/native-chair/invitations/${invited.id}/accept`, { actor: 'assistant', method: 'POST' })).status, 204);
        assert.deepEqual(await denials('assistant'), { [assigned]: null, [unassigned]: null });
        assert.equal((await revoke('assistant', assigned)).status, 204);
        assert.equal((await request(`/native-reviewers/${sibling}/assignments/${conflicted}`, { actor: 'reviewer' })).status, 404);
        assert.equal((await request(`/native-reviewers/${sibling}/assignments/${conflicted}/file`, { actor: 'reviewer' })).status, 404);

        // The same rule and message apply to an assisting chair.
        await declare('assistant', otherPaper);
        assert.deepEqual(await revoke('assistant', unassigned), denied);
        assert.deepEqual(await denials('assistant'), { [unassigned]: denied.body.error });
    });

    await t.test('assigned reads enforce edition scope, conflicts, and revocation', async () => {
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${paper}`, { actor: 'reviewer' })).status, 200);
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${paper}`, { actor: 'reviewer',
            extra: { 'x-email': 'author@example.test' } })).status, 200);
        assert.equal((await request(`/native-reviewers/${sibling}/assignments/${paper}`, { actor: 'reviewer' })).status, 404);
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${randomUUID()}`, { actor: 'reviewer' })).status, 404);
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${paper}/file`, { actor: 'reviewer' })).status, 200);

        await db.query(`INSERT INTO native_submission_revision
            (submission_id, version, request_id, request_hash, accepted_at, status, author_email, title, abstract, coauthors, file_id)
            SELECT submission_id, 2, $2, $3, clock_timestamp(), 'submitted', author_email, title, abstract,
                '[{"name":"Reviewer","email":"reviewer@example.test"}]'::jsonb, file_id
            FROM native_submission_revision WHERE submission_id = $1 AND version = 1`, [paper, randomUUID(), 'b'.repeat(64)]);
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${paper}`, { actor: 'reviewer' })).status, 404);
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${paper}/file`, { actor: 'reviewer' })).status, 404);
        const assignmentRevoke = await request(`/native-chair/${draft}/review-assignments/${assignmentId}`, { method: 'DELETE' });
        assert.equal(assignmentRevoke.status, 204, await assignmentRevoke.text());
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${paper}/file`, { actor: 'reviewer' })).status, 404);
        assert.equal((await request(`/native-chair/${draft}/reviewer-appointments/${appointmentId}`, { method: 'DELETE' })).status, 204);

        const reissue = await request(`/drafts/${draft}/reviewer-invitations`, {
            method: 'POST', body: { track: 'research', email: emails.reviewer }
        });
        assert.equal(reissue.status, 201);
        const reissuedInvitation = await reissue.json();
        assert.equal((await request(`/native-reviewers/invitations/${reissuedInvitation.id}/accept`, { actor: 'reviewer', method: 'POST' })).status, 204);
        const accepted = await (await request('/native-reviewers/invitations', { actor: 'reviewer' })).json();
        reissuedAppointment = accepted.find(row => row.id === reissuedInvitation.id).appointment_id;
        const secondAssignment = await request(route, { method: 'POST', body: { submissionId: secondPaper, appointmentId: reissuedAppointment } });
        assert.equal(secondAssignment.status, 201);

        // Revoking the appointment alone ends access to papers that are still assigned.
        const reads = async () => Promise.all([`/${secondPaper}`, `/${secondPaper}/file`].map(async item =>
            (await request(`/native-reviewers/${draft}/assignments${item}`, { actor: 'reviewer' })).status));
        const listed = async () => (await (await request(`/native-reviewers/${draft}/assignments`, { actor: 'reviewer' })).json()).length;
        assert.deepEqual([await reads(), await listed()], [[200, 200], 1]);
        assert.equal((await request(`/native-chair/${draft}/reviewer-appointments/${reissuedAppointment}`,
            { actor: 'reviewer', method: 'DELETE' })).status, 404, 'reviewers cannot revoke appointments');
        assert.equal((await request(`/native-chair/${draft}/reviewer-appointments/${reissuedAppointment}`, { method: 'DELETE' })).status, 204);
        assert.deepEqual([await reads(), await listed()], [[404, 404], 0]);
        const again = await (await request(`/drafts/${draft}/reviewer-invitations`, {
            method: 'POST', body: { track: 'research', email: emails.reviewer } })).json();
        assert.equal((await request(`/native-reviewers/invitations/${again.id}/accept`, { actor: 'reviewer', method: 'POST' })).status, 204);
        assert.deepEqual(await reads(), [404, 404], 'a new appointment does not restore old assignments');
        const renewed = (await (await request('/native-reviewers/invitations', { actor: 'reviewer' })).json())
            .find(row => row.id === again.id).appointment_id;
        assert.equal((await request(route, { method: 'POST', body: { submissionId: secondPaper, appointmentId: renewed } })).status, 201);
        assert.deepEqual(await reads(), [200, 200]);

        await db.query('DELETE FROM workspace_member WHERE workspace_id = $1 AND user_id = $2', [workspace, chair]);
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${secondPaper}`, { actor: 'reviewer' })).status, 404);
        assert.equal((await request(`/native-reviewers/${draft}/assignments/${secondPaper}/file`, { actor: 'reviewer' })).status, 404);
        assert.deepEqual(await (await request('/native-reviewers/invitations', { actor: 'reviewer' })).json(), []);
    });
});

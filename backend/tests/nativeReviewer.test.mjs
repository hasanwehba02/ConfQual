import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import http from 'node:http';
import ExcelJS from 'exceljs';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import appModule from '../app.js';
import editionRepository from '../repositories/editionRepository.js';
import resetDatabase from '../utils/resetDatabase.js';
import importAuthors from '../importer/importers/authorImporter.js';
import importConflicts from '../importer/importers/conflictImporter.js';
import workbookReader from '../importer/workbookReader.js';

test('native reviewer invitation, assignment, conflict denial, and assigned-only reads', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' &&
        ((target.port === '55442' && target.pathname === '/confqual_trial') ||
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

    const insertPaper = async (id, email, coauthors = [], ownerId = author, draftId = draft, track = 'research') => {
        await db.query(`INSERT INTO native_submission (id, draft_id, track, policy_version, author_id)
            VALUES ($1, $2, $4, 1, $3)`, [id, draftId, ownerId, track]);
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

    await t.test('a conflict blocks a chair from revoking any reviewer on that track only', async () => {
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

    await t.test('a coauthor listing blocks a chair only once they confirm it', async () => {
        const appointment = await appoint('unassigned', 'demos');
        const id = randomUUID();
        await insertPaper(id, 'author@example.test', [{ name: 'Chair', email: 'chair@example.test' },
            { name: 'Assistant', email: 'assistant@example.test' }], author, sibling, 'demos');
        assert.equal((await denials('chair'))[appointment], null);
        assert.equal((await denials('assistant'))[appointment], null);
        assert.equal((await request(`/native-chair/${sibling}/submissions/${id}`)).status, 404, 'the paper itself stays hidden');

        const paperPath = `/native-author/${sibling}/tracks/demos/submissions/${id}`;
        assert.equal((await request(`${paperPath}/coauthor-claim`, { method: 'POST' })).status, 204);
        assert.equal((await revoke('chair', appointment)).status, 403);
        await db.query(`INSERT INTO native_submission_revision
            (submission_id, version, request_id, request_hash, accepted_at, status, author_email, title, abstract, coauthors)
            VALUES ($1, 2, $2, $3, clock_timestamp(), 'submitted', 'author@example.test', 'Edited', 'A', '[]')`,
        [id, randomUUID(), 'c'.repeat(64)]);
        assert.equal((await revoke('chair', appointment)).status, 403, 'removing the listing does not undo it');
        assert.equal((await revoke('assistant', appointment)).status, 204);
        await db.query('DELETE FROM native_submission WHERE id = $1', [id]);
    });

    const insert = async (sql, params) => (await db.query(`${sql} RETURNING *`, params)).rows[0];

    await t.test('conflicts from an import survive its deletion, and unknown ones still block', async () => {
        const appointment = await appoint('unassigned', 'demos');
        const blocked = async () => [await denials('chair'), await denials('assistant')].map(rows => rows[appointment] !== null);
        const removals = {
            edition: edition => editionRepository.deleteEdition(edition.id),
            conference: edition => db.query('DELETE FROM conference_series WHERE id = $1', [edition.conference_id]),
            purge: () => resetDatabase()
        };
        for (const [kind, removal] of [['author', 'edition'], ['conflict', 'conference'], ['person_conflict', 'purge']]) {
            const series = await insert('INSERT INTO conference_series (workspace_id, name) VALUES ($1, $2)', [workspace, `Import ${kind}`]);
            const edition = await insert('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2029)', [workspace, series.id]);
            const person = async email => (await insert('INSERT INTO participant (workspace_id, researcher_id, edition_id) VALUES ($1, $2, $3)',
                [workspace, (await insert(`INSERT INTO researcher (workspace_id, first_name, last_name, email)
                    VALUES ($1, 'Synthetic', 'Person', $2)`, [workspace, email])).id, edition.id])).id;
            const [owner, conflictedChair] = [await person(`${kind}@example.test`), await person(' Chair@Example.test ')];
            await person('assistant@example.test');
            const source = await insert(`INSERT INTO paper (workspace_id, edition_id, external_submission_id, title)
                VALUES ($1, $2, 1, 'Imported')`, [workspace, edition.id]);
            for (const participant of kind === 'author' ? [owner, conflictedChair] : [owner]) {
                await db.query('INSERT INTO paper_author_new (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)',
                    [workspace, source.id, participant]);
            }
            if (kind === 'conflict') {
                await db.query('INSERT INTO conflict (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [workspace, source.id, conflictedChair]);
            } else if (kind === 'person_conflict') {
                await db.query('INSERT INTO author_participant (workspace_id, participant_id) VALUES ($1, $2)', [workspace, owner]);
                await db.query('INSERT INTO evaluator (workspace_id, participant_id, evaluator_role) VALUES ($1, $2, $3)', [workspace, conflictedChair, 'pc_chair']);
                await db.query(`INSERT INTO person_conflict (workspace_id, edition_id, author_participant_id, evaluator_participant_id, declarant)
                    VALUES ($1, $2, $3, $4, 'author')`, [workspace, edition.id, owner, conflictedChair]);
            }
            const submission = randomUUID();
            await insertPaper(submission, 'author@example.test', [], author, sibling, 'demos');
            await db.query(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title,
                    track, nominated_email, nominated_by, expires_at, status, claimed_by, submission_id, claimed_at, linked_by, linked_at)
                VALUES ($1, $2, 2029, $3, $4, $5, 'Imported', 'demos', 'author@example.test', $6, now(), 'linked', $7, $8, now(), $6, now())`,
            [sibling, workspace, edition.id, source.id, owner, chair, author, submission]);
            assert.deepEqual(await blocked(), [true, false], `${kind} before deletion`);

            const { rows: [{ id: continuation }] } = await db.query(
                'SELECT id FROM native_import_continuation WHERE submission_id = $1', [submission]);
            // Deletes the paper after damaging its records, reads what was kept, then rolls back.
            const keptAfter = async damage => {
                let kept;
                await assert.rejects(db.withTransaction(async client => {
                    await client.query(damage, [workspace]);
                    await client.query('DELETE FROM paper WHERE id = $1', [source.id]);
                    ({ rows: [{ kept }] } = await client.query(
                        'SELECT source_conflicts AS kept FROM native_import_continuation WHERE id = $1', [continuation]));
                    throw new Error('roll back');
                }), /roll back/);
                return kept;
            };
            assert.equal(await keptAfter('DELETE FROM researcher WHERE workspace_id = $1'), null, 'no people left is unknown');

            await db.withWorkspace(workspace, () => removals[removal](edition));
            assert.equal((await db.query('SELECT 1 FROM paper WHERE id = $1', [source.id])).rowCount, 0);
            assert.deepEqual(await blocked(), [true, false], `${kind} after deleting the ${removal}`);
            const { rows: [{ kept }] } = await db.query(
                'SELECT source_conflicts::text AS kept FROM native_import_continuation WHERE submission_id = $1', [submission]);
            assert.ok(kept.length > 2 && !kept.includes('@'), 'addresses are not kept');

            // A source deleted before conflicts were kept is unknown, not conflict-free.
            await db.query('UPDATE native_import_continuation SET source_conflicts = NULL WHERE submission_id = $1', [submission]);
            assert.deepEqual(await blocked(), [true, true], `${kind} with no record`);
            await db.query('DELETE FROM native_submission WHERE id = $1', [submission]);
            await db.query('DELETE FROM researcher WHERE workspace_id = $1', [workspace]);
        }
        assert.deepEqual(await blocked(), [false, false]);
    });

    await t.test('a conflict without an email blocks everyone until the person is identified', async () => {
        const appointment = (await (await request(`/drafts/${sibling}/reviewer-invitations`)).json())
            .find(row => row.track === 'demos').appointment_id;
        const other = await appoint('reviewer', 'demos');
        const state = async () => {
            const result = [];
            for (const actor of ['chair', 'assistant']) {
                const rows = await denials(actor);
                assert.equal(rows[appointment], rows[other], 'every reviewer on the track gets the same answer');
                result.push(rows[appointment] === null ? 'open' : /ask your operator/.test(rows[appointment]) ? 'unidentified' : 'conflict');
            }
            return result;
        };
        async function seed(missing) {
            const series = await insert('INSERT INTO conference_series (workspace_id, name) VALUES ($1, $2)', [workspace, `Import ${randomUUID()}`]);
            const edition = await insert('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2029)', [workspace, series.id]);
            const person = async (first, email, external) => {
                const researcher = await insert(`INSERT INTO researcher (workspace_id, first_name, last_name, email)
                    VALUES ($1, $2, 'Person', $3)`, [workspace, first, email]);
                return { researcher, ...await insert(`INSERT INTO participant (workspace_id, researcher_id, edition_id, external_person_id)
                    VALUES ($1, $2, $3, $4)`, [workspace, researcher.id, edition.id, external]) };
            };
            const owner = await person('Owner', 'author@example.test', 1);
            const unnamed = await person('Unnamed', missing, 2);
            const source = await insert(`INSERT INTO paper (workspace_id, edition_id, external_submission_id, title)
                VALUES ($1, $2, 1, 'Imported')`, [workspace, edition.id]);
            await db.query('INSERT INTO paper_author_new (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [workspace, source.id, owner.id]);
            await db.query('INSERT INTO conflict (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [workspace, source.id, unnamed.id]);
            const link = async (paperId, participant, account, track) => {
                const submission = randomUUID();
                await insertPaper(submission, 'author@example.test', [], account, sibling, track);
                return insert(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title,
                        track, nominated_email, nominated_by, expires_at, status, claimed_by, submission_id, claimed_at, linked_by, linked_at)
                    VALUES ($1, $2, 2029, $3, $4, $5, 'Imported', $9, 'author@example.test', $6, now(), 'linked', $7, $8, now(), $6, now())`,
                [sibling, workspace, edition.id, paperId, participant.id, chair, account, submission, track]);
            };
            return { edition, unnamed, source, link, continuation: await link(source.id, owner, author, 'demos') };
        }
        const remove = edition => db.withWorkspace(workspace, () => editionRepository.deleteEdition(edition.id));
        const clear = async () => {
            await db.query('DELETE FROM native_import_continuation WHERE workspace_id = $1', [workspace]);
            await db.query("DELETE FROM native_submission WHERE draft_id = $1 AND track = 'demos'", [sibling]);
            await db.query('DELETE FROM conference_series WHERE workspace_id = $1', [workspace]);
            await db.query('DELETE FROM researcher WHERE workspace_id = $1', [workspace]);
        };

        for (const missing of [null, ' ', 'hidden']) {
            const { edition } = await seed(missing);
            assert.deepEqual(await state(), ['unidentified', 'unidentified'], `email ${missing}`);
            assert.equal((await revoke('assistant', appointment)).status, 403);
            await remove(edition);
            assert.deepEqual(await state(), ['unidentified', 'unidentified'], `email ${missing} after deletion`);
            await clear();
        }

        // The same correction by an operator works before and after deletion.
        const identify = ({ continuation, unnamed }) => db.query(`UPDATE native_import_continuation
            SET source_conflicts = array_replace(COALESCE(source_conflicts, import_conflict_keys(id)),
                'unknown:' || $2::int, import_conflict_key(id, $3)) WHERE id = $1`,
        [continuation.id, unnamed.id, 'assistant@example.test']);
        const corrected = await seed(null);
        await identify(corrected);
        assert.deepEqual(await state(), ['open', 'conflict']);
        await remove(corrected.edition);
        assert.deepEqual(await state(), ['open', 'conflict']);
        await clear();

        // Rows the import could not attribute to anyone, or a paper imported before that
        // was recorded, are unidentified conflicts too.
        for (const recorded of [false, null]) {
            const dropped = await seed('someone@example.test');
            assert.deepEqual(await state(), ['open', 'open']);
            const setComplete = value => db.query('UPDATE paper SET conflicts_complete = $2 WHERE id = $1', [dropped.source.id, value]);
            await setComplete(recorded);
            assert.deepEqual(await state(), ['unidentified', 'unidentified']);
            await setComplete(true);
            assert.deepEqual(await state(), ['open', 'open']);
            await setComplete(recorded);
            await remove(dropped.edition);
            assert.deepEqual(await state(), ['unidentified', 'unidentified']);
            await clear();
        }

        // A verified account link identifies someone without an email.
        const linked = await seed(null);
        const own = await insert(`INSERT INTO paper (workspace_id, edition_id, external_submission_id, title)
            VALUES ($1, $2, 2, 'Their own paper')`, [workspace, linked.edition.id]);
        await linked.link(own.id, linked.unnamed, actors.assistant, 'research');
        assert.deepEqual(await state(), ['open', 'conflict']);
        await remove(linked.edition);
        assert.deepEqual(await state(), ['open', 'conflict']);
        await clear();

        const deleted = await seed(null);
        await remove(deleted.edition);
        await identify(deleted);
        assert.deepEqual(await state(), ['open', 'conflict']);
        await clear();
        assert.deepEqual(await state(), ['open', 'open']);
    });

    await t.test('an import records author and conflict rows it could not attribute', async () => {
        const series = await insert('INSERT INTO conference_series (workspace_id, name) VALUES ($1, $2)', [workspace, 'Real import']);
        const edition = await insert('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2029)', [workspace, series.id]);
        for (const number of [1, 2, 3, 4]) {
            await db.query(`INSERT INTO paper (workspace_id, edition_id, external_submission_id, title)
                VALUES ($1, $2, $3, 'Imported')`, [workspace, edition.id, number]);
        }
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Authors').addRows([
            ['Submission #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Person #'],
            [1, 'Sam', 'Same', 'sam@example.test', '', '', 1],
            [1, 'Sam', 'Same', '', '', '', 2],
            [2, 'Nobody', 'Numbered', 'nobody@example.test', '', '', null],
            [3, 'Other', 'Author', 'other@example.test', '', '', 3],
            [4, 'Different', 'Person', 'different@example.test', '', '', 3]
        ]);
        workbook.addWorksheet('Conflicts').addRows([['Member #', 'Submission #'], [1, 1], [99, 3]]);
        await db.withWorkspace(workspace, () => workbookReader.runWithFileContext(null, async () => {
            await importAuthors(edition);
            await importConflicts(edition);
        }, workbook));
        const { rows } = await db.query(`SELECT external_submission_id AS number, conflicts_complete AS complete
            FROM paper WHERE edition_id = $1 ORDER BY 1`, [edition.id]);
        assert.deepEqual(rows, [{ number: 1, complete: true }, { number: 2, complete: false }, { number: 3, complete: false }, { number: 4, complete: false }]);
        const { rows: places } = await db.query(`SELECT p.external_submission_id AS paper, x.sheet, x.row_number AS row, x.member_number AS member
            FROM import_unmatched_row x LEFT JOIN paper p ON p.id = x.paper_id WHERE x.edition_id = $1 ORDER BY x.sheet, x.row_number`, [edition.id]);
        assert.deepEqual(places, [{ paper: 2, sheet: 'Authors', row: 4, member: null }, { paper: 4, sheet: 'Authors', row: 6, member: '3' },
            { paper: 3, sheet: 'Conflicts', row: 3, member: '99' }], 'each gap can be found in the workbook');
        const { rows: people } = await db.query(`SELECT p.external_person_id AS number, r.email FROM participant p
            JOIN researcher r ON r.id = p.researcher_id WHERE p.edition_id = $1 AND p.external_person_id < 3 ORDER BY 1`, [edition.id]);
        assert.deepEqual(people, [{ number: 1, email: 'sam@example.test' }, { number: 2, email: null }], 'a namesake keeps no borrowed email');

        await db.withWorkspace(workspace, () => workbookReader.runWithFileContext(null, () => importConflicts(edition), workbook));
        assert.equal((await db.query('SELECT 1 FROM import_unmatched_row WHERE edition_id = $1', [edition.id])).rowCount, 3, 'reading the same rows again adds nothing');

        // A row without a valid submission number could concern any paper.
        for (const [sheet, row, run] of [['Conflicts', [1, null], importConflicts], ['Conflicts', [1, '#1'], importConflicts],
            ['Authors', ['#1', 'Sam', 'Same', 'sam@example.test', '', '', 1], importAuthors]]) {
            await db.query('UPDATE paper SET conflicts_complete = true WHERE edition_id = $1', [edition.id]);
            workbook.getWorksheet(sheet).addRow(row);
            await db.withWorkspace(workspace, () => workbookReader.runWithFileContext(null, () => run(edition), workbook));
            assert.equal((await db.query('SELECT 1 FROM paper WHERE edition_id = $1 AND conflicts_complete', [edition.id])).rowCount, 0, `${sheet} ${row[1]}`);
            const added = workbook.getWorksheet(sheet); added.spliceRows(added.rowCount, 1);
        }
        // Numbers stored as text still find their paper.
        workbook.getWorksheet('Conflicts').addRow([1, ' 02 ']);
        workbook.getWorksheet('Authors').addRow(['02', 'Sam', 'Same', 'sam@example.test', '', '', 1]);
        await db.withWorkspace(workspace, () => workbookReader.runWithFileContext(null, async () => {
            await importAuthors(edition);
            await importConflicts(edition);
        }, workbook));
        for (const table of ['conflict', 'paper_author_new']) {
            assert.equal((await db.query(`SELECT 1 FROM ${table} x JOIN paper p ON p.id = x.paper_id
                WHERE p.edition_id = $1 AND p.external_submission_id = 2`, [edition.id])).rowCount, 1, table);
        }
        await db.query('DELETE FROM conference_series WHERE id = $1', [series.id]);
        await db.query('DELETE FROM researcher WHERE workspace_id = $1', [workspace]);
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

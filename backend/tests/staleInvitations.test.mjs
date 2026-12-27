import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import appModule from '../app.js';

// An access decision must outlast every invitation sent before it, including one
// sent to an address the member only started using later.
test('older invitations cannot undo a removal, demotion, or revocation', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' &&
        target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const workspace = randomUUID();
    const factor = randomUUID();
    const lead = { id: randomUUID(), email: 'lead@example.test' };
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM conference_invitation WHERE workspace_id = $1', [workspace]);
        await db.query('DELETE FROM conference_member_change WHERE workspace_id = $1', [workspace]);
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)',
        [workspace, lead.id, `stale-${workspace}`]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspace, lead.id]);

    const app = appModule.createApp({
        authMiddleware(req, _res, next) {
            const [id, email] = req.get('x-test-actor').split('|');
            req.user = { sub: id, session_id: randomUUID(), aal: 'aal2', amr: [{ method: 'totp' }],
                app_metadata: { confqual_access_approved: true } };
            req.authUser = { id, email, email_confirmed_at: '2026-01-01',
                app_metadata: { confqual_access_approved: true, confqual_approved_totp_factor_id: factor } };
            next();
        },
        privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factor, async () => factor)
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const call = async (actor, path, method = 'GET', body, base = '/api/conference-access') => {
        const response = await fetch(origin + base + path, {
            method,
            headers: { 'x-test-actor': `${actor.id}|${actor.email}`, 'Content-Type': 'application/json' },
            body: body && JSON.stringify(body)
        });
        const text = await response.text();
        return { status: response.status, body: text ? JSON.parse(text) : null };
    };
    const claim = (actor, proof) => call(actor, '/claim', 'POST', { proof }, '/api/auth/activation');
    const newAccount = () => {
        const id = randomUUID();
        return { before: { id, email: `old-${id}@example.test` }, after: { id, email: `new-${id}@example.test` } };
    };
    // Runs an uncommitted access decision, starts a request against it, finishes the
    // decision, then commits.
    const requestDuring = async (decide, request, finish = async () => {}) => {
        let pending;
        await db.withTransaction(async client => {
            await decide(client);
            pending = request();
            await new Promise(resolve => setTimeout(resolve, 250));
            await finish(client);
        });
        return pending;
    };
    const revokeProof = id => client => client.query(`UPDATE trusted_activation_proof
        SET revoked_at = clock_timestamp() WHERE scope_id = $1`, [id]);

    const accept = (actor, id) => call(actor, `/invitations/${id}/accept`, 'POST');
    async function newConference() {
        const { rows: [{ id }] } = await db.query(`INSERT INTO conference_series (workspace_id, name, acronym)
            VALUES ($1, $2, 'STALE') RETURNING id`, [workspace, `stale-${randomUUID()}`]);
        await db.query(`INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
            VALUES ($1, $2, $3, 'lead_chair')`, [workspace, id, lead.id]);
        return id;
    }
    async function invite(conference, actor, role) {
        const response = await call(lead, `/${conference}/invitations`, 'POST', { email: actor.email, role });
        assert.ok([201, 204].includes(response.status), `invite returned ${response.status}`);
        const { rows: [{ id }] } = await db.query(`SELECT id FROM conference_invitation
            WHERE conference_id = $1 AND email = $2 AND status = 'pending'`, [conference, actor.email]);
        return { id, proof: response.body?.activationProof?.proof };
    }
    const roleOf = async (conference, actor) => (await db.query(`SELECT role FROM conference_member
        WHERE conference_id = $1 AND user_id = $2`, [conference, actor.id])).rows[0]?.role ?? null;
    async function join(conference, role) {
        const account = newAccount();
        const { id } = await invite(conference, account.before, role);
        assert.equal((await accept(account.before, id)).status, 204);
        return account;
    }

    for (const [start, action, invited] of [
        ['chair', 'PATCH', 'chair'], ['chair', 'PATCH', 'viewer'],
        ['chair', 'DELETE', 'chair'], ['chair', 'DELETE', 'viewer'],
        ['viewer', 'DELETE', 'chair'], ['viewer', 'DELETE', 'viewer']
    ]) {
        await t.test(`conference ${start}, ${action === 'PATCH' ? 'demoted' : 'removed'}, older ${invited} invitation to a new address`, async () => {
            const conference = await newConference();
            const { after } = await join(conference, start);
            const stale = await invite(conference, after, invited);
            const decision = await call(lead, `/${conference}/members/${after.id}`, action,
                action === 'PATCH' ? { role: 'viewer' } : undefined);
            assert.equal(decision.status, 204);
            const settled = action === 'PATCH' ? 'viewer' : null;

            if (stale.proof) assert.equal((await claim(after, stale.proof)).status, 404, 'its activation code must not work');
            const refused = await accept(after, stale.id);
            assert.equal(refused.status, 409);
            assert.match(JSON.stringify(refused.body), /before your access changed/);
            assert.equal(await roleOf(conference, after), settled);
            assert.equal((await accept(after, stale.id)).status, 404, 'a refused invitation is cancelled');

            const fresh = await invite(conference, after, 'chair');
            assert.equal((await accept(after, fresh.id)).status, 204, 'an invitation sent afterwards still works');
            assert.equal(await roleOf(conference, after), 'chair');
        });
    }

    await t.test('conference promotion does not invalidate an older invitation', async () => {
        const conference = await newConference();
        const { after } = await join(conference, 'viewer');
        const older = await invite(conference, after, 'chair');
        assert.equal((await call(lead, `/${conference}/members/${after.id}`, 'PATCH', { role: 'chair' })).status, 200);
        const response = await accept(after, older.id);
        assert.equal(response.status, 409);
        assert.match(JSON.stringify(response.body), /already have a role/);
        assert.equal(await roleOf(conference, after), 'chair');
    });

    await t.test('conference accept waits for a removal in progress', async () => {
        const conference = await newConference();
        const { after } = await join(conference, 'chair');
        const stale = await invite(conference, after, 'chair');
        const response = await requestDuring(async client => {
            await client.query(`SELECT 1 FROM conference_member WHERE conference_id = $1 AND user_id = $2 FOR UPDATE`,
                [conference, lead.id]);
            await client.query('DELETE FROM conference_member WHERE conference_id = $1 AND user_id = $2', [conference, after.id]);
            await client.query(`INSERT INTO conference_member_change
                (workspace_id, conference_id, member_user_id, actor_user_id, previous_role, new_role, changed_at)
                VALUES ($1, $2, $3, $4, 'chair', NULL, clock_timestamp())`, [workspace, conference, after.id, lead.id]);
        }, () => accept(after, stale.id));
        assert.equal(response.status, 409);
        assert.equal(await roleOf(conference, after), null);
    });

    await t.test('conference removal that waited behind a new invitation still outranks it', async () => {
        const conference = await newConference();
        const { after } = await join(conference, 'chair');
        const removal = await requestDuring(client => client.query(
            'SELECT 1 FROM conference_member WHERE conference_id = $1 AND user_id = $2 FOR UPDATE', [conference, lead.id]
        ), () => call(lead, `/${conference}/members/${after.id}`, 'DELETE'), client => client.query(`INSERT INTO conference_invitation
            (workspace_id, conference_id, email, role, invited_by) VALUES ($1, $2, $3, 'chair', $4)`,
        [workspace, conference, after.email, lead.id]));
        assert.equal(removal.status, 204);
        const [{ id }] = (await call(after, '/invitations')).body;
        assert.equal((await accept(after, id)).status, 409);
        assert.equal(await roleOf(conference, after), null);
    });

    await t.test('claiming a conference code does not deadlock a decision in progress', async () => {
        const conference = await newConference();
        const { before } = newAccount();
        const { id, proof } = await invite(conference, before, 'chair');
        const response = await requestDuring(client => client.query(
            'SELECT 1 FROM conference_member WHERE conference_id = $1 AND user_id = $2 FOR UPDATE', [conference, lead.id]
        ), () => claim(before, proof), async client => {
            await client.query(`UPDATE conference_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE id = $1`, [id]);
            await revokeProof(id)(client);
        });
        assert.equal(response.status, 404);
    });

    const draft = randomUUID();
    const deadline = new Date(Date.now() + 60 * 60 * 1000);
    await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
        VALUES ($1, $2, $3, 'Stale invitations', 2028)`, [draft, workspace, lead.id]);
    await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
        VALUES ($1, 'research', 1, $2, 'UTC', $3), ($1, 'demos', 1, $4, 'UTC', $5)`,
    [draft, deadline, { admission: 'open', form: 'blind_pdf', anonymous: true },
        new Date(deadline.getTime() + 60 * 60 * 1000), { admission: 'invited', form: 'short_abstract', anonymous: false }]);
    await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
        VALUES ($1, $2, 'Stale invitations', 2028, 1, 1)`, [draft, workspace]);

    const chairInvites = `/drafts/${draft}/chair-invitations`;
    const acceptChair = (actor, id) => call(actor, `/native-chair/invitations/${id}/accept`, 'POST');
    const isChair = async actor => (await call(actor, `/native-chair/${draft}/submissions`)).status === 200;
    async function joinChair() {
        const account = newAccount();
        const first = await call(lead, chairInvites, 'POST', { email: account.before.email });
        assert.equal(first.status, 201);
        assert.equal((await acceptChair(account.before, first.body.id)).status, 204);
        assert.equal(await isChair(account.after), true);
        const stale = await call(lead, chairInvites, 'POST', { email: account.after.email });
        assert.equal(stale.status, 201);
        return { ...account, first: first.body, stale: stale.body };
    }

    await t.test('revoked assisting chair, older invitation to a new address', async () => {
        const { after, first, stale } = await joinChair();
        assert.equal((await call(lead, `${chairInvites}/${first.id}`, 'DELETE')).status, 204);
        assert.equal((await claim(after, stale.activationProof.proof)).status, 404, 'its activation code must not work');
        assert.equal((await acceptChair(after, stale.id)).status, 409);
        assert.equal(await isChair(after), false);
        const fresh = await call(lead, chairInvites, 'POST', { email: after.email });
        assert.equal(fresh.status, 201, 'the refused invitation must not block a new one');
        assert.equal((await acceptChair(after, fresh.body.id)).status, 204);
        assert.equal(await isChair(after), true);
    });

    await t.test('assisting chair accept waits for a revocation in progress', async () => {
        const { after, first, stale } = await joinChair();
        const response = await requestDuring(async client => {
            await client.query('SELECT 1 FROM conference_draft WHERE id = $1 FOR UPDATE', [draft]);
            await client.query(`UPDATE native_chair_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE id = $1`, [first.id]);
        }, () => acceptChair(after, stale.id));
        assert.equal(response.status, 409);
        assert.equal(await isChair(after), false);
    });

    const authorInvites = `/drafts/${draft}/author-invitations`;
    const acceptAuthor = (actor, id) => call(actor, `/native-author/invitations/${id}/accept`, 'POST');
    const demos = `/native-author/${draft}/tracks/demos`;
    const paperFields = title => ({ title, abstract: 'Synthetic abstract', coauthors: [] });
    const submitPaper = (actor, title) => call(actor, `${demos}/submissions`, 'POST',
        { submissionId: randomUUID(), ...paperFields(title) });
    const editPaper = (actor, id, version, title) => call(actor, `${demos}/submissions/${id}`, 'PUT',
        { requestId: randomUUID(), version, ...paperFields(title) });
    const mayAuthor = async actor => (await call(actor, `${demos}/admission`)).body.allowed;
    const inviteAuthor = async actor => {
        const response = await call(lead, authorInvites, 'POST', { email: actor.email });
        assert.equal(response.status, 201);
        return response.body;
    };
    async function joinAuthor() {
        const account = newAccount();
        const first = await inviteAuthor(account.before);
        assert.equal((await acceptAuthor(account.before, first.id)).status, 204);
        const paper = await submitPaper(account.before, 'Original');
        assert.equal(paper.status, 201);
        const stale = await inviteAuthor(account.after);
        return { ...account, first, stale, paper: paper.body };
    }

    await t.test('revoked author, older invitation to a new address', async () => {
        const { after, first, stale, paper } = await joinAuthor();
        assert.equal((await call(lead, `${authorInvites}/${first.id}`, 'DELETE')).status, 204);
        const refused = await acceptAuthor(after, stale.id);
        assert.equal(refused.status, 409);
        assert.match(JSON.stringify(refused.body), /before your access changed/);
        assert.equal(await mayAuthor(after), false);
        assert.equal((await editPaper(after, paper.id, 1, 'Edited')).status, 409, 'editing stays blocked');
        assert.equal((await submitPaper(after, 'Another')).status, 409, 'submitting stays blocked');
        assert.equal((await acceptAuthor(after, stale.id)).status, 404, 'a refused invitation is cancelled');

        const fresh = await inviteAuthor(after);
        assert.equal((await acceptAuthor(after, fresh.id)).status, 204, 'an invitation sent afterwards still works');
        assert.equal(await mayAuthor(after), true);
        assert.equal((await editPaper(after, paper.id, 1, 'Edited')).status, 200);
        assert.equal((await submitPaper(after, 'Another')).status, 201);
    });

    await t.test('author accept waits for a revocation in progress', async () => {
        const { after, first, stale } = await joinAuthor();
        const response = await requestDuring(async client => {
            await client.query('SELECT 1 FROM conference_draft WHERE id = $1 FOR UPDATE', [draft]);
            await client.query(`UPDATE native_author_invitation SET status = 'revoked', resolved_at = clock_timestamp()
                WHERE id = $1`, [first.id]);
        }, () => acceptAuthor(after, stale.id));
        assert.equal(response.status, 409);
        assert.equal(await mayAuthor(after), false);
    });

    const reviewerInvites = `/drafts/${draft}/reviewer-invitations`;
    const acceptReviewer = (actor, id) => call(actor, `/native-reviewers/invitations/${id}/accept`, 'POST');
    const inviteReviewer = async (track, actor) => {
        const response = await call(lead, reviewerInvites, 'POST', { track, email: actor.email });
        assert.equal(response.status, 201);
        return response.body;
    };
    const appointments = async actor => (await db.query(`SELECT id, track FROM native_reviewer_appointment
        WHERE draft_id = $1 AND reviewer_id = $2 AND revoked_at IS NULL ORDER BY track`, [draft, actor.id])).rows;
    const invitationStatus = async id => (await db.query(
        'SELECT status FROM native_reviewer_invitation WHERE id = $1', [id])).rows[0].status;
    async function joinReviewer() {
        const account = newAccount();
        const { id } = await inviteReviewer('research', account.before);
        assert.equal((await acceptReviewer(account.before, id)).status, 204);
        const [appointment] = await appointments(account.before);
        return { ...account, appointment };
    }
    const revokeAppointment = id => call(lead, `/native-chair/${draft}/reviewer-appointments/${id}`, 'DELETE');

    for (const track of ['research', 'demos']) {
        await t.test(`revoked reviewer, older ${track} invitation to the same address`, async () => {
            const { before, appointment } = await joinReviewer();
            const stale = await inviteReviewer(track, before);
            assert.equal((await revokeAppointment(appointment.id)).status, 204);
            assert.equal(await invitationStatus(stale.id), 'revoked');
            assert.equal((await claim(before, stale.activationProof.proof)).status, 404, 'its activation code must not work');
            assert.equal((await acceptReviewer(before, stale.id)).status, 404);
            assert.deepEqual(await appointments(before), []);
            const fresh = await inviteReviewer(track, before);
            assert.equal((await acceptReviewer(before, fresh.id)).status, 204);
            assert.deepEqual((await appointments(before)).map(row => row.track), [track]);
        });

        await t.test(`revoked reviewer, older ${track} invitation to a new address`, async () => {
            const { after, appointment } = await joinReviewer();
            const stale = await inviteReviewer(track, after);
            assert.equal((await revokeAppointment(appointment.id)).status, 204);
            assert.equal((await claim(after, stale.activationProof.proof)).status, 404, 'its activation code must not work');
            assert.equal((await acceptReviewer(after, stale.id)).status, 409);
            assert.equal(await invitationStatus(stale.id), 'revoked');
            assert.deepEqual(await appointments(after), []);
        });
    }

    await t.test('reviewer accept waits for a revocation in progress', async () => {
        const { after, appointment } = await joinReviewer();
        const stale = await inviteReviewer('demos', after);
        const response = await requestDuring(client => client.query(
            'UPDATE native_reviewer_appointment SET revoked_at = clock_timestamp() WHERE id = $1', [appointment.id]
        ), () => acceptReviewer(after, stale.id));
        assert.equal(response.status, 409);
        assert.deepEqual(await appointments(after), []);
    });

    await t.test('claiming a reviewer code does not deadlock a revocation in progress', async () => {
        const { before } = newAccount();
        const { id, activationProof } = await inviteReviewer('research', before);
        const response = await requestDuring(client => client.query(`UPDATE native_reviewer_invitation
            SET status = 'revoked', resolved_at = clock_timestamp() WHERE id = $1`, [id]),
        () => claim(before, activationProof.proof), revokeProof(id));
        assert.equal(response.status, 404);
    });

    await t.test('an assisting chair cannot cancel an invitation to chair', async () => {
        const { after: assistant } = await joinChair();
        const { before, appointment } = await joinReviewer();
        const invited = await call(lead, chairInvites, 'POST', { email: before.email });
        assert.equal(invited.status, 201);
        const chairInvitationStatus = async () => (await db.query(
            'SELECT status FROM native_chair_invitation WHERE id = $1', [invited.body.id])).rows[0].status;

        // Directly.
        assert.equal((await call(assistant, `${chairInvites}/${invited.body.id}`, 'DELETE')).status, 404);
        assert.equal(await chairInvitationStatus(), 'pending');

        // Indirectly, by revoking the same person as a reviewer. That decision covers the
        // reviewer role only; just the lead decides who assists as chair.
        assert.equal((await call(assistant,
            `/native-chair/${draft}/reviewer-appointments/${appointment.id}`, 'DELETE')).status, 204);
        assert.deepEqual(await appointments(before), []);
        assert.equal(await chairInvitationStatus(), 'pending');
        assert.equal((await claim(before, invited.body.activationProof.proof)).status, 200);
        assert.equal((await acceptChair(before, invited.body.id)).status, 204);
        assert.equal(await isChair(before), true);
        assert.deepEqual(await appointments(before), [], 'accepting it does not restore the reviewer role');
    });

    await t.test('a conference chair cannot cancel an invitation sent by the lead', async () => {
        const conference = await newConference();
        const { after: chair } = await join(conference, 'chair');
        const { before } = newAccount();
        const { id } = await invite(conference, before, 'chair');
        assert.equal((await call(chair, `/${conference}/invitations/${id}`, 'DELETE')).status, 404);
        assert.equal((await accept(before, id)).status, 204);
    });

    await t.test('current reviewer accepting a second invitation for the same track gets a clear answer', async () => {
        const { before, appointment } = await joinReviewer();
        const second = await inviteReviewer('research', before);
        const response = await acceptReviewer(before, second.id);
        assert.equal(response.status, 409);
        assert.match(JSON.stringify(response.body), /already have reviewer access for this track/);
        assert.deepEqual(await appointments(before), [appointment]);
    });

    await t.test('revoking one track keeps an appointment already accepted on the other', async () => {
        const { before, appointment } = await joinReviewer();
        const other = await inviteReviewer('demos', before);
        assert.equal((await acceptReviewer(before, other.id)).status, 204);
        assert.equal((await revokeAppointment(appointment.id)).status, 204);
        assert.deepEqual((await appointments(before)).map(row => row.track), ['demos']);
    });
});

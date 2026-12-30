import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db, skip, startDecisionFixture } from './nativeDecisionFixture.mjs';

test('native tracks: deadline extensions, subreviewer policy, and resent invitations', { skip }, async t => {
    const f = await startDecisionFixture(t, { deadlineInMinutes: -120 });
    const { call, chairUrl, draft } = f;
    const minutes = count => new Date(Date.now() + count * 60 * 1000).toISOString();
    const deadlines = async () => Object.fromEntries((await call('lead', `/drafts/${draft}/deadlines`)).body.map(row => [row.track, row.deadline]));
    const extend = async (track, deadline) => call('lead', `/drafts/${draft}/tracks/${track}/deadline-extension`,
        { currentDeadline: (await deadlines())[track], deadline });
    let version = 0;
    const stage = async (opensAt, closesAt) => {
        const response = await call('lead', `${chairUrl}/stages`, { track: 'demos', stage: 'rebuttal', version, opensAt, closesAt });
        if (response.status === 200) version += 1;
        return response;
    };

    await t.test('the deadline cannot move while author responses are open or planned before it', async () => {
        assert.equal((await stage(minutes(-1), minutes(60))).status, 200);
        const open = await extend('demos', minutes(30));
        assert.equal(open.status, 409);
        assert.match(open.body.error, /Author responses/);
        assert.equal((await stage(minutes(20), minutes(60))).status, 200);
        assert.equal((await extend('demos', minutes(30))).status, 409, 'it would open while submissions are open');
        assert.equal((await extend('demos', minutes(10))).status, 200, 'it opens after the new deadline');
        assert.equal((await stage(null, null)).status, 200);
        assert.equal((await extend('demos', minutes(40))).status, 200);
    });

    await t.test('a stage opened during an extension sees the new deadline', async () => {
        const client = await db.connect();
        let pending;
        try {
            await client.query('BEGIN');
            await client.query('SELECT 1 FROM conference_publication WHERE draft_id = $1 FOR UPDATE', [draft]);
            await client.query(`INSERT INTO native_deadline_extension (draft_id, track, version, previous_deadline, deadline, extended_by)
                SELECT $1, 'demos', 3, deadline, $2, $3 FROM native_published_track WHERE draft_id = $1 AND track = 'demos'`,
            [draft, minutes(90), f.actors.lead]);
            pending = stage(minutes(50), minutes(100));
            await new Promise(resolve => setTimeout(resolve, 200));
            await client.query('COMMIT');
        } finally {
            client.release();
        }
        assert.equal((await pending).status, 400);
    });

    await t.test('the deadline cannot move after a release on the track', async () => {
        const id = await f.paper();
        assert.equal((await f.decide(id)).status, 201);
        assert.equal((await f.release(await f.preview([id])))[0].status, 'released');
        const refused = await extend('research', minutes(5));
        assert.equal(refused.status, 409);
        assert.match(refused.body.error, /released/);
        assert.equal((await extend('demos', minutes(120))).status, 200, 'the other track is not affected');
    });

    await t.test('a chair with a conflict on the track leaves its submission deadline to another chair, if there is one', async () => {
        const path = `/drafts/${draft}/tracks/demos/deadline-extension`;
        const ask = async (actor, deadline, options) => call(actor, path, { currentDeadline: (await deadlines()).demos, deadline }, options);
        const audit = async () => (await db.query(`SELECT extended_by, despite_conflict FROM native_deadline_extension
            WHERE draft_id = $1 AND track = 'demos' ORDER BY version DESC LIMIT 1`, [draft])).rows[0];
        for (const actor of ['author', 'stranger', 'otherLead']) assert.equal((await ask(actor, minutes(200))).status, 404, actor);
        assert.equal((await ask('assistant', minutes(200), { mfa: false })).status, 403);
        const id = await f.paper({ track: 'demos', title: 'SECRET-TITLE' });
        await f.conflict(id, 'lead');
        const refused = await ask('lead', minutes(200));
        assert.equal(refused.status, 403);
        assert.match(refused.body.error, /conflict of interest on this track. Ask another chair to extend its submission deadline/);
        assert.ok(!refused.text.includes('SECRET-TITLE') && !refused.text.includes(id));
        assert.equal((await ask('assistant', minutes(200))).status, 200);
        assert.deepEqual(await audit(), { extended_by: f.actors.assistant, despite_conflict: false });

        // Every other chair is conflicted as well: the lead may, an assisting chair may not.
        await f.conflict(id, 'assistant');
        assert.equal((await ask('assistant', minutes(210))).status, 403);
        const alone = await ask('lead', minutes(210));
        assert.equal(alone.status, 200, alone.text);
        assert.deepEqual(await audit(), { extended_by: f.actors.lead, despite_conflict: true });
        assert.ok(!alone.text.includes(id));
        await db.query('DELETE FROM native_submission_conflict WHERE submission_id = $1', [id]);
        assert.equal((await ask('lead', minutes(220))).status, 200);
        assert.deepEqual(await audit(), { extended_by: f.actors.lead, despite_conflict: false });
    });

    await t.test('a chair with a conflict on the track cannot change its subreviewer policy', async () => {
        const policy = (actor, method, body) => call(actor, `${chairUrl}/delegation-policy/demos`, body, { method });
        const limits = { perReviewer: 1, perPaper: 1 };
        const id = await f.paper({ track: 'demos' });
        assert.equal((await policy('lead', 'PUT', limits)).status, 200);
        await f.conflict(id, 'lead');
        for (const [method, body] of [['PUT', { perReviewer: 2, perPaper: 2 }], ['DELETE']]) {
            assert.equal((await policy('lead', method, body)).status, 403, method);
        }
        const { rows } = await db.query('SELECT per_reviewer FROM native_delegation_policy WHERE draft_id = $1', [draft]);
        assert.deepEqual(rows, [{ per_reviewer: 1 }]);
        assert.equal((await policy('assistant', 'DELETE')).status, 204);
    });

    await t.test('resending an invitation replaces it and its code', async () => {
        const invitations = `/drafts/${draft}/reviewer-invitations`;
        const send = (actor, id, options) => call(actor, `${invitations}/${id}/resend`, undefined, { method: 'POST', ...options });
        const first = (await call('assistant', invitations, { track: 'demos', email: f.email('stranger') })).body;
        assert.equal((await send('stranger', first.id)).status, 404);
        assert.equal((await send('otherLead', first.id)).status, 404);
        assert.equal((await send('lead', first.id, { mfa: false })).status, 403);
        assert.equal((await call('otherLead', `/drafts/${f.sibling}/reviewer-invitations/${first.id}/resend`, undefined, { method: 'POST' })).status, 404);
        assert.equal((await send('lead', randomUUID())).status, 404);

        const second = await send('lead', first.id);
        assert.equal(second.status, 201);
        assert.deepEqual([second.body.track, second.body.email, second.body.status], ['demos', f.email('stranger'), 'pending']);
        assert.notEqual(second.body.id, first.id);
        assert.match(second.body.activationProof.proof, /^[A-Za-z0-9_-]{43}$/);
        assert.notEqual(second.body.activationProof.proof, first.activationProof.proof);
        const { rows: proofs } = await db.query(`SELECT scope_id, revoked_at IS NOT NULL AS revoked, issuer_user_id FROM trusted_activation_proof
            WHERE scope_id = ANY($1) ORDER BY created_at`, [[first.id, second.body.id]]);
        assert.deepEqual(proofs, [{ scope_id: first.id, revoked: true, issuer_user_id: f.actors.assistant },
            { scope_id: second.body.id, revoked: false, issuer_user_id: f.actors.lead }]);

        const accept = id => call('stranger', `/native-reviewers/invitations/${id}/accept`, undefined, { method: 'POST' });
        assert.equal((await accept(first.id)).status, 404, 'the old link stopped working');
        assert.equal((await send('lead', first.id)).status, 404);
        assert.equal((await accept(second.body.id)).status, 204);
        assert.equal((await send('lead', second.body.id)).status, 404, 'an accepted invitation cannot be resent');

        // The rules of a first invitation apply: a chair cannot invite themselves.
        const own = (await call('lead', invitations, { track: 'demos', email: f.email('assistant') })).body;
        assert.equal((await send('assistant', own.id)).status, 400);
        assert.equal((await db.query('SELECT status FROM native_reviewer_invitation WHERE id = $1', [own.id])).rows[0].status, 'pending');
    });
});

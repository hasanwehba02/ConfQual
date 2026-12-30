import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startImportedConference } from './importedConflictFixture.mjs';
import { skip } from './nativeOperationsFixture.mjs';

test('imported conflicts and pending claims also apply to subreviewers', { skip }, async t => {
    const { db, draft, actors, emails, addPaper, call, request, chairUrl, post, appointments, assign, person, importPaper, link, nominate, revoke,
        reviewerAnswers, reviewerAll } = await startImportedConference(t);
    for (const name of ['helper', 'second']) {
        actors[name] = randomUUID();
        emails[name] = `${name}@example.test`;
    }
    const named = await person(emails.helper);
    const mine = '/native-subreviewers/delegations';
    const propose = (paper, name) => post(`/native-reviewers/${draft}/assignments/${paper}/delegations`, 'outsider', { email: emails[name] });
    const approve = id => post(`${chairUrl}/delegations/${id}/approve`, 'lead');
    const accept = (id, actor = 'helper') => call(`${mine}/${id}/accept`, { actor, method: 'POST' });
    const reads = async (id, allowed, message, actor = 'helper') => {
        const expected = allowed ? 200 : 404;
        assert.equal((await request(`${mine}/${id}/paper`, { actor })).status, expected, `${message}: paper`);
        assert.equal((await request(`${mine}/${id}/file`, { actor })).status, expected, `${message}: PDF`);
        const saved = await call(`${mine}/${id}/contribution`, { actor, method: 'PUT', body: { draftVersion: 99, text: 'x' } });
        assert.equal(saved.status, allowed ? 409 : 404, `${message}: contribution`);
        assert.equal((await call(mine, { actor })).body.some(row => row.id === id), allowed, `${message}: list`);
    };
    const policy = await call(`${chairUrl}/delegation-policy/research`, { method: 'PUT', body: { perReviewer: 5, perPaper: 5 } });
    assert.equal(policy.status, 200, policy.text);
    const paper = await addPaper('Delegated paper');
    assert.equal((await assign(paper, 'outsider')).status, 201);
    const asked = await propose(paper, 'helper');
    assert.equal(asked.status, 201, asked.text);
    const { id } = asked.body;
    const harmless = await importPaper('Names nobody here');

    await t.test('a pending claim holds the approval and the acceptance, and nothing that already exists', async () => {
        const first = await nominate(harmless);
        const held = await approve(id);
        assert.equal(held.status, 409);
        assert.match(held.body.error, /imported paper/);
        assert.equal((await revoke(first.body.id)).status, 204);
        assert.equal((await approve(id)).status, 200);

        const second = await nominate(harmless);
        const refused = await accept(id);
        assert.equal(refused.status, 404);
        assert.equal(refused.body.error, 'Invitation not found', 'the invited person does not learn the reason');
        assert.equal((await revoke(second.body.id)).status, 204);
        assert.equal((await accept(id)).status, 204);
        await reads(id, true, 'accepted');

        const third = await nominate(harmless);
        await reads(id, true, 'a subreviewer the import does not name');
        assert.equal((await revoke(third.body.id)).status, 204);
    });

    await t.test('a pending claim shuts out a subreviewer whom the import names', async () => {
        const nomination = await nominate(await importPaper('Names the helper', [named]));
        assert.equal(nomination.status, 201, nomination.text);
        await reads(id, false, 'named');
        assert.deepEqual(await reviewerAnswers('outsider', paper), reviewerAll(true), 'the reviewer keeps the paper');
        assert.equal((await revoke(nomination.body.id)).status, 204);
        await reads(id, true, 'revoked');
    });

    await t.test('an address proved only by helping still counts after the account changes its email', async () => {
        const other = await addPaper('Reviewed by the former helper');
        emails.helper = 'renamed@example.test';
        const { rows: [invitation] } = await db.query(`INSERT INTO native_reviewer_invitation (draft_id, track, email, invited_by, expires_at, status, accepted_by, resolved_at)
            VALUES ($1, 'research', $2, $3, now() + INTERVAL '1 day', 'accepted', $4, now()) RETURNING id`, [draft, emails.helper, actors.lead, actors.helper]);
        appointments.helper = (await db.query(`INSERT INTO native_reviewer_appointment (draft_id, track, reviewer_id, invitation_id)
            VALUES ($1, 'research', $2, $3) RETURNING id`, [draft, actors.helper, invitation.id])).rows[0].id;
        assert.equal((await assign(other, 'helper')).status, 201);
        assert.deepEqual(await reviewerAnswers('helper', other), reviewerAll(true));
        await link(await importPaper('Names the former address', [named]), other);
        assert.deepEqual(await reviewerAnswers('helper', other), reviewerAll(false));
        await db.query('UPDATE native_review_assignment SET revoked_at = now() WHERE submission_id = $1', [other]);
        const refused = await assign(other, 'helper');
        assert.equal(refused.status, 409);
        assert.match(refused.body.error, /conflict/);
        assert.equal((await assign(other, 'reviewer')).status, 201, 'anyone else can still be assigned');
    });

    await t.test('an unidentified conflict closes the paper to subreviewers, and in an archived conference too, until it is corrected', async () => {
        const closed = await addPaper('Closed delegated paper');
        assert.equal((await assign(closed, 'outsider')).status, 201);
        const [open, waiting] = [(await propose(closed, 'second')).body.id, (await propose(closed, 'coauthor')).body.id];
        assert.equal((await approve(open)).status, 200);
        assert.equal((await accept(open, 'second')).status, 204);
        await reads(open, true, 'before', 'second');
        const unnamed = await person(null);
        const continuation = await link(await importPaper('Imported closed', [unnamed]), closed);
        await reads(open, false, 'closed', 'second');
        const blocked = await approve(waiting);
        assert.equal(blocked.status, 409);
        assert.match(blocked.body.error, /does not say who it belongs to/);
        assert.equal((await propose(closed, 'helper')).status, 404);
        const listed = (await call(`${chairUrl}/delegations`)).body.delegations.map(row => row.id);
        assert.ok(listed.includes(id) && !listed.includes(open) && !listed.includes(waiting));

        await db.query('INSERT INTO native_conference_archive (draft_id, archived_by) VALUES ($1, $2)', [draft, actors.lead]);
        const [detail, file] = [`${chairUrl}/submissions/${closed}`, `/native-reviewers/${draft}/assignments/${closed}/file`];
        assert.equal((await call(detail)).status, 404);
        assert.equal((await request(file, { actor: 'outsider' })).status, 404);
        // An archive allows the operator's first correction of a record.
        await db.query(`UPDATE native_import_continuation SET source_conflicts = array_replace(import_conflict_keys(id),
            'unknown:' || $2::int, import_conflict_key(id, 'someone@example.test')) WHERE id = $1`, [continuation, unnamed.id]);
        assert.equal((await call(detail)).status, 200);
        assert.equal((await request(file, { actor: 'outsider' })).status, 200);
        await db.query('UPDATE native_conference_archive SET reopened_by = $2, reopened_at = now() WHERE draft_id = $1', [draft, actors.lead]);
        await reads(open, true, 'corrected', 'second');
    });
});

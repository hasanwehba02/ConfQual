import assert from 'node:assert/strict';
import test from 'node:test';
import access from '../services/nativeAccess.js';
import { db, skip, startDecisionFixture } from './nativeDecisionFixture.mjs';

test('every address a chair used keeps counting as theirs', { skip }, async t => {
    const f = await startDecisionFixture(t, { deadlineInMinutes: -120 });
    const { call, chairUrl, draft, actors, email } = f;
    const as = (actor, url, address, options = {}) => call(actor, url, undefined, { ...options, headers: { 'x-email': address } });
    const listing = address => ({ coauthors: [{ name: 'Listed', email: address }] });
    const recorded = async (draftId = draft) => (await db.query(`SELECT account_id, email, recorded_at FROM native_chair_address
        WHERE draft_id = $1 ORDER BY recorded_at`, [draftId])).rows;

    await t.test('a changed account email does not open a paper that lists the earlier address', async () => {
        const listed = await f.paper(listing(email('lead')));
        const other = await f.paper();
        // The only visit under the old address is refused, and still counts.
        assert.equal((await call('lead', `${chairUrl}/decisions/${listed}`)).status, 404);
        for (const url of [`${chairUrl}/decisions/${listed}`, `${chairUrl}/submissions/${listed}`, `${chairUrl}/submissions/${listed}/reviews`]) {
            assert.equal((await as('lead', url, 'lead-new@example.test')).status, 404, url);
        }
        assert.equal((await as('lead', `${chairUrl}/decisions/${other}`, 'lead-new@example.test')).status, 200, 'an unrelated paper stays open');
        assert.equal((await call('assistant', `${chairUrl}/decisions/${listed}`)).status, 200, 'another chair is not affected');
    });

    await t.test('an assisting chair is remembered too, also by the check for many reviewers at once', async () => {
        assert.equal((await as('assistant', `${chairUrl}/submissions`, 'assistant-second@example.test')).status, 200);
        const listed = await f.paper(listing('assistant-second@example.test'));
        assert.equal((await call('assistant', `${chairUrl}/decisions/${listed}`)).status, 404);
        const appointment = await f.appoint('assistant', 'research', draft);
        const { rows } = await db.query(access.conflictPairsSql, [[listed]]);
        assert.deepEqual(rows, [{ submission_id: listed, appointment_id: appointment }]);
    });

    await t.test('only an acting chair of the conference is recorded, and only when the address is new', async () => {
        const before = await recorded();
        assert.deepEqual(before.map(row => [row.account_id, row.email]), [[actors.lead, email('lead')], [actors.lead, 'lead-new@example.test'],
            [actors.assistant, email('assistant')], [actors.assistant, 'assistant-second@example.test']]);
        await call('lead', `${chairUrl}/decisions`);
        await call('lead', `/drafts/${draft}/deadlines`);
        await as('lead', `${chairUrl}/decisions`, 'no-factor@example.test', { mfa: false });
        for (const actor of ['stranger', 'otherLead', 'author']) await call(actor, `${chairUrl}/decisions`);
        assert.deepEqual(await recorded(), before);
        assert.deepEqual(await recorded(f.sibling), []);
        await as('otherLead', `/drafts/${f.sibling}/publication`, 'sibling-lead@example.test');
        assert.deepEqual((await recorded(f.sibling)).map(row => row.email), ['sibling-lead@example.test'], 'the setup pages count as well');
    });

    await t.test('an archived conference stays readable and records nothing', async () => {
        await db.query('INSERT INTO native_conference_archive (draft_id, archived_by) VALUES ($1, $2)', [draft, actors.lead]);
        const before = await recorded();
        assert.equal((await as('lead', `${chairUrl}/decisions`, 'lead-late@example.test')).status, 200);
        assert.deepEqual(await recorded(), before);
        await assert.rejects(db.query('DELETE FROM native_chair_address WHERE draft_id = $1', [draft]), { code: 'CQ001' });
        await db.query('UPDATE native_conference_archive SET reopened_by = $2, reopened_at = clock_timestamp() WHERE draft_id = $1', [draft, actors.lead]);
    });

    await t.test('the browser roles cannot read the addresses', async () => {
        const { rows } = await db.query(`SELECT r.rolname FROM pg_roles r WHERE r.rolname IN ('anon', 'authenticated', 'service_role', 'confqual_app')
            AND has_table_privilege(r.rolname, 'native_chair_address', 'SELECT')`);
        assert.deepEqual(rows, []);
    });
});

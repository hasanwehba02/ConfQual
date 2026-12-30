import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import db from '../config/database.js';

test('conference membership storage preserves conference boundaries and remains private before rollout', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated PostgreSQL database'
}, async (t) => {
    const url = new URL(process.env.DATABASE_URL);
    const local = url.hostname === '127.0.0.1' && url.port === '55439' && url.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && url.hostname === 'localhost' && url.port === '5432' && url.pathname === '/confqual_test';
    assert.ok(local || ci, 'Conference membership tests require the designated disposable database');

    t.after(() => db.end());
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const workspace = randomUUID();
        const otherWorkspace = randomUUID();
        const lead = randomUUID();
        const member = randomUUID();
        await client.query("INSERT INTO workspace (id, name) VALUES ($1, 'Synthetic A'), ($2, 'Synthetic B')",
            [workspace, otherWorkspace]);
        const { rows: [conference, sibling] } = await client.query(
            "INSERT INTO conference_series (workspace_id, name) VALUES ($1, 'Synthetic one'), ($1, 'Synthetic two') RETURNING id",
            [workspace]
        );
        const insert = (workspaceId, conferenceId, userId, role) => client.query(
            'INSERT INTO conference_member (workspace_id, conference_id, user_id, role) VALUES ($1, $2, $3, $4)',
            [workspaceId, conferenceId, userId, role]
        );
        const expectRejected = async (workspaceId, conferenceId, userId, role, code) => {
            await client.query('SAVEPOINT invalid_membership');
            await assert.rejects(insert(workspaceId, conferenceId, userId, role), { code });
            await client.query('ROLLBACK TO SAVEPOINT invalid_membership');
            await client.query('RELEASE SAVEPOINT invalid_membership');
        };

        await insert(workspace, conference.id, lead, 'lead_chair');
        await insert(workspace, conference.id, member, 'chair');
        await insert(workspace, sibling.id, member, 'viewer');
        await expectRejected(otherWorkspace, conference.id, member, 'viewer', '23503');
        await expectRejected(workspace, conference.id, member, 'viewer', '23505');
        await expectRejected(workspace, conference.id, randomUUID(), 'lead_chair', '23505');
        await expectRejected(workspace, conference.id, randomUUID(), 'admin', '23514');

        const { rows: [table] } = await client.query(
            "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.conference_member'::regclass"
        );
        assert.deepEqual(table, { relrowsecurity: true, relforcerowsecurity: true });
        const { rows: grants } = await client.query(`
            SELECT rolname FROM pg_roles
            WHERE rolname IN ('confqual_app', 'anon', 'authenticated', 'service_role')
              AND has_table_privilege(oid, 'public.conference_member', 'SELECT, INSERT, UPDATE, DELETE')
        `);
        assert.deepEqual(grants, []);
        const { rows: draftTables } = await client.query(`
            SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
            WHERE oid IN ('public.conference_draft'::regclass, 'public.draft_track_policy'::regclass,
                'public.conference_publication'::regclass, 'public.native_author_invitation'::regclass)
            ORDER BY relname`);
        assert.deepEqual(draftTables, [
            { relname: 'conference_draft', relrowsecurity: true, relforcerowsecurity: true },
            { relname: 'conference_publication', relrowsecurity: true, relforcerowsecurity: true },
            { relname: 'draft_track_policy', relrowsecurity: true, relforcerowsecurity: true },
            { relname: 'native_author_invitation', relrowsecurity: true, relforcerowsecurity: true }
        ]);
        const { rows: draftGrants } = await client.query(`
            SELECT rolname FROM pg_roles WHERE rolname IN ('confqual_app', 'anon', 'authenticated', 'service_role')
              AND (has_any_column_privilege(oid, 'public.conference_draft', 'SELECT, INSERT, UPDATE')
                OR has_any_column_privilege(oid, 'public.draft_track_policy', 'SELECT, INSERT, UPDATE')
                OR has_any_column_privilege(oid, 'public.conference_publication', 'SELECT, INSERT, UPDATE')
                OR has_any_column_privilege(oid, 'public.native_author_invitation', 'SELECT, INSERT, UPDATE')
                OR has_table_privilege(oid, 'public.conference_draft', 'DELETE')
                OR has_table_privilege(oid, 'public.draft_track_policy', 'DELETE')
                OR has_table_privilege(oid, 'public.conference_publication', 'DELETE')
                OR has_table_privilege(oid, 'public.native_author_invitation', 'DELETE'))`);
        assert.deepEqual(draftGrants, []);
        const draft = randomUUID();
        await client.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
            VALUES ($1, $2, $3, 'Synthetic draft', 2028)`, [draft, workspace, lead]);
        const insertPolicy = (template, version = 1) => client.query(`INSERT INTO draft_track_policy
            (draft_id, track, version, deadline, time_zone, template) VALUES ($1, 'research', $3, '2028-04-01T17:00:00Z', 'UTC', $2)`,
        [draft, template, version]);
        await client.query('SAVEPOINT invalid_template');
        for (const template of [
            { admission: 'open', form: 'blind_pdf', anonymous: false },
            { admission: 'unsupported', form: 'blind_pdf', anonymous: true },
            { admission: 'open', form: 'blind_pdf' },
            { admission: 'open', form: 'blind_pdf', anonymous: 'true' },
            { admission: 'open', form: 'blind_pdf', anonymous: true, extra: true }
        ]) {
            await assert.rejects(insertPolicy(template), { code: '23514' });
            await client.query('ROLLBACK TO SAVEPOINT invalid_template');
        }
        await assert.rejects(insertPolicy(null), { code: '23502' });
        await client.query('ROLLBACK TO SAVEPOINT invalid_template');
        await insertPolicy({ admission: 'open', form: 'blind_pdf', anonymous: true });
        await insertPolicy({ admission: 'invited', form: 'blind_pdf', anonymous: true }, 2);
        await client.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
            VALUES ($1, 'demos', 1, '2028-04-02T17:00:00Z', 'UTC', $2)`,
        [draft, { admission: 'invited', form: 'short_abstract', anonymous: false }]);
        const publishDraft = (workspaceId, researchVersion, demosVersion) => client.query(`
            INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
            VALUES ($1, $2, 'Synthetic draft', 2028, $3, $4)`, [draft, workspaceId, researchVersion, demosVersion]);
        await client.query('SAVEPOINT invalid_publication');
        await assert.rejects(publishDraft(otherWorkspace, 2, 1), { code: '23503' });
        await client.query('ROLLBACK TO SAVEPOINT invalid_publication');
        await assert.rejects(publishDraft(workspace, 2, 2), { code: '23503' });
        await client.query('ROLLBACK TO SAVEPOINT invalid_publication');
        await publishDraft(workspace, 2, 1);
        const inviteAuthor = (draftId, email) => client.query(`INSERT INTO native_author_invitation
            (draft_id, email, invited_by, expires_at) VALUES ($1, $2, $3, now() + INTERVAL '1 day')`,
        [draftId, email, lead]);
        await client.query('SAVEPOINT invalid_author_invite');
        await assert.rejects(inviteAuthor(randomUUID(), 'author@example.test'), { code: '23503' });
        await client.query('ROLLBACK TO SAVEPOINT invalid_author_invite');
        await inviteAuthor(draft, 'author@example.test');
        await assert.rejects(inviteAuthor(draft, 'author@example.test'), { code: '23505' });
        await client.query('ROLLBACK TO SAVEPOINT invalid_author_invite');
        await inviteAuthor(draft, 'author@example.test');
        const { rows: [bootstrap] } = await client.query(
            'SELECT count(*)::int AS count FROM workspace_member WHERE user_id IN ($1, $2)', [lead, member]
        );
        assert.equal(bootstrap.count, 0);
    } finally {
        try {
            await client.query('ROLLBACK');
        } finally {
            client.release();
        }
    }
});

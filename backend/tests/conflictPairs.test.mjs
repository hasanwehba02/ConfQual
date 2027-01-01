import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import access from '../services/nativeAccess.js';
import { startImportedConference } from './importedConflictFixture.mjs';
import { skip } from './nativeOperationsFixture.mjs';

test('the set-based conflict check finds exactly the pairs of the single check', { skip }, async t => {
    const { db, workspace, draft, actors, emails, addPaper, appointments, assign, person, importPaper, link, nominate, edition } = await startImportedConference(t);
    const papers = {};
    const expected = [];
    const add = async (name, conflicted, options) => {
        papers[name] = await addPaper(name, options);
        expected.push(...conflicted.map(who => `${papers[name]}:${appointments[who]}`));
        return papers[name];
    };
    const [reviewer, outsider] = [await person(emails.reviewer), await person(emails.outsider)];

    // An address the outsider proved only by helping, and one the reviewer proved with a revoked invitation.
    await add('helped', []);
    const assignment = (await assign(papers.helped, 'reviewer')).body.id;
    await db.query(`INSERT INTO native_review_delegation (draft_id, assignment_id, email, status, approved_by, approved_at, expires_at, accepted_by, accepted_at)
        VALUES ($1, $2, 'helper@example.test', 'accepted', $3, now(), now() + INTERVAL '1 day', $4, now())`, [draft, assignment, actors.lead, actors.outsider]);
    await db.query(`INSERT INTO native_reviewer_invitation (draft_id, track, email, invited_by, expires_at, status, accepted_by, resolved_at)
        VALUES ($1, 'research', 'former@example.test', $2, now(), 'revoked', $3, now())`, [draft, actors.lead, actors.reviewer]);

    await add('own', ['reviewer'], { by: 'reviewer' });
    await add('listed under a former address', ['reviewer'], { coauthors: [{ name: 'Former', email: 'former@example.test' }] });
    await add('declared', ['coauthor']);
    await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [papers.declared, actors.coauthor]);
    await link(await importPaper('names two', [reviewer, outsider]), await add('linked', ['reviewer', 'outsider']));
    await link(await importPaper('names the helper', [await person('helper@example.test')]), await add('by delegation address', ['outsider']));
    await link(await importPaper('unnamed and named', [await person(null), reviewer]), await add('unidentified', ['reviewer']));
    // The kept record names one person by address and one by account.
    const kept = await link(await importPaper('corrected'), await add('corrected', ['outsider', 'coauthor']));
    await db.query('UPDATE native_import_continuation SET source_conflicts = ARRAY[import_conflict_key(id, $2), import_conflict_key(id, $3)] WHERE id = $1',
        [kept, emails.outsider, actors.coauthor]);
    // A person known only by the account that claimed another imported paper of theirs.
    const nameless = await person('coauthor-import@example.test');
    await add('claimed elsewhere', ['coauthor'], { by: 'coauthor' });
    await db.query(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title, track,
            nominated_email, nominated_by, expires_at, status, claimed_by, submission_id, claimed_at, linked_by, linked_at)
        VALUES ($1, $2, 2028, $3, $4, $5, 'Imported', 'research', 'coauthor-import@example.test', $6, now(), 'linked', $7, $8, now(), $6, now())`,
    [draft, workspace, edition.id, await importPaper('claimed elsewhere'), nameless.id, actors.lead, actors.coauthor, papers['claimed elsewhere']]);
    await link(await importPaper('names that person', [nameless]), await add('by account', ['coauthor']));
    // People a chair named for a row, and for a person, that the import could not identify.
    const gap = await importPaper('row without a person');
    await link(gap, await add('named for a row', ['outsider']));
    const unnamed = await person(null);
    await link(await importPaper('person without an address', [unnamed]), await add('named for a person', ['coauthor']));
    await db.query(`WITH gap AS (INSERT INTO import_unmatched_row (workspace_id, edition_id, paper_id) VALUES ($1, $2, $3) RETURNING id)
        INSERT INTO import_conflict_answer (edition_id, row_id, participant_id, emails, answered_by, confirmed_by, confirmed_at)
        SELECT $2, gap.id, NULL::int, ARRAY[$4], $5::uuid, $8::uuid, now() FROM gap UNION ALL SELECT $2, NULL, $6::int, ARRAY[$7], $5::uuid, $8::uuid, now()`,
    [workspace, edition.id, gap, emails.outsider, actors.lead, unnamed.id, emails.coauthor, actors.assistant]);
    // A pending nomination, found by its title.
    const nominated = await nominate(await importPaper('Pending: Title', [outsider]));
    assert.equal(nominated.status, 201, nominated.text);
    await add('pending title', ['outsider'], { by: 'coauthor' });
    expected.push(`${papers['pending title']}:${appointments.coauthor}`);
    // It also concerns every unclaimed paper of the nominated author.
    for (const name of ['helped', 'listed under a former address', 'declared']) expected.push(`${papers[name]}:${appointments.outsider}`);

    const ids = Object.values(papers);
    const pairs = async (sql, params) => (await db.query(sql, params)).rows.map(row => row.pair).sort();
    const single = await pairs(`SELECT s.id || ':' || p.id AS pair FROM native_submission s
        JOIN native_reviewer_appointment p ON (p.draft_id, p.track) = (s.draft_id, s.track) AND p.revoked_at IS NULL
        WHERE s.id = ANY ($1::uuid[]) AND ${access.personalConflictSql('s', 'p.reviewer_id', 'NULL')}`, [ids]);
    assert.deepEqual(single, expected.sort());
    assert.deepEqual(await pairs(`SELECT submission_id || ':' || appointment_id AS pair FROM (${access.conflictPairsSql}) x`, [ids]), single);
    assert.deepEqual(await pairs(`SELECT submission_id || ':' || appointment_id AS pair FROM (${access.conflictPairsSql}) x`, [[randomUUID()]]), []);
});

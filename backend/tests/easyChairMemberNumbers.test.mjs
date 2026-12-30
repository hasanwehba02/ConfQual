import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import db from '../config/database.js';
import runImporter from '../importer/runImporter.js';
import trackPolicy from '../services/trackPolicy.js';
import workbookMapping from '../importer/workbookMapping.js';

const people = ['Ada', 'Bert', 'Lina', 'Noor'];
// "#" and "Person #" hold the same values in a different order, as in a real export.
const personNumbers = [2, 3, 1, 40];
const memberSheets = ['assignment', 'bid', 'conflict', 'review', 'superseded', 'comment', 'meta_review', 'topic'];

function committeeWorkbook({ committeeHeader = ['#', 'Person #'], numbers = i => [i + 1, personNumbers[i]], conflictSheet = 'Conflicts of interest', memberHeader = 'Member #', deleted, renamed } = {}) {
    const workbook = new ExcelJS.Workbook();
    const add = (name, rows) => workbook.addWorksheet(name).addRows(rows);
    add('Program committee', [
        [...committeeHeader, 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Web page', 'Role'],
        ...people.map((name, i) => [...numbers(i), name, 'Member', `${name.toLowerCase()}@example.test`, 'GB', 'Example U', null, 'PC member'])
    ]);
    add('Submissions', [
        ['#', 'Title', 'Authors', 'Submitted', 'Last updated', 'Form fields', 'Keywords', 'Decision', 'Notified', 'Reviews sent', 'Deleted'],
        ...[1, 2, 3, 4].map(id => [id, `Synthetic paper ${id}`, null, null, null, null, null, 'accept', '✔', '✔', id === 4 ? deleted : null])
    ]);
    // Author numbers are person numbers: 1 is Lina, who is also member # 3.
    add('Authors', [
        ['Submission #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Person #', 'Corresponding?'],
        [1, 'Lina', 'Member', 'lina@example.test', 'GB', 'Example U', 1, '✔'],
        [2, 'Omar', 'Author', 'omar@example.test', 'GB', 'Example U', 50, '✔']
    ]);
    // Member n handles paper n.
    const members = memberHeader === 'Member #' ? [1, 2, 3, 4] : personNumbers;
    const pairs = members.map((member, i) => [member, i + 1]);
    add('Submission assignment', [[memberHeader, 'Submission #'], ...pairs]);
    add('Paper bidding', [[memberHeader, 'Submission #', 'Bid'], ...pairs.map(pair => [...pair, 'yes'])]);
    add(conflictSheet, [[memberHeader, 'Submission #'], ...pairs]);
    const reviewHeader = ['#', 'Submission #', memberHeader, 'Member name', 'Number', 'Version', 'Text', 'Scores', 'Total score',
        'Reviewer first name', 'Reviewer last name', 'Reviewer email', 'Reviewer Person #', 'Date', 'Time', 'Attachment?'];
    const reviews = version => pairs.map(([member, paper], i) => [paper, paper, member, `${people[i]} Member`, 1, version, 'Synthetic text', 'Overall: 1', 1]);
    const current = reviews(2);
    if (renamed) current[2][3] = renamed;
    current[0].splice(9, 4, 'Sam', 'Helper', 'sam@example.test', 60); // a subreviewer wrote it
    current[1].splice(9, 4, 'Bert', 'Member', 'bert@example.test', 3); // the member's own person number
    add('Reviews', [reviewHeader, ...current]);
    add('Superseded reviews', [reviewHeader, ...reviews(1)]);
    add('Comments', [['Submission #', memberHeader, 'Member name', 'Comment', 'Date', 'Time'],
        ...pairs.map(([member, paper], i) => [paper, member, `${people[i]} Member`, 'Synthetic comment', '2026-02-02', '11:00:00'])]);
    add('Metareviews', [['Submission #', memberHeader, 'Member Name', 'Recommendation', 'Text', 'PC-Only Part', 'Date', 'Time'],
        ...pairs.map(([member, paper], i) => [paper, member, `${people[i]} Member`, 'accept', 'Synthetic text', null, '2026-02-03', '12:00:00'])]);
    add('PC topics', [[memberHeader, 'Member Name', 'Topic'], ...pairs.map(([member, paper], i) => [member, `${people[i]} Member`, `Topic ${paper}`])]);
    return workbook;
}

const links = `
    SELECT kind, key, r.first_name AS who FROM (
        SELECT 'assignment' AS kind, paper_id, participant_id FROM assignment
        UNION ALL SELECT 'bid', paper_id, participant_id FROM bid
        UNION ALL SELECT 'conflict', paper_id, participant_id FROM conflict
        UNION ALL SELECT CASE WHEN is_superseded THEN 'superseded' ELSE 'review' END, paper_id, participant_id FROM review
        UNION ALL SELECT 'comment', paper_id, participant_id FROM comment
        UNION ALL SELECT 'meta_review', paper_id, participant_id FROM meta_review
    ) x JOIN paper p ON p.id = x.paper_id JOIN participant pt ON pt.id = x.participant_id JOIN researcher r ON r.id = pt.researcher_id
        CROSS JOIN LATERAL (SELECT p.external_submission_id AS key) k
    UNION ALL
    SELECT 'topic', right(t.name, 1)::int, r.first_name FROM participant_topic ptt JOIN topic t ON t.id = ptt.topic_id
        JOIN participant pt ON pt.id = ptt.participant_id JOIN researcher r ON r.id = pt.researcher_id`;

test('committee sheets attach each row to the member it names', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated test database'
}, async t => {
    const url = new URL(process.env.DATABASE_URL);
    const local = url.hostname === '127.0.0.1' && url.port === '55439' && url.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && url.hostname === 'localhost' && url.port === '5432' && url.pathname === '/confqual_test';
    assert.ok(local || ci, 'Import fixtures require the designated disposable database');
    const directory = await mkdtemp(join(tmpdir(), 'confqual-members-'));
    t.after(async () => {
        await db.end();
        await rm(directory, { recursive: true, force: true });
    });

    const imported = (options, check, checkOutside = () => {}) => async () => {
        const id = randomUUID();
        const file = join(directory, `${id}.xlsx`);
        await committeeWorkbook(options).xlsx.writeFile(file);
        await db.query('INSERT INTO workspace (id, name) VALUES ($1, $2)', [id, 'Synthetic member number test']);
        try {
            await db.withWorkspace(id, async () => {
                await check(await runImporter(file, { name: 'Member numbers', year: 2026 }));
            });
            await checkOutside(id);
        } finally {
            await db.query('DELETE FROM workspace WHERE id = $1', [id]);
        }
    };
    const everyRowBelongsToItsMember = async () => {
        const { rows } = await db.query(links);
        const stored = rows.map(row => `${row.kind} ${row.key} ${row.who}`).sort();
        assert.deepEqual(stored, memberSheets.flatMap(kind => people.map((who, i) => `${kind} ${i + 1} ${who}`)).sort());
    };

    await t.test('Member # is the committee "#", while author numbers are Person #', imported({}, async () => {
        await everyRowBelongsToItsMember();
        const { rows } = await db.query(`SELECT p.external_submission_id AS paper, r.first_name AS who FROM paper_author_new pa
            JOIN paper p ON p.id = pa.paper_id JOIN participant pt ON pt.id = pa.participant_id
            JOIN researcher r ON r.id = pt.researcher_id ORDER BY 1`);
        assert.deepEqual(rows, [{ paper: 1, who: 'Lina' }, { paper: 2, who: 'Omar' }]);
    }));

    await t.test('the conflict snapshot kept after deletion names the right member', imported({}, () => {}, async workspace => {
        const { rows: [paper] } = await db.query(`SELECT p.id, p.edition_id, pa.participant_id AS author FROM paper p
            JOIN paper_author_new pa ON pa.paper_id = p.id WHERE p.external_submission_id = 2 AND p.workspace_id = $1`, [workspace]);
        const draft = randomUUID();
        const chair = randomUUID();
        await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year) VALUES ($1, $2, $3, 'Snapshot test', 2026)`, [draft, workspace, chair]);
        for (const [track, template] of Object.entries(trackPolicy.trackTemplates)) {
            await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
                VALUES ($1, $2, 1, now() + interval '1 day', 'UTC', $3)`, [draft, track, template]);
        }
        await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
            VALUES ($1, $2, 'Snapshot test', 2026, 1, 1)`, [draft, workspace]);
        const { rows: [continuation] } = await db.query(`INSERT INTO native_import_continuation
            (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title, track, nominated_email, nominated_by, expires_at)
            VALUES ($1, $2, 2026, $3, $4, $5, 'Imported', 'demos', 'omar@example.test', $6, now() + interval '1 day') RETURNING id`,
        [draft, workspace, paper.edition_id, paper.id, paper.author, chair]);
        await db.query('DELETE FROM edition WHERE id = $1', [paper.edition_id]);
        const { rows } = await db.query(`SELECT email FROM native_import_continuation c, unnest($2::text[]) email
            WHERE c.id = $1 AND import_conflict_key(c.id, email) = ANY(c.source_conflicts) ORDER BY email`,
        [continuation.id, [...people.map(name => `${name.toLowerCase()}@example.test`), 'omar@example.test']]);
        assert.deepEqual(rows.map(row => row.email), ['bert@example.test', 'omar@example.test']);
    }));

    await t.test('a different Reviewer Person # is stored as the subreviewer', imported({}, async () => {
        const { rows } = await db.query(`SELECT p.external_submission_id AS paper, sub_reviewer_person_id AS person, sub_reviewer_first_name AS name
            FROM review r JOIN paper p ON p.id = r.paper_id WHERE NOT is_superseded ORDER BY 1`);
        assert.deepEqual(rows, [
            { paper: 1, person: 60, name: 'Sam' }, { paper: 2, person: null, name: null },
            { paper: 3, person: null, name: null }, { paper: 4, person: null, name: null }
        ]);
    }));

    await t.test('the other spelling of the conflicts sheet imports the same way', imported({ conflictSheet: 'Conflicts of interests' }, everyRowBelongsToItsMember));
    await t.test('sheets that use Person # resolve through Person #', imported({ memberHeader: 'Person #' }, everyRowBelongsToItsMember));
    await t.test('a committee with only "#" imports', imported({ committeeHeader: ['#'], numbers: i => [i + 1] }, async () => {
        const { rows } = await db.query(links);
        assert.deepEqual(rows.filter(row => row.kind === 'review').map(row => `${row.key} ${row.who}`).sort(), people.map((who, i) => `${i + 1} ${who}`));
    }));
    await t.test('a committee with only "Person #" imports', imported({ committeeHeader: ['Person #'], numbers: i => [personNumbers[i]], memberHeader: 'Person #' }, everyRowBelongsToItsMember));
    await t.test('a member name that contradicts the number is reported', imported({ renamed: 'Someone Else' }, async result => {
        await everyRowBelongsToItsMember();
        assert.equal(result.reconciliation.sheets.reviews.nameMismatches, 1);
        assert.equal(result.reconciliation.sheets.comments.nameMismatches, undefined);
    }));
    const importPeople = async (committee, authors, check) => {
        const id = randomUUID();
        const file = join(directory, `${id}.xlsx`);
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Program committee').addRows([['#', 'Person #', 'First name', 'Last name', 'Email'], ...committee]);
        workbook.addWorksheet('Submissions').addRows([['#', 'Title'], [1, 'Synthetic paper one'], [2, 'Synthetic paper two']]);
        workbook.addWorksheet('Authors').addRows([['Submission #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Person #'], ...authors]);
        await workbook.xlsx.writeFile(file);
        await db.query('INSERT INTO workspace (id, name) VALUES ($1, $2)', [id, 'Synthetic shared identity test']);
        try {
            await db.withWorkspace(id, async () => {
                await runImporter(file, { name: 'Shared identity', year: 2026 });
                const { rows: links } = await db.query(`SELECT p.external_submission_id AS paper, pt.external_person_id AS person FROM paper_author_new pa
                    JOIN paper p ON p.id = pa.paper_id JOIN participant pt ON pt.id = pa.participant_id ORDER BY 1, 2`);
                const { rows: [people] } = await db.query('SELECT count(*)::int AS participants, count(DISTINCT researcher_id)::int AS researchers FROM participant');
                await check(links.map(link => `${link.paper}:${link.person}`), people, id);
            });
        } finally {
            await db.query('DELETE FROM workspace WHERE id = $1', [id]);
        }
    };
    await t.test('different person numbers stay different people when names match and emails are hidden', () => importPeople(
        [[1, 7, null, 'Stone', 'hidden'], [2, 8, 'Kim', 'Rivers', 'hidden']],
        [[1, null, 'Stone', 'hidden', null, null, 9], [1, 'Kim', 'Rivers', 'hidden', null, null, 10],
            [2, null, 'Stone', 'hidden', null, null, 7], [2, 'Kim', 'Rivers', 'hidden', null, null, 8]],
        (links, people) => {
            assert.deepEqual(links, ['1:9', '1:10', '2:7', '2:8']);
            assert.deepEqual(people, { participants: 4, researchers: 4 });
        }));
    await t.test('one placeholder address does not merge people or stop the import', () => importPeople(
        [[1, 7, 'Ada', 'Stone', 'nobody@example.test'], [2, 8, 'Kim', 'Rivers', 'nobody@example.test']],
        [[1, 'Omar', 'Fields', 'nobody@example.test', null, null, 9], [1, 'Lina', 'Brooks', 'nobody@example.test', null, null, 10],
            [2, 'Kim', 'Rivers', 'nobody@example.test', null, null, 8]],
        (links, people) => {
            assert.deepEqual(links, ['1:9', '1:10', '2:8']);
            assert.deepEqual(people, { participants: 4, researchers: 4 });
        }));
    await t.test('a check mark in Deleted marks the paper deleted', imported({ deleted: '✔' }, async () => {
        const { rows } = await db.query('SELECT external_submission_id AS paper FROM paper WHERE is_deleted');
        assert.deepEqual(rows, [{ paper: 4 }]);
    }));
});

test('preview flags a person number shared by two last names when first names are missing', () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Program committee').addRows([
        ['#', 'Person #', 'First name', 'Last name', 'Email'], [1, 7, null, 'Stone', 'hidden'], [2, 8, null, 'Rivers', 'hidden']
    ]);
    workbook.addWorksheet('Submissions').addRows([['#', 'Title'], [1, 'Synthetic paper']]);
    workbook.addWorksheet('Authors').addRows([
        ['Submission #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Person #'],
        [1, null, 'Fields', 'hidden', null, null, 7], [1, null, 'Rivers', 'hidden', null, null, 8], [1, null, 'Brooks', 'hidden', null, null, 9]
    ]);
    const authors = workbookMapping.inspectWorkbook(workbook).preview.sheets.find(sheet => sheet.key === 'authors');
    assert.deepEqual(authors.rows, { ready: 2, excluded: 1 });
    assert.equal(authors.personNumberConflicts, 1);
});

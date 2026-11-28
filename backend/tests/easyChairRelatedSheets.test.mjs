import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import db from '../config/database.js';
import runImporter from '../importer/runImporter.js';

async function withSyntheticWorkspace(callback) {
    const id = randomUUID();
    await db.query('INSERT INTO workspace (id, name) VALUES ($1, $2)', [id, 'Synthetic EasyChair related sheets test']);
    try {
        return await db.withWorkspace(id, callback);
    } finally {
        await db.query('DELETE FROM workspace WHERE id = $1', [id]);
    }
}

test('EasyChair related sheets persist linked rows and skip missing references', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated test database'
}, async (t) => {
    const url = new URL(process.env.DATABASE_URL);
    const local = url.hostname === '127.0.0.1' && url.port === '55439' && url.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && url.hostname === 'localhost' &&
        url.port === '5432' && url.pathname === '/confqual_test';
    assert.ok(local || ci, 'Import fixtures require the designated disposable database');

    const directory = await mkdtemp(join(tmpdir(), 'confqual-easychair-related-'));
    t.after(async () => {
        await db.end();
        await rm(directory, { recursive: true, force: true });
    });

    await t.test('imports recognised downstream sheets with their associations', () => withSyntheticWorkspace(async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Program committee').addRows([
            ['#', 'Member #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Role'],
            [1, 10, 'Ada', 'Reviewer', 'ada@example.test', 'GB', 'Example U', 'PC member'],
            [2, 20, 'Bert', 'Chair', 'bert@example.test', 'TR', 'Example U', 'Senior PC chair'],
            [3, 30, 'Lina', 'Reviewer', 'lina@example.test', 'FR', 'Example U', 'Senior PC member']
        ]);
        workbook.addWorksheet('Submissions').addRows([
            ['Submission #', 'Title'],
            [101, 'First linked submission'],
            [102, 'Second linked submission']
        ]);
        workbook.addWorksheet('Submission assignments').addRows([
            ['Member #', 'Submission #'],
            [10, 101],
            [999, 101],
            [10, 999]
        ]);
        workbook.addWorksheet('Paper bidding').addRows([
            ['Member #', 'Submission #', 'Bid'],
            [10, 101, 'Want to review'],
            [999, 101, 'Conflict']
        ]);
        workbook.addWorksheet('Conflicts').addRows([
            ['Member #', 'Submission #'],
            [20, 102],
            [20, 999]
        ]);
        const reviewHeaders = ['#', 'Submission #', 'Member #', 'Member name', 'Review #', 'Version', 'Review', 'Scores', 'Total score', 'Unused', 'Unused', 'Unused', 'Unused', 'Date', 'Time', 'Attachment'];
        workbook.addWorksheet('Reviews').addRows([
            reviewHeaders,
            [1, 101, 10, 'Ada Reviewer', 1, 2, 'Current review text', 'Overall: 4 (1-5); Confidence: 3 (1-5)', 4, null, null, null, null, '2026-02-01', '09:30:00', 'yes'],
            [2, 999, 10, 'Ada Reviewer', 1, 1, 'Missing paper', 'Overall: 1 (1-5)', 1]
        ]);
        workbook.addWorksheet('Superseded reviews').addRows([
            reviewHeaders,
            [1, 102, 20, 'Bert Chair', 2, 1, 'Older review text', 'Recommendation: 8 (1-10); Confidence: 2 (1-3)', 8, null, null, null, null, '2026-01-31', '10:00:00', 'no'],
            [2, 101, 999, 'Unknown reviewer', 1, 1, 'Missing reviewer', 'Recommendation: 1 (1-10)', 1]
        ]);
        workbook.addWorksheet('Comments').addRows([
            ['Submission #', 'Member #', 'Member name', 'Comment', 'Date', 'Time'],
            [101, 20, 'Bert Chair', 'Chair comment', '2026-02-02', '11:00:00'],
            [999, 20, 'Bert Chair', 'Missing paper comment', '2026-02-02', '11:05:00']
        ]);
        workbook.addWorksheet('Meta reviews').addRows([
            ['Submission #', 'Member #', 'Member name', 'Recommendation', 'Text', 'Unused', 'Date', 'Time'],
            [102, 20, 'Bert Chair', 'Accept', 'Meta-review text', null, '2026-02-03', '12:00:00'],
            [999, 20, 'Bert Chair', 'Reject', 'Missing paper meta-review', null, '2026-02-03', '12:05:00']
        ]);
        workbook.addWorksheet('PC topics').addRows([
            ['Member #', 'Unused', 'Topic'],
            [10, null, 'Machine Learning'],
            [999, null, 'Skipped PC topic']
        ]);
        workbook.addWorksheet('Submission topics').addRows([
            ['Submission #', 'Topic'],
            [101, 'Data Management'],
            [999, 'Skipped submission topic']
        ]);

        const file = join(directory, 'related-sheets.xlsx');
        await workbook.xlsx.writeFile(file);
        await runImporter(file, { name: 'Related Sheets', year: 2026 });

        const counts = await db.query(`
            SELECT
                (SELECT count(*)::int FROM participant) AS participants,
                (SELECT count(*)::int FROM assignment) AS assignments,
                (SELECT count(*)::int FROM bid) AS bids,
                (SELECT count(*)::int FROM conflict) AS conflicts,
                (SELECT count(*)::int FROM review) AS reviews,
                (SELECT count(*)::int FROM comment) AS comments,
                (SELECT count(*)::int FROM meta_review) AS meta_reviews,
                (SELECT count(*)::int FROM participant_topic) AS participant_topics,
                (SELECT count(*)::int FROM paper_topic) AS paper_topics
        `);
        assert.deepEqual(counts.rows[0], {
            participants: 3, assignments: 1, bids: 1, conflicts: 1, reviews: 2,
            comments: 1, meta_reviews: 1, participant_topics: 1, paper_topics: 1
        });
        const roles = await db.query(`
            SELECT participant.external_person_id, e.evaluator_role, e.is_senior
            FROM evaluator e JOIN participant ON participant.id = e.participant_id
            ORDER BY participant.external_person_id
        `);
        assert.deepEqual(roles.rows, [
            { external_person_id: 10, evaluator_role: 'pc_member', is_senior: false },
            { external_person_id: 20, evaluator_role: 'pc_chair', is_senior: false },
            { external_person_id: 30, evaluator_role: 'pc_member', is_senior: true }
        ]);

        const associations = await db.query(`
            SELECT 'assignment' AS kind, p.external_submission_id, participant.external_person_id, NULL::text AS value
            FROM assignment a JOIN paper p ON p.id = a.paper_id JOIN participant ON participant.id = a.participant_id
            UNION ALL
            SELECT 'bid', p.external_submission_id, participant.external_person_id, b.bid
            FROM bid b JOIN paper p ON p.id = b.paper_id JOIN participant ON participant.id = b.participant_id
            UNION ALL
            SELECT 'conflict', p.external_submission_id, participant.external_person_id, NULL::text
            FROM conflict c JOIN paper p ON p.id = c.paper_id JOIN participant ON participant.id = c.participant_id
            UNION ALL
            SELECT 'comment', p.external_submission_id, participant.external_person_id, c.comment_text
            FROM comment c JOIN paper p ON p.id = c.paper_id JOIN participant ON participant.id = c.participant_id
            UNION ALL
            SELECT 'meta_review', p.external_submission_id, participant.external_person_id, m.recommendation
            FROM meta_review m JOIN paper p ON p.id = m.paper_id JOIN participant ON participant.id = m.participant_id
            ORDER BY kind
        `);
        assert.deepEqual(associations.rows, [
            { kind: 'assignment', external_submission_id: 101, external_person_id: 10, value: null },
            { kind: 'bid', external_submission_id: 101, external_person_id: 10, value: 'Want to review' },
            { kind: 'comment', external_submission_id: 101, external_person_id: 20, value: 'Chair comment' },
            { kind: 'conflict', external_submission_id: 102, external_person_id: 20, value: null },
            { kind: 'meta_review', external_submission_id: 102, external_person_id: 20, value: 'Accept' }
        ]);

        const reviews = await db.query(`
            SELECT p.external_submission_id, participant.external_person_id, review_text, scores,
                total_score::text, has_attachment, is_superseded
            FROM review r JOIN paper p ON p.id = r.paper_id JOIN participant ON participant.id = r.participant_id
            ORDER BY is_superseded, p.external_submission_id
        `);
        assert.deepEqual(reviews.rows, [
            {
                external_submission_id: 101, external_person_id: 10, review_text: 'Current review text',
                scores: 'Overall: 4 (1-5); Confidence: 3 (1-5)', total_score: '4.00', has_attachment: true, is_superseded: false
            },
            {
                external_submission_id: 102, external_person_id: 20, review_text: 'Older review text',
                scores: 'Recommendation: 8 (1-10); Confidence: 2 (1-3)', total_score: '8.00', has_attachment: false, is_superseded: true
            }
        ]);

        const topics = await db.query(`
            SELECT 'pc' AS kind, participant.external_person_id::text AS owner, topic.name
            FROM participant_topic pt JOIN participant ON participant.id = pt.participant_id JOIN topic ON topic.id = pt.topic_id
            UNION ALL
            SELECT 'submission', p.external_submission_id::text, topic.name
            FROM paper_topic pt JOIN paper p ON p.id = pt.paper_id JOIN topic ON topic.id = pt.topic_id
            ORDER BY kind
        `);
        assert.deepEqual(topics.rows, [
            { kind: 'pc', owner: '10', name: 'Machine Learning' },
            { kind: 'submission', owner: '101', name: 'Data Management' }
        ]);
    }));
});

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import db from '../config/database.js';
import alertService from '../services/analytics/alertService.js';
import analyticsService from '../services/analyticsService.js';
import conferenceQueries from '../repositories/analytics/conferenceQueries.js';
import integrityQueries from '../repositories/analytics/integrityQueries.js';

const options = { skip: !process.env.DATABASE_URL };
const workspaceId = randomUUID();
const scoped = check => () => db.withWorkspace(workspaceId, check);
const people = {};
let editionId;

before(async () => {
    if (options.skip) return;
    await db.query("INSERT INTO workspace (id, name) VALUES ($1, 'Synthetic people test')", [workspaceId]);
    await db.withWorkspace(workspaceId, async () => {
        const { rows: [series] } = await db.query("INSERT INTO conference_series (name) VALUES ('People tests') RETURNING id");
        ({ rows: [{ id: editionId }] } = await db.query('INSERT INTO edition (conference_id, year) VALUES ($1, 2027) RETURNING id', [series.id]));
        for (const [index, name] of ['Member', 'Idle', 'Guest', 'Helper', 'Author'].entries()) {
            const { rows: [researcher] } = await db.query("INSERT INTO researcher (first_name, last_name) VALUES ($1, 'Person') RETURNING id", [name]);
            const { rows: [participant] } = await db.query(`INSERT INTO participant (researcher_id, edition_id, external_person_id)
                VALUES ($1, $2, $3) RETURNING id`, [researcher.id, editionId, index + 1]);
            people[name] = participant.id;
        }
        for (const name of ['Member', 'Idle']) await db.query("INSERT INTO evaluator (participant_id, evaluator_role) VALUES ($1, 'pc_member')", [people[name]]);
        const papers = [];
        for (const number of [1, 2, 3]) {
            papers.push((await db.query(`INSERT INTO paper (edition_id, external_submission_id, title)
                VALUES ($1, $2, 'Synthetic paper') RETURNING id`, [editionId, number])).rows[0].id);
        }
        const review = (paper, name, extra = {}) => db.query(`INSERT INTO review
            (paper_id, participant_id, review_text, total_score, is_superseded, sub_reviewer_person_id, sub_reviewer_email)
            VALUES ($1, $2, 'Synthetic text', 1, $3, $4, $5)`, [paper, people[name], extra.superseded || false, extra.person || null, extra.email || null]);
        const conflict = (paper, name) => db.query('INSERT INTO conflict (paper_id, participant_id) VALUES ($1, $2)', [paper, people[name]]);
        // Paper 1: assigned and reviewed. Paper 2: reviewed without an assignment. Paper 3: only an old version.
        await db.query('INSERT INTO assignment (paper_id, participant_id) VALUES ($1, $2)', [papers[0], people.Member]);
        await review(papers[0], 'Member', { person: 4 });
        await review(papers[1], 'Guest', { email: 'Outside@example.test' });
        await review(papers[2], 'Guest', { superseded: true, person: 99 });
        await review(papers[2], 'Member', { email: 'outside@example.test' });
        await conflict(papers[0], 'Member');
        await conflict(papers[1], 'Guest');
        await conflict(papers[2], 'Guest');
    });
});

after(async () => {
    if (!options.skip) await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
    await db.end();
});

test('a review written despite a conflict counts, with or without an assignment', options, scoped(async () => {
    const found = await integrityQueries.getCOIViolations(editionId);
    assert.deepEqual(found.map(row => [row.external_submission_id, row.reviewer_id, row.assignment_id !== null, row.review_id !== null]).sort(),
        [[1, people.Member, true, true], [2, people.Guest, false, true]]);
    const alerts = (await alertService.getAlerts(null, editionId)).filter(alert => alert.title.startsWith('COI Violation'));
    assert.equal(alerts.length, 2);
    const written = alerts.find(alert => alert.affectedIds[0] === 2);
    assert.match(written.message, /reviewed Paper #2/);
    assert.match(written.evidenceIds[0], /^review:\d+$/);
}));

test('subreviewers are counted from the current reviews they wrote', options, scoped(async () => {
    const health = await conferenceQueries.getConferenceHealth(editionId);
    assert.equal(Number(health.total_sub_reviewers), 2);
    assert.equal(Number(health.total_reviewers), 1);
}));

test('the reviewer list leaves out people who are only authors', options, scoped(async () => {
    const rows = await analyticsService.getReviewerQuality({ conferenceId: editionId });
    assert.deepEqual(rows.map(row => row.first_name).sort(), ['Guest', 'Helper', 'Idle', 'Member']);
}));

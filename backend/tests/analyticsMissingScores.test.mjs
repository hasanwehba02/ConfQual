import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import db from '../config/database.js';
import analyticsService from '../services/analyticsService.js';
import conferenceQueries from '../repositories/analytics/conferenceQueries.js';
import integrityQueries from '../repositories/analytics/integrityQueries.js';
import reviewerQueries from '../repositories/analytics/reviewerQueries.js';
import editionRepository from '../repositories/editionRepository.js';

const options = { skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated PostgreSQL database' };
const workspaceId = randomUUID();
const scoped = callback => () => db.withWorkspace(workspaceId, callback);
const reviewers = {};
let editionId;

before(async () => {
    if (options.skip) return;
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' && target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' && target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Analytics fixtures require the designated disposable database');
    await db.query("INSERT INTO workspace (id, name) VALUES ($1, 'Missing score tests')", [workspaceId]);
    await db.withWorkspace(workspaceId, async () => {
        const { rows: [series] } = await db.query("INSERT INTO conference_series (name) VALUES ('Missing score tests') RETURNING id");
        ({ rows: [{ id: editionId }] } = await db.query('INSERT INTO edition (conference_id, year) VALUES ($1, 2027) RETURNING id', [series.id]));
        for (const name of ['Scored', 'Unscored', 'Sparse']) {
            const { rows: [researcher] } = await db.query("INSERT INTO researcher (first_name, last_name) VALUES ($1, 'Reviewer') RETURNING id", [name]);
            const { rows: [participant] } = await db.query('INSERT INTO participant (researcher_id, edition_id) VALUES ($1, $2) RETURNING id', [researcher.id, editionId]);
            await db.query("INSERT INTO evaluator (participant_id, evaluator_role) VALUES ($1, 'pc_member')", [participant.id]);
            reviewers[name] = participant.id;
        }
        const add = async (number, scores, deleted = false) => {
            const { rows: [paper] } = await db.query(`INSERT INTO paper (edition_id, external_submission_id, title, is_deleted)
                VALUES ($1, $2, 'Synthetic paper', $3) RETURNING id`, [editionId, number, deleted]);
            for (const [name, score] of Object.entries(scores)) {
                await db.query("INSERT INTO review (paper_id, participant_id, review_text, total_score) VALUES ($1, $2, 'Synthetic text', $3)",
                    [paper.id, reviewers[name], score]);
            }
            return paper.id;
        };
        // Every second opinion lacks a score, so nobody can be compared with a peer.
        for (const number of [1, 2, 3]) await add(number, { Scored: 3, Unscored: null });
        await add(4, { Unscored: null, Sparse: null });
        await add(5, { Sparse: 3 });
        await add(6, { Sparse: -1 });
        const withdrawn = await add(7, { Scored: -3 }, true);
        await db.query('INSERT INTO assignment (paper_id, participant_id) VALUES ($1, $2)', [withdrawn, reviewers.Scored]);
        await db.query('INSERT INTO conflict (paper_id, participant_id) VALUES ($1, $2)', [withdrawn, reviewers.Scored]);
    });
});

after(async () => {
    if (!options.skip) await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
    await db.end();
});

test('a peer review without a score is not a peer score of zero', options, scoped(async () => {
    const rows = await analyticsService.getReviewerQuality({ conferenceId: editionId });
    const scored = rows.find(row => row.id === reviewers.Scored);
    assert.equal(scored.peers_avg, null);
    assert.equal(scored.calibration_index, null);
    assert.equal(scored.bias_category, 'Standard');
    const details = await reviewerQueries.getReviewerStatsById(reviewers.Scored);
    assert.equal(details.peers_avg, null);
    assert.equal(details.calibration_index, null);
    assert.ok(!(await reviewerQueries.getTopReviewers(editionId)).some(row => row.calibration_index !== null && Number(row.calibration_index) !== 0));
}));

test('normalization and bias labels need three scored reviews, not three reviews', options, scoped(async () => {
    const papers = await analyticsService.getPaperDebates({ conferenceId: editionId, includeUnreviewed: true });
    const five = papers.find(paper => paper.external_submission_id === 5);
    assert.equal(five.adjusted_score, five.average_score, 'two scored reviews must not be normalized');
    const sparse = (await analyticsService.getReviewerQuality({ conferenceId: editionId })).find(row => row.id === reviewers.Sparse);
    assert.equal(Number(sparse.total_reviews_completed), 3);
    assert.equal(sparse.bias_label, null);
}));

test('a paper with no scores is neither unanimous nor borderline', options, scoped(async () => {
    const papers = await analyticsService.getPaperDebates({ conferenceId: editionId });
    const unscored = papers.find(paper => paper.external_submission_id === 4);
    assert.equal(unscored.average_score, null);
    assert.equal(unscored.debate_status, 'No scores');
    assert.equal(unscored.is_critical, false);
}));

test('the dashboard counts the same reviews as Compare and ignores deleted papers', options, scoped(async () => {
    const health = await conferenceQueries.getConferenceHealth(editionId);
    const [compared] = await editionRepository.getComparisonMetrics();
    assert.equal(health.total_reviews, compared.total_reviews);
    assert.equal(health.average_score, compared.avg_review_score);
    assert.equal(Number(health.total_assignments), 0);
    assert.deepEqual(await integrityQueries.getCOIViolations(editionId), []);
}));

test('an edition without scores reports no average instead of zero', options, scoped(async () => {
    const { rows: [empty] } = await db.query(`INSERT INTO edition (conference_id, year)
        SELECT conference_id, 2028 FROM edition WHERE id = $1 RETURNING id`, [editionId]);
    assert.equal((await analyticsService.getConferenceHealth(empty.id)).average_score, null);
}));

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import db from '../config/database.js';
import editionRepository from '../repositories/editionRepository.js';

describe('comparison metrics use active submissions and reviews only', () => {
    let dbAvailable = false;
    let seriesId;
    let firstEditionId;
    let emptyEditionId;
    const researcherIds = [];

    const addResearcher = async (suffix) => {
        const result = await db.query(
            `INSERT INTO researcher (first_name, last_name, email)
             VALUES ('Comparison', $1, $2) RETURNING id`,
            [suffix, `comparison-${suffix}-${randomUUID()}@example.test`]
        );
        researcherIds.push(result.rows[0].id);
        return result.rows[0].id;
    };

    const addEvaluator = async (editionId, suffix) => {
        const researcherId = await addResearcher(suffix);
        const participant = await db.query(
            'INSERT INTO participant (researcher_id, edition_id) VALUES ($1, $2) RETURNING id',
            [researcherId, editionId]
        );
        const participantId = participant.rows[0].id;
        await db.query(
            "INSERT INTO evaluator (participant_id, evaluator_role) VALUES ($1, 'pc_member')",
            [participantId]
        );
        return participantId;
    };

    before(async () => {
        try {
            await db.query('SELECT 1');
            dbAvailable = true;
        } catch {
            return;
        }

        const token = randomUUID();
        const series = await db.query(
            'INSERT INTO conference_series (name, acronym) VALUES ($1, $2) RETURNING id',
            [`Comparison Metrics ${token}`, 'CMP']
        );
        seriesId = series.rows[0].id;
        const editions = await db.query(
            `INSERT INTO edition (conference_id, year)
             VALUES ($1, 2401), ($1, 2402) RETURNING id, year`,
            [seriesId]
        );
        firstEditionId = editions.rows.find((edition) => edition.year === 2401).id;
        emptyEditionId = editions.rows.find((edition) => edition.year === 2402).id;

        const [firstReviewer, secondReviewer] = await Promise.all([
            addEvaluator(firstEditionId, 'one'),
            addEvaluator(firstEditionId, 'two')
        ]);
        const emptyReviewer = await addEvaluator(emptyEditionId, 'empty');

        const papers = await db.query(
            `INSERT INTO paper (edition_id, external_submission_id, title, decision_category, is_deleted)
             VALUES
                ($1, 1, 'active accepted', 'accept', false),
                ($1, 2, 'active rejected', 'reject', false),
                ($1, 3, 'deleted accepted', 'accept', true),
                ($2, 1, 'only deleted', 'accept', true)
             RETURNING id, edition_id, external_submission_id`,
            [firstEditionId, emptyEditionId]
        );
        const paperId = (editionId, externalId) => papers.rows.find((paper) =>
            paper.edition_id === editionId && paper.external_submission_id === externalId
        ).id;

        await db.query(
            `INSERT INTO review (paper_id, participant_id, review_number, version, review_text, total_score, is_superseded)
             VALUES
                ($1, $2, 1, 1, 'two words', 3, false),
                ($1, $3, 2, 1, '   ', 1, false),
                ($1, $2, 1, 2, 'superseded score', -3, true),
                ($4, $2, 1, 1, 'deleted paper review', 99, false),
                ($5, $6, 1, 1, 'also deleted', 50, false)`,
            [
                paperId(firstEditionId, 1), firstReviewer, secondReviewer,
                paperId(firstEditionId, 3), paperId(emptyEditionId, 1), emptyReviewer
            ]
        );
    });

    after(async () => {
        if (!dbAvailable) return;
        if (seriesId) await db.query('DELETE FROM conference_series WHERE id = $1', [seriesId]);
        if (researcherIds.length) await db.query('DELETE FROM researcher WHERE id = ANY($1::int[])', [researcherIds]);
    });

    test('excludes deleted/superseded records and keeps zero counts distinct from absent averages', async (t) => {
        if (!dbAvailable) {
            t.skip('Database unavailable in this environment');
            return;
        }
        const comparisons = await editionRepository.getComparisonMetrics();
        const first = comparisons.find((row) => row.id === firstEditionId);
        const empty = comparisons.find((row) => row.id === emptyEditionId);

        assert.ok(first);
        assert.equal(first.total_papers, '2');
        assert.equal(first.accepted_papers, '1');
        assert.equal(first.total_reviewers, '2');
        assert.equal(first.total_reviews, '2');
        assert.equal(first.avg_review_score, '2.00');
        assert.equal(first.avg_word_count, '2.0');

        assert.ok(empty);
        assert.equal(empty.total_papers, '0');
        assert.equal(empty.accepted_papers, '0');
        assert.equal(empty.total_reviewers, '1');
        assert.equal(empty.total_reviews, '0');
        assert.equal(empty.avg_review_score, null);
        assert.equal(empty.avg_word_count, null);
    });
});

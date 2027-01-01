const client = require("../config/database");

/**
 * editionRepository.js
 * Manages editions and conference series (replaces old conference table)
 * conference_series = recurring conference (e.g., "CAiSE")
 * edition = year-specific instance (e.g., "CAiSE 2025")
 */

/**
 * Find or create conference series by name
 */
async function findOrCreateConferenceSeries({ name, acronym }) {
    const existing = await client.query(
        `SELECT * FROM conference_series WHERE name = $1`,
        [name]
    );

    if (existing.rows.length > 0) {
        return existing.rows[0];
    }

    const result = await client.query(
        `INSERT INTO conference_series (name, acronym)
         VALUES ($1, $2)
         RETURNING *`,
        [name, acronym || null]
    );

    return result.rows[0];
}

/**
 * Find or create edition for a conference series and year
 */
async function findOrCreateEdition({ conferenceId, year, submissionDeadline }) {
    const existing = await client.query(
        `SELECT * FROM edition WHERE conference_id = $1 AND year = $2`,
        [conferenceId, year]
    );

    if (existing.rows.length > 0) {
        return existing.rows[0];
    }

    const result = await client.query(
        `INSERT INTO edition (conference_id, year, submission_deadline, uploaded_at)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
         RETURNING *`,
        [conferenceId, year, submissionDeadline || null]
    );

    return result.rows[0];
}

/**
 * List all editions with their series info
 */
async function listEditions() {
    const result = await client.query(`
        SELECT
            e.id,
            e.year,
            e.submission_deadline,
            e.uploaded_at,
            cs.name AS conference_name,
            cs.acronym AS short_name,
            (SELECT COUNT(*) FROM paper WHERE edition_id = e.id AND is_deleted = false) AS total_papers,
            (SELECT COUNT(DISTINCT p.id) FROM participant p
             JOIN evaluator ev ON ev.participant_id = p.id
             WHERE p.edition_id = e.id) AS total_reviewers
        FROM edition e
        JOIN conference_series cs ON cs.id = e.conference_id
        ORDER BY e.uploaded_at DESC
    `);
    return result.rows;
}

/**
 * Get edition by ID with series info
 */
async function getEditionById(editionId) {
    const result = await client.query(`
        SELECT e.*, cs.name AS conference_name, cs.acronym
        FROM edition e
        JOIN conference_series cs ON cs.id = e.conference_id
        WHERE e.id = $1
    `, [editionId]);
    return result.rows[0];
}

/**
 * Get comparison metrics for all editions
 */
async function getComparisonMetrics() {
    const result = await client.query(`
        SELECT
            e.id,
            cs.name,
            cs.acronym AS short_name,
            e.year,
            e.uploaded_at,
            (
                SELECT COUNT(*)
                FROM paper p
                WHERE p.edition_id = e.id AND p.is_deleted = false
            ) AS total_papers,
            (
                SELECT COUNT(*)
                FROM paper p
                WHERE p.edition_id = e.id
                  AND p.is_deleted = false
                  AND p.decision_category = 'accept'
            ) AS accepted_papers,
            (
                SELECT COUNT(*)
                FROM participant part
                JOIN evaluator ev ON ev.participant_id = part.id
                WHERE part.edition_id = e.id
            ) AS total_reviewers,
            (
                SELECT COUNT(*)
                FROM review r
                JOIN paper p ON p.id = r.paper_id
                WHERE p.edition_id = e.id
                  AND p.is_deleted = false
                  AND r.is_superseded = false
            ) AS total_reviews,
            (
                SELECT ROUND(AVG(r.total_score), 2)
                FROM review r
                JOIN paper p ON p.id = r.paper_id
                WHERE p.edition_id = e.id
                  AND p.is_deleted = false
                  AND r.is_superseded = false
            ) AS avg_review_score,
            (
                SELECT ROUND(AVG(cardinality(regexp_split_to_array(BTRIM(r.review_text), '\\s+'))), 1)
                FROM review r
                JOIN paper p ON p.id = r.paper_id
                WHERE p.edition_id = e.id
                  AND p.is_deleted = false
                  AND r.is_superseded = false
                  AND NULLIF(BTRIM(r.review_text), '') IS NOT NULL
            ) AS avg_word_count
        FROM edition e
        JOIN conference_series cs ON cs.id = e.conference_id
        ORDER BY e.year ASC NULLS LAST, e.uploaded_at ASC
    `);
    return result.rows;
}

/**
 * Delete edition (and all its data via CASCADE)
 */
async function deleteEdition(editionId) {
    return await client.withTransaction(async () => {
        // Background scoring takes this lock before it updates reviews.
        await client.query('SELECT 1 FROM edition WHERE id = $1 FOR UPDATE', [editionId]);
        // Notes block the deletion of what they are about, so the edition's own notes go first.
        await client.query(`DELETE FROM note n WHERE NOT EXISTS (SELECT 1 FROM conference_note c WHERE c.note_id = n.id) AND (
            n.edition_id = $1 OR n.id IN (
                SELECT note_id FROM edition_note WHERE edition_id = $1
                UNION SELECT x.note_id FROM paper_note x JOIN paper p ON p.id = x.paper_id WHERE p.edition_id = $1
                UNION SELECT x.note_id FROM decision_note x JOIN paper p ON p.id = x.paper_id WHERE p.edition_id = $1
                UNION SELECT x.note_id FROM review_note x JOIN review r ON r.id = x.review_id JOIN paper p ON p.id = r.paper_id WHERE p.edition_id = $1
                UNION SELECT x.note_id FROM comment_note x JOIN comment c ON c.id = x.comment_id JOIN paper p ON p.id = c.paper_id WHERE p.edition_id = $1
                UNION SELECT x.note_id FROM assignment_note x JOIN assignment a ON a.id = x.assignment_id JOIN paper p ON p.id = a.paper_id WHERE p.edition_id = $1
                UNION SELECT x.note_id FROM participant_note x JOIN participant p ON p.id = x.participant_id WHERE p.edition_id = $1
                UNION SELECT x.note_id FROM author_note x JOIN participant p ON p.id = x.author_participant_id WHERE p.edition_id = $1))`, [editionId]);
        // Conference-wide notes, and notes of other editions, stay: only their links to this one go.
        await client.query('UPDATE note SET author_participant_id = NULL WHERE author_participant_id IN (SELECT id FROM participant WHERE edition_id = $1)', [editionId]);
        await client.query('UPDATE note SET edition_id = NULL WHERE edition_id = $1', [editionId]);

        // Delete papers first (which cascades to reviews, assignments, etc.)
        await client.query(`DELETE FROM paper WHERE edition_id = $1`, [editionId]);

        // Delete participants (which cascades to evaluator, author_participant, etc.)
        await client.query(`DELETE FROM participant WHERE edition_id = $1`, [editionId]);

        // Finally delete the edition
        const res = await client.query(`DELETE FROM edition WHERE id = $1 RETURNING id`, [editionId]);
        return res.rows.length > 0;
    });
}

/**
 * Update edition
 */
async function updateEdition(editionId, { year, submissionDeadline }) {
    const result = await client.query(
        `UPDATE edition
         SET year = COALESCE($1, year),
             submission_deadline = COALESCE($2, submission_deadline)
         WHERE id = $3
         RETURNING *`,
        [year, submissionDeadline, editionId]
    );
    return result.rows[0];
}

/**
 * Update conference series
 */
async function updateConferenceSeries(seriesId, { name, acronym }) {
    const result = await client.query(
        `UPDATE conference_series
         SET name = COALESCE($1, name),
             acronym = COALESCE($2, acronym)
         WHERE id = $3
         RETURNING *`,
        [name, acronym, seriesId]
    );
    return result.rows[0];
}

module.exports = {
    findOrCreateConferenceSeries,
    findOrCreateEdition,
    listEditions,
    getEditionById,
    getComparisonMetrics,
    deleteEdition,
    updateEdition,
    updateConferenceSeries
};

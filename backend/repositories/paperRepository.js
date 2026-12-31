const client = require("../config/database");

async function bulkCreatePapers(papers) {
    if (!papers || papers.length === 0) return [];
    const values = [];
    const placeholders = [];
    let paramIndex = 1;

    for (const paper of papers) {
        placeholders.push(`($${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++})`);
        values.push(
            paper.editionId,
            paper.externalSubmissionId,
            paper.title,
            paper.submittedAt,
            paper.lastUpdatedAt,
            paper.decision,
            paper.decisionCategory,
            paper.notified,
            paper.reviewsSent,
            paper.isDeleted || false
        );
    }

    const query = `
        INSERT INTO paper (
            edition_id,
            external_submission_id,
            title,
            submitted_at,
            last_updated_at,
            decision,
            decision_category,
            notified,
            reviews_sent,
            is_deleted
        )
        VALUES ${placeholders.join(', ')}
        ON CONFLICT (edition_id, external_submission_id)
        DO UPDATE SET
            decision_category = EXCLUDED.decision_category
        RETURNING *;
    `;

    const result = await client.query(query, values);
    return result.rows;
}

async function getIdMap(editionId) {
    const query = `SELECT external_submission_id, id FROM paper WHERE edition_id = $1`;
    const result = await client.query(query, [editionId]);
    const map = {};
    for (const row of result.rows) {
        map[row.external_submission_id] = row.id;
    }
    return map;
}

// Closes the papers whose rows matched no person, and keeps where each row is for the chair who
// resolves it. A row without a paper may concern any paper of the edition.
async function markConflictsIncomplete(editionId, sheet, rows) {
    if (!rows.length) return;
    await client.query('UPDATE paper SET conflicts_complete = false WHERE edition_id = $1 AND ($2 OR id = ANY($3::int[]))',
        [editionId, rows.some(row => !row.paperId), rows.map(row => row.paperId).filter(Boolean)]);
    await client.query(`INSERT INTO import_unmatched_row (edition_id, paper_id, sheet, row_number, member_number)
        SELECT $1, x.* FROM unnest($2::int[], $3::text[], $4::int[], $5::text[]) x(paper_id, sheet, row_number, member_number)
        WHERE NOT EXISTS (SELECT 1 FROM import_unmatched_row known WHERE known.edition_id = $1
            AND (known.paper_id, known.sheet, known.row_number, known.member_number) IS NOT DISTINCT FROM (x.paper_id, x.sheet, x.row_number, x.member_number))`,
    [editionId, rows.map(row => row.paperId ?? null), rows.map(() => sheet), rows.map(row => row.rowNumber),
        rows.map(row => String(row.member ?? '').trim().slice(0, 100) || null)]);
}

module.exports = {
    markConflictsIncomplete, bulkCreatePapers, getIdMap };

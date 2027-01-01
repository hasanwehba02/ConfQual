const client = require("../../config/database");
const { resolveEditionId } = require("./helpers");

async function getConferenceHealth(editionId = null) {
    const eid = await resolveEditionId(editionId);
    if (!eid) return null;

    const query = `
        SELECT
            e.id as "conferenceId",
            cs.name as conference_name,
            e.year as conference_year,
            (SELECT COUNT(*) FROM paper WHERE is_deleted = false AND edition_id = e.id) as total_papers,
            (SELECT COUNT(DISTINCT participant_id) FROM assignment a JOIN paper p ON a.paper_id = p.id WHERE p.is_deleted = false AND p.edition_id = e.id) as total_reviewers,
            (SELECT COUNT(*) FROM review r JOIN paper p ON r.paper_id = p.id WHERE r.is_superseded = false AND p.is_deleted = false AND p.edition_id = e.id) as total_reviews,
            (SELECT COUNT(*) FROM assignment a JOIN paper p ON a.paper_id = p.id WHERE p.is_deleted = false AND p.edition_id = e.id) as total_assignments,
            -- Subreviewers are recorded on the review they wrote, by number, else address, else name.
            (SELECT COUNT(DISTINCT COALESCE(r.sub_reviewer_person_id::text, LOWER(NULLIF(TRIM(r.sub_reviewer_email), '')),
                    LOWER(NULLIF(TRIM(CONCAT_WS(' ', r.sub_reviewer_first_name, r.sub_reviewer_last_name)), ''))))
                FROM review r JOIN paper p ON r.paper_id = p.id
                WHERE r.is_superseded = false AND p.is_deleted = false AND p.edition_id = e.id) as total_sub_reviewers,
            (SELECT ROUND(AVG(r.total_score), 2) FROM review r JOIN paper p ON r.paper_id = p.id WHERE r.is_superseded = false AND p.is_deleted = false AND p.edition_id = e.id) as average_score
        FROM edition e
        JOIN conference_series cs ON cs.id = e.conference_id
        WHERE e.id = $1
    `;
    const result = await client.query(query, [eid]);
    return result.rows[0] || null;
}

async function getAcceptanceRate(editionId = null) {
    const eid = await resolveEditionId(editionId);
    const query = `
        SELECT
            COUNT(*) as total,
            COUNT(CASE WHEN decision_category = 'accept' THEN 1 END) as accepted,
            COUNT(CASE WHEN decision_category = 'reject' THEN 1 END) as rejected
        FROM paper
        WHERE is_deleted = false AND edition_id = $1
    `;
    const result = await client.query(query, [eid]);
    const row = result.rows[0] || { total: 0, accepted: 0, rejected: 0 };
    const total = parseInt(row.total) || 0;
    const accepted = parseInt(row.accepted) || 0;
    const rate = total > 0 ? (accepted / total) * 100 : 0;
    return {
        total_submissions: total,
        accepted_submissions: accepted,
        rejected_submissions: parseInt(row.rejected) || 0,
        acceptance_rate: parseFloat(rate.toFixed(2))
    };
}

async function getGeographicDiversity(editionId = null) {
    const eid = await resolveEditionId(editionId);
    const query = `
        SELECT
            COALESCE(r.country, 'Unknown') as country,
            COUNT(DISTINCT p.id) as participant_count
        FROM participant p
        JOIN researcher r ON r.id = p.researcher_id
        WHERE p.edition_id = $1
        GROUP BY COALESCE(r.country, 'Unknown')
        ORDER BY participant_count DESC
    `;
    const result = await client.query(query, [eid]);
    return result.rows;
}

async function getSessionClusters(_editionId = null) {
    return [];
}

async function getThematicCompetence(editionId = null) {
    const eid = await resolveEditionId(editionId);
    const query = `
        SELECT
            t.name as topic_name,
            COUNT(DISTINCT pt.paper_id) as submitted_papers,
            COUNT(DISTINCT pct.participant_id) as available_experts
        FROM topic t
        LEFT JOIN paper_topic pt ON t.id = pt.topic_id
            AND EXISTS (SELECT 1 FROM paper p WHERE p.id = pt.paper_id AND p.edition_id = $1)
        LEFT JOIN participant_topic pct ON pct.topic_id = t.id
            AND EXISTS (SELECT 1 FROM participant pa WHERE pa.id = pct.participant_id AND pa.edition_id = $1)
        GROUP BY t.id, t.name
        HAVING COUNT(DISTINCT pt.paper_id) > 0
        ORDER BY submitted_papers DESC
    `;
    const result = await client.query(query, [eid]);
    return result.rows;
}

async function getSystemDistributions(editionId = null) {
    const eid = await resolveEditionId(editionId);
    const decisionQuery = `
        SELECT
            decision_category as decision,
            COUNT(*) as count
        FROM paper
        WHERE is_deleted = false AND edition_id = $1
        GROUP BY decision_category
    `;

    const scoreQuery = `
        WITH PaperAvgs AS MATERIALIZED (
            SELECT p.id, ROUND(AVG(r.total_score)) as avg_score
            FROM review r
            JOIN paper p ON r.paper_id = p.id
            WHERE r.is_superseded = false AND p.is_deleted = false AND p.edition_id = $1
            GROUP BY p.id
        )
        SELECT avg_score as score, COUNT(*) as count
        FROM PaperAvgs
        WHERE avg_score IS NOT NULL
        GROUP BY avg_score
        ORDER BY avg_score ASC
    `;

    const [decisions, scores] = await Promise.all([
        client.query(decisionQuery, [eid]),
        client.query(scoreQuery, [eid])
    ]);

    return {
        decisions: decisions.rows,
        scores: scores.rows
    };
}

module.exports = {
    getConferenceHealth,
    getAcceptanceRate,
    getGeographicDiversity,
    getSessionClusters,
    getThematicCompetence,
    getSystemDistributions
};

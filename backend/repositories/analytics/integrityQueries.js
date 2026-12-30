const client = require("../../config/database");
const { authorSheetState, authorWarning } = require("../../utils/authorWarning");
const { resolveEditionId, getAnonymizationSettings, maskNames } = require("./helpers");

async function getExpertiseMismatches(editionId = null, settingsArg = null) {
    const eid = await resolveEditionId(editionId);
    const settings = settingsArg || await getAnonymizationSettings(eid);

    const hasData = (await client.query('SELECT 1 FROM participant_topic LIMIT 1')).rows.length > 0;
    if (!hasData) return maskNames([], settings, 'reviewer_id');
    const query = `
        SELECT
            rv.id as review_id,
            p.external_submission_id,
            p.title as paper_title,
            pt.id as reviewer_id,
            r.first_name as reviewer_first_name,
            r.last_name as reviewer_last_name,
            r.email as reviewer_email,
            rv.total_score,
            (SELECT STRING_AGG(t.name, ', ') FROM paper_topic pt2 JOIN topic t ON pt2.topic_id = t.id WHERE pt2.paper_id = p.id) as paper_topics,
            (SELECT STRING_AGG(t.name, ', ') FROM participant_topic pct JOIN topic t ON pct.topic_id = t.id WHERE pct.participant_id = pt.id) as reviewer_topics
        FROM review rv
        JOIN paper p ON rv.paper_id = p.id
        JOIN participant pt ON rv.participant_id = pt.id
        JOIN researcher r ON r.id = pt.researcher_id
        WHERE rv.is_superseded = false AND p.is_deleted = false AND p.edition_id = $1
        AND EXISTS (SELECT 1 FROM paper_topic pt2 WHERE pt2.paper_id = p.id)
        AND NOT EXISTS (
            SELECT 1 FROM paper_topic pt2
            JOIN participant_topic pct ON pct.topic_id = pt2.topic_id AND pct.participant_id = pt.id
            WHERE pt2.paper_id = p.id
        )
    `;
    const result = await client.query(query, [eid]);
    return maskNames(result.rows, settings, 'reviewer_id');
}

async function getCOIViolations(editionId = null, settingsArg = null) {
    const eid = await resolveEditionId(editionId);
    const settings = settingsArg || await getAnonymizationSettings(eid);

    const query = `
        SELECT
            work.assignment_id,
            work.review_id,
            p.external_submission_id,
            p.title as paper_title,
            pt.id as reviewer_id,
            r.first_name as reviewer_first_name,
            r.last_name as reviewer_last_name,
            r.email as reviewer_email
        FROM (
            -- A review can exist without an assignment. Each person counts once per paper.
            SELECT paper_id, participant_id, MAX(assignment_id) AS assignment_id, MAX(review_id) AS review_id
            FROM (
                SELECT paper_id, participant_id, id AS assignment_id, NULL::int AS review_id FROM assignment
                UNION ALL
                SELECT paper_id, participant_id, NULL, id FROM review WHERE is_superseded = false
            ) involved
            GROUP BY paper_id, participant_id
        ) work
        JOIN paper p ON work.paper_id = p.id
        JOIN participant pt ON work.participant_id = pt.id
        JOIN researcher r ON r.id = pt.researcher_id
        WHERE p.is_deleted = false AND p.edition_id = $1
            AND EXISTS (SELECT 1 FROM conflict c WHERE c.paper_id = work.paper_id AND c.participant_id = work.participant_id)
        ORDER BY p.external_submission_id, pt.id
    `;
    const result = await client.query(query, [eid]);
    return maskNames(result.rows, settings, 'reviewer_id');
}

// The edition's papers without any author. Outside a workspace scope the caller must have checked
// access to the edition. Holds counts and submission numbers only, so every role may see it.
async function getMissingAuthors(editionId) {
    const { rows: [row] } = await client.query(`
        SELECT found.total, found.papers, found.paper_ids, run.recorded, run.authors
        FROM (SELECT p.workspace_id, count(*)::int AS total, count(*) FILTER (WHERE NOT x.listed)::int AS papers,
                array_agg(p.external_submission_id ORDER BY p.external_submission_id)
                    FILTER (WHERE NOT x.listed AND p.external_submission_id IS NOT NULL) AS paper_ids
            FROM paper p CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM paper_author_new a
                WHERE a.workspace_id = p.workspace_id AND a.paper_id = p.id) AS listed) x
            WHERE p.edition_id = $1 AND NOT COALESCE(p.is_deleted, false) GROUP BY p.workspace_id) found
        LEFT JOIN LATERAL (SELECT jsonb_exists(reconciliation, 'authors') AS recorded, reconciliation -> 'authors' AS authors
            FROM import_run WHERE workspace_id = found.workspace_id AND edition_id = $1 AND status = 'done'
            ORDER BY id DESC LIMIT 1) run ON found.papers > 0`, [editionId]);
    const missing = { papers: row?.papers || 0, total: row?.total || 0, paperIds: row?.paper_ids || [] };
    return { ...missing, message: authorWarning({ ...missing, sheet: row?.recorded ? authorSheetState(row.authors) : undefined }) };
}

async function getMissingMetareviews(editionId = null, settingsArg = null) {
    const eid = await resolveEditionId(editionId);
    const settings = settingsArg || await getAnonymizationSettings(eid);

    const query = `
        WITH base AS (
            SELECT p.id,
                   p.external_submission_id,
                   p.title,
                   (MAX(rv.total_score) - MIN(rv.total_score)) as score_spread
            FROM paper p
            JOIN review rv ON p.id = rv.paper_id AND rv.is_superseded = false
            LEFT JOIN meta_review mr ON p.id = mr.paper_id
            WHERE mr.id IS NULL AND p.is_deleted = false AND p.edition_id = $1
            GROUP BY p.id, p.external_submission_id, p.title
            HAVING (MAX(rv.total_score) - MIN(rv.total_score)) > 2
        )
        SELECT b.external_submission_id, b.title, b.score_spread,
               pt.id, r.first_name, r.last_name, r.email
        FROM base b
        JOIN (
            SELECT DISTINCT rv.paper_id, rv.participant_id
            FROM review rv
            WHERE rv.is_superseded = false
        ) rd ON rd.paper_id = b.id
        JOIN participant pt ON rd.participant_id = pt.id
        JOIN researcher r ON r.id = pt.researcher_id
    `;
    const result = await client.query(query, [eid]);
    const masked = maskNames(result.rows, settings);
    const byPaper = new Map();
    for (const row of masked) {
        if (!byPaper.has(row.external_submission_id)) {
            byPaper.set(row.external_submission_id, {
                external_submission_id: row.external_submission_id,
                title: row.title,
                score_spread: Number(row.score_spread),
                reviewers: [],
            });
        }
        byPaper.get(row.external_submission_id).reviewers.push({
            id: row.id, first_name: row.first_name, last_name: row.last_name, email: row.email,
        });
    }
    return [...byPaper.values()];
}

async function getReviewersForPapers(paperExternalIds, editionId = null, settingsArg = null) {
    const eid = await resolveEditionId(editionId);
    const settings = settingsArg || await getAnonymizationSettings(eid);
    const ids = (paperExternalIds || []).map(Number).filter(Number.isFinite);
    if (ids.length === 0) return [];

    const query = `
        SELECT DISTINCT p.external_submission_id, p.title,
               pt.id as reviewer_id, r.first_name, r.last_name, r.email
        FROM paper p
        JOIN review rv ON rv.paper_id = p.id AND rv.is_superseded = false
        JOIN participant pt ON rv.participant_id = pt.id
        JOIN researcher r ON r.id = pt.researcher_id
        WHERE p.is_deleted = false AND p.edition_id = $1
          AND p.external_submission_id = ANY($2::int[])
    `;
    const result = await client.query(query, [eid, ids]);
    return maskNames(result.rows, settings, 'reviewer_id');
}

async function getSentimentMismatches(editionId = null, settingsArg = null, threshold = 6.0) {
    const eid = await resolveEditionId(editionId);
    const settings = settingsArg || await getAnonymizationSettings(eid);
    const thr = Number.isFinite(Number(threshold)) ? Math.abs(Number(threshold)) : 6.0;
    const query = `
        SELECT
            rv.id,
            p.external_submission_id,
            p.title as paper_title,
            pt.id as reviewer_id,
            r.first_name || ' ' || r.last_name as reviewer_name,
            r.email as reviewer_email,
            rv.total_score,
            rv.sentiment_score,
            rv.sentiment_method,
            rv.sentiment_version
        FROM review rv
        JOIN paper p ON rv.paper_id = p.id
        JOIN participant pt ON rv.participant_id = pt.id
        JOIN researcher r ON r.id = pt.researcher_id
        WHERE (
            (rv.total_score < 0 AND rv.sentiment_score >= $2) OR
            (rv.total_score > 1 AND rv.sentiment_score <= -$2)
        )
        AND rv.is_superseded = false
        AND p.is_deleted = false
        AND p.edition_id = $1
        AND NOT EXISTS (SELECT 1 FROM edition_sentiment s WHERE s.edition_id = p.edition_id AND NOT s.enabled)
    `;
    const result = await client.query(query, [eid, thr]);
    return maskNames(result.rows, settings, 'reviewer_id');
}

module.exports = {
    getExpertiseMismatches,
    getCOIViolations,
    getMissingAuthors,
    getMissingMetareviews,
    getReviewersForPapers,
    getSentimentMismatches
};

// Acceptance comes only from the released decision. A withdrawn paper is never eligible.
const eligibleSql = submission => `(EXISTS (SELECT 1 FROM native_released_decision x
    WHERE x.submission_id = ${submission} AND x.outcome = 'accept') AND 'submitted' = (
    SELECT h.status FROM native_submission_revision h WHERE h.submission_id = ${submission}
    ORDER BY h.version DESC LIMIT 1))`;

function publicView(content, eligible) {
    return { ...content, sessions: content.sessions.map(session => ({ ...session,
        papers: session.papers.filter(paper => !eligible || eligible.has(paper.submission_id))
            .map(({ submission_id: _id, ...paper }) => paper) })) };
}

// People of a conference: chairs, active reviewers, authors, claimed coauthors, invited authors and attendees.
const memberSql = `(d.lead_user_id = $1
    OR EXISTS (SELECT 1 FROM native_registration g WHERE g.draft_id = p.draft_id AND g.account_id = $1 AND g.cancelled_at IS NULL)
    OR EXISTS (SELECT 1 FROM native_chair_invitation i WHERE i.draft_id = p.draft_id AND i.accepted_by = $1 AND i.status = 'accepted')
    OR EXISTS (SELECT 1 FROM native_reviewer_appointment a WHERE a.draft_id = p.draft_id AND a.reviewer_id = $1 AND a.revoked_at IS NULL)
    OR EXISTS (SELECT 1 FROM native_author_invitation i WHERE i.draft_id = p.draft_id AND i.accepted_by = $1 AND i.status = 'accepted')
    OR EXISTS (SELECT 1 FROM native_submission s WHERE s.draft_id = p.draft_id AND (s.author_id = $1 OR EXISTS (
        SELECT 1 FROM native_submission_coauthor c WHERE c.submission_id = s.id AND c.account_id = $1))))`;
const conferenceSql = `FROM conference_publication p JOIN conference_draft d ON d.id = p.draft_id
    JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'`;
const publishedSql = `${conferenceSql}
    JOIN LATERAL (SELECT * FROM native_program_publication WHERE draft_id = p.draft_id ORDER BY version DESC LIMIT 1) g ON true
    WHERE ${memberSql}`;

// What anyone in the conference can read. Also used by the lead chair's export.
async function readPublishedProgram(client, actor, draftId) {
    const { rows: [row] } = await client.query(`SELECT g.version, g.published_at, g.content, ARRAY(SELECT s.id::text
            FROM native_submission s WHERE s.draft_id = p.draft_id AND ${eligibleSql('s.id')}) AS eligible
        ${publishedSql} AND p.draft_id = $2`, [actor, draftId]);
    return row && { version: row.version, published_at: row.published_at, ...publicView(row.content, new Set(row.eligible)) };
}

module.exports = { eligibleSql, memberSql, conferenceSql, publicView, publishedSql, readPublishedProgram };

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { db, skip, startDecisionFixture } from './nativeDecisionFixture.mjs';

export { db, skip };
process.env.SENTIMENT_ANALYSIS_MODE = 'rules';
export const one = async (sql, params) => (await db.query(sql, params)).rows[0];

// Adds what the shared fixture has no helper for.
export async function start(t) {
    const f = await startDecisionFixture(t);
    const review = async (assignment, score, text) => {
        const { id } = await one('INSERT INTO native_review (assignment_id) VALUES ($1) RETURNING id', [assignment]);
        await db.query(`INSERT INTO native_review_revision (review_id, version, request_id, form_version, submission_version, recommendation, confidence, comments_to_authors, comments_to_chairs)
            VALUES ($1, 1, $2, 1, 1, $3, 4, $4, 'SECRET-CHAIR-COMMENT')`, [id, randomUUID(), score, text]);
    };
    const settle = async (id, outcome, released = true) => {
        await db.query(`INSERT INTO native_decision (submission_id, version, request_id, outcome, rationale, decided_by, submission_version)
            SELECT $1, 1 + count(*), $2, $3, 'SECRET-RATIONALE', $4, 1 FROM native_decision WHERE submission_id = $1`, [id, randomUUID(), outcome, f.actors.lead]);
        if (released) await db.query(`INSERT INTO native_decision_release (submission_id, decision_version, released_by)
            SELECT $1, max(version), $2 FROM native_decision WHERE submission_id = $1`, [id, f.actors.lead]);
    };
    const member = (name, role, workspace = f.workspace) => db.query('INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)', [workspace, f.actors[name], role]);
    const show = (actor = 'lead', options) => f.call(actor, `/drafts/${f.draft}/analytics`, {}, options);
    const read = (actor, path, options) => f.call(actor, `/../analytics${path}`, undefined, options);
    const scored = async workspace => {
        for (let i = 0; i < 100; i++) {
            const row = await one(`SELECT count(*)::int AS waiting FROM edition e LEFT JOIN edition_sentiment s ON s.edition_id = e.id
                WHERE e.workspace_id = $1 AND s.status IS DISTINCT FROM 'done'`, [workspace]);
            if (!row.waiting) return;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.fail('text analysis did not finish');
    };
    return { ...f, review, settle, member, show, read, scored };
}

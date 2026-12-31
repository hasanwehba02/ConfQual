const db = require('../config/database');
const { NotFoundError } = require('../utils/appError');
const { uuid } = require('../utils/patterns');

// Runs the callback in a transaction that holds the draft for its lead chair, who must still
// administer the workspace.
async function withOwnedDraft(req, callback) {
    const { draftId } = req.params;
    if (!uuid.test(draftId)) throw new NotFoundError('Conference draft not found');
    return db.withTransaction(async (client, enterWorkspace) => {
        const { rowCount } = await client.query(`
            SELECT 1 FROM conference_draft d
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id
            WHERE d.id = $1 AND d.lead_user_id = $2 AND m.role = 'admin'
            FOR UPDATE OF d FOR SHARE OF m`, [draftId, req.user.sub]);
        if (!rowCount) throw new NotFoundError('Conference draft not found');
        return callback(client, draftId, enterWorkspace);
    });
}

async function readPublication(client, draftId) {
    const { rows: [publication] } = await client.query(`
        SELECT draft_id, published_at, research_version, demos_version
        FROM conference_publication WHERE draft_id = $1`, [draftId]);
    return publication ?? null;
}

// The policy authors work under now, in a conference whose lead still administers the workspace.
async function readPublishedTrack(client, draftId, track) {
    const { rows: [policy] } = await client.query(`
        SELECT t.track, t.version, t.deadline, t.template, clock_timestamp() AS at
        FROM conference_publication p
        JOIN conference_draft d ON d.id = p.draft_id
        JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id
            AND m.role = 'admin'
        JOIN native_published_track t ON t.draft_id = p.draft_id AND t.track = $2
        WHERE p.draft_id = $1 FOR SHARE OF m`, [draftId, track]);
    if (!policy) throw new NotFoundError('Published track not found');
    return policy;
}

module.exports = { readPublication, readPublishedTrack, withOwnedDraft };

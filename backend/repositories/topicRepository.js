const client = require("../config/database");
const bulkInsert = require("../utils/bulkInsert");

async function ensureTopicsExist(topicNames) {
    const uniq = [...new Set(topicNames.filter(Boolean))];
    if (uniq.length === 0) return {};
    await client.query(
        `INSERT INTO topic (name) SELECT unnest($1::text[]) ON CONFLICT (workspace_id, name) DO NOTHING`,
        [uniq]
    );
    const res = await client.query(`SELECT id, name FROM topic WHERE name = ANY($1::text[])`, [uniq]);
    const map = {};
    for (const r of res.rows) map[r.name] = r.id;
    return map;
}

async function bulkCreatePaperTopics(topics) {
    const rows = topics.map(t => [t.paperId, t.topicId]);
    return await bulkInsert('paper_topic', ['paper_id', 'topic_id'], rows, '(paper_id, topic_id)');
}

async function bulkCreateParticipantTopics(topics) {
    const rows = topics.map(t => [t.participantId, t.topicId]);
    return await bulkInsert('participant_topic', ['participant_id', 'topic_id'], rows, '(participant_id, topic_id)');
}

module.exports = {
    ensureTopicsExist,
    bulkCreatePaperTopics,
    bulkCreateParticipantTopics
};

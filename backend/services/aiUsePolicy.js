const db = require('../config/database');

// Raise the version when the meaning of the text changes: everyone is then asked once more.
const AI_USE_POLICY = {
    version: 1,
    title: 'AI-use policy',
    points: [
        'Submissions, reviews, discussions and decisions are confidential. Do not enter any part of them into an AI service.',
        'Your reviews and decisions must be your own judgement. Do not let an AI tool read a paper, write a review or suggest a score for you.',
        'You may use a tool to correct the spelling or grammar of text you wrote yourself, if it runs on your own computer or your conference allows it.',
        'If an AI tool helped you with a review, say so to the chairs in the field for it.',
        'ConfQual itself does not send conference data to an AI service, and it does not try to detect text written by AI.'
    ]
};

async function accept(userId) {
    await db.query(`INSERT INTO ai_use_policy_acceptance (user_id, policy_version) VALUES ($1, $2)
        ON CONFLICT DO NOTHING`, [userId, AI_USE_POLICY.version]);
}

// The box ticked at registration arrives with the account, because there is no session before the
// email address is confirmed. It is recorded the first time the account signs in.
async function hasAccepted(userId, registeredVersion) {
    const { rowCount } = await db.query('SELECT 1 FROM ai_use_policy_acceptance WHERE user_id = $1 AND policy_version = $2',
        [userId, AI_USE_POLICY.version]);
    if (rowCount) return true;
    if (registeredVersion !== AI_USE_POLICY.version) return false;
    await accept(userId);
    return true;
}

module.exports = { AI_USE_POLICY, accept, hasAccepted };

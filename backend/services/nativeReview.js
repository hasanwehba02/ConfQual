const { ValidationError } = require('../utils/appError');

// The one review form. A submitted review keeps the version it was written on, so any change
// to a field or to what a score means needs a new version.
const reviewForm = Object.freeze({
    version: 2,
    fields: [
        { name: 'recommendation', label: 'Recommendation', type: 'score', options: [
            { value: 3, label: '3 (strong accept)' }, { value: 2, label: '2 (accept)' }, { value: 1, label: '1 (weak accept)' },
            { value: 0, label: '0 (borderline)' },
            { value: -1, label: '-1 (weak reject)' }, { value: -2, label: '-2 (reject)' }, { value: -3, label: '-3 (strong reject)' }
        ] },
        { name: 'confidence', label: 'Your confidence', type: 'score', options: [
            { value: 5, label: '5 (expert)' }, { value: 4, label: '4 (high)' }, { value: 3, label: '3 (medium)' },
            { value: 2, label: '2 (low)' }, { value: 1, label: '1 (none)' }
        ] },
        { name: 'comments_to_authors', label: 'Comments to authors', type: 'text', maxLength: 20000, required: true },
        { name: 'comments_to_chairs', label: 'Confidential comments to chairs (optional)', type: 'text', maxLength: 20000, required: false },
        { name: 'ai_use', label: 'AI tools you used for this review, and for what (optional, only chairs see this)', type: 'text', maxLength: 1000, required: false }
    ]
});

// Returns every field, with null or '' for a blank one. A draft may leave any field blank.
function readAnswers(body, { complete }) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !reviewForm.fields.some(field => field.name === key))) {
        throw new ValidationError('Invalid review.');
    }
    return Object.fromEntries(reviewForm.fields.map(field => {
        const value = body[field.name] ?? (field.type === 'score' ? null : '');
        if (field.type === 'score') {
            if (value === null ? complete : !field.options.some(option => option.value === value)) {
                throw new ValidationError(`Choose a value for "${field.label}".`);
            }
        } else if (typeof value !== 'string' || value.length > field.maxLength || value.includes('\0') || !value.isWellFormed()) {
            throw new ValidationError(`"${field.label}" must be text of at most ${field.maxLength} characters.`);
        } else if (complete && field.required && !value.trim()) {
            throw new ValidationError(`Fill in "${field.label}".`);
        }
        return [field.name, value];
    }));
}

// The limits the browser checks a review against. See public/js/reviewHints.js.
const HINT_DEFAULTS = { min_words: 50, strong_score_words: 100 };
async function readHintRules(client, draftId) {
    const { rows } = await client.query('SELECT track, min_words, strong_score_words FROM native_review_hint_rule WHERE draft_id = $1', [draftId]);
    return Object.fromEntries(['research', 'demos'].map(track => {
        const { min_words, strong_score_words } = rows.find(row => row.track === track) ?? HINT_DEFAULTS;
        return [track, { min_words, strong_score_words }];
    }));
}

// Deadline and submission state of the assignment aliased "a". Never reveals that a draft exists.
const reviewProgressJoin = `LEFT JOIN native_review_deadline track_deadline
        ON (track_deadline.draft_id, track_deadline.track) = (a.draft_id, a.track)
    CROSS JOIN LATERAL (SELECT CASE WHEN track_deadline.deadline IS NOT NULL
        THEN GREATEST(track_deadline.deadline, a.extended_until) END AS deadline) due
    LEFT JOIN native_submitted_review submitted ON submitted.assignment_id = a.id`;
const reviewProgress = `due.deadline, submitted.version AS review_version, submitted.submitted_at,
    a.reminded_at, COALESCE(submitted.version IS NULL AND clock_timestamp() >= due.deadline, false) AS overdue`;

// Papers the appointment aliased "p" is reviewing now. "visible" narrows the count to papers the
// caller may know about.
const reviewLoad = (visible = 'true') => `(SELECT count(*)::int FROM native_review_assignment held
    JOIN native_submission held_paper ON held_paper.id = held.submission_id
    WHERE held.appointment_id = p.id AND held.revoked_at IS NULL AND (SELECT status FROM native_submission_revision
        WHERE submission_id = held_paper.id ORDER BY version DESC LIMIT 1) = 'submitted' AND ${visible})`;
const canTakeMore = `(p.available AND (p.capacity IS NULL OR ${reviewLoad()} < p.capacity))`;

module.exports = { reviewForm, readAnswers, readHintRules, reviewProgress, reviewProgressJoin, reviewLoad, canTakeMore };

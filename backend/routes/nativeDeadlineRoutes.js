const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { withNativeChair } = require('../services/nativeAccess');
const { refuseTrackConflict } = require('../services/nativeDecisions');
const { trackTemplates, isUtcInstant, validatePublicationPolicies } = require('../services/trackPolicy');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');

// The published policy itself is never edited. An extension only moves its deadline later.
function createNativeDeadlineRouter({ requireCreatorMfa }) {
    const router = express.Router();
    const chairRoute = [requireCreatorMfa, requireVerifiedEmail];

    async function readTracks(client, draftId) {
        const { rows } = await client.query(`SELECT t.track, t.version, t.deadline, t.time_zone, ARRAY(
                SELECT json_build_object('version', e.version, 'previous_deadline', e.previous_deadline,
                    'deadline', e.deadline, 'extended_by', e.extended_by, 'extended_at', e.extended_at, 'despite_conflict', e.despite_conflict)
                FROM native_deadline_extension e WHERE (e.draft_id, e.track) = (t.draft_id, t.track)
                ORDER BY e.version) AS extensions
            FROM native_published_track t WHERE t.draft_id = $1
                AND (t.track <> 'demos' OR (SELECT d.demos FROM conference_draft d WHERE d.id = t.draft_id)) ORDER BY t.track`, [draftId]);
        if (!rows.length) throw new NotFoundError('Published conference not found');
        return rows;
    }

    router.get('/drafts/:draftId/deadlines', ...chairRoute, asyncHandler(async (req, res) => {
        res.json(await withNativeChair(req, readTracks));
    }));

    router.post('/drafts/:draftId/tracks/:track/deadline-extension', ...chairRoute, asyncHandler(async (req, res) => {
        const { track } = req.params;
        if (!Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Published track not found');
        const body = req.body ?? {};
        const { currentDeadline, deadline } = body;
        if (Object.keys(body).some(key => !['currentDeadline', 'deadline'].includes(key)) ||
            !isUtcInstant(currentDeadline) || !isUtcInstant(deadline)) {
            throw new ValidationError('Provide only the current deadline and the new deadline, in UTC.');
        }
        res.json(await withNativeChair(req, async (client, draftId) => {
            // One extension at a time. It also makes a stage opened at the same moment wait, or be seen below.
            await client.query('SELECT 1 FROM conference_publication WHERE draft_id = $1 FOR UPDATE', [draftId]);
            const despiteConflict = await refuseTrackConflict(client, req, draftId, track, 'extend its submission deadline', { leadIfAlone: true });
            const tracks = await readTracks(client, draftId);
            const current = tracks.find(row => row.track === track);
            if (!current) throw new NotFoundError('Published track not found');
            if (current.deadline.toISOString() !== currentDeadline) {
                const last = current.extensions.at(-1);
                const retried = last?.extended_by === req.user.sub && current.deadline.toISOString() === deadline &&
                    new Date(last.previous_deadline).toISOString() === currentDeadline;
                if (retried) return current;
                throw new AppError('This deadline has changed. Reopen Conference setup and try again.', 409);
            }
            const instant = new Date(deadline);
            if (instant <= current.deadline || instant <= new Date()) {
                throw new ValidationError('A published deadline can only move later, to a time in the future.');
            }
            const { errors } = validatePublicationPolicies(tracks.map(row =>
                row === current ? { ...row, deadline: instant } : row), { demos: tracks.some(row => row.track === 'demos') });
            if (errors.length) throw new AppError(`${errors.join(' ')} Extend Invited Demos first.`, 409);
            // Reopening submissions would let authors who read their reviews, or their decision, replace the
            // paper.
            const { rows: [used] } = await client.query(`SELECT EXISTS (SELECT 1 FROM (
                    SELECT opens_at, closes_at FROM native_stage_window WHERE draft_id = $1 AND track = $2 AND stage = 'rebuttal'
                    ORDER BY version DESC LIMIT 1) w WHERE w.closes_at > clock_timestamp() AND w.opens_at < $3) AS responses,
                EXISTS (SELECT 1 FROM native_decision_release x JOIN native_submission s ON s.id = x.submission_id
                    WHERE s.draft_id = $1 AND s.track = $2) AS released`, [draftId, track, deadline]);
            if (used.released) throw new AppError('Decisions on this track have been released, so its submission deadline can no longer move.', 409);
            if (used.responses) throw new AppError('Author responses on this track are open, or open before the new deadline. Close or move that stage first.', 409);
            await client.query(`INSERT INTO native_deadline_extension
                (draft_id, track, version, previous_deadline, deadline, extended_by, despite_conflict) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [draftId, track, current.extensions.length + 1, current.deadline, deadline, req.user.sub, despiteConflict]);
            return (await readTracks(client, draftId)).find(row => row.track === track);
        }));
    }));
    return router;
}

module.exports = { createNativeDeadlineRouter };

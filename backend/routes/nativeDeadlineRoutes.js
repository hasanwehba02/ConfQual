const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates, isUtcInstant, validatePublicationPolicies } = require('../services/trackPolicy');

// The published policy itself is never edited. An extension only moves its deadline later.
function createNativeDeadlineRouter({ requireCreatorMfa, withOwnedDraft }) {
    const router = express.Router();

    async function readTracks(client, draftId) {
        const { rows } = await client.query(`SELECT t.track, t.version, t.deadline, t.time_zone, ARRAY(
                SELECT json_build_object('version', e.version, 'previous_deadline', e.previous_deadline,
                    'deadline', e.deadline, 'extended_by', e.extended_by, 'extended_at', e.extended_at)
                FROM native_deadline_extension e WHERE (e.draft_id, e.track) = (t.draft_id, t.track)
                ORDER BY e.version) AS extensions
            FROM native_published_track t WHERE t.draft_id = $1 ORDER BY t.track`, [draftId]);
        if (!rows.length) throw new NotFoundError('Published conference not found');
        return rows;
    }

    router.get('/drafts/:draftId/deadlines', requireCreatorMfa, asyncHandler(async (req, res) => {
        res.json(await withOwnedDraft(req, readTracks));
    }));

    router.post('/drafts/:draftId/tracks/:track/deadline-extension', requireCreatorMfa, asyncHandler(async (req, res) => {
        const { track } = req.params;
        if (!Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Published native track not found');
        const body = req.body ?? {};
        const { currentDeadline, deadline } = body;
        if (Object.keys(body).some(key => !['currentDeadline', 'deadline'].includes(key)) ||
            !isUtcInstant(currentDeadline) || !isUtcInstant(deadline)) {
            throw new ValidationError('Provide only the current deadline and the new deadline, in UTC.');
        }
        res.json(await withOwnedDraft(req, async (client, draftId) => {
            const tracks = await readTracks(client, draftId);
            const current = tracks.find(row => row.track === track);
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
                row === current ? { ...row, deadline: instant } : row));
            if (errors.length) throw new AppError(`${errors.join(' ')} Extend Invited Demos first.`, 409);
            await client.query(`INSERT INTO native_deadline_extension
                (draft_id, track, version, previous_deadline, deadline, extended_by) VALUES ($1, $2, $3, $4, $5, $6)`,
            [draftId, track, current.extensions.length + 1, current.deadline, deadline, req.user.sub]);
            return (await readTracks(client, draftId)).find(row => row.track === track);
        }));
    }));
    return router;
}

module.exports = { createNativeDeadlineRouter };

const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError } = require('../utils/appError');
const { collectExport, exportTar } = require('../services/nativeExport');
const { withOwnedDraft } = require('../services/conferenceDraft');
const { readShown, showInAnalytics } = require('../services/nativeAnalytics');
const { scheduleImportedSentiment } = require('../services/sentimentJobs');
const dashboardCache = require('../utils/dashboardCache');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');

// Analytics, archive, reopen and export. Only the lead chair passes withOwnedDraft.
function createNativeRecordsRouter({ requireCreatorMfa }) {
    const router = express.Router();
    const leadRoute = [requireCreatorMfa, requireVerifiedEmail];

    // Holding the conference row waits for writes in progress and keeps new ones out until the commit.
    const withLockedConference = (req, callback) => withOwnedDraft(req, async (client, draftId, enterWorkspace) => {
        const { rowCount } = await client.query('SELECT 1 FROM conference_publication WHERE draft_id = $1 FOR UPDATE', [draftId]);
        if (!rowCount) throw new NotFoundError('Published conference not found');
        return callback(client, draftId, enterWorkspace);
    });
    async function readArchive(client, draftId) {
        const { rows } = await client.query(`SELECT archived_at, reopened_at FROM native_conference_archive
            WHERE draft_id = $1 ORDER BY archived_at DESC`, [draftId]);
        return { archived: rows.some(row => !row.reopened_at), history: rows };
    }

    router.get('/drafts/:draftId/archive', ...leadRoute, asyncHandler(async (req, res) => {
        res.json(await withLockedConference(req, readArchive));
    }));
    router.post('/drafts/:draftId/archive', ...leadRoute, asyncHandler(async (req, res) => {
        res.status(201).json(await withLockedConference(req, async (client, draftId) => {
            const { rowCount } = await client.query(`INSERT INTO native_conference_archive (draft_id, archived_by) VALUES ($1, $2)
                ON CONFLICT DO NOTHING`, [draftId, req.user.sub]);
            if (!rowCount) throw new AppError('This conference is already archived.', 409);
            return readArchive(client, draftId);
        }));
    }));
    router.post('/drafts/:draftId/reopen', ...leadRoute, asyncHandler(async (req, res) => {
        res.json(await withLockedConference(req, async (client, draftId) => {
            const { rowCount } = await client.query(`UPDATE native_conference_archive SET reopened_by = $2, reopened_at = clock_timestamp()
                WHERE draft_id = $1 AND reopened_at IS NULL`, [draftId, req.user.sub]);
            if (!rowCount) throw new AppError('This conference is not archived.', 409);
            return readArchive(client, draftId);
        }));
    }));

    router.get('/drafts/:draftId/analytics', ...leadRoute, asyncHandler(async (req, res) => {
        res.json({ shown: await withLockedConference(req, readShown) });
    }));
    // Writes nothing to the conference itself, so it also works while the conference is archived.
    router.post('/drafts/:draftId/analytics', ...leadRoute, asyncHandler(async (req, res) => {
        const { workspaceId, leftOut, ...shown } = await withLockedConference(req, (client, draftId, enterWorkspace) =>
            showInAnalytics(client, draftId, req, enterWorkspace));
        dashboardCache.del();
        scheduleImportedSentiment(workspaceId, shown.edition_id);
        res.json({ shown, leftOut });
    }));

    router.get('/drafts/:draftId/export', ...leadRoute, asyncHandler(async (req, res) => {
        const collected = await withLockedConference(req, (client, draftId) => collectExport(client, draftId, req));
        res.type('application/x-tar').attachment(`conference-export-${collected.conference.year}.tar`);
        try {
            await pipeline(Readable.from(exportTar(collected)), res);
        } catch {
            // The manifest is written last, so the verifier rejects a file that stops early.
            console.error('Conference export stopped before it was complete');
        }
    }));
    return router;
}

module.exports = { createNativeRecordsRouter };

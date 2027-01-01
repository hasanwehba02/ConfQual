const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { verifiedEmail } = require('../middleware/verifiedEmail');
const { recordChairAddress } = require('../services/nativeAccess');
const { createConferenceDraftRouter } = require('./conferenceDraftRoutes');
const { createConferenceMemberRouter } = require('./conferenceMemberRoutes');
const { createImportConflictRouter } = require('./importConflictRoutes');
const { createImportContinuationRouter } = require('./importContinuationRoutes');
const { createImportReadinessRouter } = require('./importReadinessRoutes');
const { createImportedConferenceRouter } = require('./importedConferenceRoutes');
const { createNativeChairRouter } = require('./nativeChairRoutes');
const { createNativeDeadlineRouter } = require('./nativeDeadlineRoutes');
const { createNativeDecisionRouter } = require('./nativeDecisionRoutes');
const { createNativeDelegationRouter } = require('./nativeDelegationRoutes');
const { createNativeDiscussionRouter } = require('./nativeDiscussionRoutes');
const { createNativeOperationsRouter } = require('./nativeOperationsRoutes');
const { createNativeProgramRouter } = require('./nativeProgramRoutes');
const { createNativeRecordsRouter } = require('./nativeRecordsRoutes');
const { createNativeReviewRouter } = require('./nativeReviewRoutes');
const { createNativeReviewerRouter } = require('./nativeReviewerRoutes');
const { createNativeReviewerPoolRouter } = require('./nativeReviewerPoolRoutes');
const { createNativeSubmissionRouter } = require('./nativeSubmissionRoutes');
const { createNativeSuggestionRouter } = require('./nativeSuggestionRoutes');

// Everything reached through a role in one conference instead of a role in the whole workspace.
// It checks the shared second-factor rules and hands over to one router for each area.
function createConferenceAccessRouter(requirePrivilegedMfa) {
    const router = express.Router();

    // These queries join directly to the signed-in user's grants. They do not put
    // a conference member into the wider workspace scope used by legacy routes.
    router.get('/', asyncHandler(async (req, _res, next) => {
        const { rows } = await db.query(`
            SELECT c.id, c.name, c.acronym AS short_name, m.role
            FROM conference_member m
            JOIN conference_series c ON (c.workspace_id, c.id) = (m.workspace_id, m.conference_id)
            WHERE m.user_id = $1
            ORDER BY c.name, c.id`, [req.user.sub]);
        req.conferenceGrants = rows;
        req.workspaceRole = rows.some(grant => grant.role !== 'viewer') ? 'chair' : 'viewer';
        next();
    }), requirePrivilegedMfa, (req, res) => res.json(req.conferenceGrants));

    const requireCreatorMfa = [(req, res, next) => {
        req.workspaceRole = 'admin';
        return requirePrivilegedMfa(req, res, next);
    }, asyncHandler(async (req, _res, next) => {
        if (/^\/(drafts|native-chair)\//i.test(req.path)) await recordChairAddress(req.params.draftId, req.user.sub, verifiedEmail(req.authUser));
        next();
    })];

    router.use(createConferenceDraftRouter({ requireCreatorMfa }));
    router.use('/native-author', createNativeSubmissionRouter());
    for (const createRouter of [
        createImportReadinessRouter, createImportContinuationRouter, createImportConflictRouter,
        createNativeDeadlineRouter, createNativeChairRouter, createNativeReviewerRouter, createNativeDecisionRouter, createNativeReviewRouter, createNativeProgramRouter,
        createNativeReviewerPoolRouter, createNativeDiscussionRouter, createNativeOperationsRouter, createNativeSuggestionRouter, createNativeDelegationRouter, createNativeRecordsRouter
    ]) router.use(createRouter({ requireCreatorMfa }));
    // Their paths start with any conference ID, so they come after the named ones.
    router.use(createConferenceMemberRouter({ requirePrivilegedMfa }));
    router.use(createImportedConferenceRouter({ requirePrivilegedMfa }));

    return router;
}

module.exports = { createConferenceAccessRouter };

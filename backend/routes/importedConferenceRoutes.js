const express = require('express');
const db = require('../config/database');
const imports = require('../controllers/importController');
const { asyncHandler } = require('../middleware/errorHandler');
const uploadWorkbook = require('../middleware/workbookUpload');
const { getMissingAuthors } = require('../repositories/analytics/integrityQueries');
const actionQueue = require('../services/actionQueueService');
const analytics = require('../services/analyticsService');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const readId = require('../utils/readId');

// What a conference grant opens in imported data: uploads, the action center, editions and papers.
function createImportedConferenceRouter({ requirePrivilegedMfa }) {
    const router = express.Router();

    const requireConferenceGrant = asyncHandler(async (req, _res, next) => {
        const conferenceId = readId(req.params.conferenceId);
        const { rows: [grant] } = await db.query(`
            SELECT m.role, m.workspace_id, c.name
            FROM conference_member m
            JOIN conference_series c ON (c.workspace_id, c.id) = (m.workspace_id, m.conference_id)
            WHERE m.user_id = $1 AND m.conference_id = $2`,
        [req.user.sub, conferenceId]);
        if (!grant) throw new NotFoundError('Conference edition not found');
        req.conferenceGrant = { conferenceId, ...grant };
        req.workspaceRole = grant.role === 'viewer' ? 'viewer' : 'chair';
        next();
    });

    const scopeConferenceImport = (req, res, next) => {
        const { conferenceId, role, workspace_id: workspaceId, name } = req.conferenceGrant;
        if (role === 'viewer') return res.status(403).json({ error: 'Only chairs can manage conference imports' });
        req.workspaceId = workspaceId;
        req.importConference = { id: conferenceId, name, base: `/api/conference-access/${conferenceId}` };
        db.withWorkspace(workspaceId, next);
    };
    router.use('/:conferenceId/preview-import', requireConferenceGrant, requirePrivilegedMfa, scopeConferenceImport);
    router.use('/:conferenceId/process-conference', requireConferenceGrant, requirePrivilegedMfa, scopeConferenceImport);
    router.use('/:conferenceId/import-status', requireConferenceGrant, requirePrivilegedMfa, scopeConferenceImport);
    router.post('/:conferenceId/preview-import', uploadWorkbook, imports.previewUpload);
    router.post('/:conferenceId/process-conference', uploadWorkbook, imports.processUpload);
    router.get('/:conferenceId/import-status', imports.listImportRuns);
    router.get('/:conferenceId/import-status/:id', imports.getImportStatus);
    router.delete('/:conferenceId/import-status/:id', imports.cancelImport);

    const actionCenter = '/:conferenceId/editions/:editionId/action-center';

    function scopedAction(handler) {
        return asyncHandler(async (req, res) => {
            const { conferenceId, role, workspace_id: workspaceId } = req.conferenceGrant;
            if (role === 'viewer') throw new AppError('Only chairs can manage conference actions', 403);
            const editionId = readId(req.params.editionId);
            const result = await db.withTransaction(async (client, enterWorkspace) => {
                const { rowCount } = await client.query(`
                    SELECT 1
                    FROM conference_member m
                    JOIN edition e ON (e.workspace_id, e.conference_id) = (m.workspace_id, m.conference_id)
                    WHERE m.user_id = $1 AND m.conference_id = $2 AND m.role = $3 AND e.id = $4 AND m.workspace_id = $5
                    FOR SHARE OF m`, [req.user.sub, conferenceId, role, editionId, workspaceId]);
                if (!rowCount) throw new NotFoundError('Conference edition not found');
                const needsAssignees = !req.params.id || (req.method === 'PATCH' && req.body.action === 'assign');
                const assignees = needsAssignees
                    ? await actionQueue.listConferenceAssignees(req.user.sub, workspaceId, conferenceId) : [];
                await enterWorkspace(workspaceId);
                if (req.params.id) {
                    const occurrenceId = Number(req.params.id);
                    if (!Number.isSafeInteger(occurrenceId) || occurrenceId < 1) {
                        throw new ValidationError('A valid action item id is required');
                    }
                    const occurrence = await client.query(
                        'SELECT 1 FROM alert_occurrence WHERE id = $1 AND edition_id = $2',
                        [occurrenceId, editionId]
                    );
                    if (!occurrence.rowCount) throw new NotFoundError('Action item not found');
                }
                return handler(req, editionId, assignees);
            });
            res.json(result);
        });
    }

    router.get(actionCenter, requireConferenceGrant, requirePrivilegedMfa, scopedAction(async (_req, editionId, assignees) => {
        const revision = await actionQueue.getRuleRevision(editionId);
        const alerts = await analytics.getAlerts(null, editionId);
        const current = await actionQueue.syncCurrentAlerts(editionId, alerts, { expectedRuleRevision: revision });
        return {
            alerts: current.map(alert => ({ ...alert, canManageActionQueue: true })),
            assignees
        };
    }));
    router.get(`${actionCenter}/:id/history`, requireConferenceGrant, requirePrivilegedMfa,
        scopedAction(req => actionQueue.getHistory(req.params.id)));
    router.patch(`${actionCenter}/:id`, requireConferenceGrant, requirePrivilegedMfa,
        scopedAction((req, _editionId, assignees) => actionQueue.transition(req.params.id, req.body.action, {
            actorUserId: req.user.sub,
            assigneeUserId: req.body.assigneeUserId,
            conferenceAssignees: assignees
        })));

    router.get('/:conferenceId/editions', requireConferenceGrant, requirePrivilegedMfa, asyncHandler(async (req, res) => {
        const { conferenceId, role } = req.conferenceGrant;
        const { rows: [conference] } = await db.query(`
            SELECT COALESCE(json_agg(json_build_object('id', e.id, 'year', e.year)
                ORDER BY e.year DESC, e.id DESC) FILTER (WHERE e.id IS NOT NULL), '[]'::json) AS editions
            FROM conference_member m
            LEFT JOIN edition e ON (e.workspace_id, e.conference_id) = (m.workspace_id, m.conference_id)
            WHERE m.user_id = $1 AND m.conference_id = $2 AND m.role = $3
            GROUP BY m.workspace_id, m.conference_id`, [req.user.sub, conferenceId, role]);
        if (!conference) throw new NotFoundError('Conference not found');
        res.json(conference.editions);
    }));

    router.get('/:conferenceId/editions/:editionId/papers', requireConferenceGrant, requirePrivilegedMfa,
        asyncHandler(async (req, res) => {
            const { conferenceId, role } = req.conferenceGrant;
            const editionId = readId(req.params.editionId);
            const after = req.query.after === undefined ? 0 : readId(req.query.after);
            const { rows: [data] } = await db.query(`
                WITH allowed AS (
                    SELECT e.workspace_id, e.id
                    FROM conference_member m JOIN edition e
                        ON (e.workspace_id, e.conference_id) = (m.workspace_id, m.conference_id)
                    WHERE m.user_id = $1 AND m.conference_id = $2 AND e.id = $3 AND m.role = $4
                ), fields AS (
                    SELECT f.name, f.paper_values
                    FROM allowed a JOIN submission_custom_field f
                        ON (f.workspace_id, f.edition_id) = (a.workspace_id, a.id)
                    WHERE (f.visibility = 'workspace' OR $4 <> 'viewer')
                      AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.workspace_id = a.workspace_id AND s.is_anonymized)
                ), page AS (
                    SELECT p.id, p.external_submission_id AS submission_id, p.title
                    FROM allowed a JOIN paper p ON (p.workspace_id, p.edition_id) = (a.workspace_id, a.id)
                    WHERE NOT p.is_deleted AND p.id > $5
                    ORDER BY p.id LIMIT 101
                )
                SELECT
                    ARRAY(SELECT name FROM fields ORDER BY name) AS fields,
                    ARRAY(SELECT json_build_object(
                        'id', p.id, 'submission_id', p.submission_id, 'title', p.title,
                        'values', ARRAY(SELECT paper_values -> p.submission_id::text FROM fields ORDER BY name)
                    ) FROM page p ORDER BY p.id) AS papers
                FROM allowed`, [req.user.sub, conferenceId, editionId, role, after]);
            if (!data) throw new NotFoundError('Conference edition not found');
            const papers = data.papers.slice(0, 100);
            res.json({ fields: data.fields, papers, next: data.papers.length > 100 ? papers.at(-1).id : null });
        }));

    router.get('/:conferenceId/editions/:editionId', requireConferenceGrant, requirePrivilegedMfa, asyncHandler(async (req, res) => {
        const { conferenceId, role } = req.conferenceGrant;
        const editionId = readId(req.params.editionId);
        const { rows: [edition] } = await db.query(`
            SELECT e.id, e.year,
                (SELECT count(*)::int FROM paper p
                 WHERE p.workspace_id = e.workspace_id AND p.edition_id = e.id
                   AND NOT p.is_deleted) AS total_papers,
                (SELECT count(*)::int FROM review r
                 JOIN paper p ON (p.workspace_id, p.id) = (r.workspace_id, r.paper_id)
                 WHERE p.workspace_id = e.workspace_id AND p.edition_id = e.id
                   AND NOT p.is_deleted AND NOT r.is_superseded) AS total_reviews
            FROM conference_member m
            JOIN edition e ON (e.workspace_id, e.conference_id) = (m.workspace_id, m.conference_id)
            WHERE m.user_id = $1 AND m.conference_id = $2 AND e.id = $3 AND m.role = $4`,
        [req.user.sub, conferenceId, editionId, role]);
        if (!edition) throw new NotFoundError('Conference edition not found');
        const { message } = await getMissingAuthors(editionId);
        res.json({ ...edition, ...(message ? { author_warning: message } : {}) });
    }));

    return router;
}

module.exports = { createImportedConferenceRouter };

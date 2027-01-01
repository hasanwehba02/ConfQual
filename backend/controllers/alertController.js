const analyticsService = require('../services/analyticsService');
const actionQueueService = require('../services/actionQueueService');
const alertRuleService = require('../services/alertRuleService');
const { auditActorId } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { resolveRequestedEditionId } = require('../repositories/analytics/helpers');
const dashboardCache = require('../utils/dashboardCache');

const getAlertRules = asyncHandler(async (req, res) => {
    const canManage = !req.supportAccess && ['admin', 'chair'].includes(req.workspaceRole);
    const rules = await alertRuleService.listRules(await resolveRequestedEditionId(req.query));
    res.json(rules.map(rule => ({ ...rule, canManage })));
});

const updateAlertRules = asyncHandler(async (req, res) => {
    const eid = req.query.editionId || req.body.editionId || req.query.conferenceId || req.body.conferenceId;
    const items = req.body.rules || req.body;
    const rules = await alertRuleService.updateRules(eid, items, auditActorId(req));
    dashboardCache.del(Number(eid));
    const revision = await actionQueueService.getRuleRevision(Number(eid));
    const alerts = await analyticsService.getAlerts(null, Number(eid));
    await actionQueueService.syncCurrentAlerts(Number(eid), alerts, {
        expectedRuleRevision: revision
    });
    res.json({ ok: true, rules });
});

const getAlertRuleHistory = asyncHandler(async (req, res) => {
    const eid = req.query.editionId || req.query.conferenceId;
    res.json(await alertRuleService.listHistory(eid));
});

const listActionQueue = asyncHandler(async (req, res) => {
    const editionId = await resolveRequestedEditionId(req.query);
    if (!editionId) return res.json([]);
    res.json(await actionQueueService.listCurrent(editionId));
});

const getActionQueueHistory = asyncHandler(async (req, res) => {
    res.json(await actionQueueService.getHistory(req.params.id));
});

const listActionQueueAssignees = asyncHandler(async (req, res) => {
    res.json(await actionQueueService.listAssignees(auditActorId(req)));
});

const updateActionQueueItem = asyncHandler(async (req, res) => {
    const item = await actionQueueService.transition(req.params.id, req.body.action, {
        actorUserId: auditActorId(req),
        assigneeUserId: req.body.assigneeUserId
    });
    res.json(item);
});

module.exports = {
    getAlertRules,
    updateAlertRules,
    getAlertRuleHistory,
    listActionQueue,
    getActionQueueHistory,
    listActionQueueAssignees,
    updateActionQueueItem
};

const analyticsService = require("../services/analyticsService");
const actionQueueService = require('../services/actionQueueService');
const reportService = require("../services/reportService");
const { renderPdf } = require("../utils/pdfRenderer");
const { NotFoundError, ServiceUnavailableError, ForbiddenError, ValidationError } = require("../utils/appError");
const { asyncHandler } = require("../middleware/errorHandler");
const { normalizeDecision } = require("../utils/decisionHelper");
const dashboardCache = require("../utils/dashboardCache");
const resetDatabase = require("../utils/resetDatabase");
const conferenceRepository = require("../repositories/conferenceRepository");
const { requireEdition, resolveRequestedEditionId } = require("../repositories/analytics/helpers");
const paperQueries = require("../repositories/analytics/paperQueries");
const configRepo = require("../repositories/configurationRepository");
const { auditActorId } = require('../middleware/auth');

// What a request may choose. Everything else the services accept, such as the anonymization settings,
// comes from the server only.
const filterModes = ['no_comments', 'has_comments', 'high_variance', 'missed_assignments', 'has_subreviews', 'no_subreviews'];
const choices = ['sortBy', 'sortOrder', 'limit', 'offset', 'filter', ...filterModes, ...filterModes.map(mode => `filter_${mode}`)];

async function scopedQuery(req) {
    return { ...Object.fromEntries(choices.filter(name => name in req.query).map(name => [name, req.query[name]])), editionId: await resolveRequestedEditionId(req.query) };
}

const getConferenceHealth = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getConferenceHealth(await resolveRequestedEditionId(req.query)));
});

const getReviewerQuality = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getReviewerQuality(await scopedQuery(req)));
});

const getPaperDebates = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getPaperDebates(await scopedQuery(req)));
});

const getExpertiseMismatches = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getExpertiseMismatches(await resolveRequestedEditionId(req.query)));
});

const getAlerts = asyncHandler(async (req, res) => {
    const editionId = await resolveRequestedEditionId(req.query);
    const saves = !req.supportAccess && ['admin', 'chair'].includes(req.workspaceRole);
    const revision = saves && editionId ? await actionQueueService.getRuleRevision(editionId) : '0';
    const alerts = await analyticsService.getAlerts(null, editionId);
    if (!saves) return res.json(alerts);
    const enriched = await actionQueueService.syncCurrentAlerts(editionId, alerts, {
        expectedRuleRevision: revision
    });
    res.json(enriched.map(alert => ({ ...alert, canManageActionQueue: true })));
});

const getPapers = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getPapers({
        ...await scopedQuery(req), includeUnreviewed: req.query.includeUnreviewed === 'true'
    }));
});

const getPaperCustomFields = asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const editionId = Number(req.query.conferenceId);
    if (!Number.isSafeInteger(editionId) || editionId <= 0 || editionId > 2147483647) {
        throw new ValidationError('A valid conferenceId is required');
    }
    if (req.supportAccess) return res.json({ fields: [] });
    const fields = await paperQueries.getCustomFields(editionId, ['admin', 'chair'].includes(req.workspaceRole));
    res.json({ fields });
});

const getReviewers = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getReviewers(await scopedQuery(req)));
});

const getSubmissions = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getSubmissions(await scopedQuery(req)));
});

const getSystemAnalytics = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getSystemAnalytics(null, await resolveRequestedEditionId(req.query)));
});

const getDashboard = asyncHandler(async (req, res) => {
    const requestedEditionId = await resolveRequestedEditionId(req.query);
    if (req.supportAccess || !['admin', 'chair'].includes(req.workspaceRole)) {
        return res.json(await analyticsService.getDashboardData(requestedEditionId));
    }
    // Read before the rules are, so that a rule changed meanwhile is noticed.
    const revisionRead = requestedEditionId ? actionQueueService.getRuleRevision(requestedEditionId) : null;
    const [data, knownRevision, actionQueueAssignees] = await Promise.all([
        analyticsService.getDashboardData(requestedEditionId, revisionRead),
        revisionRead,
        actionQueueService.listAssignees(auditActorId(req))
    ]);
    const editionId = data.conferenceId || requestedEditionId;
    const revision = knownRevision ?? (editionId ? await actionQueueService.getRuleRevision(editionId) : '0');
    const freshAlerts = await analyticsService.getAlerts(null, editionId);
    const alerts = await actionQueueService.syncCurrentAlerts(editionId, freshAlerts, {
        expectedRuleRevision: revision
    });
    res.json({
        ...data,
        alerts: alerts.map(alert => ({ ...alert, canManageActionQueue: true })),
        actionQueueAssignees
    });
});

const getQualityProfile = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getAcademicQualityProfile(null, await resolveRequestedEditionId(req.query)));
});

const getPaperDetails = asyncHandler(async (req, res) => {
    const data = await analyticsService.getPaperDetails(req.params.id, await resolveRequestedEditionId(req.query));
    if (!data) throw new NotFoundError("Paper not found");
    res.json(data);
});

const getReviewerDetails = asyncHandler(async (req, res) => {
    const data = await analyticsService.getReviewerDetails(req.params.id, req.query.conferenceId);
    if (!data) throw new NotFoundError("Reviewer not found");
    res.json(data);
});

const getReviewerReport = asyncHandler(async (req, res) => {
    const rawInclude = String(req.query.includeReviewText || '').toLowerCase();
    const includeReviewText = rawInclude === '1' || rawInclude === 'true';

    const data = await reportService.buildReportData(req.params.id, req.query.conferenceId,
        { includeNotes: ['admin', 'chair'].includes(req.workspaceRole) });
    if (!data) throw new NotFoundError("Reviewer not found");

    const html = reportService.buildReportHtml(data, { includeReviewText });
    let pdfBuffer;
    try {
        pdfBuffer = await renderPdf(html);
    } catch (error) {
        if (error instanceof Error && error.name === 'PdfTimeoutError') {
            throw new ServiceUnavailableError("PDF generation timed out");
        }
        throw error;
    }

    const filename = reportService.buildReportFilename(data.reviewer, req.params.id);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.send(pdfBuffer);
});

const updatePaperDecision = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { decision } = req.body;
    if (decision === undefined) throw new ValidationError("Decision is required");
    const normalized = normalizeDecision(decision);
    try {
        const updated = await analyticsService.updatePaperDecision(id, normalized);
        if (!updated) throw new NotFoundError('Paper not found');
        dashboardCache.del();
        res.json(updated);
    } catch (error) {
        if (error && error.status === 403) throw new ForbiddenError(error.message);
        throw error;
    }
});

const resetDb = asyncHandler(async (req, res) => {
    await resetDatabase();
    res.json({ message: "Workspace data reset successfully" });
});

const listConferences = asyncHandler(async (req, res) => {
    res.json(await conferenceRepository.listConferences());
});

const getComparison = asyncHandler(async (req, res) => {
    res.json(await conferenceRepository.getComparisonMetrics());
});

const deleteConference = asyncHandler(async (req, res) => {
    const deleted = await conferenceRepository.deleteConference(req.params.id);
    if (!deleted) throw new NotFoundError('Conference not found');
    dashboardCache.del();
    res.json({ message: "Conference deleted successfully" });
});

const updateConference = asyncHandler(async (req, res) => {
    const updated = await conferenceRepository.updateConference(req.params.id, req.body);
    if (!updated) throw new NotFoundError('Conference not found');
    dashboardCache.del();
    res.json(updated);
});

const getConfiguration = asyncHandler(async (req, res) => {
    const named = req.query.editionId || req.query.conferenceId;
    res.json((named && await configRepo.getConfig((await requireEdition(named)).id)) || {});
});
const updateConfiguration = asyncHandler(async (req, res) => {
    const eid = req.query.editionId || req.body.editionId || req.query.conferenceId || req.body.conferenceId;
    if (!eid) throw new ValidationError('editionId required');
    res.json(await configRepo.upsertConfig(eid, req.body));
});
module.exports = {
    getConferenceHealth,
    getReviewerQuality,
    getPaperDebates,
    getExpertiseMismatches,
    getAlerts,
    getPapers,
    getPaperCustomFields,
    getReviewers,
    getSubmissions,
    getSystemAnalytics,
    getDashboard,
    getQualityProfile,
    getPaperDetails,
    getReviewerDetails,
    getReviewerReport,
    updatePaperDecision,
    resetDb,
    listConferences,
    getComparison,
    deleteConference,
    updateConference,
    getConfiguration,
    updateConfiguration
};

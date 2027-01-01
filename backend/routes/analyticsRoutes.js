const express = require("express");
const db = require("../config/database");
const analyticsController = require("../controllers/analyticsController");
const alertController = require("../controllers/alertController");
const importController = require("../controllers/importController");
const noteController = require("../controllers/noteController");
const { requireRole } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { hideNativeEditions } = require('../services/nativeAnalytics');
const { createSample, removeSample } = require('../services/sampleConference');

const router = express.Router();

const uploadWorkbook = require('../middleware/workbookUpload');
const { createSlots } = require('../utils/slots');

router.post("/preview-import", requireRole('admin', 'chair'), uploadWorkbook, importController.previewUpload);
router.post("/import-mappings", requireRole('admin', 'chair'), uploadWorkbook, importController.saveImportMapping);
router.post("/process-conference", requireRole('admin', 'chair'), uploadWorkbook, importController.processUpload);

// Browser errors may contain credentials or conference data, so they are acknowledged, never kept.
router.post("/log", (_req, res) => res.sendStatus(200));

// Everything below can read an edition.
router.use(hideNativeEditions, db.withRememberedReads);

// It imports two workbooks, so one is made at a time.
const sampleSlot = createSlots({ limit: 1, waiting: 5 });

// Creates or resets the caller's own sample conference, in a workspace of its own.
router.post('/sample-conference', requireRole('admin', 'chair'), asyncHandler(async (req, res) => {
    await sampleSlot(() => createSample(req.user.sub));
    res.status(201).json({ created: true });
}));
router.delete('/sample-conference', requireRole('admin', 'chair'), asyncHandler(async (req, res) => {
    await removeSample(req.user.sub);
    res.status(204).end();
}));

router.get("/conference-health", analyticsController.getConferenceHealth);
router.use('/local-sentiment', require('./sentimentRoutes'));
router.get("/reviewer-quality", analyticsController.getReviewerQuality);
router.get("/paper-debates", analyticsController.getPaperDebates);
router.get("/expertise-match", analyticsController.getExpertiseMismatches);

// New Investigative Endpoints
router.get("/dashboard", analyticsController.getDashboard);
router.get("/alerts", analyticsController.getAlerts);
router.get("/papers", analyticsController.getPapers);
router.get("/paper-custom-fields", analyticsController.getPaperCustomFields);
router.get("/reviewers", analyticsController.getReviewers);
router.get("/submissions", analyticsController.getSubmissions);
router.get("/system-analytics", analyticsController.getSystemAnalytics);
router.get("/quality-profile", analyticsController.getQualityProfile);

// Deep Drill-Down Endpoints
router.get("/papers/:id", analyticsController.getPaperDetails);
router.put("/papers/:id/decision", requireRole('admin', 'chair'), analyticsController.updatePaperDecision);
router.get("/reviewers/:id", analyticsController.getReviewerDetails);
router.get("/reviewers/:id/report", analyticsController.getReviewerReport);
router.post("/reset", requireRole('admin'), analyticsController.resetDb);

router.get("/import-status", requireRole('admin', 'chair'), importController.listImportRuns);
router.get("/import-status/:id", requireRole('admin', 'chair'), importController.getImportStatus);
router.delete("/import-status/:id", requireRole('admin', 'chair'), importController.cancelImport);

// Multi-conference management
router.get("/conferences", analyticsController.listConferences);
router.get("/comparison", analyticsController.getComparison);
router.put("/conferences/:id", requireRole('admin', 'chair'), analyticsController.updateConference);
router.delete("/conferences/:id", requireRole('admin'), analyticsController.deleteConference);

router.get("/alert-rules", alertController.getAlertRules);
router.get("/alert-rule-history", requireRole('admin', 'chair'), alertController.getAlertRuleHistory);
router.put("/alert-rules", requireRole('admin', 'chair'), alertController.updateAlertRules);
router.post("/alert-rules", requireRole('admin', 'chair'), alertController.updateAlertRules);
router.get("/action-queue", requireRole('admin', 'chair'), alertController.listActionQueue);
router.get("/action-queue-assignees", requireRole('admin', 'chair'), alertController.listActionQueueAssignees);
router.get("/action-queue/:id/history", requireRole('admin', 'chair'), alertController.getActionQueueHistory);
router.patch("/action-queue/:id", requireRole('admin', 'chair'), alertController.updateActionQueueItem);

// Private notes of the chairs. Viewers and support operators do not get them, here or in reports.
router.get("/notes", requireRole('admin', 'chair'), noteController.listNotes);
router.post("/notes", requireRole('admin', 'chair'), noteController.createNote);
router.put("/notes/:id", requireRole('admin', 'chair'), noteController.updateNote);
router.delete("/notes/conference/:id", requireRole('admin', 'chair'), noteController.deleteNotesByConference);
router.delete("/notes/:id", requireRole('admin', 'chair'), noteController.deleteNote);
router.delete("/notes", requireRole('admin', 'chair'), noteController.deleteNotesByEdition);

router.get("/configuration", analyticsController.getConfiguration);
router.put("/configuration", requireRole('admin', 'chair'), analyticsController.updateConfiguration);

module.exports = router;

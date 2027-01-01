const express = require("express");
const db = require("../config/database");
const analyticsController = require("../controllers/analyticsController");
const { requireRole } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { createSample, removeSample } = require('../services/sampleConference');

const router = express.Router();

const uploadWorkbook = require('../middleware/workbookUpload');

router.use(db.withRememberedReads);

// Creates or resets the caller's own sample conference, in a workspace of its own.
router.post('/sample-conference', requireRole('admin', 'chair'), asyncHandler(async (req, res) => {
    await createSample(req.user.sub);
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
router.get("/late-submissions", analyticsController.getLateSubmissions);

// Deep Drill-Down Endpoints
router.get("/papers/:id", analyticsController.getPaperDetails);
router.put("/papers/:id/decision", requireRole('admin', 'chair'), analyticsController.updatePaperDecision);
router.get("/reviewers/:id", analyticsController.getReviewerDetails);
router.get("/reviewers/:id/report", analyticsController.getReviewerReport);
router.post("/reset", requireRole('admin'), analyticsController.resetDb);

router.post("/preview-import", requireRole('admin', 'chair'), uploadWorkbook, analyticsController.previewUpload);
router.post("/import-mappings", requireRole('admin', 'chair'), uploadWorkbook, analyticsController.saveImportMapping);
router.post("/process-conference", requireRole('admin', 'chair'), uploadWorkbook, analyticsController.processUpload);
router.get("/import-status", requireRole('admin', 'chair'), analyticsController.listImportRuns);
router.get("/import-status/:id", requireRole('admin', 'chair'), analyticsController.getImportStatus);
router.delete("/import-status/:id", requireRole('admin', 'chair'), analyticsController.cancelImport);

// Multi-conference management
router.get("/conferences", analyticsController.listConferences);
router.get("/comparison", analyticsController.getComparison);
router.put("/conferences/:id", requireRole('admin', 'chair'), analyticsController.updateConference);
router.delete("/conferences/:id", requireRole('admin'), analyticsController.deleteConference);

router.get("/alert-rules", analyticsController.getAlertRules);
router.get("/alert-rule-history", requireRole('admin', 'chair'), analyticsController.getAlertRuleHistory);
router.put("/alert-rules", requireRole('admin', 'chair'), analyticsController.updateAlertRules);
router.post("/alert-rules", requireRole('admin', 'chair'), analyticsController.updateAlertRules);
router.get("/action-queue", requireRole('admin', 'chair'), analyticsController.listActionQueue);
router.get("/action-queue-assignees", requireRole('admin', 'chair'), analyticsController.listActionQueueAssignees);
router.get("/action-queue/:id/history", requireRole('admin', 'chair'), analyticsController.getActionQueueHistory);
router.patch("/action-queue/:id", requireRole('admin', 'chair'), analyticsController.updateActionQueueItem);

// Private notes of the chairs. Viewers and support operators do not get them, here or in reports.
router.get("/notes", requireRole('admin', 'chair'), analyticsController.listNotes);
router.post("/notes", requireRole('admin', 'chair'), analyticsController.createNote);
router.put("/notes/:id", requireRole('admin', 'chair'), analyticsController.updateNote);
router.delete("/notes/conference/:id", requireRole('admin', 'chair'), analyticsController.deleteNotesByConference);
router.delete("/notes/:id", requireRole('admin', 'chair'), analyticsController.deleteNote);
router.delete("/notes", requireRole('admin', 'chair'), analyticsController.deleteNotesByEdition);

router.get("/configuration", analyticsController.getConfiguration);
router.put("/configuration", requireRole('admin', 'chair'), analyticsController.updateConfiguration);

const logRateLimiter = new Map();
router.post("/log", (req, res) => {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = logRateLimiter.get(ip) || { count: 0, last: now };
    if (now - entry.last > 60000) {
        entry.count = 1;
        entry.last = now;
    } else {
        entry.count++;
        if (entry.count > 20) {
            return res.status(429).json({ error: "Too many requests" });
        }
    }
    logRateLimiter.set(ip, entry);
    // Browser-provided diagnostics may contain credentials or conference data.
    // Acknowledge legacy clients without persisting their untrusted payloads.
    res.sendStatus(200); 
});
module.exports = router;

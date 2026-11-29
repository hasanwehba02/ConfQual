const express = require("express");
const analyticsController = require("../controllers/analyticsController");
const { requireRole } = require('../middleware/auth');

const router = express.Router();

const multer = require("multer");
const os = require("os");
const path = require("path");
const { ValidationError } = require("../utils/appError");
const { limits } = require('../importer/workbookLimits');

const upload = multer({
    dest: os.tmpdir(),
    limits: { fileSize: limits.fileBytes, files: 1, fields: 5, fieldSize: 8192 },
    fileFilter(_req, file, callback) {
        const extension = path.extname(file.originalname || '').toLowerCase();
        const allowedMimeTypes = new Set([
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'application/vnd.ms-excel'
        ]);
        if (extension !== '.xlsx' || !allowedMimeTypes.has(file.mimetype)) {
            return callback(new ValidationError('Only .xlsx conference files are accepted'));
        }
        callback(null, true);
    }
});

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

router.post("/preview-import", requireRole('admin', 'chair'), upload.single('excelFile'), analyticsController.previewUpload);
router.post("/import-mappings", requireRole('admin', 'chair'), upload.single('excelFile'), analyticsController.saveImportMapping);
router.post("/process-conference", requireRole('admin', 'chair'), upload.single('excelFile'), analyticsController.processUpload);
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

router.get("/notes", analyticsController.listNotes);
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

const analyticsService = require("../services/analyticsService");
const actionQueueService = require('../services/actionQueueService');
const alertRuleService = require('../services/alertRuleService');
const reportService = require("../services/reportService");
const { renderPdf } = require("../utils/pdfRenderer");
const { NotFoundError, ServiceUnavailableError, ForbiddenError, ValidationError, ImportFormatError } = require("../utils/appError");
const { asyncHandler } = require("../middleware/errorHandler");
const fs = require('fs/promises');
const stableJson = require('../utils/stableJson');

function auditActorId(req) {
    const value = req.user?.sub || req.authUser?.id;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''))
        ? value
        : null;
}
const { createHash } = require('node:crypto');
const path = require('node:path');

async function scopedQuery(req) {
    return { ...req.query, editionId: await resolveRequestedEditionId(req.query) };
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
    const alerts = await analyticsService.getAlerts(null, editionId);
    if (req.supportAccess || !['admin', 'chair'].includes(req.workspaceRole)) return res.json(alerts);
    const revision = editionId ? await actionQueueService.getRuleRevision(editionId) : '0';
    const enriched = await actionQueueService.syncCurrentAlerts(editionId, alerts, {
        expectedRuleRevision: revision
    });
    const canManage = ['admin', 'chair'].includes(req.workspaceRole);
    res.json(enriched.map(alert => ({ ...alert, canManageActionQueue: canManage })));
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
    const { rows } = await db.query(
        `SELECT name, type, visibility, paper_values
         FROM submission_custom_field
         WHERE workspace_id = $1 AND edition_id = $2
           AND (visibility = 'workspace' OR $3)
           AND NOT EXISTS (SELECT 1 FROM settings WHERE workspace_id = $1 AND is_anonymized)
         ORDER BY name`,
        [req.workspaceId, editionId, ['admin', 'chair'].includes(req.workspaceRole)]
    );
    res.json({ fields: rows });
});

const getLateSubmissions = asyncHandler(async (req, res) => {
    res.json(await analyticsService.getLateSubmissions(req.query.conferenceId));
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
    const data = await analyticsService.getDashboardData(requestedEditionId);
    if (req.supportAccess || !['admin', 'chair'].includes(req.workspaceRole)) return res.json(data);
    const editionId = data.conferenceId || requestedEditionId;
    const revision = editionId ? await actionQueueService.getRuleRevision(editionId) : '0';
    const freshAlerts = await analyticsService.getAlerts(null, editionId);
    const alerts = await actionQueueService.syncCurrentAlerts(editionId, freshAlerts, {
        expectedRuleRevision: revision
    });
    const canManage = ['admin', 'chair'].includes(req.workspaceRole);
    const actionQueueAssignees = canManage
        ? await actionQueueService.listAssignees(auditActorId(req))
        : [];
    res.json({
        ...data,
        alerts: alerts.map(alert => ({ ...alert, canManageActionQueue: canManage })),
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

const { normalizeDecision } = require("../utils/decisionHelper");
const dashboardCache = require("../utils/dashboardCache");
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

const runImporter = require("../importer/runImporter");
const { readWorkbook, runWithFileContext } = require('../importer/workbookReader');
const { BUNDLE } = require('../importer/csvWorkbook');
const { inspectWorkbook, parseMapping, workbookSignature } = require('../importer/workbookMapping');
const { ImportStatusStore } = require('../services/importStatusStore');
const importStatus = new ImportStatusStore();
let workbookBusy = false;

function acquireWorkbookSlot() {
    if (workbookBusy) throw new ServiceUnavailableError('A workbook is being processed. Try again in a moment.');
    workbookBusy = true;
    return () => { workbookBusy = false; };
}

function takeTempUpload(req) {
    if (!req.file?.path) throw new ValidationError('No file uploaded');
    const filePath = req.file.path;
    delete req.file;
    return filePath;
}

async function removeTempUpload(filePath) {
    try {
        await fs.unlink(filePath);
        return true;
    } catch (error) {
        if (error?.code === 'ENOENT') return true;
        console.error('Temporary upload cleanup failed');
        return false;
    }
}

async function inspectUpload(filePath, mapping, savedSignature) {
    const workbook = await runWithFileContext(filePath, readWorkbook);
    if (savedSignature && workbookSignature(workbook) !== savedSignature) {
        throw new ImportFormatError('This saved mapping no longer matches the worksheet names or columns. Review the columns and map this workbook again.');
    }
    return { workbook, ...inspectWorkbook(workbook, mapping) };
}

const previewUpload = asyncHandler(async (req, res) => {
    const filePath = takeTempUpload(req);
    let preview;
    let release;
    try {
        release = acquireWorkbookSlot();
        let mapping = parseMapping(req.body.mapping);
        let savedSignature;
        if (req.body.savedMappingName !== undefined) {
            if (req.importConference) throw new ValidationError('Map columns in the preview for this conference.');
            if (mapping) throw new ValidationError('Choose either a saved mapping or individual columns.');
            const { rows: [saved] } = await db.query(
                'SELECT mapping, workbook_signature FROM saved_import_mapping WHERE workspace_id = $1 AND name = $2',
                [req.workspaceId, req.body.savedMappingName]
            );
            if (!saved) throw new NotFoundError('Saved mapping not found in this workspace.');
            mapping = saved.mapping;
            savedSignature = saved.workbook_signature;
        }
        ({ preview } = await inspectUpload(filePath, mapping, savedSignature));
        const { rows } = req.importConference ? { rows: [] } : await db.query(
            'SELECT name FROM saved_import_mapping WHERE workspace_id = $1 ORDER BY name',
            [req.workspaceId]
        );
        preview.savedMappings = rows.map(({ name }) => name);
    } finally {
        await removeTempUpload(filePath);
        release?.();
    }
    res.json(preview);
});

const saveImportMapping = asyncHandler(async (req, res) => {
    const filePath = takeTempUpload(req);
    let name;
    let release;
    try {
        release = acquireWorkbookSlot();
        name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
        if (!name || name.length > 80 || /\p{Cc}/u.test(name)) {
            throw new ValidationError('Enter a mapping name between 1 and 80 characters.');
        }
        const mapping = parseMapping(req.body.mapping);
        if (!mapping) throw new ValidationError('Preview the mapping before saving it.');
        const { workbook, preview } = await inspectUpload(filePath, mapping);
        if (!preview.canImport) throw new ImportFormatError('Resolve the mapping issues before saving it.');
        const { rowCount } = await db.query(
            `INSERT INTO saved_import_mapping (workspace_id, name, workbook_signature, mapping)
             VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, name) DO NOTHING`,
            [req.workspaceId, name, workbookSignature(workbook), preview.mapping]
        );
        if (!rowCount) throw new ValidationError('That name is already in use. Choose another mapping name.');
    } finally {
        await removeTempUpload(filePath);
        release?.();
    }
    res.status(201).json({ name });
});

const processUpload = asyncHandler(async (req, res) => {
    const sourceName = path.basename(String(req.file?.originalname || 'conference.xlsx'))
        .replace(/[\p{Cc}]/gu, '').slice(0, 255) || 'conference.xlsx';
    const filePath = takeTempUpload(req);
    let importId;
    let release;
    let heartbeat;
    const scopedConference = req.importConference;
    const importBase = scopedConference?.base || '/api/analytics';
    try {
        release = acquireWorkbookSlot();
        console.log('Processing uploaded file');
        const requestedYear = req.body.conferenceYear === undefined || req.body.conferenceYear === ''
            ? null : Number(req.body.conferenceYear);
        const meta = {
            name: scopedConference?.name ?? (typeof req.body.conferenceName === 'string' ? req.body.conferenceName.trim() : ''),
            shortName: !scopedConference && typeof req.body.conferenceShortName === 'string' ? req.body.conferenceShortName.trim() || null : null,
            year: requestedYear
        };
        if (scopedConference) meta.seriesId = scopedConference.id;
        if (!meta.name) throw new ValidationError('Conference name is required.');
        if (meta.name.length > 200 || /\p{Cc}/u.test(meta.name)) throw new ValidationError('Enter a valid conference name.');
        if (meta.year !== null && (!Number.isInteger(meta.year) || meta.year < 2000 || meta.year > 2099)) {
            throw new ValidationError('Enter a conference year from 2000 to 2099.');
        }
        const mapping = parseMapping(req.body.mapping);
        if (scopedConference && !mapping) throw new ValidationError('Preview the workbook and confirm the mapping before importing.');
        const mappingSignature = createHash('sha256').update(stableJson(mapping ?? null)).digest('hex');
        const workspaceId = req.workspaceId;
        const sourceSha256 = createHash('sha256').update(await fs.readFile(filePath)).digest('hex');
        const targetKey = createHash('sha256').update(JSON.stringify({
            ...(scopedConference ? { seriesId: scopedConference.id } : { name: meta.name.toLowerCase() }),
            year: meta.year || new Date().getFullYear()
        })).digest('hex');
        const started = await db.withWorkspace(workspaceId, () => importStatus.start(workspaceId, {
            targetKey,
            sourceSha256,
            sourceName,
            sourceFormat: filePath.endsWith(BUNDLE) ? 'csv' : 'easychair-xlsx',
            actorUserId: req.user?.sub || null,
            requestedMetadata: meta,
            mappingSignature
        }));
        importId = started.run.id;
        if (started.reused) {
            await removeTempUpload(filePath);
            release();
            release = null;
            return res.status(202).json({
                importId, reused: true, message: 'This exact workbook was already imported. Showing its reconciliation report.',
                pollUrl: `${importBase}/import-status/${importId}`
            });
        }
        heartbeat = setInterval(() => {
            db.withWorkspace(workspaceId, () => importStatus.heartbeat(importId, workspaceId))
                .catch(() => console.warn('Could not refresh import progress'));
        }, 10000);
        heartbeat.unref();
        await db.withWorkspace(workspaceId, () => importStatus.progress(importId, workspaceId, 'Validating workbook'));
        const layout = mapping && await inspectUpload(filePath, mapping);
        if (layout && !layout.preview.canImport) {
            const { preview } = layout;
            const reasons = [...preview.issues, ...preview.sheets.flatMap(sheet => sheet.issues)];
            throw new ImportFormatError(reasons.join(' '));
        }
        if (layout?.preview.sheets.some(sheet => sheet.rows.excluded > 0) && req.body.confirmExcluded !== 'true') {
            throw new ImportFormatError('Confirm the excluded workbook rows before importing.');
        }
        await db.withWorkspace(workspaceId, () => importStatus.progress(importId, workspaceId, 'Validated; awaiting import'));
        // Fire-and-forget: respond 202 immediately, poll via /import-status
        setImmediate(async () => {
            let failure;
            let uploadRemoved = false;
            let grantLock;
            try {
                await db.withWorkspace(workspaceId, () => importStatus.progress(importId, workspaceId, 'Importing workbook'));
                await db.withWorkspace(workspaceId, () => runImporter(filePath, meta, layout, {
                    signal: importStatus.signal(importId),
                    beforeCommit: async (reconciliation) => {
                        if (scopedConference) {
                            // Hold the grant until the dataset transaction commits.
                            grantLock = await db.connect();
                            await grantLock.query('BEGIN');
                            const { rowCount } = await grantLock.query(`
                                SELECT 1 FROM conference_member
                                WHERE workspace_id = $1 AND conference_id = $2 AND user_id = $3
                                  AND role IN ('lead_chair', 'chair') FOR SHARE`,
                            [workspaceId, scopedConference.id, req.user.sub]);
                            if (!rowCount) throw new ImportFormatError('Your chair access ended before the import finished.');
                        }
                        uploadRemoved = await removeTempUpload(filePath);
                        await importStatus.finish(importId, workspaceId, reconciliation);
                    }
                }));
                try {
                    dashboardCache.del();
                } catch {
                    console.error('Could not invalidate dashboard cache after import');
                }
            } catch (error) {
                console.error("Error during import");
                failure = error;
            } finally {
                if (grantLock) {
                    try {
                        await grantLock.query('ROLLBACK');
                        grantLock.release();
                    } catch (error) {
                        grantLock.release(error);
                    }
                }
                clearInterval(heartbeat);
                if (!uploadRemoved) await removeTempUpload(filePath);
                release();
            }
            if (failure) {
                try {
                    await db.withWorkspace(workspaceId, () => importStatus.fail(importId, workspaceId, failure));
                } catch {
                    console.error('Could not finalize failed import status');
                }
            }
        });
    } catch (error) {
        clearInterval(heartbeat);
        await removeTempUpload(filePath);
        release?.();
        if (importId) {
            await db.withWorkspace(req.workspaceId, () => importStatus.fail(importId, req.workspaceId, error));
        }
        throw error;
    }
    res.status(202).json({ importId, message: "Import started", pollUrl: `${importBase}/import-status/${importId}` });
});

const getImportStatus = asyncHandler(async (req, res) => {
    const status = await importStatus.get(req.params.id, req.workspaceId, req.importConference?.id);
    if (!status) {
        return res.status(404).json({ error: "Import not found" });
    }
    res.set('Cache-Control', 'private, no-store');
    res.json(status);
});

const listImportRuns = asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ runs: await importStatus.list(req.workspaceId, 20, req.importConference?.id) });
});

const cancelImport = asyncHandler(async (req, res) => {
    const status = await importStatus.cancel(req.params.id, req.workspaceId, req.importConference?.id);
    if (!status) throw new ValidationError('This import is no longer running or does not exist.');
    res.status(202).json(status);
});

const resetDatabase = require("../utils/resetDatabase");
const conferenceRepository = require("../repositories/conferenceRepository");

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

const { resolveEditionId, resolveRequestedEditionId } = require("../repositories/analytics/helpers");
const db = require("../config/database");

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

const noteRepo = require("../repositories/noteRepository");

const listNotes = asyncHandler(async (req, res) => {
    const {
        paperId,
        participantId,
        editionId,
        reviewId,
        commentId,
        conferenceId,
        editionNoteId,
        topicId,
        targetAuthorId,
        researcherId,
        assignmentId,
        decisionPaperId
    } = req.query;

    const notes = await noteRepo.listNotes({
        paperId: paperId ? parseInt(paperId, 10) : undefined,
        participantId: participantId ? parseInt(participantId, 10) : undefined,
        editionId: editionId ? parseInt(editionId, 10) : undefined,
        reviewId: reviewId ? parseInt(reviewId, 10) : undefined,
        commentId: commentId ? parseInt(commentId, 10) : undefined,
        conferenceId: conferenceId ? (await requireEdition(conferenceId)).conference_id : undefined,
        editionNoteId: editionNoteId ? parseInt(editionNoteId, 10) : undefined,
        topicId: topicId ? parseInt(topicId, 10) : undefined,
        targetAuthorId: targetAuthorId ? parseInt(targetAuthorId, 10) : undefined,
        researcherId: researcherId ? parseInt(researcherId, 10) : undefined,
        assignmentId: assignmentId ? parseInt(assignmentId, 10) : undefined,
        decisionPaperId: decisionPaperId ? parseInt(decisionPaperId, 10) : undefined
    });
    res.json(notes);
});

const { getEditionById } = require("../repositories/editionRepository");
// The browser names the open edition `conferenceId`. An edition that is gone is an error, never a
// reason to use another one.
async function requireEdition(...candidates) {
    const id = candidates.find(value => value);
    if (!id) throw new ValidationError('editionId required');
    const edition = await getEditionById(await resolveEditionId(id));
    if (!edition) throw new NotFoundError('Edition not found');
    return edition;
}

const configRepo = require("../repositories/configurationRepository");
const getConfiguration = asyncHandler(async (req, res) => {
    const named = req.query.editionId || req.query.conferenceId;
    res.json((named && await configRepo.getConfig((await requireEdition(named)).id)) || {});
});
const updateConfiguration = asyncHandler(async (req, res) => {
    const eid = req.query.editionId || req.body.editionId || req.query.conferenceId || req.body.conferenceId;
    if (!eid) throw new ValidationError('editionId required');
    res.json(await configRepo.upsertConfig(eid, req.body));
});
const createNote = asyncHandler(async (req, res) => {
    const {
        text,
        paperId,
        participantId,
        reviewId,
        commentId,
        editionId,
        conferenceId,
        editionNoteId,
        topicId,
        targetAuthorId,
        researcherId,
        assignmentId,
        decisionPaperId,
        authorParticipantId
    } = req.body;

    if (!text || !text.trim()) throw new ValidationError('text required');

    const namedEdition = editionId || req.query.editionId || editionNoteId || conferenceId;
    const conference = conferenceId ? await requireEdition(conferenceId) : null;

    const note = await noteRepo.createNote({
        text: text.trim(),
        authorParticipantId: authorParticipantId ? parseInt(authorParticipantId, 10) : null,
        editionId: namedEdition ? (await requireEdition(namedEdition)).id : null,
        paperId: paperId ? parseInt(paperId, 10) : null,
        participantId: participantId ? parseInt(participantId, 10) : null,
        reviewId: reviewId ? parseInt(reviewId, 10) : null,
        commentId: commentId ? parseInt(commentId, 10) : null,
        conferenceId: conference?.conference_id,
        editionNoteId: editionNoteId ? parseInt(editionNoteId, 10) : null,
        topicId: topicId ? parseInt(topicId, 10) : null,
        targetAuthorId: targetAuthorId ? parseInt(targetAuthorId, 10) : null,
        researcherId: researcherId ? parseInt(researcherId, 10) : null,
        assignmentId: assignmentId ? parseInt(assignmentId, 10) : null,
        decisionPaperId: decisionPaperId ? parseInt(decisionPaperId, 10) : null
    });

    res.json(note);
});

const updateNote = asyncHandler(async (req, res) => {
    const { text } = req.body;
    if (!text || !text.trim()) throw new ValidationError('text required');
    const noteId = parseInt(req.params.id, 10);
    if (isNaN(noteId)) throw new ValidationError('Invalid note id');

    const note = await noteRepo.updateNote(noteId, text.trim());
    if (!note) throw new NotFoundError('Note not found');
    res.json(note);
});

const deleteNote = asyncHandler(async (req, res) => {
    const noteId = parseInt(req.params.id, 10);
    if (isNaN(noteId)) throw new ValidationError('Invalid note id');
    await noteRepo.deleteNote(noteId);
    res.json({ ok: true });
});

const deleteNotesByEdition = asyncHandler(async (req, res) => {
    await noteRepo.deleteNotesByEdition((await requireEdition(req.query.editionId, req.query.conferenceId)).id);
    res.json({ ok: true });
});

const deleteNotesByConference = asyncHandler(async (req, res) => {
    await noteRepo.deleteNotesByConferenceSeries((await requireEdition(req.params.id)).conference_id);
    res.json({ ok: true });
});

module.exports = {
    getConferenceHealth,
    getReviewerQuality,
    getPaperDebates,
    getExpertiseMismatches,
    getAlerts,
    getPapers,
    getPaperCustomFields,
    getLateSubmissions,
    getReviewers,
    getSubmissions,
    getSystemAnalytics,
    getDashboard,
    getQualityProfile,
    getPaperDetails,
    getReviewerDetails,
    getReviewerReport,
    updatePaperDecision,
    previewUpload,
    saveImportMapping,
    processUpload,
    getImportStatus,
    listImportRuns,
    cancelImport,
    resetDb,
    listConferences,
    getComparison,
    deleteConference,
    updateConference,
    getAlertRules,
    updateAlertRules,
    getAlertRuleHistory,
    listActionQueue,
    listActionQueueAssignees,
    getActionQueueHistory,
    updateActionQueueItem,
    listNotes,
    createNote,
    updateNote,
    deleteNote,
    deleteNotesByEdition,
    deleteNotesByConference,
    getConfiguration,
    updateConfiguration
};

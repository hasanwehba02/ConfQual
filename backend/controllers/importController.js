const fs = require('fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const db = require('../config/database');
const importMappings = require('../repositories/importMappingRepository');
const { asyncHandler } = require('../middleware/errorHandler');
const dashboardCache = require('../utils/dashboardCache');
const stableJson = require('../utils/stableJson');
const { NotFoundError, ServiceUnavailableError, ValidationError, ImportFormatError } = require('../utils/appError');
const runImporter = require('../importer/runImporter');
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
            const saved = await importMappings.findMapping(req.workspaceId, req.body.savedMappingName);
            if (!saved) throw new NotFoundError('Saved mapping not found in this workspace.');
            mapping = saved.mapping;
            savedSignature = saved.workbook_signature;
        }
        ({ preview } = await inspectUpload(filePath, mapping, savedSignature));
        preview.savedMappings = req.importConference ? [] : await importMappings.listMappingNames(req.workspaceId);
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
        const saved = await importMappings.saveMapping(req.workspaceId, name, workbookSignature(workbook), preview.mapping);
        if (!saved) throw new ValidationError('That name is already in use. Choose another mapping name.');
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

module.exports = {
    previewUpload,
    saveImportMapping,
    processUpload,
    getImportStatus,
    listImportRuns,
    cancelImport
};

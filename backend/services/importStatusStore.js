const { randomUUID } = require('node:crypto');
const db = require('../config/database');
const { ImportFormatError } = require('../utils/appError');
const stableJson = require('../utils/stableJson');

class ImportCancelledError extends ImportFormatError {
    constructor() {
        super('Import cancelled. No conference data was saved.');
    }
}

class ImportStatusStore {
    constructor(database = db) {
        this.db = database;
        this.workerId = randomUUID();
        this.controllers = new Map();
    }

    async recover(workspaceId) {
        await this.db.query(
            `UPDATE import_run SET status = 'interrupted', stage = 'Import worker stopped',
                error = 'The import worker stopped before this import completed. Upload the workbook again to retry.',
                finished_at = now(), updated_at = now()
             WHERE workspace_id = $1 AND status IN ('queued', 'running', 'cancel_requested')
               AND updated_at < now() - interval '90 seconds'`,
            [workspaceId]
        );
    }

    async start(workspaceId, details) {
        await this.recover(workspaceId);
        return this.db.withTransaction(async () => {
            await this.db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${workspaceId}:${details.targetKey}`]);
            const completed = await this.db.query(
                `SELECT ir.*, EXISTS (
                    SELECT 1 FROM edition e WHERE e.workspace_id = ir.workspace_id AND e.id = ir.edition_id
                 ) AS edition_exists
                 FROM import_run ir
                 WHERE ir.workspace_id = $1 AND ir.target_key = $2 AND ir.status = 'done' FOR UPDATE`,
                [workspaceId, details.targetKey]
            );
            if (completed.rows[0]?.edition_exists) {
                if (completed.rows[0].source_sha256 !== details.sourceSha256) {
                    throw new ImportFormatError(
                        'This conference edition was imported from a different workbook. Use a new conference year or purge the edition before replacing it.'
                    );
                }
                if (completed.rows[0].mapping_signature !== details.mappingSignature ||
                    stableJson(completed.rows[0].requested_metadata) !== stableJson(details.requestedMetadata)) {
                    throw new ImportFormatError(
                        'This workbook was already imported with different mapping or conference metadata. Use the original choices or import it as a different edition.'
                    );
                }
                return { reused: true, run: this.publicStatus(completed.rows[0]) };
            }
            const existing = await this.db.query(
                `SELECT * FROM import_run WHERE workspace_id = $1 AND target_key = $2
                    AND (source_sha256 = $3 OR status IN ('queued', 'running', 'cancel_requested'))
                 ORDER BY (status IN ('queued', 'running', 'cancel_requested')) DESC LIMIT 1 FOR UPDATE`,
                [workspaceId, details.targetKey, details.sourceSha256]
            );
            let row;
            if (existing.rows[0]) {
                if (['queued', 'running', 'cancel_requested'].includes(existing.rows[0].status)) {
                    throw new ImportFormatError('This conference already has an active import. Check import history for its progress.');
                }
                const result = await this.db.query(
                    `UPDATE import_run SET source_name = $2, actor_user_id = $3, requested_metadata = $4,
                        mapping_signature = $5, worker_id = $6, status = 'queued', stage = 'Queued',
                        edition_id = NULL, reconciliation = NULL, error = NULL, started_at = NULL,
                        finished_at = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
                    [existing.rows[0].id, details.sourceName, details.actorUserId, details.requestedMetadata,
                        details.mappingSignature, this.workerId]
                );
                row = result.rows[0];
            } else {
                const result = await this.db.query(
                    `INSERT INTO import_run (workspace_id, target_key, source_sha256, source_name,
                        actor_user_id, requested_metadata, mapping_signature, worker_id, source_format, status, stage)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued', 'Queued') RETURNING *`,
                    [workspaceId, details.targetKey, details.sourceSha256, details.sourceName,
                        details.actorUserId, details.requestedMetadata, details.mappingSignature, this.workerId,
                        details.sourceFormat ?? 'easychair-xlsx']
                );
                row = result.rows[0];
            }
            this.controllers.set(String(row.id), new AbortController());
            return { reused: false, run: this.publicStatus(row) };
        });
    }

    signal(id) {
        return this.controllers.get(String(id))?.signal;
    }

    async heartbeat(id, workspaceId) {
        const { rowCount } = await this.db.query(
            `UPDATE import_run SET updated_at = now()
             WHERE id = $1 AND workspace_id = $2 AND worker_id = $3 AND status IN ('queued', 'running')`,
            [id, workspaceId, this.workerId]
        );
        if (!rowCount) this.controllers.get(String(id))?.abort();
    }

    async progress(id, workspaceId, stage, mappingSignature) {
        const result = await this.db.query(
            `UPDATE import_run SET status = 'running', stage = $3,
                mapping_signature = COALESCE($4, mapping_signature),
                started_at = COALESCE(started_at, now()), updated_at = now()
             WHERE id = $1 AND workspace_id = $2 AND worker_id = $5 AND status IN ('queued', 'running') RETURNING *`,
            [id, workspaceId, stage, mappingSignature, this.workerId]
        );
        return result.rows[0] ? this.publicStatus(result.rows[0]) : null;
    }

    async finish(id, workspaceId, result) {
        const updated = await this.db.query(
            `UPDATE import_run SET status = 'done', stage = 'Complete', edition_id = $3,
                reconciliation = $4, error = NULL, finished_at = now(), updated_at = now()
             WHERE id = $1 AND workspace_id = $2 AND worker_id = $5 AND status IN ('queued', 'running') RETURNING *`,
            [id, workspaceId, result.editionId, result.reconciliation, this.workerId]
        );
        if (!updated.rows[0]) {
            if (this.signal(id)?.aborted) throw new ImportCancelledError();
            const { rows } = await this.db.query(
                'SELECT status FROM import_run WHERE id = $1 AND workspace_id = $2 AND worker_id = $3',
                [id, workspaceId, this.workerId]
            );
            if (rows[0]?.status === 'cancel_requested') throw new ImportCancelledError();
            throw new Error('Import run could not be finalized');
        }
        this.controllers.delete(String(id));
        return this.publicStatus(updated.rows[0]);
    }

    async fail(id, workspaceId, error) {
        this.controllers.delete(String(id));
        const cancelled = error instanceof ImportCancelledError;
        const publicError = error instanceof ImportFormatError ? error.message : 'Import failed';
        const updated = await this.db.query(
            `UPDATE import_run SET status = $3, stage = $4, error = $5,
                finished_at = now(), updated_at = now()
             WHERE id = $1 AND workspace_id = $2 AND worker_id = $6
               AND status IN ('queued', 'running', 'cancel_requested') RETURNING *`,
            [id, workspaceId, cancelled ? 'cancelled' : 'error', cancelled ? 'Cancelled' : 'Failed', publicError, this.workerId]
        );
        return updated.rows[0] ? this.publicStatus(updated.rows[0]) : null;
    }

    async cancel(id, workspaceId, seriesId = null) {
        await this.recover(workspaceId);
        const result = await this.db.query(
            `UPDATE import_run SET status = 'cancel_requested', stage = 'Cancelling', updated_at = now()
             WHERE id = $1 AND workspace_id = $2 AND status IN ('queued', 'running')
               AND ($3::int IS NULL OR requested_metadata -> 'seriesId' = to_jsonb($3::int)) RETURNING *`,
            [id, workspaceId, seriesId]
        );
        if (!result.rows[0]) return null;
        this.controllers.get(String(id))?.abort();
        return this.publicStatus(result.rows[0]);
    }

    async get(id, workspaceId, seriesId = null) {
        await this.recover(workspaceId);
        const result = await this.db.query(
            `SELECT * FROM import_run WHERE id = $1 AND workspace_id = $2
               AND ($3::int IS NULL OR requested_metadata -> 'seriesId' = to_jsonb($3::int))`, [id, workspaceId, seriesId]
        );
        return result.rows[0] ? this.publicStatus(result.rows[0]) : null;
    }

    async list(workspaceId, limit = 20, seriesId = null) {
        await this.recover(workspaceId);
        const result = await this.db.query(
            `SELECT * FROM import_run WHERE workspace_id = $1
               AND ($3::int IS NULL OR requested_metadata -> 'seriesId' = to_jsonb($3::int))
             ORDER BY created_at DESC LIMIT $2`,
            [workspaceId, limit, seriesId]
        );
        return result.rows.map(row => this.publicStatus(row));
    }

    throwIfCancelled(id) {
        if (this.signal(id)?.aborted) throw new ImportCancelledError();
    }

    publicStatus(row) {
        return {
            id: String(row.id), status: row.status, stage: row.stage,
            sourceName: row.source_name, sourceSha256: row.source_sha256,
            sourceFormat: row.source_format, requestedMetadata: row.requested_metadata,
            editionId: row.edition_id, reconciliation: row.reconciliation,
            authorSummary: row.reconciliation?.authors,
            error: row.error, createdAt: row.created_at, startedAt: row.started_at,
            finishedAt: row.finished_at, updatedAt: row.updated_at
        };
    }
}

module.exports = { ImportCancelledError, ImportStatusStore };

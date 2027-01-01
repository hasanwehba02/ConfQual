const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const db = require('../config/database');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');

const MANAGER_ROLES = new Set(['admin', 'chair']);

function stableValues(values) {
    return [...new Set((values || []).map(value => String(value)))].sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true })
    );
}

function alertFingerprint(alert) {
    const recipientIds = [
        ...(alert.emailContext?.recipients || []).map(recipient => recipient.id),
        ...(alert.emailContext?.papers || []).flatMap(paper =>
            (paper.recipients || []).map(recipient => recipient.id)
        )
    ];
    const identity = alert.customTitle || String(alert.title || '').replace(/^\d+\s+/, '');
    const payload = {
        category: alert.category || '',
        identity,
        target: alert.target || '',
        filterKey: alert.filterKey || '',
        affectedIds: stableValues(alert.affectedIds),
        evidenceIds: stableValues(alert.evidenceIds),
        recipientIds: stableValues(recipientIds)
    };
    return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function toActionItem(row) {
    if (!row) return null;
    return {
        id: row.id,
        editionId: row.edition_id,
        fingerprint: row.fingerprint,
        severity: row.severity,
        category: row.category,
        title: row.title,
        message: row.message,
        action: row.action_label,
        affectedIds: row.affected_ids,
        target: row.target,
        filterKey: row.filter_key,
        status: row.status,
        assigneeUserId: row.assignee_user_id,
        isCurrent: row.is_current,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
        resolvedAt: row.resolved_at
    };
}

function occurrenceSnapshot(alert) {
    return [
        String(alert.severity || 'LOW').toUpperCase(),
        String(alert.category || 'GENERAL'),
        String(alert.title || 'Untitled alert'),
        String(alert.message || ''),
        String(alert.action || 'Review issue'),
        JSON.stringify(stableValues(alert.affectedIds)),
        alert.target || null,
        alert.filterKey || null
    ];
}

async function getRuleRevision(editionId, client = db) {
    const { rows } = await client.query(
        `SELECT COALESCE(MAX(id), 0)::text AS revision
         FROM alert_rule_change
         WHERE edition_id = $1`,
        [editionId]
    );
    return rows[0]?.revision || '0';
}

// Most views find the alerts exactly as they were saved. One read shows that, and saves the lock and
// a write for every alert. "Last seen" is then up to an hour old. Null means there is something to save.
async function readUnchanged(editionId, desired, expectedRuleRevision) {
    const { rows } = await db.query(
        `SELECT o.*, o.last_seen_at > now() - INTERVAL '1 hour' AS seen_lately,
            (SELECT COALESCE(MAX(c.id), 0)::text FROM alert_rule_change c WHERE c.edition_id = o.edition_id) AS rule_revision
         FROM alert_occurrence o WHERE o.edition_id = $1 AND o.is_current`,
        [editionId]
    );
    const saved = new Map(rows.map(row => [row.fingerprint, row]));
    if (rows.length !== new Set(desired.map(item => item.fingerprint)).size) return null;
    const same = desired.every(({ alert, fingerprint }) => {
        const row = saved.get(fingerprint);
        return row?.seen_lately && (expectedRuleRevision === undefined || row.rule_revision === String(expectedRuleRevision)) &&
            isDeepStrictEqual(occurrenceSnapshot(alert), [row.severity, row.category, row.title, row.message,
                row.action_label, JSON.stringify(row.affected_ids), row.target, row.filter_key]);
    });
    return same ? saved : null;
}

async function syncCurrentAlerts(editionId, alerts, { expectedRuleRevision } = {}) {
    if (!Number.isSafeInteger(Number(editionId)) || Number(editionId) <= 0) {
        return alerts.map(alert => ({ ...alert, actionItem: null }));
    }

    const desired = alerts.map(alert => ({ alert, fingerprint: alertFingerprint(alert) }));
    const fingerprintSet = new Set(desired.map(item => item.fingerprint));

    const itemsByFingerprint = await readUnchanged(editionId, desired, expectedRuleRevision) ?? await db.withTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [7271, Number(editionId)]);
        const { rows: currentRows } = await client.query(
            `SELECT * FROM alert_occurrence
             WHERE edition_id = $1 AND is_current
             FOR UPDATE`,
            [editionId]
        );
        if (expectedRuleRevision !== undefined &&
            await getRuleRevision(editionId, client) !== String(expectedRuleRevision)) {
            return new Map(currentRows.map(row => [row.fingerprint, row]));
        }

        for (const row of currentRows) {
            if (fingerprintSet.has(row.fingerprint)) continue;
            await client.query(
                `UPDATE alert_occurrence
                 SET is_current = false, last_seen_at = now()
                 WHERE id = $1`,
                [row.id]
            );
            await client.query(
                `INSERT INTO alert_occurrence_event (occurrence_id, event_type)
                 VALUES ($1, 'cleared')`,
                [row.id]
            );
        }

        const activeRows = new Map(
            currentRows
                .filter(row => fingerprintSet.has(row.fingerprint))
                .map(row => [row.fingerprint, row])
        );

        for (const { alert, fingerprint } of desired) {
            const snapshot = occurrenceSnapshot(alert);
            const existing = activeRows.get(fingerprint);
            if (existing) {
                const { rows } = await client.query(
                    `UPDATE alert_occurrence
                     SET severity = $2, category = $3, title = $4, message = $5,
                         action_label = $6, affected_ids = $7::jsonb, target = $8,
                         filter_key = $9, last_seen_at = now()
                     WHERE id = $1
                     RETURNING *`,
                    [existing.id, ...snapshot]
                );
                activeRows.set(fingerprint, rows[0]);
                continue;
            }

            const { rows } = await client.query(
                `INSERT INTO alert_occurrence (
                    edition_id, fingerprint, severity, category, title, message,
                    action_label, affected_ids, target, filter_key
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)
                 RETURNING *`,
                [editionId, fingerprint, ...snapshot]
            );
            const created = rows[0];
            await client.query(
                `INSERT INTO alert_occurrence_event (occurrence_id, event_type)
                 VALUES ($1, 'detected')`,
                [created.id]
            );
            activeRows.set(fingerprint, created);
        }

        return activeRows;
    });

    return desired.map(({ alert, fingerprint }) => ({
        ...alert,
        actionItem: toActionItem(itemsByFingerprint.get(fingerprint))
    }));
}

async function listCurrent(editionId) {
    const { rows } = await db.query(
        `SELECT * FROM alert_occurrence
         WHERE edition_id = $1 AND is_current
         ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'assigned' THEN 1 ELSE 2 END,
                  last_seen_at DESC, id DESC`,
        [editionId]
    );
    return rows.map(toActionItem);
}

async function listAssignees(currentUserId) {
    const { rows } = await db.query(
        `SELECT user_id, role FROM workspace_member
         WHERE workspace_id = confqual_current_workspace_id() AND role IN ('admin', 'chair')
         ORDER BY role, user_id`
    );
    return formatAssignees(rows, currentUserId);
}

async function listConferenceAssignees(currentUserId, workspaceId, conferenceId) {
    const { rows } = await db.query(
        `SELECT user_id, role FROM conference_member
         WHERE workspace_id = $1 AND conference_id = $2 AND role IN ('lead_chair', 'chair')
         ORDER BY role, user_id FOR SHARE`, [workspaceId, conferenceId]
    );
    return formatAssignees(rows, currentUserId);
}

function formatAssignees(rows, currentUserId) {
    return rows.map(row => ({
        userId: row.user_id,
        role: row.role,
        isCurrentUser: row.user_id === currentUserId,
        label: row.user_id === currentUserId
            ? `You (${row.role.replace('_', ' ')})`
            : `${row.role.replace('_', ' ')} · ${String(row.user_id).slice(0, 8)}`
    }));
}

async function assertAssignableMember(client, userId) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(userId || ''))) {
        throw new ValidationError('A valid assigneeUserId is required');
    }
    const { rows } = await client.query(
        `SELECT role FROM workspace_member
         WHERE workspace_id = confqual_current_workspace_id() AND user_id = $1`,
        [userId]
    );
    if (!MANAGER_ROLES.has(rows[0]?.role)) {
        throw new ValidationError('Assignee must be a chair or administrator in this workspace');
    }
}

async function transition(id, action, { actorUserId, assigneeUserId, conferenceAssignees } = {}) {
    const occurrenceId = Number(id);
    if (!Number.isSafeInteger(occurrenceId) || occurrenceId <= 0) {
        throw new ValidationError('A valid action item id is required');
    }
    if (!['assign', 'resolve', 'reopen'].includes(action)) {
        throw new ValidationError('action must be assign, resolve, or reopen');
    }

    return db.withTransaction(async client => {
        const { rows } = await client.query(
            `SELECT * FROM alert_occurrence
             WHERE id = $1 AND is_current
             FOR UPDATE`,
            [occurrenceId]
        );
        const current = rows[0];
        if (!current) throw new NotFoundError('Current action item not found');

        let nextStatus;
        let nextAssignee = current.assignee_user_id;
        let eventType;
        let details = {};

        if (action === 'assign') {
            if (current.status === 'resolved') {
                throw new AppError('Reopen this action item before assigning it', 409);
            }
            nextAssignee = assigneeUserId || actorUserId;
            if (conferenceAssignees) {
                if (!conferenceAssignees.some(candidate => candidate.userId === nextAssignee)) {
                    throw new ValidationError('Assignee must be a chair in this conference');
                }
            } else {
                await assertAssignableMember(client, nextAssignee);
            }
            nextStatus = 'assigned';
            eventType = 'assigned';
            details = { assigneeUserId: nextAssignee };
        } else if (action === 'resolve') {
            if (current.status === 'resolved') {
                throw new AppError('Action item is already resolved', 409);
            }
            nextStatus = 'resolved';
            eventType = 'resolved';
        } else {
            if (current.status !== 'resolved') {
                throw new AppError('Only resolved action items can be reopened', 409);
            }
            nextStatus = nextAssignee ? 'assigned' : 'open';
            eventType = 'reopened';
        }

        const { rows: updatedRows } = await client.query(
            `UPDATE alert_occurrence
             SET status = $2, assignee_user_id = $3,
                 resolved_at = CASE WHEN $2 = 'resolved' THEN now() ELSE NULL END
             WHERE id = $1
             RETURNING *`,
            [occurrenceId, nextStatus, nextAssignee]
        );
        await client.query(
            `INSERT INTO alert_occurrence_event (
                occurrence_id, event_type, actor_user_id, details
             ) VALUES ($1,$2,$3,$4::jsonb)`,
            [occurrenceId, eventType, actorUserId || null, JSON.stringify(details)]
        );
        return toActionItem(updatedRows[0]);
    });
}

async function getHistory(id) {
    const occurrenceId = Number(id);
    if (!Number.isSafeInteger(occurrenceId) || occurrenceId <= 0) {
        throw new ValidationError('A valid action item id is required');
    }
    const { rows: occurrenceRows } = await db.query(
        'SELECT * FROM alert_occurrence WHERE id = $1',
        [occurrenceId]
    );
    if (!occurrenceRows[0]) throw new NotFoundError('Action item not found');
    const { rows: eventRows } = await db.query(
        `SELECT id, event_type, actor_user_id, details, created_at
         FROM alert_occurrence_event
         WHERE occurrence_id = $1
         ORDER BY created_at, id`,
        [occurrenceId]
    );
    return {
        item: toActionItem(occurrenceRows[0]),
        events: eventRows.map(row => ({
            id: row.id,
            type: row.event_type,
            actorUserId: row.actor_user_id,
            details: row.details,
            createdAt: row.created_at
        }))
    };
}

module.exports = {
    alertFingerprint,
    getHistory,
    getRuleRevision,
    listAssignees,
    listConferenceAssignees,
    listCurrent,
    syncCurrentAlerts,
    transition
};

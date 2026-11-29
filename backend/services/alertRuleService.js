const db = require('../config/database');
const alertDefaults = require('../config/alertRuleDefaults');
const {
    ensureAlertRulesForEdition,
    getAlertRules,
    resolveEditionId
} = require('../repositories/analytics/helpers');
const { ValidationError } = require('../utils/appError');

function parseEditionId(value) {
    const editionId = Number(value);
    if (!Number.isSafeInteger(editionId) || editionId <= 0) {
        throw new ValidationError('A valid editionId is required');
    }
    return editionId;
}

function validateValue(key, rawValue) {
    if ((typeof rawValue !== 'number' && typeof rawValue !== 'string') || rawValue === '') {
        throw new ValidationError(`${key} must be a number`);
    }
    const value = Number(rawValue);
    const definition = alertDefaults[key];
    if (!Number.isFinite(value)) throw new ValidationError(`${key} must be a finite number`);
    if (value < definition.min || value > definition.max) {
        throw new ValidationError(`${key} must be between ${definition.min} and ${definition.max}`);
    }
    return value;
}

function serializeRules(rules) {
    return Object.entries(alertDefaults).map(([key, definition]) => ({
        key,
        label: definition.label,
        domain: definition.domain,
        default: definition.default,
        min: definition.min,
        max: definition.max,
        step: definition.step,
        value: rules[key]?.value ?? definition.default,
        enabled: rules[key]?.enabled ?? true
    }));
}

async function listRules(requestedEditionId) {
    const editionId = await resolveEditionId(requestedEditionId);
    if (!editionId) return [];
    return serializeRules(await getAlertRules(editionId));
}

async function updateRules(requestedEditionId, items, actorUserId) {
    const editionId = parseEditionId(requestedEditionId);
    if (!Array.isArray(items) || items.length === 0) {
        throw new ValidationError('A non-empty rules array is required');
    }
    if (await resolveEditionId(editionId) !== editionId) {
        throw new ValidationError('Edition not found in this workspace');
    }

    const normalized = new Map();
    for (const item of items) {
        if (!item || !alertDefaults[item.key]) {
            throw new ValidationError(`Unknown rule: ${item?.key || ''}`);
        }
        if (normalized.has(item.key)) throw new ValidationError(`Duplicate rule: ${item.key}`);
        normalized.set(item.key, {
            key: item.key,
            value: validateValue(item.key, item.value ?? item.threshold),
            enabled: item.enabled === undefined ? true : Boolean(item.enabled)
        });
    }

    await ensureAlertRulesForEdition(editionId);
    await db.withTransaction(async client => {
        const { rows } = await client.query(
            `SELECT rule_key, threshold_value, is_enabled
             FROM alert_rule
             WHERE edition_id = $1
             FOR UPDATE`,
            [editionId]
        );
        const existing = new Map(rows.map(row => [row.rule_key, row]));
        const effective = Object.fromEntries(
            Object.entries(alertDefaults).map(([key, definition]) => [
                key,
                Number(existing.get(key)?.threshold_value ?? definition.default)
            ])
        );
        for (const rule of normalized.values()) effective[rule.key] = rule.value;

        if (effective['paper.unanimous_reject_avg'] > effective['paper.unanimous_accept_avg']) {
            throw new ValidationError('Unanimous reject average cannot exceed unanimous accept average');
        }
        if (effective['paper.borderline_low'] > effective['paper.borderline_high']) {
            throw new ValidationError('Borderline low cannot exceed borderline high');
        }

        for (const rule of normalized.values()) {
            const old = existing.get(rule.key);
            const oldValue = old ? Number(old.threshold_value) : null;
            const oldEnabled = old?.is_enabled ?? null;
            if (oldValue === rule.value && oldEnabled === rule.enabled) continue;

            await client.query(
                `INSERT INTO alert_rule (edition_id, rule_key, threshold_value, is_enabled)
                 VALUES ($1,$2,$3,$4)
                 ON CONFLICT (edition_id, rule_key) DO UPDATE
                 SET threshold_value = EXCLUDED.threshold_value,
                     is_enabled = EXCLUDED.is_enabled`,
                [editionId, rule.key, rule.value, rule.enabled]
            );
            await client.query(
                `INSERT INTO alert_rule_change (
                    edition_id, rule_key, old_threshold_value, new_threshold_value,
                    old_is_enabled, new_is_enabled, actor_user_id
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                [
                    editionId,
                    rule.key,
                    oldValue,
                    rule.value,
                    oldEnabled,
                    rule.enabled,
                    actorUserId || null
                ]
            );
        }
    });

    return listRules(editionId);
}

async function listHistory(requestedEditionId) {
    const editionId = parseEditionId(requestedEditionId);
    if (await resolveEditionId(editionId) !== editionId) {
        throw new ValidationError('Edition not found in this workspace');
    }
    const { rows } = await db.query(
        `SELECT id, rule_key, old_threshold_value, new_threshold_value,
                old_is_enabled, new_is_enabled, actor_user_id, changed_at
         FROM alert_rule_change
         WHERE edition_id = $1
         ORDER BY changed_at DESC, id DESC
         LIMIT 100`,
        [editionId]
    );
    return rows.map(row => ({
        id: row.id,
        key: row.rule_key,
        oldValue: row.old_threshold_value === null ? null : Number(row.old_threshold_value),
        newValue: Number(row.new_threshold_value),
        oldEnabled: row.old_is_enabled,
        newEnabled: row.new_is_enabled,
        actorUserId: row.actor_user_id,
        changedAt: row.changed_at
    }));
}

module.exports = { listHistory, listRules, updateRules, validateValue };

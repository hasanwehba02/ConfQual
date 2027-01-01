const pool = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { ValidationError } = require('../utils/appError');

const getSettings = asyncHandler(async (req, res) => {
    const result = await pool.query('SELECT is_anonymized, decision_editing_enabled FROM settings LIMIT 1');
    if (result.rows.length === 0) {
        return res.json({ is_anonymized: false, decision_editing_enabled: false });
    }
    res.json(result.rows[0]);
});

const updateSettings = asyncHandler(async (req, res) => {
    const { is_anonymized, decision_editing_enabled } = req.body ?? {};
    for (const value of [is_anonymized, decision_editing_enabled]) {
        if (value !== undefined && typeof value !== 'boolean') throw new ValidationError('Settings must be true or false.');
    }
    // A setting the request leaves out keeps its value: clearing is_anonymized would reveal names.
    const query = `
        INSERT INTO settings (is_anonymized, decision_editing_enabled)
        VALUES (COALESCE($1, false), COALESCE($2, false))
        ON CONFLICT (workspace_id)
        DO UPDATE SET
            is_anonymized = COALESCE($1, settings.is_anonymized),
            decision_editing_enabled = COALESCE($2, settings.decision_editing_enabled)
        RETURNING id;
    `;
    await pool.query(query, [is_anonymized, decision_editing_enabled]);
    require('../utils/dashboardCache').del();
    res.json({ success: true });
});

module.exports = {
    getSettings,
    updateSettings
};

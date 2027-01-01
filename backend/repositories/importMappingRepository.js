const client = require('../config/database');

async function listMappingNames(workspaceId) {
    const { rows } = await client.query('SELECT name FROM saved_import_mapping WHERE workspace_id = $1 ORDER BY name', [workspaceId]);
    return rows.map(({ name }) => name);
}

async function findMapping(workspaceId, name) {
    const { rows } = await client.query(
        'SELECT mapping, workbook_signature FROM saved_import_mapping WHERE workspace_id = $1 AND name = $2', [workspaceId, name]);
    return rows[0] ?? null;
}

// Returns false when the name is taken.
async function saveMapping(workspaceId, name, signature, mapping) {
    const { rowCount } = await client.query(
        `INSERT INTO saved_import_mapping (workspace_id, name, workbook_signature, mapping)
         VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, name) DO NOTHING`, [workspaceId, name, signature, mapping]);
    return rowCount > 0;
}

module.exports = { findMapping, listMappingNames, saveMapping };

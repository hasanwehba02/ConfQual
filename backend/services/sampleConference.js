const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const db = require('../config/database');
const runImporter = require('../importer/runImporter');
const { upsertConfig } = require('../repositories/configurationRepository');
const { AppError } = require('../utils/appError');
const { sampleWorkbook } = require('../utils/sampleWorkbook');

const NAME = 'Sample conference (made-up data)';
const YEARS = [2025, 2026];
const HEADER = 'x-confqual-sample';

async function remove(client, userId) {
    // First the editions, as every other deletion and the background text analysis do.
    await client.query('SELECT 1 FROM edition e JOIN workspace w ON w.id = e.workspace_id WHERE w.sample_for = $1 FOR UPDATE OF e', [userId]);
    await client.query('DELETE FROM workspace WHERE sample_for = $1', [userId]);
}

const removeSample = userId => db.withUnscopedServiceTransaction(client => remove(client, userId));

// Creates the caller's sample, or puts it back to its first state.
async function createSample(userId) {
    const workspaceId = await db.withUnscopedServiceTransaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sample:${userId}`]);
        await remove(client, userId);
        return (await client.query('INSERT INTO workspace (name, sample_for) VALUES ($1, $2) RETURNING id', [NAME, userId])).rows[0].id;
    });
    const directory = await mkdtemp(path.join(os.tmpdir(), 'confqual-sample-'));
    try {
        for (const year of YEARS) {
            const file = path.join(directory, `${year}.xlsx`);
            await sampleWorkbook(year).xlsx.writeFile(file);
            await db.withWorkspace(workspaceId, async () => {
                const { editionId } = await runImporter(file, { name: NAME, shortName: 'SAMPLE', year });
                await upsertConfig(editionId, { nb_reviewers: 3 });
            });
        }
    } catch (error) {
        await db.withUnscopedServiceTransaction(client => client.query('DELETE FROM workspace WHERE id = $1', [workspaceId]));
        throw error;
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

// Runs after the person's real access was checked. With the header, the request sees only their
// own sample. Their role stays the same, except that nobody is an administrator there.
async function useSample(req, res, next) {
    if (req.get(HEADER) !== '1' || req.supportAccess || req.path === '/sample-conference') return next();
    try {
        const id = await db.withUnscopedServiceTransaction(async client =>
            (await client.query('SELECT id FROM workspace WHERE sample_for = $1', [req.user.sub])).rows[0]?.id);
        if (!id) return res.status(404).json({ error: 'The sample conference is gone.', code: 'sample_missing' });
        // Real data must not end up in a workspace that is thrown away.
        if (req.method === 'POST' && /^\/(preview-import|import-mappings|process-conference)\b/.test(req.path)) {
            throw new AppError('Leave the sample conference before importing your own data.', 409);
        }
        req.workspaceId = id;
        if (req.workspaceRole === 'admin') req.workspaceRole = 'chair';
        return db.withWorkspace(id, () => next());
    } catch (error) {
        return next(error);
    }
}

module.exports = { createSample, removeSample, useSample };

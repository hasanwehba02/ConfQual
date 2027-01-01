import assert from 'node:assert/strict';
import test from 'node:test';
import db from '../config/database.js';

const skip = process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL';

test('losing the connection of an open transaction fails only that transaction', { skip }, async t => {
    t.after(() => db.end());
    t.mock.method(console, 'error', () => {});
    await assert.rejects(db.withTransaction(async client => {
        const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid');
        // Idle inside the transaction, as during an import, when the server goes away.
        const lost = new Promise(resolve => client.once('end', resolve));
        const other = await db.connect();
        await other.query('SELECT pg_terminate_backend($1)', [pid]);
        other.release();
        await lost;
        await client.query('SELECT 1');
    }));
    assert.deepEqual((await db.query('SELECT 1 AS ok')).rows, [{ ok: 1 }]);
});

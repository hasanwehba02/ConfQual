import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';

// A query without good statistics can run for hours. This makes it fail instead.
process.env.PGOPTIONS = '-c statement_timeout=10000';
const { default: db } = await import('../config/database.js');
const { default: sample } = await import('../services/sampleConference.js');
const { default: analytics } = await import('../services/analyticsService.js');

after(() => db.end());

test('analytics are quick right after an import, before the database has statistics about it', { skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' }, async t => {
    const people = [randomUUID(), randomUUID()];
    t.after(() => db.query('DELETE FROM workspace WHERE sample_for = ANY($1::uuid[])', [people]));
    await sample.createSample(people[0]);
    await db.query('ANALYZE'); // the statistics now describe the first import only
    await sample.createSample(people[1]);
    const { rows: editions } = await db.query('SELECT w.id AS workspace, e.id FROM workspace w JOIN edition e ON e.workspace_id = w.id WHERE w.sample_for = $1', [people[1]]);
    assert.ok(editions.length);
    for (const { workspace, id } of editions) {
        await db.withWorkspace(workspace, async () => {
            assert.ok(await analytics.getDashboardData(id));
            assert.ok(await analytics.getAlerts(null, id));
            assert.ok(await analytics.getReviewers({ editionId: id }));
        });
    }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import statusModule from '../services/importStatusStore.js';

const { ImportCancelledError, ImportStatusStore } = statusModule;

test('restart recovery looks for expired progress within the requested workspace', async () => {
    const calls = [];
    const database = {
        async query(sql, parameters) {
            calls.push({ sql, parameters });
            return { rows: [] };
        }
    };
    const store = new ImportStatusStore(database);

    await store.recover('workspace-alice');
    await store.recover('workspace-alice');
    await store.recover('workspace-bob');

    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(call => call.parameters[0]), ['workspace-alice', 'workspace-alice', 'workspace-bob']);
    assert.ok(calls.every(call => /workspace_id = \$1/.test(call.sql)));
    assert.ok(calls.every(call => /updated_at < now\(\) - interval '90 seconds'/.test(call.sql)));
});

test('public import history exposes provenance and reconciliation without worker internals', () => {
    const store = new ImportStatusStore({});
    const result = store.publicStatus({
        id: 17, status: 'done', stage: 'Complete', source_name: 'conference.xlsx',
        source_sha256: 'a'.repeat(64), source_format: 'easychair-xlsx',
        requested_metadata: { name: 'Example', year: 2026 }, edition_id: 9,
        reconciliation: { totals: { papers: 2 }, authors: { rows: 3 } }, error: null,
        created_at: 'created', started_at: 'started', finished_at: 'finished', updated_at: 'updated',
        worker_id: 'private-worker'
    });

    assert.equal(result.id, '17');
    assert.deepEqual(result.authorSummary, { rows: 3 });
    assert.equal(result.workerId, undefined);
    assert.equal(result.sourceName, 'conference.xlsx');
});

test('cancelled in-process imports fail at the next checkpoint', () => {
    const store = new ImportStatusStore({});
    const controller = new AbortController();
    store.controllers.set('4', controller);
    controller.abort();

    assert.throws(() => store.throwIfCancelled('4'), ImportCancelledError);
});

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import appModule from '../app.js';
import db from '../config/database.js';

const options = { skip: !process.env.DATABASE_URL };
after(() => db.end());

// Runs a callback as the route of one GET request in a workspace.
const request = (workspace, callback, method = 'GET') => {
    const res = new EventEmitter();
    return { res, done: db.withWorkspace(workspace, () => new Promise((resolve, reject) =>
        db.withRememberedReads({ method }, res, () => callback().then(resolve, reject)))) };
};
const clock = async () => (await db.query('SELECT clock_timestamp()::text AS now')).rows[0].now;

test('one request asks the database a question once, and nobody else sees the answer', options, async () => {
    const [mine, other] = [randomUUID(), randomUUID()];
    const { res, done } = request(mine, async () => {
        const [first, second] = await Promise.all([clock(), clock()]);
        assert.equal(first, second);
        const { rows } = await db.query('SELECT 1 AS n, ARRAY[1, 2] AS list');
        rows[0].n = 9;
        rows[0].list.push(3);
        assert.deepEqual((await db.query('SELECT 1 AS n, ARRAY[1, 2] AS list')).rows, [{ n: 1, list: [1, 2] }], 'callers get their own rows');
        await assert.rejects(db.query('SELECT 1 / 0'));
        await assert.rejects(db.query('SELECT 1 / 0'));
        assert.notEqual(await db.withWorkspace(other, clock), first, 'another workspace');
        const scope = "SELECT current_setting('app.current_workspace_id') AS id, current_user AS role";
        assert.deepEqual((await db.query(scope)).rows, [{ id: mine, role: 'confqual_app' }]);
        assert.deepEqual((await db.withWorkspace(other, () => db.query(scope))).rows, [{ id: other, role: 'confqual_app' }]);
        return first;
    });
    const first = await done;
    assert.notEqual(await request(mine, clock).done, first, 'the next request');
    res.emit('close');
    const { done: post } = request(mine, async () => assert.notEqual(await clock(), await clock()), 'POST');
    await post;
    // Work that outlives its request reads fresh data.
    const late = request(mine, async () => {
        const before = await clock();
        late.res.emit('close');
        assert.notEqual(await clock(), before);
    });
    await late.done;
});

test('a write in a request is seen by its next read, and the scope ends with each query', options, async () => {
    const workspace = randomUUID();
    await db.query("INSERT INTO workspace (id, name) VALUES ($1, 'Synthetic speed test')", [workspace]);
    try {
        const count = async () => (await db.query('SELECT count(*)::int AS n FROM conference_series')).rows[0].n;
        await request(workspace, async () => {
            assert.equal(await count(), 0);
            await db.query("INSERT INTO conference_series (name) VALUES ('One')");
            assert.equal(await count(), 1);
            await db.withTransaction(client => client.query("INSERT INTO conference_series (name) VALUES ('Two')"));
            assert.equal(await count(), 2);
        }).done;
        const { rows: [left] } = await db.query("SELECT COALESCE(current_setting('app.current_workspace_id', true), '') AS id, current_user <> 'confqual_app' AS owner");
        assert.deepEqual(left, { id: '', owner: true });
        await assert.rejects(db.withWorkspace("x', true); DROP TABLE workspace; --", count));
        assert.equal((await db.query('SELECT 1 FROM workspace WHERE id = $1', [workspace])).rowCount, 1);
    } finally {
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
    }
});

test('pages and libraries are compressed, sign-in answers are not', async t => {
    const server = appModule.createApp().listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise(resolve => server.once('listening', resolve));
    const get = path => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { 'accept-encoding': 'gzip' } });
    const [page, library, config] = await Promise.all(['/', '/vendor/chart.umd.js', '/api/auth/config'].map(get));
    assert.equal(page.headers.get('content-encoding'), 'gzip');
    assert.deepEqual([library.status, library.headers.get('content-encoding'), library.headers.get('cache-control')], [200, 'gzip', 'public, max-age=86400']);
    assert.equal(config.headers.get('content-encoding'), null);
});

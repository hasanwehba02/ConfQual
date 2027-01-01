import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import appModule from '../app.js';
import db from '../config/database.js';

const options = { skip: !process.env.DATABASE_URL };
after(() => db.end());

test('a sample conference is useful, separate from real data, and can be reset and removed', options, async t => {
    const workspace = randomUUID();
    const [user, colleague] = [randomUUID(), randomUUID()];
    await db.query("INSERT INTO workspace (id, name) VALUES ($1, 'Synthetic real workspace')", [workspace]);
    const app = appModule.createApp({
        authMiddleware(req, _res, next) { req.user = { sub: req.get('x-test-user') || user }; req.authUser = { id: req.user.sub }; next(); },
        workspaceMiddleware(req, _res, next) {
            req.workspaceId = workspace;
            req.workspaceRole = req.get('x-test-role') || 'admin';
            db.withWorkspace(workspace, next);
        },
        privilegedMfaMiddleware(_req, _res, next) { next(); }
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1 OR sample_for = ANY ($2::uuid[])', [workspace, [user, colleague]]);
    });
    const call = async (method, path, { sample = true, headers = {}, body } = {}) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/analytics${path}`, {
            method, headers: { ...(sample ? { 'x-confqual-sample': '1' } : {}), 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body)
        });
        return { status: response.status, body: await response.json().catch(() => null) };
    };
    const editions = async sample => (await call('GET', '/conferences', { sample })).body;

    assert.deepEqual((await call('GET', '/conferences')).body.code, 'sample_missing');
    assert.equal((await call('POST', '/sample-conference', { headers: { 'x-test-role': 'viewer' } })).status, 403);
    assert.equal((await call('POST', '/sample-conference', { sample: false })).status, 201);

    const found = await editions(true);
    assert.deepEqual(found.map(edition => edition.year).sort(), [2025, 2026]);
    assert.ok(found.every(edition => /Sample conference/.test(edition.name || edition.conference_name)));
    assert.deepEqual(await editions(false), [], 'the real workspace stays empty');
    assert.equal((await call('GET', '/conferences', { headers: { 'x-test-user': colleague } })).status, 404, 'nobody else has it');

    const latest = found.find(edition => edition.year === 2026).id;
    const { body: dashboard } = await call('GET', `/dashboard?conferenceId=${latest}`);
    assert.equal(dashboard.papers.totalCount > 30, true);
    const titles = dashboard.alerts.map(alert => alert.title).join('\n');
    assert.match(titles, /COI Violation/);
    assert.ok(dashboard.alerts.length >= 4, titles);
    assert.ok(dashboard.systemAnalytics.scorecard.coverage.score < 100, 'some papers miss reviews');
    assert.ok(dashboard.reviewers.items.some(row => row.calibration_index < -1), 'one harsh reviewer');
    const addresses = JSON.stringify(dashboard).match(/[\w.+-]+@[\w.-]+/g) || [];
    assert.deepEqual(addresses.filter(address => !address.endsWith('@example.test')), []);

    for (const path of ['/preview-import', '/process-conference', '/import-mappings']) assert.equal((await call('POST', path)).status, 409, path);
    assert.equal((await call('POST', '/reset')).status, 403, 'nobody is an administrator in the sample');
    assert.equal((await call('POST', '/notes', { body: { text: 'mine', editionNoteId: latest, editionId: latest } })).status, 200);
    assert.equal((await call('POST', '/sample-conference')).status, 201);
    const again = await editions(true);
    assert.equal(again.length, 2);
    assert.deepEqual((await call('GET', `/notes?editionId=${again[0].id}`)).body, [], 'a reset starts over');
    assert.equal((await call('DELETE', '/sample-conference')).status, 204);
    assert.equal((await call('GET', '/conferences')).status, 404);
    assert.equal((await db.query('SELECT 1 FROM workspace WHERE id = $1', [workspace])).rowCount, 1);
});

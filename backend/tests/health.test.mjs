import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import health from '../routes/healthRoutes.js';
import appModule from '../app.js';

async function serve(t, app) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
}
const read = async (base, options) => {
    const response = await fetch(`${base}/health`, options);
    return [response.status, await response.text(), response.headers.get('cache-control')];
};
const ok = [200, 'ok', 'no-store'];
const down = [503, 'unavailable', 'no-store'];

test('the health page shares one database check, caches it briefly, and never waits long', async t => {
    let calls = 0;
    let answer = () => new Promise(resolve => setTimeout(resolve, 20));
    const base = await serve(t, express().get('/health', health.createHealthCheck(() => { calls += 1; return answer(); }, { timeout: 50, cacheFor: 100 })));
    const burst = await Promise.all(Array.from({ length: 50 }, () => read(base)));
    assert.deepEqual([calls, new Set(burst.map(String)).size, burst[0]], [1, 1, ok]);
    assert.deepEqual(await read(base), ok);
    assert.deepEqual(await read(base, { headers: { 'If-None-Match': '*' } }), ok);
    assert.equal(calls, 1, 'cached');

    const pause = () => new Promise(resolve => setTimeout(resolve, 130));
    answer = () => Promise.reject(new Error('SECRET-HOST refused'));
    await pause();
    assert.deepEqual(await read(base), down);

    // A database that never answers holds one check, however often the page is asked.
    let release;
    answer = () => new Promise(resolve => { release = resolve; });
    calls = 0;
    for (let i = 0; i < 3; i++) {
        await pause();
        assert.deepEqual(await read(base), down);
    }
    assert.equal(calls, 1);
    release();
    answer = () => Promise.resolve();
    await pause();
    assert.deepEqual(await read(base), ok, 'it recovers');
});

test('the application answers the health page without sign-in and outside the request limit', async t => {
    const refuse = (_req, res) => res.status(401).end();
    const base = await serve(t, appModule.createApp({ authMiddleware: refuse, workspaceMiddleware: refuse }));
    const remaining = async () => /r=(\d+)/.exec((await fetch(`${base}/api/auth/context`, { headers: { authorization: 'Bearer one' } })).headers.get('ratelimit'))[1];
    const before = Number(await remaining());
    for (let i = 0; i < 5; i++) assert.ok([200, 503].includes((await read(base))[0]));
    assert.equal(Number(await remaining()), before - 1);
    assert.equal((await fetch(`${base}/health`, { method: 'POST' })).status, 404);
});

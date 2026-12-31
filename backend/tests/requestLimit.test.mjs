import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import appModule from '../app.js';
import db from '../config/database.js';

after(() => db.end());

async function start(t) {
    const server = appModule.createApp({
        authMiddleware: (req, res) => req.get('authorization')?.startsWith('Bearer good')
            ? res.json({ ok: true })
            : res.status(401).json({ error: 'Invalid or expired session' })
    }).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise(resolve => server.once('listening', resolve));
    return async token => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/context`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
        await response.arrayBuffer();
        return response;
    };
}

test('people behind one address each have their own request limit', async t => {
    const get = await start(t);
    for (let n = 0; n < 500; n++) assert.equal((await get('good-1')).status, 200);
    assert.equal((await get('good-1')).status, 429);
    for (let person = 2; person < 40; person++) assert.equal((await get(`good-${person}`)).status, 200);
});

test('an address that keeps sending refused tokens is stopped', async t => {
    const get = await start(t);
    for (let n = 0; n < 500; n++) assert.equal((await get(n % 2 ? `bad-${n}` : null)).status, 401);
    const stopped = await get('another');
    assert.equal(stopped.status, 429);
    assert.ok(Number(stopped.headers.get('retry-after')) > 0);
});

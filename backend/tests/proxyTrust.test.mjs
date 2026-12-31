import test from 'node:test';
import assert from 'node:assert/strict';
import appModule from '../app.js';

test('proxy headers are trusted only for loopback or one explicit address or subnet', () => {
    const original = process.env.CONFQUAL_TRUST_PROXY;
    const originalDyno = process.env.DYNO;
    try {
        delete process.env.CONFQUAL_TRUST_PROXY;
        delete process.env.DYNO;
        assert.equal(appModule.createApp().get('trust proxy'), false);
        process.env.CONFQUAL_TRUST_PROXY = 'loopback';
        assert.equal(appModule.createApp().get('trust proxy'), 'loopback');
        process.env.CONFQUAL_TRUST_PROXY = 'true';
        assert.equal(appModule.createApp().get('trust proxy'), false);
        for (const proxy of ['10.0.1.5', '172.18.0.0/16', '10.0.0.0/8', 'fd12:3456::/48']) {
            process.env.CONFQUAL_TRUST_PROXY = proxy;
            assert.equal(appModule.createApp().get('trust proxy'), proxy);
        }
        for (const proxy of ['*', '1', '0.0.0.0/0', '128.0.0.0/1', '10.0.0.0/33', '10.0.0.0/', '::/0', '::ffff:0:0/96', '0064::/8',
            'uniquelocal', '10.0.0.1, 10.0.0.2', 'proxy.example.test']) {
            process.env.CONFQUAL_TRUST_PROXY = proxy;
            assert.equal(appModule.createApp().get('trust proxy'), false, proxy);
        }
        process.env.DYNO = 'web.1';
        assert.equal(appModule.createApp().get('trust proxy'), 1);
    } finally {
        if (original === undefined) delete process.env.CONFQUAL_TRUST_PROXY;
        else process.env.CONFQUAL_TRUST_PROXY = original;
        if (originalDyno === undefined) delete process.env.DYNO;
        else process.env.DYNO = originalDyno;
    }
});

test('refused sign-ins are counted for each client behind a trusted proxy, and others cannot forge an address', async t => {
    const original = process.env.CONFQUAL_TRUST_PROXY;
    t.after(() => { if (original === undefined) delete process.env.CONFQUAL_TRUST_PROXY; else process.env.CONFQUAL_TRUST_PROXY = original; });
    const afterManyRefusals = async proxy => {
        process.env.CONFQUAL_TRUST_PROXY = proxy;
        const server = appModule.createApp({ authMiddleware: (_req, res) => res.status(401).end() }).listen(0, '127.0.0.1');
        t.after(() => server.close());
        await new Promise(resolve => server.once('listening', resolve));
        const send = client => fetch(`http://127.0.0.1:${server.address().port}/api/auth/context`, { headers: { 'X-Forwarded-For': client } }).then(response => response.status);
        for (let n = 0; n < 500; n++) await send('203.0.113.1');
        return [await send('203.0.113.1'), await send('203.0.113.2')];
    };
    assert.deepEqual(await afterManyRefusals('127.0.0.0/8'), [429, 401]);
    assert.deepEqual(await afterManyRefusals('10.0.0.0/8'), [429, 429]);
});

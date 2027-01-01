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

test('clients behind a trusted proxy subnet have separate rate limits, and others cannot forge an address', async t => {
    const original = process.env.CONFQUAL_TRUST_PROXY;
    t.after(() => { if (original === undefined) delete process.env.CONFQUAL_TRUST_PROXY; else process.env.CONFQUAL_TRUST_PROXY = original; });
    const remaining = async (proxy, clients) => {
        process.env.CONFQUAL_TRUST_PROXY = proxy;
        const server = appModule.createApp().listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        const seen = [];
        for (const client of clients) {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/config`, { headers: { 'X-Forwarded-For': client } });
            seen.push(Number(response.headers.get('ratelimit').match(/r=(\d+)/)[1]));
        }
        await new Promise(resolve => server.close(resolve));
        return seen;
    };
    const clients = ['203.0.113.1', '203.0.113.2', '203.0.113.1'];
    assert.deepEqual(await remaining('127.0.0.0/8', clients), [499, 499, 498]);
    assert.deepEqual(await remaining('10.0.0.0/8', clients), [499, 498, 497]);
});

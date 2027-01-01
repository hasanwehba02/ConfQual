import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createPageRouter } from '../routes/pageRoutes.js';

async function serve(t, options) {
    const app = express().use(createPageRouter(options));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return path => fetch(`http://127.0.0.1:${server.address().port}${path}`);
}

test('a released page names every file by release, and all of them exist and may be kept', async t => {
    const get = await serve(t, { versioned: true });
    for (const page of ['/', '/login.html', '/mfa.html', '/forgot-password.html', '/reset-password.html']) {
        const response = await get(page);
        assert.equal(response.headers.get('cache-control'), 'no-cache');
        const html = await response.text();
        const files = [...html.matchAll(/(?:src|href)="(\/v\/[^"]+)"/g)].map(match => match[1]);
        assert.ok(files.some(file => file.endsWith('.js')) && files.some(file => file.endsWith('/style.css')), page);
        assert.ok(!/(src|href)="\/?(js|vendor)\//.test(html), page);
        for (const file of new Set(files)) {
            const asset = await get(file);
            assert.equal(asset.status, 200, file);
            assert.match(asset.headers.get('cache-control'), /immutable/);
            // Nothing is found late: each import is on the list the page gives the browser.
            if (/\/js\/[^/]+$/.test(file)) {
                for (const [, name] of (await asset.text()).matchAll(/^(?:import|export)\b[^'"]*['"]\.\/([\w.-]+)['"]/gm)) {
                    assert.ok(files.includes(new URL(name, `http://x${file}`).pathname), `${file} imports ${name}`);
                }
            }
        }
    }
    const old = await get('/v/0000000000000000/js/main.js');
    assert.deepEqual([old.status, old.headers.get('cache-control')], [200, 'no-store']);
    const version = (await (await get('/')).text()).match(/\/v\/(\w+)\//)[1];
    const missing = await get(`/v/${version}/js/missing.js`);
    assert.deepEqual([missing.status, missing.headers.get('cache-control')], [404, 'no-store']);
    assert.equal((await get(`/v/${version}/..%2f..%2fpackage.json`)).ok, false);
});

test('during development files are checked on every load', async t => {
    const get = await serve(t, { versioned: false });
    assert.ok(!(await (await get('/login.html')).text()).includes('/v/'));
    assert.match((await get('/js/main.js')).headers.get('cache-control'), /max-age=0/);
});

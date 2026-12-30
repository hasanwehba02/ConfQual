import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, writeFile, access, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { processUpload, previewUpload, saveImportMapping } = require('../controllers/analyticsController');
const { errorHandler } = require('../middleware/errorHandler');

async function expectRemoved(filePath) {
    await assert.rejects(access(filePath), { code: 'ENOENT' });
}

function failingRequest(filePath, property) {
    const failure = new Error(`${property} failed`);
    return {
        failure,
        req: {
            file: { path: filePath },
            body: { get [property]() { throw failure; } },
            workspaceId: 'test-workspace'
        }
    };
}

test('an accepted upload is removed when import setup fails', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'confqual-upload-test-'));
    const filePath = path.join(directory, 'workbook.xlsx');
    await writeFile(filePath, 'private workbook');
    const failure = new Error('setup failed');
    let forwarded;
    const req = {
        file: { path: filePath },
        body: { get conferenceName() { throw failure; } },
        workspaceId: 'test-workspace'
    };

    try {
        await processUpload(req, {}, (error) => { forwarded = error; });
        assert.equal(forwarded, failure);
        await expectRemoved(filePath);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('preview and mapping-save failures remove accepted uploads', async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'confqual-upload-test-'));
    try {
        for (const [handler, property] of [[previewUpload, 'mapping'], [saveImportMapping, 'name']]) {
            await t.test(property, async () => {
                const filePath = path.join(directory, `${property}.xlsx`);
                await writeFile(filePath, 'private workbook');
                const { req, failure } = failingRequest(filePath, property);
                let forwarded;
                await handler(req, {}, (error) => { forwarded = error; });
                assert.equal(forwarded, failure);
                await expectRemoved(filePath);
            });
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('the central error path removes an upload rejected by middleware', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'confqual-upload-test-'));
    const filePath = path.join(directory, 'rejected.xlsx');
    await writeFile(filePath, 'private workbook');
    const res = { status() { return this; }, json() {} };
    try {
        await errorHandler({ name: 'MulterError' }, { file: { path: filePath }, method: 'POST' }, res, () => {});
        await expectRemoved(filePath);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('uploads are stored where other local users cannot read them, and a crash does not keep them', async () => {
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'confqual-upload-test-'));
    try {
        await chmod(temporary, 0o777);
        // One directory left by a process that died yesterday, one in use by another process.
        const [left, busy] = ['confqual-uploads-left', 'confqual-uploads-busy'].map(name => path.join(temporary, name));
        for (const directory of [left, busy]) {
            await mkdir(directory);
            await writeFile(path.join(directory, 'upload'), 'private workbook');
        }
        const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
        await utimes(left, old, old);

        const script = `
            const express = require('express');
            const fs = require('node:fs');
            const path = require('node:path');
            const app = express();
            app.post('/', require('./middleware/workbookUpload'), (req, res) => {
                const mode = file => (fs.statSync(file).mode & 0o777).toString(8);
                res.json({ directory: mode(path.dirname(req.file.path)), bytes: req.file.size });
            });
            const server = app.listen(0, '127.0.0.1', async () => {
                // A cleanup of the temporary directory must not break the next upload.
                for (const name of fs.readdirSync(process.env.TMPDIR)) {
                    if (!name.endsWith('busy')) fs.rmSync(path.join(process.env.TMPDIR, name), { recursive: true });
                }
                const body = new FormData();
                body.append('excelFile', new Blob(['private'], {
                    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'a.xlsx');
                console.log(await (await fetch('http://127.0.0.1:' + server.address().port, { method: 'POST', body })).text());
                process.exit();
            });`;
        const run = spawnSync(process.execPath, ['-e', script], {
            cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', env: { ...process.env, TMPDIR: temporary } });
        assert.equal(run.status, 0, run.stderr);
        assert.deepEqual(JSON.parse(run.stdout), { directory: '700', bytes: 7 });
        assert.deepEqual(await readdir(temporary), ['confqual-uploads-busy'], 'only the directory still in use is left');
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
});

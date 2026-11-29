import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, access, rm } from 'node:fs/promises';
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

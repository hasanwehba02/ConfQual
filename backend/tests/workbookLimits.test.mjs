import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ExcelJS from 'exceljs';
import workbookLimits from '../importer/workbookLimits.js';

const { limits, readBoundedWorkbook } = workbookLimits;

test('the workbook reader preserves a normal XLSX and enforces file, expansion, and worksheet budgets', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'confqual-workbook-limits-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, 'example.xlsx');
    const source = new ExcelJS.Workbook();
    const sheet = source.addWorksheet('Submissions');
    sheet.addRows([['#', 'Title'], [1, 'An example submission']]);
    sheet.getCell('B6').value = 'An ordinary note below the data';
    await source.xlsx.writeFile(file);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await readBoundedWorkbook(file));
    assert.equal(workbook.getWorksheet('Submissions').getCell('B2').value, 'An example submission');

    for (const [limit, cap, error] of [
        ['fileBytes', 100, /uploaded file size limit/],
        ['parts', 2, /ZIP entry count limit/],
        ['partBytes', 100, /expanded workbook size limit/],
        ['expandedBytes', 2000, /expanded workbook size limit/],
        ['sheetRows', 5, /worksheet row count or numbering limit/],
        ['columns', 1, /worksheet dimensions limit/],
        ['cells', 3, /workbook cell count limit/]
    ]) {
        await t.test(limit, () => assert.rejects(readBoundedWorkbook(file, { ...limits, [limit]: cap }), error));
    }
});

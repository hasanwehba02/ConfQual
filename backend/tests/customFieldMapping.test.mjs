import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import mapping from '../importer/workbookMapping.js';

const field = (column, name, type) => ({ column, name, type, visibility: 'chairs' });
const choices = [field(3, 'Track', 'text'), field(4, 'Weight', 'number'), field(5, 'Artifact', 'boolean')];

function workbook() {
    const book = new ExcelJS.Workbook();
    book.addWorksheet('Submissions').addRows([
        ['#', 'Title', 'Track', 'Weight', 'Artifact'], [1, 'One', 'Tools', '0', 'No'],
        [2, 'Two', null, '1.2e2', '✔'], [1, 'Duplicate', 'Bogus', 'invalid', 'invalid']
    ]);
    return book;
}

test('custom fields preserve typed values, skip blanks and ignore excluded papers', () => {
    const layout = mapping.inspectWorkbook(workbook(), mapping.parseMapping(JSON.stringify({ customFields: choices })));
    assert.equal(layout.preview.canImport, true);
    assert.deepEqual(layout.preview.mapping.customFields, choices);
    assert.deepEqual(layout.customFields.map(f => f.paperValues), [{ 1: 'Tools' }, { 1: 0, 2: 120 }, { 1: false, 2: true }]);
    assert.equal(mapping.inspectWorkbook(workbook()).preview.mapping.customFields, undefined);
});

test('invalid custom cells block the import with row and field guidance', () => {
    const book = workbook();
    book.getWorksheet(1).getCell('D2').value = 'no';
    const { preview } = mapping.inspectWorkbook(book, { customFields: choices });
    assert.equal(preview.canImport, false);
    assert.match(preview.sheets[0].issues.join(' '), /Weight.*row 2/i);
});

test('reject malformed, ambiguous and duplicate definitions', () => {
    for (const fields of [[field(3, ' ', 'text')], [field(3, 'Title', 'array')], [{...choices[0], visibility: 'all'}],
        [choices[0], field(4, 'track', 'number')], [choices[0], field(3, 'Area', 'text')]]) {
        assert.throws(() => mapping.parseMapping(JSON.stringify({ customFields: fields })));
    }
    for (const column of [1, 2, 6]) {
        assert.equal(mapping.inspectWorkbook(workbook(), { customFields: [field(column, 'Test', 'text')] }).preview.canImport, false);
    }
});

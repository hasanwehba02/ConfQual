const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const workbookReader = require('../importer/workbookReader');
const researchers = require('../repositories/researcherRepository');
const participants = require('../repositories/participantRepository');
const papers = require('../repositories/paperRepository');
const paperAuthors = require('../repositories/paperAuthorRepository');

test('author import reconciles linked, duplicate, and skipped rows', async (t) => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Authors');
    sheet.addRow(['Submission #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Person #']);
    sheet.addRow([42, 'Valid', 'Author', 'valid@example.com', 'US', 'Example', 7]);
    sheet.addRow([42, 'Missing', 'Person', 'missing@example.com', 'US', 'Example', null]);
    sheet.addRow([42, 'Missing', 'Researcher', 'unresolved@example.com', 'US', 'Example', 8]);
    sheet.addRow([42, 'Valid', 'Author', 'valid@example.com', 'US', 'Example', 7]);
    sheet.addRow([99, 'Unknown', 'Submission', 'valid@example.com', 'US', 'Example', 7]);
    sheet.addRow([]);
    sheet.addRow([null, 'Missing', 'Submission', 'valid@example.com', 'US', 'Example', 7]);

    t.mock.method(workbookReader, 'readWorkbook', async () => workbook);
    t.mock.method(papers, 'getIdMap', async () => ({ 42: 10 }));
    t.mock.method(researchers, 'bulkFindOrCreateResearchers', async () => new Map([[0, { id: 12 }]]));
    t.mock.method(participants, 'bulkFindOrCreateParticipants', async (items) => new Map([[items[0].externalPersonId, { id: 20, researcher_id: 12 }]]));
    t.mock.method(participants, 'bulkCreateAuthorParticipants', async () => 1);
    const saveRelations = t.mock.method(paperAuthors, 'bulkCreatePaperAuthors', async () => 1);
    const incomplete = t.mock.method(papers, 'markConflictsIncomplete', async () => {});
    t.mock.method(console, 'log', () => {});
    const importAuthors = require('../importer/importers/authorImporter');

    const summary = await importAuthors({ id: 1 });

    assert.deepEqual(saveRelations.mock.calls[0].arguments[0], [
        { paperId: 10, participantId: 20, authorOrder: 1, corresponding: false },
        { paperId: 10, participantId: 20, authorOrder: 4, corresponding: false }
    ]);
    const [editionId, sheetName, dropped] = incomplete.mock.calls[0].arguments;
    assert.deepEqual([editionId, sheetName], [1, 'Authors']);
    assert.deepEqual(dropped.map(row => [row.rowNumber, row.paperId]).sort(), [[3, 10], [4, 10], [8, undefined]], 'dropped author rows are recorded');
    assert.deepEqual(summary, {
        rows: 7,
        linksAdded: 1,
        duplicateLinks: 1,
        skipped: {
            blankRow: 1,
            missingSubmissionId: 1,
            missingPersonId: 1,
            unknownSubmission: 1,
            conflictingPersonNumber: 0,
            unresolvedParticipant: 1
        }
    });
});

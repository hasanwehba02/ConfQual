const importPaperParticipantRows = require("../importPaperParticipantRows");
const { readWorkbook } = require("../workbookReader");
const { findWorksheet, getHeaderMap } = require("../../utils/excelHelper");
const mapConflict = require("../mappers/conflictMapper");
const paperRepository = require("../../repositories/paperRepository");
const conflictRepository = require("../../repositories/conflictRepository");

async function importConflictsForSheet(sheet, edition, context = {}) {
    if (!sheet) return;
    const headerMap = getHeaderMap(sheet);
    const { imported, skipped, unmatchedPaperIds } = await importPaperParticipantRows(
        sheet, edition.id, context, row => mapConflict(row, headerMap), conflictRepository.bulkCreateConflicts, 1
    );
    await paperRepository.markConflictsIncomplete(unmatchedPaperIds);
    console.log(`Imported conflicts: ${imported}`);
    console.log(`Skipped conflict rows: ${skipped}`);
}

async function importConflicts(edition, context = {}) {
    const workbook = await readWorkbook();
    const candidateSheets = [
        "Conflicts of interest", "Conflicts of interests", "Conflicts_of_interest",
        "Conflicts", "conflicts", "Conflict", "conflict"
    ];
    const sheet = findWorksheet(workbook, candidateSheets);
    if (sheet) {
        await importConflictsForSheet(sheet, edition, context);
        console.log('Conflicts imported successfully.\n');
    } else {
        console.log("No conflicts sheet found. Skipping.\n");
    }
}

module.exports = importConflicts;

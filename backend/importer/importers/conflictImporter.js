const importPaperParticipantRows = require("../importPaperParticipantRows");
const { readWorkbook } = require("../workbookReader");
const { findWorksheet, getHeaderMap } = require("../../utils/excelHelper");
const mapConflict = require("../mappers/conflictMapper");
const paperRepository = require("../../repositories/paperRepository");
const conflictRepository = require("../../repositories/conflictRepository");

async function importConflictsForSheet(sheet, edition, context = {}) {
    if (!sheet) return;
    const headerMap = getHeaderMap(sheet);
    const { counts, unmatchedRows } = await importPaperParticipantRows(
        sheet, edition.id, context, row => mapConflict(row, headerMap), conflictRepository.bulkCreateConflicts, 1
    );
    await paperRepository.markConflictsIncomplete(edition.id, sheet.name, unmatchedRows);
    console.log(`Imported conflicts: ${counts.stored}`);
    console.log(`Skipped conflict rows: ${counts.skipped}`);
    return { conflicts: counts };
}

async function importConflicts(edition, context = {}) {
    const workbook = await readWorkbook();
    const candidateSheets = [
        "Conflicts of interest", "Conflicts of interests", "Conflicts_of_interest",
        "Conflicts", "conflicts", "Conflict", "conflict"
    ];
    const sheet = findWorksheet(workbook, candidateSheets);
    if (sheet) {
        const counts = await importConflictsForSheet(sheet, edition, context);
        console.log('Conflicts imported successfully.\n');
        return counts;
    }
    console.log("No conflicts sheet found. Skipping.\n");
}

module.exports = importConflicts;

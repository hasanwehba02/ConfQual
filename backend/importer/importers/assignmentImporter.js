const importPaperParticipantRows = require("../importPaperParticipantRows");
const { readWorkbook } = require("../workbookReader");
const { findWorksheet } = require("../../utils/excelHelper");
const mapAssignment = require("../mappers/assignmentMapper");
const assignmentRepository = require("../../repositories/assignmentRepository");

async function importAssignmentsForSheet(sheet, edition, context = {}) {
    if (!sheet) return;
    const { imported, skipped } = await importPaperParticipantRows(
        sheet, edition.id, context, mapAssignment, assignmentRepository.bulkCreateAssignments, 1, []
    );
    console.log(`Imported assignments: ${imported}, skipped: ${skipped}`);
}

async function importAssignments(edition, context = {}) {
    const workbook = await readWorkbook();
    const candidateSheets = [
        "Submission assignment", "Submission assignments", "Submission_assignment",
        "Assignments", "assignments", "Assignment", "assignment"
    ];
    const sheet = findWorksheet(workbook, candidateSheets);
    if (sheet) {
        await importAssignmentsForSheet(sheet, edition, context);
        console.log('Assignments imported successfully.\n');
    } else {
        console.log("No assignments sheet found. Skipping.\n");
    }
}

module.exports = importAssignments;

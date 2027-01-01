const importPaperParticipantRows = require("../importPaperParticipantRows");
const { readWorkbook } = require("../workbookReader");
const mapComment = require("../mappers/commentMapper");
const commentRepository = require("../../repositories/commentRepository");

async function importCommentsForSheet(workbook, sheetName, edition, context = {}) {
    const sheet = workbook.getWorksheet(sheetName);
    if (!sheet) return;
    const { imported, skipped } = await importPaperParticipantRows(
        sheet, edition.id, context, mapComment, commentRepository.bulkCreateComments, 2, []
    );
    console.log(`Imported comments: ${imported}, skipped: ${skipped}`);
}

async function importComments(edition, context = {}) {
    const workbook = await readWorkbook();
    await importCommentsForSheet(workbook, "Comments", edition, context);
    console.log("Comment imported successfully.\n");
}

module.exports = importComments;

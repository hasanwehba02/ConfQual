const importPaperParticipantRows = require("../importPaperParticipantRows");
const { readWorkbook } = require("../workbookReader");
const { findWorksheet, getHeaderMap } = require("../../utils/excelHelper");
const mapMetaReview = require("../mappers/metaReviewMapper");
const metaReviewRepository = require("../../repositories/metaReviewRepository");

async function importMetaReviewsForSheet(sheet, edition, context = {}) {
    if (!sheet) return;
    const headerMap = getHeaderMap(sheet);
    const { imported, skipped } = await importPaperParticipantRows(
        sheet, edition.id, context, row => mapMetaReview(row, headerMap), metaReviewRepository.bulkCreateMetaReviews, 2
    );
    console.log(`Imported meta-reviews: ${imported}`);
    console.log(`Skipped meta-review rows: ${skipped}`);
}

async function importMetaReviews(edition, context = {}) {
    const workbook = await readWorkbook();
    const candidateSheets = ["Metareviews", "Meta reviews", "meta reviews", "Metareview", "Meta Reviews", "metareviews", "Meta-reviews"];
    const sheet = findWorksheet(workbook, candidateSheets);
    if (sheet) {
        await importMetaReviewsForSheet(sheet, edition, context);
        console.log('Meta-reviews imported successfully.\n');
    } else {
        console.log("No meta-reviews sheet found. Skipping.\n");
    }
}

module.exports = importMetaReviews;

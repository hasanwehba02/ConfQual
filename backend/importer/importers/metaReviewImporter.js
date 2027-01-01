const importPaperParticipantRows = require("../importPaperParticipantRows");
const { readWorkbook } = require("../workbookReader");
const { findWorksheet, getHeaderMap } = require("../../utils/excelHelper");
const mapMetaReview = require("../mappers/metaReviewMapper");
const metaReviewRepository = require("../../repositories/metaReviewRepository");

async function importMetaReviewsForSheet(sheet, edition, context = {}) {
    if (!sheet) return;
    const headerMap = getHeaderMap(sheet);
    const { counts } = await importPaperParticipantRows(
        sheet, edition.id, context, row => mapMetaReview(row, headerMap), metaReviewRepository.bulkCreateMetaReviews, 2
    );
    console.log(`Imported meta-reviews: ${counts.stored}`);
    console.log(`Skipped meta-review rows: ${counts.skipped}`);
    return { metareviews: counts };
}

async function importMetaReviews(edition, context = {}) {
    const workbook = await readWorkbook();
    const candidateSheets = ["Metareviews", "Meta reviews", "meta reviews", "Metareview", "Meta Reviews", "metareviews", "Meta-reviews"];
    const sheet = findWorksheet(workbook, candidateSheets);
    if (sheet) {
        const counts = await importMetaReviewsForSheet(sheet, edition, context);
        console.log('Meta-reviews imported successfully.\n');
        return counts;
    }
    console.log("No meta-reviews sheet found. Skipping.\n");
}

module.exports = importMetaReviews;

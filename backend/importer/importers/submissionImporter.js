const { readWorkbook } = require("../workbookReader");
const mapPaper = require("../mappers/paperMapper");
const paperRepository = require("../../repositories/paperRepository");
const { ImportFormatError } = require("../../utils/appError");
const { externalId } = require("../workbookMapping");

async function importSubmissions(edition, layout) {
    if (layout) {
        const papers = Array.from(layout.papers.values(), paper => ({ ...paper, editionId: edition.id }));
        const sheet = layout.preview.sheets.find(sheet => sheet.key === 'submissions');
        return savePapers(papers, sheet.rows.excluded);
    }
    const workbook = await readWorkbook();

    const submissionsSheet = workbook.getWorksheet("Submissions");

    if (!submissionsSheet) {
        throw new ImportFormatError("Name the paper worksheet Submissions and upload the workbook again.");
    }

    let skipped = 0;

    const headerRow = submissionsSheet.getRow(1);
    if (!headerRow.getCell(1).text.trim()) {
        throw new ImportFormatError("Add a submission number header in column A of Submissions and upload the workbook again.");
    }
    if (!headerRow.getCell(2).text.trim()) {
        throw new ImportFormatError("Add a title header in column B of Submissions and upload the workbook again.");
    }
    let deletedColIdx = -1;
    headerRow.eachCell((cell, colNumber) => {
        if (cell.value && cell.value.toString().trim().toLowerCase() === 'deleted') {
            deletedColIdx = colNumber;
        }
    });

    const dtos = [];
    for (let i = 2; i <= submissionsSheet.rowCount; i++) {
        const row = submissionsSheet.getRow(i);
        const paper = mapPaper(row, edition.id, deletedColIdx);

        if (!externalId(paper.externalSubmissionId) || !String(paper.title ?? '').trim()) {
            skipped++;
            continue;
        }
        dtos.push(paper);
    }

    if (dtos.length === 0) {
        throw new ImportFormatError("Add at least one row with a positive integer submission number in column A and a title in column B of Submissions.");
    }
    return savePapers(dtos, skipped);
}

async function savePapers(dtos, skipped) {
    let imported = 0;
    const chunkSize = 100;
    for (let i = 0; i < dtos.length; i += chunkSize) {
        const chunk = dtos.slice(i, i + chunkSize);
        const results = await paperRepository.bulkCreatePapers(chunk);
        imported += results.length;
    }

    console.log(`Imported papers: ${imported}`);
    console.log(`Skipped rows: ${skipped}`);
    console.log("Submissions imported successfully.\n");
}

module.exports = importSubmissions;

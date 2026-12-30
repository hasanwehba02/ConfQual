const importPaperParticipantRows = require("../importPaperParticipantRows");
const { readWorkbook } = require("../workbookReader");
const { findWorksheet, getHeaderMap } = require("../../utils/excelHelper");
const mapBid = require("../mappers/bidMapper");
const bidRepository = require("../../repositories/bidRepository");

async function importBidsForSheet(sheet, edition, context = {}) {
    if (!sheet) return;
    const headerMap = getHeaderMap(sheet);
    const mapRow = row => {
        const dto = mapBid(row, headerMap);
        if (!dto.bid) return null;
        dto.bid = String(dto.bid).trim();
        return dto;
    };
    const { counts } = await importPaperParticipantRows(
        sheet, edition.id, context, mapRow, bidRepository.bulkCreateBids, 1, mapBid.MEMBER_HEADERS
    );
    console.log(`Imported bids: ${counts.stored}`);
    console.log(`Skipped bid rows: ${counts.skipped}`);
    return { bids: counts };
}

async function importBids(edition, context = {}) {
    const workbook = await readWorkbook();
    const candidateSheets = [
        "Paper bidding", "Paper Bidding", "paper bidding",
        "Paper bids", "Paper Bids", "Bids", "bids", "Bid", "bid", "bidding", "Paper_bidding"
    ];
    const sheet = findWorksheet(workbook, candidateSheets);
    if (sheet) {
        const counts = await importBidsForSheet(sheet, edition, context);
        console.log('Bids imported successfully.\n');
        return counts;
    }
    console.log("No bids sheet found. Skipping.\n");
}

module.exports = importBids;

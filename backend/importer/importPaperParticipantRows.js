const paperRepository = require("../repositories/paperRepository");
const participantRepository = require("../repositories/participantRepository");
const { externalId } = require("./workbookMapping");
const memberLookup = require("./memberLookup");

async function importPaperParticipantRows(sheet, editionId, context, mapRow, insertRows, memberPosition, memberLabels) {
    const paperMap = context.paperMap ?? await paperRepository.getIdMap(editionId);
    // Outside runImporter there is no committee to look in, so member numbers are taken as person numbers.
    if (!context.members) context = { ...context, participantMap: await participantRepository.getParticipantIdMap(editionId) };
    const participantFor = memberLookup(sheet, context, memberPosition, memberLabels);
    const rows = [];
    const unmatchedPaperIds = new Set(); // rows naming a known paper but no known person
    let skipped = 0;
    for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
        const dto = mapRow(sheet.getRow(rowNumber));
        const paperId = paperMap[externalId(dto?.externalSubmissionId)];
        const participantId = dto?.externalPersonId && participantFor(dto.externalPersonId);
        if (!paperId || !participantId) {
            skipped++;
            if (paperId) unmatchedPaperIds.add(paperId);
            // Without a valid submission number the row could concern any paper.
            else if (dto?.externalPersonId && !externalId(dto.externalSubmissionId)) Object.values(paperMap).forEach(id => unmatchedPaperIds.add(id));
            continue;
        }
        rows.push({ ...dto, paperId, participantId });
    }

    let imported = 0;
    const chunkSize = 500;
    for (let offset = 0; offset < rows.length; offset += chunkSize) {
        imported += await insertRows(rows.slice(offset, offset + chunkSize));
    }
    return { imported, skipped, unmatchedPaperIds: [...unmatchedPaperIds] };
}

module.exports = importPaperParticipantRows;

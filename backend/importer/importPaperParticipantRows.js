const paperRepository = require("../repositories/paperRepository");
const participantRepository = require("../repositories/participantRepository");

async function importPaperParticipantRows(sheet, editionId, context, mapRow, insertRows) {
    const paperMap = context.paperMap ?? await paperRepository.getIdMap(editionId);
    const participantMap = context.participantMap ?? await participantRepository.getParticipantIdMap(editionId);
    const rows = [];
    let skipped = 0;
    for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
        const dto = mapRow(sheet.getRow(rowNumber));
        if (!dto?.externalSubmissionId || !dto.externalPersonId) {
            skipped++;
            continue;
        }
        dto.paperId = paperMap[dto.externalSubmissionId];
        dto.participantId = participantMap[dto.externalPersonId];
        if (!dto.paperId || !dto.participantId) {
            skipped++;
            continue;
        }
        rows.push(dto);
    }

    let imported = 0;
    const chunkSize = 500;
    for (let offset = 0; offset < rows.length; offset += chunkSize) {
        imported += await insertRows(rows.slice(offset, offset + chunkSize));
    }
    return { imported, skipped };
}

module.exports = importPaperParticipantRows;

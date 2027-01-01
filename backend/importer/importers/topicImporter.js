const { readWorkbook } = require("../workbookReader");
const { mapPcTopic, mapSubmissionTopic } = require("../mappers/topicMapper");
const topicRepository = require("../../repositories/topicRepository");
const paperRepository = require("../../repositories/paperRepository");
const memberLookup = require("../memberLookup");

async function importPcTopics(workbook, edition, context = {}) {
    const candidateSheets = ["PC topics", "PC Topics", "pc topics", "pc_topics", "Reviewer topics"];
    const sheetName = candidateSheets.find(name => workbook.getWorksheet(name));
    if (!sheetName) return;
    const sheet = workbook.getWorksheet(sheetName);

    let imported = 0;
    let populated = 0;
    let skipped = 0;
    const members = memberLookup(sheet, context, 1, []);

    const dtos = [];
    for (let i = 2; i <= sheet.rowCount; i++) {
        const row = sheet.getRow(i);
        if (!row.hasValues) continue;
        populated++;
        const dto = mapPcTopic(row);

        if (!dto.externalPersonId || !dto.topicName) {
            skipped++;
            continue;
        }

        dto.participantId = members.participantFor(dto.externalPersonId, row);
        if (!dto.participantId) {
            skipped++;
            continue;
        }

        dtos.push(dto);
    }

    const uniqueTopics = [...new Set(dtos.map(d => d.topicName))];
    const topicMap = await topicRepository.ensureTopicsExist(uniqueTopics);

    for (const dto of dtos) {
        dto.topicId = topicMap[dto.topicName];
    }

    const chunkSize = 500;
    for (let i = 0; i < dtos.length; i += chunkSize) {
        const chunk = dtos.slice(i, i + chunkSize);
        imported += await topicRepository.bulkCreateParticipantTopics(chunk);
    }

    console.log(`Imported PC topics: ${imported}`);
    console.log(`Skipped PC topic rows: ${skipped}`);
    return { pcTopics: { rows: populated, stored: imported, skipped, ...members.mismatches() } };
}

async function importSubmissionTopics(workbook, edition, context = {}) {
    const candidateSheets = ["Submission topics", "Submission Topics", "submission topics", "submission_topics", "Paper topics"];
    const sheetName = candidateSheets.find(name => workbook.getWorksheet(name));
    if (!sheetName) return;
    const sheet = workbook.getWorksheet(sheetName);

    let imported = 0;
    let populated = 0;
    let skipped = 0;
    const paperMap = context.paperMap ?? await paperRepository.getIdMap(edition.id);

    const dtos = [];
    for (let i = 2; i <= sheet.rowCount; i++) {
        const row = sheet.getRow(i);
        if (!row.hasValues) continue;
        populated++;
        const dto = mapSubmissionTopic(row);

        if (!dto.externalSubmissionId || !dto.topicName) {
            skipped++;
            continue;
        }

        dto.paperId = paperMap[dto.externalSubmissionId];
        if (!dto.paperId) {
            skipped++;
            continue;
        }

        dtos.push(dto);
    }

    const uniqueTopics = [...new Set(dtos.map(d => d.topicName))];
    const topicMap = await topicRepository.ensureTopicsExist(uniqueTopics);

    for (const dto of dtos) {
        dto.topicId = topicMap[dto.topicName];
    }

    const chunkSize = 500;
    for (let i = 0; i < dtos.length; i += chunkSize) {
        const chunk = dtos.slice(i, i + chunkSize);
        imported += await topicRepository.bulkCreatePaperTopics(chunk);
    }

    console.log(`Imported Submission topics: ${imported}`);
    console.log(`Skipped Submission topic rows: ${skipped}`);
    return { submissionTopics: { rows: populated, stored: imported, skipped } };
}

async function importTopics(edition, context = {}) {
    const workbook = await readWorkbook();

    const pcTopics = await importPcTopics(workbook, edition, context);
    const submissionTopics = await importSubmissionTopics(workbook, edition, context);

    console.log("Topics imported successfully.\n");
    return { ...pcTopics, ...submissionTopics };
}

module.exports = importTopics;

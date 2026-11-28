const { readWorkbook } = require("../workbookReader");
const mapAuthor = require("../mappers/authorMapper");
const researcherRepository = require("../../repositories/researcherRepository");
const participantRepository = require("../../repositories/participantRepository");
const paperRepository = require("../../repositories/paperRepository");
const paperAuthorRepository = require("../../repositories/paperAuthorRepository");
const { AUTHOR_SHEETS, chosenAuthorIds } = require("../workbookMapping");

async function importAuthors(edition, layout) {
    const workbook = await readWorkbook();
    const sheetName = AUTHOR_SHEETS.find(name => workbook.getWorksheet(name));
    if (!sheetName) {
        console.log("No 'Authors' sheet found. Skipping author import.");
        return null;
    }
    const authorsSheet = workbook.getWorksheet(sheetName);

    const headerMap = {};
    authorsSheet.getRow(1).eachCell((cell, colNumber) => {
        if (cell.value) {
            headerMap[String(cell.value).trim().toLowerCase()] = colNumber;
        }
    });

    const skipped = {
        blankRow: 0,
        missingSubmissionId: 0,
        missingPersonId: 0,
        unknownSubmission: 0,
        conflictingPersonNumber: 0,
        unresolvedParticipant: 0
    };

    let authorOrder = 1;
    let previousSubmissionId = null;

    const subCol = headerMap['submission #'] || 1;
    const optionalHeaders = layout?.authorHeaders ?? headerMap;
    const corrCol = optionalHeaders['corresponding?'] || optionalHeaders['corresponding'] || (layout ? null : 8);

    const dtos = [];
    for (let i = 2; i <= authorsSheet.rowCount; i++) {
        const row = authorsSheet.getRow(i);
        if (!row.hasValues) {
            skipped.blankRow++;
            continue;
        }
        if (layout?.conflictingAuthorRows.has(i)) {
            skipped.conflictingPersonNumber++;
            continue;
        }
        const mappedIds = layout && chosenAuthorIds(row, layout.preview.mapping.authors);
        const submissionId = layout ? mappedIds.submissionId : row.getCell(subCol).value;

        if (!submissionId) {
            skipped.missingSubmissionId++;
            continue;
        }

        if (submissionId !== previousSubmissionId) {
            authorOrder = 1;
            previousSubmissionId = submissionId;
        }

        const author = mapAuthor(row, optionalHeaders, !layout);
        if (layout) {
            if (!mappedIds.personId) {
                skipped.missingPersonId++;
                continue;
            }
            if (!layout.papers.has(submissionId)) {
                skipped.unknownSubmission++;
                continue;
            }
            author.externalPersonId = mappedIds.personId;
        }
        author.externalSubmissionId = submissionId;
        author.authorOrder = authorOrder;
        const corrVal = corrCol ? row.getCell(corrCol).value : null;
        author.corresponding = corrVal === "✔" || corrVal === "yes" || corrVal === true;

        dtos.push(author);
        authorOrder++;
    }

    const chunkSize = 500;

    // Step 1: Find or create researchers and participants (bulk path)
    const paperMap = await paperRepository.getIdMap(edition.id);
    const participantMap = Object.create(null); // externalPersonId -> participantId
    const participantIds = [];

    // Deduplicate by externalPersonId before bulk ops
    const uniqueByExtId = new Map(); // externalPersonId -> first dto with that id
    for (const dto of dtos) {
        if (!dto.externalPersonId) continue;
        if (!uniqueByExtId.has(dto.externalPersonId)) {
            uniqueByExtId.set(dto.externalPersonId, dto);
        }
    }
    const uniqueDtos = [...uniqueByExtId.values()];

    // Bulk find-or-create researchers (2 queries for email rows + 1 per no-email row)
    const researcherItems = uniqueDtos.map(dto => ({
        firstName:   dto.firstName,
        lastName:    dto.lastName,
        email:       dto.email,
        country:     dto.country,
        affiliation: dto.affiliation,
        webPage:     dto.webPage
    }));
    const researcherMap = await researcherRepository.bulkFindOrCreateResearchers(researcherItems);
    // researcherMap: index → researcher

    // Bulk find-or-create participants (2 queries)
    const participantInputs = [];
    for (let i = 0; i < uniqueDtos.length; i++) {
        const researcher = researcherMap.get(i);
        if (!researcher) continue;
        participantInputs.push({
            researcherId:     researcher.id,
            editionId:        edition.id,
            externalPersonId: uniqueDtos[i].externalPersonId
        });
    }
    const participantByExtId = await participantRepository.bulkFindOrCreateParticipants(participantInputs);
    // participantByExtId: externalPersonId → participant row

    for (const [extId, participant] of participantByExtId) {
        participantMap[extId] = participant.id;
        participantIds.push(participant.id);
    }

    // Bulk create author roles for all participants in this edition
    if (participantIds.length > 0) {
        await participantRepository.bulkCreateAuthorParticipants(participantIds);
    }

    // Step 2: Map relations and bulk insert paper_authors
    const relations = [];
    for (const dto of dtos) {
        if (!dto.externalPersonId) {
            skipped.missingPersonId++;
            continue;
        }
        if (!Object.hasOwn(paperMap, dto.externalSubmissionId)) {
            skipped.unknownSubmission++;
            continue;
        }
        const participantId = participantMap[dto.externalPersonId];
        if (!participantId) {
            skipped.unresolvedParticipant++;
            continue;
        }

        relations.push({
            paperId: paperMap[dto.externalSubmissionId],
            participantId,
            authorOrder: dto.authorOrder,
            corresponding: dto.corresponding
        });
    }

    let linksAdded = 0;
    for (let i = 0; i < relations.length; i += chunkSize) {
        const chunk = relations.slice(i, i + chunkSize);
        linksAdded += await paperAuthorRepository.bulkCreatePaperAuthors(chunk);
    }

    const summary = {
        rows: Math.max(0, authorsSheet.rowCount - 1),
        linksAdded,
        duplicateLinks: relations.length - linksAdded,
        skipped
    };
    console.log('Author import summary', summary);
    return summary;
}

module.exports = importAuthors;

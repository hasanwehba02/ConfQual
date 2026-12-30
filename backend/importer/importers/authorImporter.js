const { getHeaderMap } = require("../../utils/excelHelper");
const { readWorkbook } = require("../workbookReader");
const mapAuthor = require("../mappers/authorMapper");
const researcherRepository = require("../../repositories/researcherRepository");
const participantRepository = require("../../repositories/participantRepository");
const paperRepository = require("../../repositories/paperRepository");
const paperAuthorRepository = require("../../repositories/paperAuthorRepository");
const { AUTHOR_SHEETS, chosenAuthorIds, externalId, personIdentity } = require("../workbookMapping");

async function importAuthors(edition, layout) {
    const workbook = await readWorkbook();
    const sheetName = AUTHOR_SHEETS.find(name => workbook.getWorksheet(name));
    if (!sheetName) {
        console.log("No 'Authors' sheet found. Skipping author import.");
        return null;
    }
    const authorsSheet = workbook.getWorksheet(sheetName);

    const headerMap = getHeaderMap(authorsSheet);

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
    const unmatchedSubmissions = new Set(); // submissions with an author row we cannot attribute
    let unattributedRow = false; // an author row that could concern any submission
    for (let i = 2; i <= authorsSheet.rowCount; i++) {
        const row = authorsSheet.getRow(i);
        if (!row.hasValues) {
            skipped.blankRow++;
            continue;
        }
        const mappedIds = layout && chosenAuthorIds(row, layout.preview.mapping.authors);
        const submissionId = layout ? mappedIds.submissionId : externalId(row.getCell(subCol).value) ?? row.getCell(subCol).value;
        if (layout?.conflictingAuthorRows.has(i)) {
            skipped.conflictingPersonNumber++;
            unmatchedSubmissions.add(submissionId);
            continue;
        }

        if (!submissionId) {
            skipped.missingSubmissionId++;
            unattributedRow = true;
            continue;
        }

        if (!externalId(submissionId)) unattributedRow = true;
        if (submissionId !== previousSubmissionId) {
            authorOrder = 1;
            previousSubmissionId = submissionId;
        }

        const author = mapAuthor(row, optionalHeaders, !layout);
        if (layout) {
            if (!mappedIds.personId) {
                skipped.missingPersonId++;
                unmatchedSubmissions.add(submissionId);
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
        externalPersonId: dto.externalPersonId,
        firstName:   dto.firstName,
        lastName:    dto.lastName,
        email:       dto.email,
        country:     dto.country,
        affiliation: dto.affiliation,
        webPage:     dto.webPage
    }));
    const researcherMap = await researcherRepository.bulkFindOrCreateResearchers(researcherItems, edition.id);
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

    // A person number shared by different people keeps only one of them.
    const identities = new Map(uniqueDtos.map((dto, i) => [dto.externalPersonId, { ...personIdentity(dto), researcherId: researcherMap.get(i)?.id }]));
    for (const dto of dtos.filter(row => row.externalPersonId)) {
        const kept = identities.get(dto.externalPersonId);
        const { name, last, email } = personIdentity(dto);
        const samePerson = email && kept.email ? email === kept.email : email === kept.email && name === kept.name && last === kept.last;
        if (!samePerson || participantByExtId.get(dto.externalPersonId)?.researcher_id !== kept.researcherId) {
            unmatchedSubmissions.add(dto.externalSubmissionId);
        }
    }

    // Step 2: Map relations and bulk insert paper_authors
    const relations = [];
    for (const dto of dtos) {
        if (!dto.externalPersonId) {
            skipped.missingPersonId++;
            unmatchedSubmissions.add(dto.externalSubmissionId);
            continue;
        }
        if (!Object.hasOwn(paperMap, dto.externalSubmissionId)) {
            skipped.unknownSubmission++;
            continue;
        }
        const participantId = participantMap[dto.externalPersonId];
        if (!participantId) {
            skipped.unresolvedParticipant++;
            unmatchedSubmissions.add(dto.externalSubmissionId);
            continue;
        }

        relations.push({
            paperId: paperMap[dto.externalSubmissionId],
            participantId,
            authorOrder: dto.authorOrder,
            corresponding: dto.corresponding
        });
    }

    await paperRepository.markConflictsIncomplete(unattributedRow ? Object.values(paperMap)
        : [...unmatchedSubmissions].map(number => paperMap[number]).filter(Boolean));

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

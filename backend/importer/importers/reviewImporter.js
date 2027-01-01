const { readWorkbook } = require("../workbookReader");
const mapReview = require("../mappers/reviewMapper");
const reviewRepository = require("../../repositories/reviewRepository");
const paperRepository = require("../../repositories/paperRepository");
const participantRepository = require("../../repositories/participantRepository");
const memberLookup = require("../memberLookup");
const { extractValue, getHeaderMap } = require("../../utils/excelHelper");
const { externalId } = require("../workbookMapping");
const { batchAnalyzeReviewSentiment } = require("../../utils/sentimentEngine");

async function importReviewsForSheet(workbook, sheetName, edition, isSuperseded = false, context = {}) {
    const sheet = workbook.getWorksheet(sheetName);
    if (!sheet) return;
    const paperMap = context.paperMap ?? await paperRepository.getIdMap(edition.id);
    const participantMap = context.participantMap ?? await participantRepository.getParticipantIdMap(edition.id);
    const members = memberLookup(sheet, context, 3, []);
    const headers = getHeaderMap(sheet);
    const reviewerColumn = !headers['subreviewer person #'] && !headers['subreviewer #'] && headers['reviewer person #'];
    let imported = 0;
    let populated = 0;
    let skipped = 0;
    const dtos = [];

    for (let i = 2; i <= sheet.rowCount; i++) {
        const row = sheet.getRow(i);
        if (!row.hasValues) continue;
        populated++;
        const dto = mapReview(row);
        if (!dto.externalSubmissionId || !dto.externalPersonId) {
            skipped++;
            continue;
        }
        dto.paperId = paperMap[dto.externalSubmissionId];
        dto.participantId = members.participantFor(dto.externalPersonId, row);
        if (!dto.paperId || !dto.participantId) {
            skipped++;
            continue;
        }

        // Exports without subreviewer columns name whoever wrote the review here, which can be the member.
        const writer = reviewerColumn && externalId(extractValue(row.getCell(reviewerColumn)));
        if (writer && participantMap[writer] !== dto.participantId) {
            const read = header => (headers[header] && extractValue(row.getCell(headers[header]))) || null;
            Object.assign(dto, {
                subReviewerPersonId: Number(writer), subReviewerFirstName: read('reviewer first name'),
                subReviewerLastName: read('reviewer last name'), subReviewerEmail: read('reviewer email')
            });
        }

        // Add sub-reviewer if they don't exist as a participant
        if (dto.subReviewerPersonId && !participantMap[dto.subReviewerPersonId]) {
            try {
                const people = await require("../../repositories/researcherRepository").bulkFindOrCreateResearchers([{
                    externalPersonId: dto.subReviewerPersonId,
                    firstName: dto.subReviewerFirstName || '',
                    lastName: dto.subReviewerLastName || '',
                    email: dto.subReviewerEmail || '',
                    affiliation: '',
                    country: ''
                }], edition.id);
                const researcher = people.get(0);

                const participant = await participantRepository.findOrCreateParticipant({
                    researcherId: researcher.id,
                    editionId: edition.id,
                    externalPersonId: dto.subReviewerPersonId
                });

                if (participant) {
                    participantMap[dto.subReviewerPersonId] = participant.id;
                }
            } catch {
                console.warn('Could not create sub-reviewer participant');
            }
        }

        dto.isSuperseded = isSuperseded;
        dtos.push(dto);
    }

    if (dtos.length > 0 && !context.deferSentiment) {
        // Fast batched transformer sentiment analysis — deferred in runImporter for HTTP speed
        const sentimentScores = await batchAnalyzeReviewSentiment(dtos.map(d => d.reviewText || ''));
        for (let idx = 0; idx < dtos.length; idx++) {
            dtos[idx].sentimentScore = sentimentScores[idx] || 0;
        }
    }

    const chunkSize = 500;
    for (let i = 0; i < dtos.length; i += chunkSize) {
        const chunk = dtos.slice(i, i + chunkSize);
        const results = await reviewRepository.batchCreateReviews(chunk);
        imported += results.length;
    }
    console.log(`Imported reviews: ${imported}, skipped: ${skipped}`);
    return { [isSuperseded ? 'supersededReviews' : 'reviews']: { rows: populated, stored: imported, skipped, ...members.mismatches() } };
}

async function importReviews(edition, context = {}) {
    const workbook = await readWorkbook();
    const current = await importReviewsForSheet(workbook, "Reviews", edition, false, context);
    const superseded = await importReviewsForSheet(workbook, "Superseded reviews", edition, true, context);
    console.log("Review imported successfully.\n");
    return { ...current, ...superseded };
}

module.exports = importReviews;

const { extractValue } = require('../../utils/excelHelper');
const { normalizeDecision } = require('../../utils/decisionHelper');

function optionalTimestamp(value) {
    return typeof value === 'string' && value.trim() === '' ? null : value;
}

function mapPaper(row, editionId, deletedColIdx = -1, columns) {
    const positions = columns ?? {
        submissionId: 1, title: 2, submittedAt: 4, lastUpdatedAt: 5,
        decision: 8, notified: 9, reviewsSent: 10, deleted: deletedColIdx
    };
    const read = index => index > 0 ? extractValue(row.getCell(index)) : null;
    const deleted = String(read(positions.deleted) ?? '').trim().toLowerCase();
    const notifiedVal = read(positions.notified);
    const reviewsSentVal = read(positions.reviewsSent);
    const rawDecision = read(positions.decision);

    return {
        editionId: editionId,
        externalSubmissionId: read(positions.submissionId),
        title: read(positions.title),
        submittedAt: optionalTimestamp(read(positions.submittedAt)),
        lastUpdatedAt: optionalTimestamp(read(positions.lastUpdatedAt)),
        decision: rawDecision,
        decisionCategory: normalizeDecision(rawDecision),
        notified: notifiedVal === "✔" || notifiedVal === "yes",
        reviewsSent: reviewsSentVal === "✔" || reviewsSentVal === "yes",
        isDeleted: deleted === 'yes' || deleted === 'true' || deleted === '1' || deleted === '✔'
    };
}

module.exports = mapPaper;

const {
    getConferenceHealth,
    getAcceptanceRate,
    getGeographicDiversity,
    getThematicCompetence,
    getSystemDistributions,
    getSessionClusters
} = require("./analytics/conferenceQueries");
const {
    getReviewerQuality,
    getReviewerStatsById,
    getTopReviewers,
    getReviewerDetails
} = require("./analytics/reviewerQueries");
const {
    getSubmissions,
    getPaperDebates,
    getPaperDetails,
    updatePaperDecision,
    getTopPapers,
    getPaperCoverageStats
} = require("./analytics/paperQueries");
const {
    getExpertiseMismatches,
    getCOIViolations,
    getMissingAuthors,
    getMissingMetareviews,
    getReviewersForPapers,
    getSentimentMismatches
} = require("./analytics/integrityQueries");
const { getAnonymizationSettings, maskNames } = require("./analytics/helpers");

module.exports = {
    getConferenceHealth,
    getReviewerQuality,
    getReviewerStatsById,
    getSubmissions,
    getPaperDebates,
    getExpertiseMismatches,
    getCOIViolations,
    getMissingAuthors,
    getMissingMetareviews,
    getPaperDetails,
    getReviewerDetails,
    getAcceptanceRate,
    getGeographicDiversity,
    getThematicCompetence,
    getSystemDistributions,
    updatePaperDecision,
    getSessionClusters,
    getTopPapers,
    getTopReviewers,
    getSentimentMismatches,
    getReviewersForPapers,
    getPaperCoverageStats,
    getAnonymizationSettings,
    maskNames
};

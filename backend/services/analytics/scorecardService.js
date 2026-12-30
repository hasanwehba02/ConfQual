const { analyticsRepository } = require("./common");
const { getConferenceHealth } = require("./healthService");
const { getPaperDebates } = require("./paperService");
const { enrichReviewerBias, getReviewerQuality } = require("./reviewerService");
const { getExpertiseMismatches } = require("./expertiseService");
const { getConfig } = require("../../repositories/configurationRepository");

async function getQualityScorecard(health, prefetched = null, conferenceId = null) {
    let cid = conferenceId;
    if (typeof health === 'number' || typeof health === 'string') {
        cid = health;
        health = await getConferenceHealth(cid);
    } else if (!health || typeof health !== 'object') {
        health = await getConferenceHealth(cid);
        cid = health?.conferenceId || cid;
    } else {
        cid = health.conferenceId || cid;
    }

    const [papers, reviewers, mismatches, coiViolations, missingMetareviews, coveragePapers, missingAuthors, configuration] = await Promise.all([
        prefetched?.papers || getPaperDebates({ conferenceId: cid }),
        prefetched?.reviewers || getReviewerQuality({ conferenceId: cid }),
        prefetched?.mismatches || getExpertiseMismatches(cid),
        prefetched?.coiViolations || analyticsRepository.getCOIViolations(cid),
        prefetched?.missingMetareviews || analyticsRepository.getMissingMetareviews(cid),
        prefetched?.coveragePapers || analyticsRepository.getPaperCoverageStats(cid),
        prefetched?.missingAuthors || analyticsRepository.getMissingAuthors(cid),
        prefetched?.configuration || getConfig(cid)
    ]);

    const totalReviewers = parseInt(health?.total_reviewers) || 1;
    const totalAssignments = parseInt(health?.total_assignments) || 1;
    const totalReviews = parseInt(health?.total_reviews) || 1;

    let scorecard = {
        coverage: { score: 100, deductions: [] },
        integrity: { score: 100, deductions: [] },
        satisfaction: { score: 100, deductions: [] },
        discussion: { score: 100, deductions: [] }
    };

    const noRecordedPapers = !parseInt(health?.total_papers, 10);
    if (noRecordedPapers) {
        Object.values(scorecard).forEach((dimension) => {
            dimension.score = null;
            dimension.deductions.push({ text: "Not available: this edition has no recorded papers to evaluate.", affectedIds: [], target: null, filterKey: null });
        });
        return scorecard;
    }

    const expectedReviews = parseInt(configuration?.nb_reviewers) || 3;

    // Coverage: Percentage of valid papers with fewer reviews than the edition expects (use all papers, not just debates >=2 reviews)
    const validPapers = coveragePapers.filter(p => p.decision_category !== 'desk_reject');
    const totalValidPapers = validPapers.length > 0 ? validPapers.length : 1;
    const missingReviews = validPapers.filter(p => parseInt(p.total_reviews) < expectedReviews);
    if (missingReviews.length > 0) {
        const deduction = Math.round((missingReviews.length / totalValidPapers) * 100);
        scorecard.coverage.score -= deduction;
        scorecard.coverage.deductions.push({
            text: `-${deduction}%: ${missingReviews.length} out of ${totalValidPapers} valid papers have fewer than ${expectedReviews} review${expectedReviews === 1 ? '' : 's'}.`,
            affectedIds: missingReviews.map(p => p.external_submission_id),
            target: 'tab-papers',
            filterKey: 'paper',
            customTitle: 'Papers Missing Reviews'
        });
    }

    // Integrity: COIs and Mismatches (capped at 100%)
    let integrityDeduction = 0;
    if (coiViolations.length > 0) {
        let coiPenalty = Math.round(((coiViolations.length * 3) / totalAssignments) * 100);
        coiPenalty = Math.min(coiPenalty, 100);
        integrityDeduction += coiPenalty;
        scorecard.integrity.deductions.push({
            text: `-${coiPenalty}%: ${coiViolations.length} assignments or reviews despite a Conflict of Interest detected (weighted 3x penalty).`,
            affectedIds: [...new Set(coiViolations.map(c => c.external_submission_id))],
            target: 'tab-papers',
            filterKey: 'paper',
            customTitle: 'COI Violations'
        });
    }
    if (missingAuthors.papers > 0) {
        scorecard.integrity.deductions.push({
            text: `Not included in this score: ${missingAuthors.message}`,
            affectedIds: missingAuthors.paperIds,
            target: 'tab-papers',
            filterKey: 'paper',
            customTitle: 'Papers Without Authors'
        });
    }
    if (mismatches.totalMismatches > 0) {
        let mismatchPenalty = Math.round((mismatches.totalMismatches / totalReviews) * 100);
        // Ensure total integrity deduction doesn't exceed 100%
        if (integrityDeduction + mismatchPenalty > 100) {
            mismatchPenalty = 100 - integrityDeduction;
        }
        if (mismatchPenalty > 0) {
            integrityDeduction += mismatchPenalty;
            scorecard.integrity.deductions.push({
                text: `-${mismatchPenalty}%: ${mismatches.totalMismatches} reviews assigned with zero topic overlap.`,
                affectedIds: [...new Set(mismatches.details.map(m => m.external_submission_id))],
                target: 'tab-papers',
                filterKey: 'paper',
                customTitle: 'Expertise Mismatches'
            });
        }
    }
    scorecard.integrity.score -= integrityDeduction;

    // Satisfaction: Percentage of unhappy reviewers
    const unhappyReviewers = reviewers.filter(r => r.bidding_match_percentage !== null && parseFloat(r.bidding_match_percentage) <= 50);
    if (unhappyReviewers.length > 0) {
        const deduction = Math.round((unhappyReviewers.length / totalReviewers) * 100);
        scorecard.satisfaction.score -= deduction;
        scorecard.satisfaction.deductions.push({
            text: `-${deduction}%: ${unhappyReviewers.length} out of ${totalReviewers} reviewers have low bidding satisfaction (<=50%).`,
            affectedIds: unhappyReviewers.map(r => r.id),
            target: 'tab-reviewers',
            filterKey: 'reviewer',
            customTitle: 'Low Bidding Satisfaction'
        });
    }

    // Discussion: Percentage of debated papers that are poorly handled
    const concerningDebates = papers.filter(p => parseFloat(p.score_variance) > 1.0);
    const totalDebated = concerningDebates.length;
    
    if (totalDebated > 0) {
        const badDebates = concerningDebates.filter(p => parseInt(p.total_comments) === 0);
        const badDebateCount = badDebates.length;
        const missingMetaCount = missingMetareviews.length; // From all debated papers > 1.0 variance

        let discussionDeduction = 0;
        
        if (missingMetaCount > 0) {
            const metaPenalty = Math.round((missingMetaCount / totalDebated) * 100);
            discussionDeduction += metaPenalty;
            scorecard.discussion.deductions.push({
                text: `-${metaPenalty}%: ${missingMetaCount} out of ${totalDebated} heavily debated papers are missing metareviews.`,
                affectedIds: missingMetareviews.map(m => m.external_submission_id),
                target: 'tab-papers',
                filterKey: 'paper',
                customTitle: 'Missing Metareviews'
            });
        }
        if (badDebateCount > 0) {
            const commentsPenalty = Math.round((badDebateCount / totalDebated) * 100);
            discussionDeduction += commentsPenalty;
            scorecard.discussion.deductions.push({
                text: `-${commentsPenalty}%: ${badDebateCount} out of ${totalDebated} debated papers have zero comments.`,
                affectedIds: badDebates.map(p => p.external_submission_id),
                target: 'tab-papers',
                filterKey: 'paper',
                customTitle: 'Unresolved Debates'
            });
        }
        scorecard.discussion.score -= discussionDeduction;
    }

    // Floor scores at 0 and ensure deduction contract is always object
    Object.keys(scorecard).forEach(k => {
        if (scorecard[k].score < 0) scorecard[k].score = 0;
        if (scorecard[k].deductions.length === 0) {
            scorecard[k].deductions.push({ text: "No issue was found in the available records; this is not proof that no issue exists.", affectedIds: [], target: null, filterKey: null });
        }
    });

    return scorecard;
}

async function getSystemAnalytics(prefetched = null, conferenceId = null) {
    const cid = conferenceId;
    const health = prefetched?.health || await getConferenceHealth(cid);

    const [scorecard, topReviewers, distributions, topPapers, sessionClusters, mismatches, debates, reviewers, coiViolations] = await Promise.all([
        getQualityScorecard(health, prefetched, cid),
        prefetched?.topReviewers || analyticsRepository.getTopReviewers(cid),
        prefetched?.distributions || analyticsRepository.getSystemDistributions(cid),
        prefetched?.topPapers ? Promise.resolve(prefetched.topPapers) : analyticsRepository.getTopPapers(cid),
        prefetched?.sessionClusters ? Promise.resolve(prefetched.sessionClusters) : analyticsRepository.getSessionClusters(cid),
        prefetched?.mismatches ? Promise.resolve(prefetched.mismatches) : getExpertiseMismatches(cid),
        prefetched?.papers ? Promise.resolve(prefetched.papers) : getPaperDebates({ conferenceId: cid }),
        prefetched?.reviewers ? Promise.resolve(prefetched.reviewers) : getReviewerQuality({ conferenceId: cid }),
        prefetched?.coiViolations ? Promise.resolve(prefetched.coiViolations) : analyticsRepository.getCOIViolations(cid),
    ]);

    return {
        health,
        mismatches,
        debates,
        reviewers: enrichReviewerBias(reviewers),
        coiViolations,
        scorecard,
        distributions,
        topPapers,
        topReviewers,
        sessionClusters
    };
}

module.exports = { getQualityScorecard, getSystemAnalytics };

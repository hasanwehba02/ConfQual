const { analyticsRepository } = require("./common");

function asCount(value) {
    const count = Number.parseInt(value, 10);
    return Number.isFinite(count) && count >= 0 ? count : null;
}

function buildAcademicQualityProfile({ health, acceptance, diversity, competence }) {
    const healthTotal = asCount(health?.total_papers);
    const acceptanceTotal = asCount(acceptance?.total_submissions);
    const totalPapers = healthTotal ?? acceptanceTotal;
    const acceptedPapers = asCount(acceptance?.accepted_submissions);
    const acceptanceRate = totalPapers && acceptedPapers != null
        ? ((acceptedPapers / totalPapers) * 100).toFixed(1)
        : null;

    const totalReviews = asCount(health?.total_reviews);
    const avgReviewsPerPaper = totalPapers && totalReviews != null
        ? (totalReviews / totalPapers).toFixed(1)
        : null;

    let domesticCountry = "Unknown";
    let domesticCount = 0;
    let internationalCount = 0;
    const countries = Array.isArray(diversity) ? diversity : [];
    const totalCountries = countries.length;

    if (countries.length > 0) {
        domesticCountry = countries[0].country || "Unknown";
        domesticCount = asCount(countries[0].participant_count) || 0;
        for (let i = 1; i < countries.length; i++) {
            internationalCount += asCount(countries[i].participant_count) || 0;
        }
    }

    const totalPC = domesticCount + internationalCount;
    const internationalPercentage = totalPC > 0 ? ((internationalCount / totalPC) * 100).toFixed(1) : null;
    const thematicCompetence = Array.isArray(competence) ? competence : [];
    const gapTopics = thematicCompetence.filter(c => asCount(c.available_experts) === 0 && asCount(c.submitted_papers) > 0);

    const facts = [];
    if (acceptanceRate != null) facts.push(`${acceptedPapers} accepted out of ${totalPapers} recorded submissions (${acceptanceRate}%).`);
    else facts.push("No recorded submissions are available to calculate an acceptance rate.");
    if (avgReviewsPerPaper != null) facts.push(`${totalReviews} completed reviews are recorded (${avgReviewsPerPaper} per submission).`);
    else facts.push("No recorded submissions and completed-review counts are available for review coverage.");
    if (totalPC > 0) facts.push(`${totalPC} recorded PC members span ${totalCountries} countries; ${internationalPercentage}% are outside the largest recorded country group.`);
    else facts.push("No PC country records are available for the geographic summary.");
    if (gapTopics.length > 0) facts.push(`${gapTopics.length} submitted topic area${gapTopics.length === 1 ? '' : 's'} ${gapTopics.length === 1 ? 'has' : 'have'} no matched PC topic record.`);
    facts.push("This is a description of uploaded records, not an external ranking, certification, or proof of review quality or bias.");

    return {
        selectivity: {
            acceptanceRate,
            rank: acceptanceRate == null ? "Not available" : "Recorded acceptance rate",
            acceptedPapers,
            totalPapers
        },
        rigor: {
            avgReviewsPerPaper,
            totalReviews
        },
        internationalization: {
            domesticCountry,
            domesticCount,
            internationalCount,
            totalCountries,
            internationalPercentage
        },
        thematicCompetence,
        gapTopics,
        compatibilityStatement: facts.join(' ')
    };
}

// Recorded-data profile only. It intentionally does not infer external rankings.
async function getAcademicQualityProfile(prefetched = null, conferenceId = null) {
    const cid = conferenceId;
    const healthPromise = prefetched?.health ? Promise.resolve(prefetched.health) : analyticsRepository.getConferenceHealth(cid);
    const acceptancePromise = prefetched?.acceptance ? Promise.resolve(prefetched.acceptance) : analyticsRepository.getAcceptanceRate(cid);
    const diversityPromise = prefetched?.diversity ? Promise.resolve(prefetched.diversity) : analyticsRepository.getGeographicDiversity(cid);
    const competencePromise = prefetched?.competence ? Promise.resolve(prefetched.competence) : analyticsRepository.getThematicCompetence(cid);
    const [health, acceptance, diversity, competence] = await Promise.all([healthPromise, acceptancePromise, diversityPromise, competencePromise]);
    return buildAcademicQualityProfile({ health, acceptance, diversity, competence });
}

module.exports = { getAcademicQualityProfile, buildAcademicQualityProfile };

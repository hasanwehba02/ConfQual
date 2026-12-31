/**
 * Classifies a reviewer's bias from their mean vs the conference mean.
 * @param {number|null} reviewerMean
 * @param {number|null} confMean
 * @param {number|null} reviewCount
 * @returns {string|null} 'calibrated' | 'lenient' | 'strict' | 'extreme' | null
 */
function deriveBiasLabel(reviewerMean, confMean, reviewCount) {
    if (reviewerMean == null || confMean == null || reviewCount == null || reviewCount < 3) return null;
    const diff = reviewerMean - confMean;
    const absDiff = Math.abs(diff);
    if (absDiff <= 0.5) return 'calibrated';
    if (absDiff <= 1.5) return diff > 0 ? 'lenient' : 'strict';
    return 'extreme';
}

module.exports = {
    deriveBiasLabel
};

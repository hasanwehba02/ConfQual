// What a review may lack, for the reviewer before submitting and for chairs afterwards. Hints only
// count: they never block a review and never guess who or what wrote it. A limit of 0 is off.
export function reviewHints(review, rules) {
    if (!rules) return [];
    const words = (review.comments_to_authors ?? '').trim().split(/\s+/).filter(Boolean).length;
    const { min_words: least, strong_score_words: strong } = rules;
    return [
        words < least && `The comments to authors have ${words} ${words === 1 ? 'word' : 'words'}. This track expects at least ${least}.`,
        Math.abs(review.recommendation ?? 0) === 3 && words < strong && `A strong accept or strong reject is explained in fewer than ${strong} words.`,
        review.confidence !== null && review.confidence <= 2 && !review.comments_to_chairs?.trim() &&
            'The confidence is low, but the chairs are not told which part could not be judged.'
    ].filter(Boolean);
}

module.exports = {
    'paper.high_spread_min': { default: 2, min: 0, max: 20, step: 0.1, label: 'High spread threshold', domain: 'papers' },
    'paper.unanimous_reject_avg': { default: -1.5, min: -100, max: 100, step: 0.1, label: 'Unanimous reject avg', domain: 'papers' },
    'paper.unanimous_accept_avg': { default: 1.5, min: -100, max: 100, step: 0.1, label: 'Unanimous accept avg', domain: 'papers' },
    'paper.borderline_low': { default: -0.5, min: -100, max: 100, step: 0.1, label: 'Borderline low bound', domain: 'papers' },
    'paper.borderline_high': { default: 0.5, min: -100, max: 100, step: 0.1, label: 'Borderline high bound', domain: 'papers' },
    'reviewer.high_calibration_abs': { default: 1.5, min: 0, max: 100, step: 0.1, label: 'High calibration deviation', domain: 'reviewers' },
    'review.low_word_threshold': { default: 60, min: 0, max: 100000, step: 1, label: 'Low word count threshold', domain: 'reviewers' },
    'reviewer.satisfaction_bidding_max': { default: 50, min: 0, max: 100, step: 1, label: 'Bidding satisfaction max', domain: 'reviewers' },
    'review.sentiment_mismatch_min': { default: 6, min: 0, max: 100, step: 0.1, label: 'Sentiment mismatch intensity', domain: 'papers' },
};

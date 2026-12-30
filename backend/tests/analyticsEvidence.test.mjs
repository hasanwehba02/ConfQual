import { test } from 'node:test';
import assert from 'node:assert/strict';
import profileService from '../services/analytics/profileService.js';
import scorecardService from '../services/analytics/scorecardService.js';
import { readFile } from 'node:fs/promises';

test('quality profile leaves unavailable evidence unavailable and avoids external-rank claims', () => {
    const profile = profileService.buildAcademicQualityProfile({
        health: { total_papers: '0', total_reviews: '0' },
        acceptance: { total_submissions: 0, accepted_submissions: 0 },
        diversity: [],
        competence: null
    });

    assert.equal(profile.selectivity.acceptanceRate, null);
    assert.equal(profile.rigor.avgReviewsPerPaper, null);
    assert.equal(profile.internationalization.internationalPercentage, null);
    assert.equal(profile.selectivity.rank, 'Not available');
    assert.match(profile.compatibilityStatement, /not an external ranking/i);
    assert.match(profile.compatibilityStatement, /No recorded submissions/i);
});

test('quality profile reports recorded counts without inferring review quality or bias', () => {
    const profile = profileService.buildAcademicQualityProfile({
        health: { total_papers: '10', total_reviews: '25' },
        acceptance: { total_submissions: 10, accepted_submissions: 2 },
        diversity: [
            { country: 'Turkey', participant_count: '6' },
            { country: 'Germany', participant_count: '4' }
        ],
        competence: [
            { topic_name: 'Systems', submitted_papers: '2', available_experts: '0' }
        ]
    });

    assert.equal(profile.selectivity.acceptanceRate, '20.0');
    assert.equal(profile.rigor.avgReviewsPerPaper, '2.5');
    assert.equal(profile.internationalization.internationalPercentage, '40.0');
    assert.equal(profile.gapTopics.length, 1);
    assert.equal(profile.selectivity.rank, 'Recorded acceptance rate');
    assert.doesNotMatch(profile.compatibilityStatement, /rigor is established|top-tier/i);
    assert.match(profile.compatibilityStatement, /not an external ranking, certification, or proof/i);
});

test('scorecard does not present an empty edition as a perfect result', async () => {
    const scorecard = await scorecardService.getQualityScorecard(
        { total_papers: '0', total_reviewers: '0', total_assignments: '0', total_reviews: '0' },
        { papers: [], reviewers: [], mismatches: { totalMismatches: 0, details: [] }, coiViolations: [], missingMetareviews: [], coveragePapers: [] }
    );

    for (const dimension of Object.values(scorecard)) {
        assert.equal(dimension.score, null);
        assert.match(dimension.deductions[0].text, /Not available/);
    }
});

test('coverage uses the reviewers per paper from the edition configuration', async () => {
    const coverage = async nb_reviewers => (await scorecardService.getQualityScorecard(
        { total_papers: '4', total_reviewers: '2', total_assignments: '4', total_reviews: '6' },
        { papers: [], reviewers: [], mismatches: { totalMismatches: 0, details: [] }, coiViolations: [], missingMetareviews: [],
            missingAuthors: { papers: 0 }, configuration: { nb_reviewers },
            coveragePapers: [0, 1, 2, 3].map(total => ({ external_submission_id: total, total_reviews: total })) }
    )).coverage;
    assert.equal((await coverage()).score, 25, 'three without a setting');
    const two = await coverage('2');
    assert.equal(two.score, 50);
    assert.match(two.deductions[0].text, /fewer than 2 reviews/);
});

test('analytics UI documents raw score scope, normalization sample limits, and comparison limits', async () => {
    const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
    assert.match(html, /Missing reviews are not treated as zero/);
    assert.match(html, /at least 3 scored reviews and non-zero variation/);
    assert.match(html, /not proof of reviewer bias/);
    assert.match(html, /can make editions non-comparable/);
    assert.match(html, /empty chart point means data was not recorded, not zero/);
});

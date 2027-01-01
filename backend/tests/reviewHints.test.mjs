import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { skip, startConference } from './nativeOperationsFixture.mjs';

const { reviewHints } = await import(`data:text/javascript,${encodeURIComponent(readFileSync(new URL('../public/js/reviewHints.js', import.meta.url), 'utf8'))}`);
const rules = { min_words: 5, strong_score_words: 10 };
const review = (words, recommendation, confidence = 4, chairs = '') =>
    ({ recommendation, confidence, comments_to_authors: 'word '.repeat(words), comments_to_chairs: chairs });

test('hints count words, explain strong scores and ask about low confidence', () => {
    const count = (...answers) => reviewHints(review(...answers), rules).length;
    assert.deepEqual([count(4, 1), count(5, 1), count(5, 3), count(5, -3), count(10, 3), count(4, -3)], [1, 0, 1, 1, 0, 2]);
    assert.deepEqual([count(5, 1, 2), count(5, 1, 2, ' '), count(5, 1, 2, 'Not the proofs'), count(5, null, null)], [1, 1, 0, 0]);
    assert.deepEqual(reviewHints(review(0, 3), { min_words: 0, strong_score_words: 0 }), []);
    assert.deepEqual(reviewHints(review(0, 3), undefined), []);
    assert.match(reviewHints(review(1, 1), rules)[0], /have 1 word\. This track expects at least 5/);
});

test('chairs set the limits, reviewers get them, and only chairs read which AI tools were used', { skip }, async t => {
    const { db, draft, actors, appointment, addPaper, call } = await startConference(t);
    const url = `/native-chair/${draft}/review-hints`;
    const put = (body, actor = 'assistant', track = 'research') => call(`${url}/${track}`, { actor, method: 'PUT', body });
    assert.deepEqual((await call(url)).body.research, { min_words: 50, strong_score_words: 100 });
    for (const bad of [{}, { min_words: -1, strong_score_words: 1 }, { min_words: 1.5, strong_score_words: 1 }, { min_words: 1, strong_score_words: 2001 }]) {
        assert.equal((await put(bad)).status, 400);
    }
    assert.equal((await put(rules, 'reviewer')).status, 404);
    assert.equal((await put(rules, 'lead', 'other')).status, 404);
    assert.deepEqual((await put(rules)).body, { research: rules, demos: { min_words: 50, strong_score_words: 100 } });

    const paper = await addPaper('Paper');
    await db.query(`INSERT INTO native_review_assignment (draft_id, track, submission_id, appointment_id, assigned_by) VALUES ($1, 'research', $2, $3, $4)`,
        [draft, paper, appointment, actors.lead]);
    const own = `/native-reviewers/${draft}/assignments/${paper}/review`;
    const opened = (await call(own, { actor: 'reviewer' })).body;
    assert.deepEqual([opened.hint_rules, opened.form.version], [rules, 2]);
    const answers = { ...review(1, 3), ai_use: 'AI-TOOL-NOTE' };
    const sent = await call(own, { actor: 'reviewer', method: 'POST', body: { requestId: randomUUID(), draftVersion: opened.draft_version, submissionVersion: 1, answers } });
    assert.equal(sent.status, 201, 'a hint never blocks a review');
    assert.equal((await call(`/native-chair/${draft}/submissions/${paper}/reviews`)).body[0].ai_use, 'AI-TOOL-NOTE');
    await db.query(`INSERT INTO native_decision (submission_id, version, request_id, outcome, rationale, decided_by, submission_version)
        VALUES ($1, 1, $2, 'accept', 'Synthetic', $3, 1)`, [paper, randomUUID(), actors.lead]);
    const [preview] = (await call(`/native-chair/${draft}/decision-preview`, { method: 'POST', body: { submissionIds: [paper] } })).body;
    assert.equal(preview.status, 'ready');
    assert.ok(!JSON.stringify(preview).includes('AI-TOOL-NOTE'), 'authors do not receive it');
});

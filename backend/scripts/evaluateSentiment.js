const os = require('node:os');
const { performance } = require('node:perf_hooks');
const { getClassifier, getSentimentModelId, analyzeReviewSentimentSync } = require('../utils/sentimentEngine');

// Synthetic, independently labeled English examples of the review's overall evaluation.
const positive = [
    'The experimental design is thoughtful and the results support the conclusions.',
    'This is an original contribution with convincing evidence and a clear presentation.',
    'The artifact reproduced the reported outcomes. I support publication.',
    'The introduction is too long, but the method is sound and the main contribution is substantial.',
    'I appreciated the sensitivity analysis and the unusually careful treatment of missing data.',
    'The baselines are appropriate and the improvement holds across all three datasets.',
    'Despite the small dataset, the authors justify their choices and make a persuasive case.',
    'The proof is correct and the new bound is sharper than the known result.',
    'The manuscript is mature enough for acceptance after minor editorial changes.',
    'The study provides credible evidence and is likely to be useful to practitioners.',
    'The first experiment is noisy. The replication is compelling and resolves my concern.',
    'Both reviewers on my team reproduced the results. The methodology is rigorous.',
    'The clarity of the implementation and the breadth of the evaluation make this a valuable paper.',
    'I have reservations about the figure labels, though the work itself is excellent.',
    'This paper answers an important open question with a technically precise and well motivated solution.',
    'The revised version addresses my objections and I am happy to recommend acceptance.',
    'The authors acknowledge meaningful limitations while delivering a convincing and useful comparison.',
    'The evaluation goes beyond the usual toy cases and demonstrates the practical benefits.',
    'The authors provide a careful account of uncertainty. Overall the findings are well supported.',
    'A few sections need polishing, but the strong results and transparent artifacts justify publication.'
];
const negative = [
    'The experimental design does not support the conclusions and the evidence is insufficient.',
    'The topic is timely, but the paper lacks a clear contribution and misses essential baselines.',
    'I could not reproduce the central result from the artifact. I recommend rejection.',
    'The exposition is pleasant, but the proof of the main theorem has a fatal gap.',
    'The ablation is incomplete and the reported improvements disappear on the held-out data.',
    'A promising idea is undermined by an invalid comparison and an inadequate sample.',
    'I am unconvinced by the statistical analysis. The claimed effect is indistinguishable from noise.',
    'The paper is beautifully written. Unfortunately its strongest claim is contradicted by Table 2.',
    'The experiments are poorly controlled and the evaluation protocol is not disclosed.',
    'The implementation skips essential steps. The results cannot currently be verified.',
    'The motivation is interesting, but the method provides little advantage over standard practice.',
    'No evidence supports the proposed generalization. I cannot recommend acceptance.',
    'The revision introduces further errors and leaves the main concern unresolved.',
    'The conclusions overstate what can be learned from a convenience sample and a single site.',
    'The model fails on the intended population, and the paper offers no usable mitigation.',
    'The article is clearly structured, though its central argument is technically incorrect.',
    'The dataset is described in detail, but substantial leakage invalidates the evaluation.',
    'The reported effect reverses when repeated with the agreed protocol. The analysis is flawed.',
    'This manuscript needs substantial changes before the proposed claims can be considered reliable.',
    'The literature review is strong, but the claimed novelty is already present in prior work.'
];

function percentile(values, percent) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * percent) - 1];
}

async function evaluate() {
    globalThis.fetch = async () => { throw new Error('Outbound networking is forbidden during sentiment evaluation'); };
    const started = performance.now();
    const classifier = await getClassifier();
    const infer = async text => (await classifier(text.slice(0, 500), { truncation: true, max_length: 128 }))[0].label;
    await infer('The test measures warm model latency.');
    const coldStartMs = performance.now() - started;
    const latencies = [];
    const fallbackLatencies = [];
    const correct = { POSITIVE: 0, NEGATIVE: 0 };
    const fallbackCorrect = { POSITIVE: 0, NEGATIVE: 0 };
    const fallbackAbstentions = { POSITIVE: 0, NEGATIVE: 0 };
    for (const [expected, texts] of Object.entries({ POSITIVE: positive, NEGATIVE: negative })) {
        for (const text of texts) {
            const start = performance.now();
            if (await infer(text) === expected) correct[expected]++;
            latencies.push(performance.now() - start);
            const ruleStart = performance.now();
            const fallback = analyzeReviewSentimentSync(text);
            fallbackLatencies.push(performance.now() - ruleStart);
            if ((fallback > 0 && expected === 'POSITIVE') || (fallback < 0 && expected === 'NEGATIVE')) fallbackCorrect[expected]++;
            if (fallback === 0) fallbackAbstentions[expected]++;
        }
    }

    const balancedAccuracy = hits => (hits.POSITIVE / positive.length + hits.NEGATIVE / negative.length) / 2;
    const primary = {
        correct, balancedAccuracy: balancedAccuracy(correct), coldStartMs,
        warmP95Ms: percentile(latencies, 0.95), peakRssMiB: process.resourceUsage().maxRSS / 1024
    };
    const goals = { balancedAccuracy: 0.8, warmP95Ms: 500, peakRssMiB: 1024 };
    const passed = primary.balancedAccuracy >= goals.balancedAccuracy && primary.warmP95Ms <= goals.warmP95Ms && primary.peakRssMiB <= goals.peakRssMiB;
    console.log(JSON.stringify({
        cpu: os.cpus()[0]?.model, platform: os.platform(), arch: os.arch(), node: process.version,
        model: getSentimentModelId(), examples: { positive: positive.length, negative: negative.length }, primary,
        rules: { correct: fallbackCorrect, abstentions: fallbackAbstentions, balancedAccuracy: balancedAccuracy(fallbackCorrect), warmP95Ms: percentile(fallbackLatencies, 0.95) },
        goals, passed
    }, null, 2));
    if (!passed) process.exitCode = 1;
}

evaluate().catch(() => {
    console.error('Local sentiment evaluation could not be completed. Verify the model bundle and local runtime.');
    process.exitCode = 1;
});

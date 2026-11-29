const fs = require('fs');
const path = require('path');
const { pipeline, env } = require('@huggingface/transformers');

const MODEL_ID = 'philschmid/MiniLM-L6-H384-uncased-sst2';
const MODEL_VERSION = 'q8-98d3f28e2f02-v1';
const RULES_VERSION = 'review-lexicon-v1';
const LOCAL_MODEL_ROOT = path.resolve(__dirname, '..', 'models');
const REQUIRED_MODEL_FILES = Object.freeze([
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    path.join('onnx', 'model_quantized.onnx'),
]);

// Remote models stay disabled because conference information must remain private.
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = `${LOCAL_MODEL_ROOT}${path.sep}`;
env.useFSCache = false;

let classifierPromise = null;

function isModelDisabled() {
    return process.env.SENTIMENT_ANALYSIS_MODE === 'rules';
}

function assertLocalModelPresent() {
    const modelDir = path.join(LOCAL_MODEL_ROOT, MODEL_ID);
    const missing = REQUIRED_MODEL_FILES.filter(file => !fs.existsSync(path.join(modelDir, file)));
    if (missing.length > 0) {
        throw new Error(`Local sentiment model is incomplete; missing ${missing.length} required file(s).`);
    }
}

async function createLocalClassifier() {
    assertLocalModelPresent();
    return pipeline('sentiment-analysis', MODEL_ID, {
        dtype: 'q8',
        local_files_only: true,
    });
}

let classifierFactory = createLocalClassifier;

async function getClassifier() {
    if (isModelDisabled()) {
        throw new Error('Transformer sentiment model is disabled');
    }
    if (!classifierPromise) {
        classifierPromise = Promise.resolve()
            .then(() => classifierFactory())
            .catch(err => {
                classifierPromise = null;
                throw err;
            });
    }
    return classifierPromise;
}

function setClassifierFactoryForTests(factory) {
    classifierFactory = factory || createLocalClassifier;
    classifierPromise = null;
}

function getSentimentModelId() {
    return MODEL_ID;
}

/**
 * Extracts the evaluation and critique section of an academic review,
 * bypassing the introductory neutral/positive paper summary.
 * @param {string} text
 * @returns {string}
 */
function extractEvaluationText(text) {
    if (!text || typeof text !== 'string') return '';
    const evalMatch = text.match(/\((?:OVERALL EVALUATION|EVALUATION|DETAILED COMMENTS|COMMENTS TO AUTHORS|COMMENTS|MAIN REVIEW|STRENGTHS AND WEAKNESSES)\)([\s\S]*)/i);
    if (evalMatch && evalMatch[1].trim().length > 20) {
        return evalMatch[1].trim();
    }
    return text.trim();
}

/**
 * Basic fast rule-based fallback for synchronous calls or offline cold starts.
 */
function analyzeReviewSentimentSync(text) {
    const targetText = extractEvaluationText(text);
    if (!targetText || typeof targetText !== 'string' || targetText.length === 0) return 0;
    const clean = targetText.toLowerCase();
    const pos = ['excellent', 'groundbreaking', 'solid', 'strong', 'clear', 'novel', 'insightful', 'rigorous', 'well written', 'great', 'valuable', 'thorough', 'accept', 'good'];
    const neg = ['flawed', 'weak', 'poor', 'incorrect', 'lack', 'rejection', 'reject', 'marginal', 'unclear', 'invalid', 'shallow', 'insufficient', 'confusing', 'limited'];

    let score = 0;
    for (const w of pos) {
        if (clean.includes(w)) score += 2.0;
    }
    for (const w of neg) {
        if (clean.includes(w)) score -= 2.0;
    }
    return Math.max(-10, Math.min(10, parseFloat(score.toFixed(2))));
}

/**
 * Analyzes review sentiment using local deep learning ONNX model.
 * Sentiment is a heuristic signal, not a definitive assessment of review quality or recommendation.
 * Returns a normalized score from -10.00 (strong negative) to +10.00 (strong positive).
 * @param {string} text
 * @returns {Promise<number>}
 */
async function analyzeReviewSentimentAsync(text) {
    const targetText = extractEvaluationText(text);
    if (!targetText || typeof targetText !== 'string' || targetText.length === 0) {
        return 0;
    }
    if (isModelDisabled()) return analyzeReviewSentimentSync(targetText);

    try {
        const classifier = await getClassifier();
        // Truncate to 128 tokens for fast, robust evaluation inference
        const results = await classifier(targetText.slice(0, 500), { truncation: true, max_length: 128 });
        if (!results || results.length === 0) return 0;

        const { label, score } = results[0];
        const scaled = (score || 0) * 10;
        const normalized = label === 'POSITIVE' ? scaled : -scaled;
        return parseFloat(normalized.toFixed(2));
    } catch {
        console.warn('Local Transformers.js analysis unavailable; using local rule-based sentiment.');
        return analyzeReviewSentimentSync(targetText);
    }
}

/**
 * Batch analyzes review sentiment for multiple reviews.
 * @param {string[]} texts
 * @returns {Promise<number[]>}
 */
async function scoreSentimentBatch(texts, {
    primary = getClassifier,
    fallback = analyzeReviewSentimentSync,
    rulesOnly = isModelDisabled()
} = {}) {
    const evaluations = texts.map(extractEvaluationText);
    const validItems = evaluations.flatMap((text, index) => text ? [{ index, text }] : []);
    const scores = Array(texts.length).fill(null);
    if (validItems.length === 0) return { scores, method: null, version: null };

    if (!rulesOnly) {
        try {
            const classifier = await primary();
            for (let i = 0; i < validItems.length; i += 64) {
                const batch = validItems.slice(i, i + 64);
                const outputs = await classifier(batch.map(({ text }) => text.slice(0, 500)), { truncation: true, max_length: 128 });
                if (!Array.isArray(outputs) || outputs.length !== batch.length) throw new Error('Invalid sentiment results');
                batch.forEach(({ index }, j) => {
                    const { label, score } = outputs[j];
                    if (!['POSITIVE', 'NEGATIVE'].includes(label) || !Number.isFinite(score) || score <= 0 || score > 1) {
                        throw new Error('Invalid sentiment result');
                    }
                    scores[index] = Number((score * (label === 'POSITIVE' ? 10 : -10)).toFixed(2));
                });
            }
            return { scores, method: 'minilm', version: MODEL_VERSION };
        } catch {
            console.warn('Local Transformers.js batch analysis unavailable; using local rule-based sentiment.');
        }
    }

    for (const { index, text } of validItems) {
        const score = fallback(text);
        if (!Number.isFinite(score) || Math.abs(score) > 10) throw new Error('Local sentiment rules did not produce a valid score');
        scores[index] = score || null;
    }
    return { scores, method: rulesOnly ? 'rules' : 'rules_fallback', version: RULES_VERSION };
}

async function batchAnalyzeReviewSentiment(texts) {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const result = await scoreSentimentBatch(texts);
    return result.scores.map(score => score ?? 0);
}

module.exports = {
    getClassifier,
    getSentimentModelId,
    isModelDisabled,
    setClassifierFactoryForTests,
    extractEvaluationText,
    analyzeReviewSentimentAsync,
    analyzeReviewSentimentSync,
    scoreSentimentBatch,
    batchAnalyzeReviewSentiment,
};

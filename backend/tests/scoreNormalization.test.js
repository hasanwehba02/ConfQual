const test = require('node:test');
const assert = require('node:assert');
const { deriveBiasLabel } = require('../utils/scoreNormalization');

test('deriveBiasLabel returns calibrated for near-zero bias', () => {
    assert.strictEqual(deriveBiasLabel(0.3, 0.0, 5), 'calibrated');
    assert.strictEqual(deriveBiasLabel(-0.4, 0.0, 5), 'calibrated');
});

test('deriveBiasLabel returns lenient/strict for moderate bias', () => {
    assert.strictEqual(deriveBiasLabel(0.8, 0.0, 5), 'lenient');
    assert.strictEqual(deriveBiasLabel(-1.2, 0.0, 5), 'strict');
});

test('deriveBiasLabel returns extreme for strong bias', () => {
    assert.strictEqual(deriveBiasLabel(1.6, 0.0, 5), 'extreme');
    assert.strictEqual(deriveBiasLabel(-2.0, 0.0, 5), 'extreme');
});

test('deriveBiasLabel returns null for fewer than 3 reviews or missing stats', () => {
    assert.strictEqual(deriveBiasLabel(0.8, 0.0, 2), null);
    assert.strictEqual(deriveBiasLabel(null, 0.0, 5), null);
    assert.strictEqual(deriveBiasLabel(0.8, null, 5), null);
});

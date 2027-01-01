import test from 'node:test';
import assert from 'node:assert/strict';

const element = () => ({ classList: { add() {}, remove() {}, toggle() {} }, focus() {}, textContent: '' });
globalThis.window = { fetches: 0, renderPapersTable() {}, fetchPapers() { this.fetches++; } };
globalThis.document = { querySelectorAll: () => [], querySelector: element, getElementById: element };
const { state } = await import('../public/js/state.js');
const { applyFilterAndNavigate, clearFilters } = await import('../public/js/filters.js');

test('an alert loads the papers it names when the normal list leaves them out', () => {
    state.allPapers = [{ external_submission_id: 1 }];
    applyFilterAndNavigate('tab-papers', 'paper', '[1]');
    assert.equal(window.fetches, 0, 'nothing is missing');
    clearFilters('paper');
    assert.equal(window.fetches, 0);
    applyFilterAndNavigate('tab-papers', 'paper', '[1, 2]');
    assert.deepEqual(state.activePaperFilter, [1, 2]);
    assert.equal(window.fetches, 1);
    clearFilters('paper');
    assert.equal(state.activePaperFilter, null);
    assert.equal(window.fetches, 2, 'the normal list comes back');
});

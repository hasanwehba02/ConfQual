import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const context = {};
vm.runInNewContext(fs.readFileSync(new URL('../public/js/uploadView.js', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '').replaceAll('export function ', 'function ') +
    '\nglobalThis.formatReconciliation = formatReconciliation;', context);

const skipped = {
    blankRow: 0, missingSubmissionId: 0, missingPersonId: 0,
    unknownSubmission: 0, conflictingPersonNumber: 0, unresolvedParticipant: 0
};
const totals = { papers: 111, participants: 78, reviews: 207, comments: 312 };

test('the import report separates current reviews from superseded ones and empty rows from authors', () => {
    const text = context.formatReconciliation({
        reconciliation: {
            totals, reviews: { current: 174, superseded: 33, onDeletedPapers: 0 }, deletedPapers: 0,
            sheets: {
                reviews: { rows: 250, stored: 174, skipped: 76 }, assignments: { rows: 318, stored: 224, skipped: 92 },
                bids: { rows: 5, stored: 5, skipped: 0 }
            }
        },
        authorSummary: { rows: 382, linksAdded: 0, duplicateLinks: 0, skipped: { ...skipped, blankRow: 382 } }
    });
    assert.match(text, /207 review records \(174 current, 33 superseded\)/);
    assert.match(text, /Compare and Shared conferences count current reviews only\./);
    assert.match(text, /Not imported[^.]*: assignments \(92\), reviews \(76\)\./);
    assert.match(text, /Repeated rows ignored: assignments \(2\)\./);
    assert.match(text, /The Authors sheet has no author details \(382 empty rows\)/);
    assert.doesNotMatch(text, /checked 382 author rows|382 blank/);
});

test('populated author rows are counted without the empty ones, and older reports stay readable', () => {
    const text = context.formatReconciliation({
        reconciliation: { totals },
        authorSummary: { rows: 12, linksAdded: 9, duplicateLinks: 0, skipped: { ...skipped, blankRow: 2, missingPersonId: 1 } }
    });
    assert.match(text, /207 review records, counting every version/);
    assert.match(text, /checked 10 author rows\..*Skipped rows \(1 missing person number\)/);
});

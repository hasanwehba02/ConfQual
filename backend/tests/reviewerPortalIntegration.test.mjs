import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const main = fs.readFileSync(path.join(publicDir, 'js/main.js'), 'utf8');

test('reviewer portal has a labeled dialog, live status, and every required control', () => {
    const dialog = html.match(/<dialog id="reviewer-portal-dialog"[\s\S]*?<\/dialog>/)?.[0];
    assert.ok(dialog, 'reviewer dialog should exist');
    assert.match(dialog, /aria-labelledby="reviewer-portal-title"/);
    assert.match(dialog, /<p id="reviewer-portal-status" role="status" aria-live="polite"><\/p>/);
    for (const id of [
        'reviewer-invitations', 'reviewer-assignments', 'reviewer-paper-detail',
        'reviewer-paper-title', 'reviewer-paper-abstract', 'reviewer-paper-metadata',
        'reviewer-download-pdf'
    ]) {
        assert.match(dialog, new RegExp(`id="${id}"`), `${id} should be in the reviewer dialog`);
    }
    assert.match(html, /<button id="reviewer-portal-btn"[^>]*type="button">My reviews<\/button>/);
});

test('workspace mounting wires the reviewer portal', () => {
    assert.match(main, /import \{ wireReviewerPortal \} from '\.\/reviewerPortal\.js';/);
    const showWorkspace = main.slice(main.indexOf('function showWorkspace('));
    assert.match(showWorkspace, /wireReviewerPortal\(\);/);
});

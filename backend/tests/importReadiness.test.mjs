import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import db from '../config/database.js';
import routes from '../routes/importReadinessRoutes.js';

const id = '11111111-1111-4111-8111-111111111111';
test('readiness requires MFA and uses owned draft, same workspace and year without claiming authors', async () => {
    const original = db.query;
    const calls = [];
    db.query = async (sql, params) => {
        calls.push({ sql, params });
        return { rows: [{ paper_id: 7, external_submission_id: 42, title: 'Synthetic' }] };
    };
    const app = express();
    app.use((req, _res, next) => { req.user = { sub: 'creator' }; req.authUser = { email: 'creator@example.test', email_confirmed_at: '2026-01-01' }; next(); });
    app.use(routes.createImportReadinessRouter({ requireCreatorMfa: (req, res, next) => req.get('x-mfa') ? next() : res.sendStatus(403) }));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/drafts/${id}/import-readiness/3`;
    try {
        assert.equal((await fetch(url)).status, 403);
        assert.equal(calls.length, 0);
        const response = await fetch(url, { headers: { 'x-mfa': 'yes' } });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { editionId: 3, truncated: false, papers: [{ paperId: 7, sourceSubmissionId: 42, title: 'Synthetic', missingAbstract: true, missingPdf: true, verifiedAuthorClaim: false }] });
        assert.deepEqual(calls[0].params, [id, 'creator', 3, 'creator@example.test']);
        assert.match(calls[0].sql, /e\.workspace_id = d\.workspace_id AND e\.year = d\.year/);
        assert.match(calls[0].sql, /d\.lead_user_id = \$2/);
        assert.match(calls[0].sql, /m\.role = 'admin'/);
        db.query = async () => ({ rows: [] });
        assert.equal((await fetch(url, { headers: { 'x-mfa': 'yes' } })).status, 404);
    } finally { db.query = original; await new Promise(resolve => server.close(resolve)); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import appModule from '../app.js';

async function withServer(app, run) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        await run(`http://127.0.0.1:${server.address().port}`);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

function makeApp({ approved, aal = 'aal1', role = 'viewer' }) {
    return appModule.createApp({
        authMiddleware(req, _res, next) {
            req.user = {
                sub: 'synthetic-user', session_id: 'synthetic-session', aal,
                amr: aal === 'aal2' ? [{ method: 'totp' }] : []
            };
            req.authUser = {
                id: 'synthetic-user',
                email: 'member@example.test',
                email_confirmed_at: '2026-12-01T00:00:00Z',
                app_metadata: { confqual_access_approved: approved }
            };
            next();
        },
        // Model database membership. Client headers are deliberately not used
        // as identity, approval, or role evidence.
        workspaceMiddleware(req, _res, next) {
            req.workspaceId = 'synthetic-workspace';
            req.workspaceRole = role;
            next();
        },
        privilegedMfaMiddleware(req, res, next) {
            if (['admin', 'chair'].includes(req.workspaceRole) && req.user.aal !== 'aal2') {
                return res.status(403).json({ error: 'Multi-factor authentication required', code: 'mfa_required' });
            }
            next();
        }
    });
}

test('direct privileged API request cannot elevate a viewer or skip MFA with client headers', async () => {
    await withServer(makeApp({ approved: true, role: 'viewer' }), async base => {
        const response = await fetch(`${base}/api/conference-access/drafts`, {
            headers: { 'x-test-role': 'admin', 'x-test-aal': 'aal2' }
        });

        assert.equal(response.status, 403);
        assert.equal((await response.json()).code, 'mfa_required');
    });
});

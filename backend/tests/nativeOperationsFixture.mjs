import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import appModule from '../app.js';

export const skip = process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL';
export const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\nxref\n0 1\n0000000000 65535 f \ntrailer\n<<>>\nstartxref\n29\n%%EOF\n');

// A published synthetic conference, its people, and a server that trusts the actor in the bearer token.
export async function startConference(t, timeZone = 'Europe/Berlin') {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' &&
        ((target.port === '55442' && target.pathname === '/confqual_trial') ||
            (target.port === '55439' && target.pathname === '/confqual_support_trial'));
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const actors = Object.fromEntries(['lead', 'assistant', 'reviewer', 'author', 'coauthor', 'outsider'].map(name => [name, randomUUID()]));
    const emails = Object.fromEntries(Object.keys(actors).map(name => [name, `${name}@example.test`]));
    const workspace = randomUUID();
    const draft = randomUUID();
    const factor = randomUUID();
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [workspace, actors.lead, `operations-${workspace}`]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspace, actors.lead]);
    async function addConference(id, name) {
        await db.query('INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year) VALUES ($1, $2, $3, $4, 2028)',
            [id, workspace, actors.lead, name]);
        await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template) VALUES
            ($1, 'research', 1, now() + INTERVAL '1 hour', $2, '{"admission":"open","form":"blind_pdf","anonymous":true}'),
            ($1, 'demos', 1, now() + INTERVAL '2 hours', $2, '{"admission":"invited","form":"short_abstract","anonymous":false}')`, [id, timeZone]);
        await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
            VALUES ($1, $2, $3, 2028, 1, 1)`, [id, workspace, name]);
    }
    await addConference(draft, 'Operations test');
    await db.query(`INSERT INTO native_chair_invitation (draft_id, email, invited_by, expires_at, status, accepted_by, resolved_at)
        VALUES ($1, $2, $3, now() + INTERVAL '1 day', 'accepted', $4, now())`, [draft, emails.assistant, actors.lead, actors.assistant]);
    const { rows: [invitation] } = await db.query(`INSERT INTO native_reviewer_invitation
        (draft_id, track, email, invited_by, expires_at, status, accepted_by, resolved_at)
        VALUES ($1, 'research', $2, $3, now() + INTERVAL '1 day', 'accepted', $4, now()) RETURNING id`,
    [draft, emails.reviewer, actors.lead, actors.reviewer]);
    const { rows: [appointment] } = await db.query(`INSERT INTO native_reviewer_appointment (draft_id, track, reviewer_id, invitation_id)
        VALUES ($1, 'research', $2, $3) RETURNING id`, [draft, actors.reviewer, invitation.id]);

    async function addPaper(title, { by = 'author', coauthors = [], draftId = draft, track = 'research' } = {}) {
        const id = randomUUID();
        await db.query('INSERT INTO native_submission (id, draft_id, track, policy_version, author_id) VALUES ($1, $2, $3, 1, $4)',
            [id, draftId, track, actors[by]]);
        const { rows: [file] } = await db.query('INSERT INTO native_submission_file (submission_id, content) VALUES ($1, $2) RETURNING id', [id, pdf]);
        await db.query(`INSERT INTO native_submission_revision (submission_id, version, request_id, request_hash, accepted_at, status,
            author_email, title, abstract, coauthors, file_id) VALUES ($1, 1, $2, $3, now(), 'submitted', $4, $5, 'Synthetic abstract', $6, $7)`,
        [id, randomUUID(), 'a'.repeat(64), emails[by], title, JSON.stringify(coauthors), file.id]);
        return id;
    }
    // Stands in for the decision release flow: a decision version, released unless told otherwise.
    async function decide(id, outcome = 'accept', release = true) {
        const { rows: [{ version }] } = await db.query(`INSERT INTO native_decision (submission_id, version, request_id, outcome, rationale, decided_by)
            SELECT $1, COALESCE(max(version), 0) + 1, $2, $3, 'SECRET-RATIONALE', $4 FROM native_decision WHERE submission_id = $1
            RETURNING version`, [id, randomUUID(), outcome, actors.lead]);
        if (release) await db.query('INSERT INTO native_decision_release (submission_id, decision_version, released_by) VALUES ($1, $2, $3)', [id, version, actors.lead]);
    }
    const withdraw = id => db.query(`INSERT INTO native_submission_revision (submission_id, version, request_id, request_hash, accepted_at, status,
            author_email, title, abstract, coauthors, file_id)
        SELECT submission_id, version + 1, gen_random_uuid(), request_hash, now(), 'withdrawn', author_email, title, abstract, coauthors, file_id
        FROM native_submission_revision WHERE submission_id = $1 ORDER BY version DESC LIMIT 1`, [id]);

    const app = appModule.createApp({
        authMiddleware(req, res, next) {
            const actor = req.get('authorization')?.slice('Bearer '.length);
            if (!actors[actor]) return res.status(401).end();
            const aal2 = req.get('x-mfa') !== 'false';
            const metadata = { confqual_access_approved: true };
            req.user = { sub: actors[actor], session_id: randomUUID(), aal: aal2 ? 'aal2' : 'aal1',
                amr: aal2 ? [{ method: 'totp' }] : [], app_metadata: metadata };
            req.authUser = { id: actors[actor], email: emails[actor], email_confirmed_at: req.get('x-unverified') ? null : '2026-01-01',
                app_metadata: { ...metadata, confqual_approved_totp_factor_id: factor } };
            next();
        },
        privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factor, async () => factor)
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const root = `http://127.0.0.1:${server.address().port}/api/conference-access`;
    const request = (url, { actor = 'lead', method = 'GET', body, headers = {} } = {}) => fetch(root + url, {
        method, headers: { Authorization: `Bearer ${actor}`, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
    });
    async function call(url, options) {
        const response = await request(url, options);
        const text = await response.text();
        return { status: response.status, text, body: text && text.startsWith('<') === false ? JSON.parse(text) : null };
    }
    return { db, workspace, draft, actors, emails, appointment: appointment.id, addConference, addPaper, decide, withdraw, root, request, call };
}

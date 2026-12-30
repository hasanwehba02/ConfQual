import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import appModule from '../app.js';

export const skip = process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL';
export { db };

// Two published conferences with a lead chair and an assisting chair, and a server that trusts the actor header.
export async function startDecisionFixture(t, { deadlineInMinutes = 60 } = {}) {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' && target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const actors = Object.fromEntries(['lead', 'assistant', 'reviewer1', 'reviewer2', 'reviewer3', 'author', 'coauthor',
        'listed', 'stranger', 'otherLead'].map(name => [name, randomUUID()]));
    const email = name => `${name.toLowerCase()}@example.test`;
    const [workspace, otherWorkspace, draft, sibling, factor] = Array.from({ length: 5 }, () => randomUUID());
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = ANY($1)', [[workspace, otherWorkspace]]);
        await db.end();
    });

    const deadline = new Date(Date.now() + deadlineInMinutes * 60 * 1000);
    for (const [space, lead, id, name] of [[workspace, 'lead', draft, 'Decisions'], [otherWorkspace, 'otherLead', sibling, 'Sibling']]) {
        await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [space, actors[lead], `decisions-${space}`]);
        await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [space, actors[lead]]);
        await db.query('INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year) VALUES ($1, $2, $3, $4, 2028)',
            [id, space, actors[lead], name]);
        await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
            VALUES ($1, 'research', 1, $2, 'UTC', $3), ($1, 'demos', 1, $4, 'UTC', $5)`,
        [id, deadline, { admission: 'open', form: 'blind_pdf', anonymous: true }, new Date(deadline.getTime() + 60 * 60 * 1000),
            { admission: 'invited', form: 'short_abstract', anonymous: false }]);
        await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
            VALUES ($1, $2, $3, 2028, 1, 1)`, [id, space, name]);
    }
    await db.query(`INSERT INTO native_chair_invitation (draft_id, email, invited_by, expires_at, status, accepted_by, resolved_at)
        VALUES ($1, $2, $3, clock_timestamp() + INTERVAL '7 days', 'accepted', $4, clock_timestamp())`,
    [draft, email('assistant'), actors.lead, actors.assistant]);

    const revise = async (id, version, { status = 'submitted', by = 'author', coauthors = [], title = `Paper ${id}` } = {}) => db.query(
        `INSERT INTO native_submission_revision (submission_id, version, request_id, request_hash, accepted_at, status,
            author_email, title, abstract, coauthors)
        VALUES ($1, $2, $3, $4, clock_timestamp(), $5, $6, $7, 'Synthetic abstract', $8)`,
        [id, version, randomUUID(), 'a'.repeat(64), status, email(by), title, JSON.stringify(coauthors)]);
    const paper = async ({ by = 'author', track = 'research', draftId = draft, coauthors, title } = {}) => {
        const id = randomUUID();
        await db.query('INSERT INTO native_submission (id, draft_id, track, policy_version, author_id) VALUES ($1, $2, $3, 1, $4)',
            [id, draftId, track, actors[by]]);
        await revise(id, 1, { by, coauthors, title });
        return id;
    };
    const claimCoauthor = (id, name) => db.query(
        'INSERT INTO native_submission_coauthor (submission_id, email, account_id) VALUES ($1, $2, $3)', [id, email(name), actors[name]]);
    const conflict = (id, name) => db.query(
        'INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [id, actors[name]]);

    const appointments = new Map();
    const appoint = async (name, track, draftId) => {
        const key = `${name}/${track}/${draftId}`;
        if (appointments.has(key)) return appointments.get(key);
        const { rows: [invitation] } = await db.query(`INSERT INTO native_reviewer_invitation
            (draft_id, track, email, invited_by, status, expires_at, accepted_by, resolved_at)
            VALUES ($1, $2, $3, $4, 'accepted', clock_timestamp() + INTERVAL '7 days', $5, clock_timestamp()) RETURNING id`,
        [draftId, track, email(name), actors.lead, actors[name]]);
        const { rows: [appointment] } = await db.query(`INSERT INTO native_reviewer_appointment (draft_id, track, reviewer_id, invitation_id)
            VALUES ($1, $2, $3, $4) RETURNING id`, [draftId, track, actors[name], invitation.id]);
        appointments.set(key, appointment.id);
        return appointment.id;
    };
    const assign = async (id, name, { track = 'research', draftId = draft } = {}) => {
        const { rows: [assignment] } = await db.query(`INSERT INTO native_review_assignment
            (draft_id, track, submission_id, appointment_id, assigned_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [draftId, track, id, await appoint(name, track, draftId), actors.lead]);
        return assignment.id;
    };
    const review = async (assignmentId, comments, version = 1) => {
        const { rows: [{ id }] } = await db.query(`INSERT INTO native_review (assignment_id) VALUES ($1)
            ON CONFLICT (assignment_id) DO UPDATE SET draft_version = native_review.draft_version RETURNING id`, [assignmentId]);
        await db.query(`INSERT INTO native_review_revision (review_id, version, request_id, form_version, submission_version,
                recommendation, confidence, comments_to_authors, comments_to_chairs)
            VALUES ($1, $2, $3, 1, 1, -3, 5, $4, 'SECRET-CHAIR-COMMENT')`, [id, version, randomUUID(), comments]);
    };

    const app = appModule.createApp({
        authMiddleware(req, res, next) {
            const actor = req.get('authorization')?.slice('Bearer '.length);
            if (!actors[actor]) return res.status(401).end();
            const aal2 = req.get('x-mfa') === 'true';
            const metadata = { confqual_access_approved: true };
            req.user = { sub: actors[actor], session_id: randomUUID(), aal: aal2 ? 'aal2' : 'aal1',
                amr: aal2 ? [{ method: 'totp' }] : [], app_metadata: metadata };
            req.authUser = { id: actors[actor], email: req.get('x-email') ?? email(actor), email_confirmed_at: req.get('x-unverified') ? null : '2026-01-01',
                app_metadata: { ...metadata, confqual_approved_totp_factor_id: factor } };
            next();
        },
        privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factor, async () => factor)
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/conference-access`;
    const call = async (actor, url, body, { method = body ? 'POST' : 'GET', mfa = true, headers = {} } = {}) => {
        const response = await fetch(base + url, {
            method,
            headers: { Authorization: `Bearer ${actor}`, 'x-mfa': String(mfa), ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {})
        });
        const text = await response.text();
        return { status: response.status, text, body: text ? JSON.parse(text) : null };
    };

    const chairUrl = `/native-chair/${draft}`;
    const decide = (id, fields = {}, actor = 'lead') => call(actor, `${chairUrl}/decisions/${id}`,
        { requestId: randomUUID(), version: 0, outcome: 'accept', rationale: 'SECRET-RATIONALE', message: 'Dear author', ...fields });
    const preview = async (ids, actor = 'lead') => (await call(actor, `${chairUrl}/decision-preview`, { submissionIds: ids })).body;
    const release = async (previews, actor = 'lead') => (await call(actor, `${chairUrl}/decision-releases`, {
        papers: previews.map(({ submissionId, version, contentHash }) => ({ submissionId, version, contentHash }))
    })).body;
    const authorDecision = (actor, id, { track = 'research', draftId = draft } = {}) =>
        call(actor, `/native-author/${draftId}/tracks/${track}/submissions/${id}/decision`);
    return { actors, email, workspace, draft, sibling, chairUrl, paper, revise, claimCoauthor, conflict, appoint, assign, review,
        call, decide, preview, release, authorDecision };
}

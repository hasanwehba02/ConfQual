import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import appModule from '../app.js';
import db from '../config/database.js';
import workspaceService from '../services/workspaceService.js';

test('auth context reads only active identity-bound grants without creating workspace access', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires the disposable migrated PostgreSQL database'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' &&
        ((target.port === '55442' && target.pathname === '/confqual_trial') ||
            (target.port === '55439' && target.pathname === '/confqual_support_trial'));
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const workspaceId = randomUUID();
    const leadId = randomUUID();
    const identities = Object.fromEntries([
        'legacyChair', 'expired', 'revoked', 'wrongEmail', 'unverified',
        'legacyViewerChair', 'workspaceViewer', 'author', 'coauthor', 'nativeChair', 'reviewer', 'unknown',
        'openTrackAuthor', 'importedAuthor', 'expiredImportAuthor', 'mismatchedImportAuthor'
    ].map(name => [name, randomUUID()]));
    const draftId = randomUUID();
    const submissionId = randomUUID();
    const reviewerInviteId = randomUUID();
    const reviewerAppointmentId = randomUUID();
    let fixtureCreated = false;
    let server;

    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        if (fixtureCreated) await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
        await db.end();
    });

    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [workspaceId, leadId, `auth-context-${workspaceId}`]);
    fixtureCreated = true;
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspaceId, leadId]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'viewer')",
        [workspaceId, identities.workspaceViewer]);
    const { rows: [conference] } = await db.query('INSERT INTO conference_series (workspace_id, name, acronym) VALUES ($1, $2, $3) RETURNING id',
        [workspaceId, `Context ${workspaceId}`, `C${workspaceId.slice(0, 2)}`]);
    await db.query(`INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
        VALUES ($1, $2, $3, 'lead_chair'), ($1, $2, $4, 'viewer')`,
    [workspaceId, conference.id, leadId, identities.legacyViewerChair]);

    await db.query(`INSERT INTO conference_invitation (workspace_id, conference_id, email, role, invited_by, expires_at)
        VALUES ($1, $2, 'chair-context@example.test', 'chair', $3, clock_timestamp() + INTERVAL '1 day'),
               ($1, $2, 'legacy-viewer-chair@example.test', 'chair', $3, clock_timestamp() + INTERVAL '1 day'),
               ($1, $2, 'expired-context@example.test', 'viewer', $3, clock_timestamp() - INTERVAL '1 day'),
               ($1, $2, 'revoked-context@example.test', 'viewer', $3, clock_timestamp() + INTERVAL '1 day')`,
    [workspaceId, conference.id, leadId]);
    await db.query(`UPDATE conference_invitation SET status = 'revoked', resolved_at = clock_timestamp()
        WHERE email = 'revoked-context@example.test'`);

    await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
        VALUES ($1, $2, $3, $4, 2032)`, [draftId, workspaceId, leadId, `Context ${draftId}`]);
    await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
        VALUES ($1, 'research', 1, clock_timestamp() + INTERVAL '1 day', 'UTC',
                '{"admission":"open","form":"blind_pdf","anonymous":true}'),
               ($1, 'demos', 1, clock_timestamp() + INTERVAL '1 day', 'UTC',
                '{"admission":"invited","form":"short_abstract","anonymous":false}')`, [draftId]);
    await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
        VALUES ($1, $2, $3, 2032, 1, 1)`, [draftId, workspaceId, `Context ${draftId}`]);

    const importDraftId = randomUUID();
    const { rows: [importDraft] } = await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
        VALUES ($1, $2, $3, $4, 2033) RETURNING id`, [importDraftId, workspaceId, leadId, `Import context ${workspaceId}`]);
    await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
        VALUES ($1, 'research', 1, clock_timestamp() + INTERVAL '1 day', 'UTC',
                '{"admission":"invited","form":"blind_pdf","anonymous":true}'),
               ($1, 'demos', 1, clock_timestamp() + INTERVAL '1 day', 'UTC',
                '{"admission":"invited","form":"short_abstract","anonymous":false}')`, [importDraft.id]);
    await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
        VALUES ($1, $2, $3, 2033, 1, 1)`, [importDraft.id, workspaceId, `Import context ${workspaceId}`]);

    const { rows: [edition] } = await db.query(`INSERT INTO edition (workspace_id, conference_id, year)
        VALUES ($1, $2, 2033) RETURNING id`, [workspaceId, conference.id]);
    const importedEmail = name => `${name}-${workspaceId}@example.test`.toLowerCase();
    let sourceSubmissionId = 1000;
    async function importSource(name, sourceEmail = importedEmail(name)) {
        const { rows: [researcher] } = await db.query(`INSERT INTO researcher (workspace_id, first_name, last_name, email)
            VALUES ($1, $2, 'Context', $3) RETURNING id`, [workspaceId, name, sourceEmail]);
        const { rows: [participant] } = await db.query(`INSERT INTO participant (workspace_id, researcher_id, edition_id)
            VALUES ($1, $2, $3) RETURNING id`, [workspaceId, researcher.id, edition.id]);
        const { rows: [paper] } = await db.query(`INSERT INTO paper (workspace_id, edition_id, external_submission_id, title)
            VALUES ($1, $2, $3, 'Imported context fixture') RETURNING id`, [workspaceId, edition.id, sourceSubmissionId++]);
        await db.query(`INSERT INTO paper_author_new (workspace_id, paper_id, participant_id, is_corresponding)
            VALUES ($1, $2, $3, true)`, [workspaceId, paper.id, participant.id]);
        return { paper, participant };
    }
    async function nominate(name, { status = 'nominated', expires = '1 day', sourceEmail = importedEmail(name) } = {}) {
        const source = await importSource(name, sourceEmail);
        await db.query(`INSERT INTO native_import_continuation
            (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title, track,
             nominated_email, nominated_by, expires_at, status)
            VALUES ($1, $2, 2033, $3, $4, $5, 'Imported context fixture', 'research', $6, $7,
                    clock_timestamp() + $8::interval, $9)`,
        [importDraft.id, workspaceId, edition.id, source.paper.id, source.participant.id,
            importedEmail(name), leadId, expires, status]);
    }
    await nominate('importedAuthor');
    await nominate('expiredImportAuthor', { expires: '-1 second' });
    await nominate('mismatchedImportAuthor', { sourceEmail: `different-${workspaceId}@example.test` });

    await db.query(`INSERT INTO native_author_invitation
        (draft_id, email, invited_by, expires_at, status, accepted_by, resolved_at)
        VALUES ($1, 'pending-author@example.test', $2, clock_timestamp() + INTERVAL '1 day', 'pending', NULL, NULL),
               ($1, 'author@example.test', $2, clock_timestamp() + INTERVAL '1 day', 'accepted', $3, clock_timestamp())`,
    [draftId, leadId, identities.author]);
    await db.query(`INSERT INTO native_chair_invitation
        (draft_id, email, invited_by, expires_at, status, accepted_by, resolved_at)
        VALUES ($1, 'native-chair@example.test', $2, clock_timestamp() + INTERVAL '1 day', 'accepted', $3, clock_timestamp()),
               ($1, 'workspace-viewer-chair@example.test', $2, clock_timestamp() + INTERVAL '1 day', 'accepted', $4, clock_timestamp())`,
    [draftId, leadId, identities.nativeChair, identities.workspaceViewer]);
    await db.query(`INSERT INTO native_reviewer_invitation
        (id, draft_id, track, email, invited_by, status, expires_at, accepted_by, resolved_at)
        VALUES ($1, $2, 'research', 'reviewer@example.test', $3, 'accepted', clock_timestamp() + INTERVAL '1 day', $4, clock_timestamp())`,
    [reviewerInviteId, draftId, leadId, identities.reviewer]);
    await db.query(`INSERT INTO native_reviewer_appointment (id, draft_id, track, reviewer_id, invitation_id)
        VALUES ($1, $2, 'research', $3, $4)`,
    [reviewerAppointmentId, draftId, identities.reviewer, reviewerInviteId]);

    await db.query(`INSERT INTO native_submission (id, draft_id, track, policy_version, author_id)
        VALUES ($1, $2, 'research', 1, $3)`, [submissionId, draftId, identities.author]);
    await db.query(`INSERT INTO native_submission_revision
        (submission_id, version, request_id, request_hash, accepted_at, status, author_email, title, abstract, coauthors)
        VALUES ($1, 1, $2, $3, clock_timestamp(), 'submitted', 'author@example.test', 'Synthetic', 'Abstract',
                '[{"email":"coauthor@example.test","name":"Coauthor"}]')`,
    [submissionId, randomUUID(), 'a'.repeat(64)]);
    await db.query(`INSERT INTO native_submission_coauthor (submission_id, email, account_id)
        VALUES ($1, 'coauthor@example.test', $2)`, [submissionId, identities.coauthor]);

    const emailUser = (email, verified = true) => ({
        email,
        email_confirmed_at: verified ? '2026-12-01T00:00:00Z' : null
    });
    await db.query('INSERT INTO native_conference_author (draft_id, account_id) VALUES ($1, $2), ($1, $3), ($1, $4), ($1, $5), ($1, $6)',
        [draftId, identities.openTrackAuthor, identities.expired, identities.revoked, identities.wrongEmail, identities.unverified]);
    const contexts = await db.withTransaction(async client => {
        await client.query('SET TRANSACTION READ ONLY');
        return {
            pendingChair: await workspaceService.resolveAuthContext({ sub: identities.legacyChair }, emailUser('chair-context@example.test')),
            legacyViewerChair: await workspaceService.resolveAuthContext({ sub: identities.legacyViewerChair }, emailUser('legacy-viewer-chair@example.test')),
            workspaceViewer: await workspaceService.resolveAuthContext({ sub: identities.workspaceViewer }, emailUser('workspace-viewer-chair@example.test')),
            expired: await workspaceService.resolveAuthContext({ sub: identities.expired }, emailUser('expired-context@example.test')),
            revoked: await workspaceService.resolveAuthContext({ sub: identities.revoked }, emailUser('revoked-context@example.test')),
            wrongEmail: await workspaceService.resolveAuthContext({ sub: identities.wrongEmail }, emailUser('someone-else@example.test')),
            unverified: await workspaceService.resolveAuthContext({ sub: identities.unverified }, emailUser('chair-context@example.test', false)),
            author: await workspaceService.resolveAuthContext({ sub: identities.author }, {}),
            coauthor: await workspaceService.resolveAuthContext({ sub: identities.coauthor }, {}),
            nativeChair: await workspaceService.resolveAuthContext({ sub: identities.nativeChair }, {}),
            reviewer: await workspaceService.resolveAuthContext({ sub: identities.reviewer }, {}),
            submissionAuthor: await workspaceService.resolveAuthContext({ sub: identities.author }, {}),
            openTrackAuthor: await workspaceService.resolveAuthContext(
                { sub: identities.openTrackAuthor }, emailUser(importedEmail('openTrackAuthor'))),
            unknown: await workspaceService.resolveAuthContext({ sub: identities.unknown }, {})
        };
    });

    const context = (conferenceOnly, mfaRequired = false) => ({
        workspaceId: null, role: 'viewer', conferenceOnly, accessUnavailable: !conferenceOnly, mfaRequired
    });
    assert.deepEqual(contexts.pendingChair, context(true, true));
    assert.deepEqual(contexts.legacyViewerChair, context(true, true));
    assert.deepEqual(contexts.workspaceViewer, {
        workspaceId, role: 'viewer', conferenceOnly: false, accessUnavailable: false, mfaRequired: true
    });
    // Expired, revoked, and mismatched invitations do not grant privileged
    // context; these verified identities can still see the published open track.
    assert.deepEqual(contexts.expired, context(true));
    assert.deepEqual(contexts.revoked, context(true));
    assert.deepEqual(contexts.wrongEmail, context(true));
    assert.deepEqual(contexts.unverified, context(false));
    assert.deepEqual(contexts.author, context(true));
    assert.deepEqual(contexts.coauthor, context(true));
    assert.deepEqual(contexts.submissionAuthor, context(true));
    assert.deepEqual(contexts.nativeChair, context(true, true));
    assert.deepEqual(contexts.reviewer, context(true, true));
    assert.deepEqual(contexts.openTrackAuthor, context(true));
    assert.deepEqual(contexts.unknown, context(false));

    // A published open track alone exposes the author context. Once admission
    // closes, imported nominations are recognized only while their matching
    // source author and nomination are both live.
    await db.query(`UPDATE draft_track_policy
        SET template = '{"admission":"invited","form":"blind_pdf","anonymous":true}'
        WHERE draft_id = $1 AND track = 'research'`, [draftId]);
    const importedContexts = await db.withTransaction(async client => {
        await client.query('SET TRANSACTION READ ONLY');
        return {
            nominated: await workspaceService.resolveAuthContext(
                { sub: identities.importedAuthor }, emailUser(importedEmail('importedAuthor'))),
            expired: await workspaceService.resolveAuthContext(
                { sub: identities.expiredImportAuthor }, emailUser(importedEmail('expiredImportAuthor'))),
            mismatched: await workspaceService.resolveAuthContext(
                { sub: identities.mismatchedImportAuthor }, emailUser(importedEmail('mismatchedImportAuthor'))),
            closedTrackOnly: await workspaceService.resolveAuthContext(
                { sub: identities.openTrackAuthor }, emailUser(importedEmail('openTrackAuthor')))
        };
    });
    assert.deepEqual(importedContexts.nominated, context(true));
    assert.deepEqual(importedContexts.expired, context(false));
    assert.deepEqual(importedContexts.mismatched, context(false));
    assert.deepEqual(importedContexts.closedTrackOnly, context(false));

    const app = appModule.createApp({
        authMiddleware(req, res, next) {
            if (req.get('authorization') !== 'Bearer chair') {
                return res.status(401).json({ error: 'Authentication required' });
            }
            req.user = { sub: identities.legacyChair, session_id: randomUUID(), aal: 'aal1', amr: [] };
            req.authUser = {
                id: identities.legacyChair,
                email: 'chair-context@example.test',
                email_confirmed_at: '2026-12-01T00:00:00Z',
                app_metadata: { confqual_access_approved: false }
            };
            next();
        }
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${base}/api/auth/context`, { headers: { authorization: 'Bearer chair' } });
    assert.equal(response.status, 200);
    const account = await response.json();
    assert.equal(account.role, 'viewer');
    assert.equal(account.conferenceOnly, true);
    assert.equal(account.mfaRequired, true);
    assert.equal(account.trustedSetupApproved, false);
    const { rows: [pendingChairInvite] } = await db.query(`SELECT id, role FROM conference_invitation
        WHERE email = 'chair-context@example.test' AND status = 'pending'`);
    const invitations = await fetch(`${base}/api/conference-access/invitations`, {
        headers: { authorization: 'Bearer chair' }
    });
    assert.equal(pendingChairInvite.role, 'chair');
    assert.deepEqual([invitations.status, (await invitations.json()).code], [403, 'mfa_required'], 'invitations wait until the authenticator is set up');
});

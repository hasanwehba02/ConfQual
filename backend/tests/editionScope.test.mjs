import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import appModule from '../app.js';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import analyticsService from '../services/analyticsService.js';
import reportService from '../services/reportService.js';
import helpers from '../repositories/analytics/helpers.js';

const { createPrivilegedMfaMiddleware } = auth;

// Two conferences share a workspace. Names and addresses carry the conference, so any mix-up is visible.
async function conference(name, uploadedAt) {
    const { rows: [series] } = await db.query('INSERT INTO conference_series (name) VALUES ($1) RETURNING id', [`${name} conference`]);
    const { rows: [edition] } = await db.query('INSERT INTO edition (conference_id, year, uploaded_at) VALUES ($1, 2027, $2) RETURNING id',
        [series.id, uploadedAt]);
    const { rows: papers } = await db.query(`INSERT INTO paper (edition_id, external_submission_id, title)
        VALUES ($1, 1, $2), ($1, 2, $3) RETURNING id`, [edition.id, `${name} paper one`, `${name} paper two`]);
    const reviewers = [];
    for (const role of ['first', 'second']) {
        const { rows: [researcher] } = await db.query('INSERT INTO researcher (first_name, last_name, email) VALUES ($1, $2, $3) RETURNING id',
            [name, `${role} reviewer`, `${name.toLowerCase()}.${role}@example.test`]);
        const { rows: [participant] } = await db.query('INSERT INTO participant (researcher_id, edition_id) VALUES ($1, $2) RETURNING id', [researcher.id, edition.id]);
        await db.query("INSERT INTO evaluator (participant_id, evaluator_role) VALUES ($1, 'pc_member')", [participant.id]);
        reviewers.push(participant.id);
        for (const { id } of papers) {
            await db.query('INSERT INTO assignment (paper_id, participant_id) VALUES ($1, $2)', [id, participant.id]);
            await db.query("INSERT INTO review (paper_id, participant_id, review_text, total_score) VALUES ($1, $2, 'Too short', 1)", [id, participant.id]);
        }
        // Beta reviewers got half of what they bid for; Alpha reviewers got everything.
        for (const { id } of name === 'Beta' ? papers.slice(1) : papers) {
            await db.query("INSERT INTO bid (paper_id, participant_id, bid) VALUES ($1, $2, 'yes')", [id, participant.id]);
        }
    }
    await db.query('INSERT INTO conflict (paper_id, participant_id) VALUES ($1, $2)', [papers[0].id, reviewers[0]]);
    return { seriesId: series.id, editionId: edition.id, reviewers };
}

test('an edition never shows another conference from the same workspace', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated PostgreSQL database'
}, async (t) => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' && target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' && target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Edition scope tests require the designated disposable database');

    const workspaceId = randomUUID();
    const factorId = randomUUID();
    const people = { admin: randomUUID(), chair: randomUUID() };
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
        await db.end();
    });
    await db.query("INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, 'Edition scope test')", [workspaceId, people.admin]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspaceId, people.admin]);
    const scoped = callback => db.withWorkspace(workspaceId, callback);
    const alpha = await scoped(() => conference('Alpha', '2027-01-01'));
    const beta = await scoped(() => conference('Beta', '2027-02-01')); // the latest upload
    // The chair was granted Alpha only and does not belong to the workspace.
    await db.query("INSERT INTO conference_member (workspace_id, conference_id, user_id, role) VALUES ($1, $2, $3, 'chair')",
        [workspaceId, alpha.seriesId, people.chair]);

    const app = appModule.createApp({
        privilegedMfaMiddleware: createPrivilegedMfaMiddleware(async () => factorId, async () => null),
        authMiddleware(req, _res, next) {
            const name = req.get('x-test-person');
            const app_metadata = { confqual_access_approved: true, confqual_approved_totp_factor_id: factorId };
            req.user = { sub: people[name], session_id: randomUUID(), aal: 'aal2', amr: [{ method: 'totp' }], app_metadata };
            req.authUser = { id: people[name], email: `${name}@example.test`, email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata };
            next();
        }
    });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const get = async (person, path) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { headers: { 'x-test-person': person } });
        return { status: response.status, text: await response.text() };
    };
    const lists = ['dashboard', 'alerts', 'reviewers', 'reviewer-quality', 'papers', 'paper-debates', 'submissions', 'system-analytics'];
    const others = ['expertise-match', 'quality-profile', 'conference-health', 'action-queue', 'alert-rules', 'papers/1'];

    for (const [name, own, other] of [['Alpha', alpha, 'Beta'], ['Beta', beta, 'Alpha']]) {
        for (const path of [...lists, ...others]) {
            await t.test(`${path} for ${name} holds nothing from ${other}`, async () => {
                const { status, text } = await get('admin', `/analytics/${path}?conferenceId=${own.editionId}`);
                assert.equal(status, 200);
                assert.doesNotMatch(text, new RegExp(other, 'i'));
                if (lists.includes(path)) assert.match(text, new RegExp(name));
            });
        }
    }

    await t.test('alert recipients and scorecards use the selected edition', async () => {
        const dashboard = JSON.parse((await get('admin', `/analytics/dashboard?conferenceId=${alpha.editionId}`)).text);
        const lowFeedback = dashboard.alerts.find(alert => alert.category === 'QUALITY');
        assert.deepEqual(lowFeedback.emailContext.recipients.map(person => person.email).sort(), ['alpha.first@example.test', 'alpha.second@example.test']);
        assert.deepEqual(lowFeedback.affectedIds.sort(), [...alpha.reviewers].sort());
        for (const analytics of [dashboard.systemAnalytics,
            JSON.parse((await get('admin', `/analytics/system-analytics?conferenceId=${alpha.editionId}`)).text),
            await scoped(() => analyticsService.getSystemAnalytics(null, alpha.editionId))]) {
            assert.equal(analytics.health.conferenceId, alpha.editionId);
            assert.equal(analytics.scorecard.satisfaction.score, 100, 'only Beta reviewers have low bidding satisfaction');
        }
        const scorecard = await scoped(() => analyticsService.getQualityScorecard(beta.editionId));
        assert.deepEqual(scorecard.satisfaction.deductions[0].affectedIds.sort(), [...beta.reviewers].sort());
    });

    await t.test('reviewer details and reports refuse a reviewer from the other conference', async () => {
        for (const suffix of ['', '/report']) {
            for (const edition of [alpha.editionId, 'abc', '']) {
                const { status, text } = await get('admin', `/analytics/reviewers/${beta.reviewers[0]}${suffix}?conferenceId=${edition}`);
                assert.equal(status, 404, `${suffix || 'details'} with "${edition}"`);
                assert.doesNotMatch(text, /beta/i);
            }
        }
        const report = reportService.buildReportHtml(await scoped(() => reportService.buildReportData(alpha.reviewers[0], alpha.editionId)));
        assert.match(report, /Alpha/);
        assert.doesNotMatch(report, /Beta/i);
    });

    await t.test('a chair granted one conference sees only its reviewers in the shared Action Center', async () => {
        const base = `/conference-access/${alpha.seriesId}/editions`;
        const { status, text } = await get('chair', `${base}/${alpha.editionId}/action-center`);
        assert.equal(status, 200);
        assert.match(text, /alpha\.second@example\.test/);
        assert.doesNotMatch(text, /beta/i);
        const { rows } = await scoped(() => db.query("SELECT affected_ids FROM alert_occurrence WHERE edition_id = $1 AND category = 'QUALITY'", [alpha.editionId]));
        assert.deepEqual(rows.map(row => row.affected_ids.map(Number).sort()), [[...alpha.reviewers].sort()]);
        assert.equal((await get('chair', `${base}/${beta.editionId}/action-center`)).status, 404);
        assert.equal((await get('chair', `/analytics/dashboard?conferenceId=${alpha.editionId}`)).status, 403);
    });

    await t.test('an edition that was asked for but cannot be found returns no conference', async () => {
        for (const id of ['conferenceId=2147483000', 'conferenceId=abc', `conferenceId=${beta.editionId}x`, 'conferenceId=0', 'conferenceId=-1',
            `conferenceId=${beta.editionId}&conferenceId=${alpha.editionId}`]) {
            for (const path of [...lists, 'papers/1']) {
                const { status, text } = await get('admin', `/analytics/${path}?${id}`);
                assert.ok([200, 404].includes(status), `${path}?${id} ${status}`);
                assert.doesNotMatch(text, /alpha|beta/i, `${path}?${id}`);
            }
        }
    });

    await t.test('only a request without any edition opens the latest upload', async () => {
        for (const path of lists) assert.match((await get('admin', `/analytics/${path}`)).text, /Beta/, path);
        await scoped(async () => {
            for (const missing of [undefined, null, '', {}, { confId: alpha.editionId }, [beta.editionId]]) {
                assert.equal(await helpers.resolveEditionId(missing), null, JSON.stringify(missing));
            }
            assert.deepEqual(await analyticsService.getReviewerQuality({ confId: alpha.editionId }), []);
        });
    });
});

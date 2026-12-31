import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import resetDatabase from '../utils/resetDatabase.js';
import { db, one, skip, start } from './nativeAnalyticsFixture.mjs';

test('who can read the analytics of a conference run here', { skip }, async t => {
    const f = await start(t);
    const coauthors = [{ name: 'Cora Author', email: f.email('coauthor') }];
    const add = async (title, { by, track, outcome = 'accept', released = true, reviewed = true, coauthors: others } = {}) => {
        const id = await f.paper({ title, by, track, coauthors: others });
        if (reviewed) await f.review(await f.assign(id, 'reviewer1', { track }), 2, `Text about ${title}`);
        if (outcome) await f.settle(id, outcome, released);
        return id;
    };
    const open = await add('Open paper', { coauthors });
    await add('Demo paper', { track: 'demos', coauthors });
    const later = await add('Later conflict');
    await add('LEAD-CONFLICT', { by: 'lead' });
    await f.conflict(await add('ASSISTANT-CONFLICT'), 'assistant');
    await add('UNRELEASED', { released: false });
    await add('UNDECIDED', { outcome: null });
    await f.settle(await add('CHANGED-DECISION'), 'reject', false);
    await f.revise(await add('WITHDRAWN'), 2, { status: 'withdrawn', title: 'WITHDRAWN' });
    await f.assign(await add('OWN-REVIEW-PENDING'), 'assistant');
    const drafted = await f.assign(open, 'reviewer2');
    await db.query(`INSERT INTO native_review (assignment_id, draft) VALUES ($1, '{"comments_to_authors":"UNSENT-DRAFT"}')`, [drafted]);
    // Closed to every chair: an imported conflict of this paper does not say whose it is.
    const series = await one("INSERT INTO conference_series (workspace_id, name) VALUES ($1, 'Imported') RETURNING id", [f.workspace]);
    const source = await one('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2028) RETURNING id', [f.workspace, series.id]);
    const sourcePaper = await one("INSERT INTO paper (workspace_id, edition_id, title, conflicts_complete) VALUES ($1, $2, 'Imported', false) RETURNING id", [f.workspace, source.id]);
    await db.query(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title, track, nominated_email, nominated_by, expires_at, status, claimed_by, submission_id, claimed_at, linked_by, linked_at)
        VALUES ($1, $2, 2028, $3, $4, 1, 'Imported', 'research', $5, $6, now() + INTERVAL '1 day', 'linked', $7, $8, now(), $6, now())`,
    [f.draft, f.workspace, source.id, sourcePaper.id, f.email('author'), f.actors.lead, f.actors.author, await add('CLOSED')]);
    for (const [name, role] of [['assistant', 'chair'], ['author', 'chair'], ['reviewer3', 'viewer'], ['stranger', 'admin']]) await f.member(name, role);
    const kept = ['Demo paper', 'Later conflict', 'Open paper'];

    await t.test('only the lead chair with a second factor can show it', async () => {
        for (const actor of ['assistant', 'reviewer1', 'author', 'stranger', 'otherLead']) {
            assert.equal((await f.show(actor)).status, 404, actor);
            assert.equal((await f.call(actor, `/drafts/${f.draft}/analytics`)).status, 404, actor);
        }
        assert.equal((await f.show('lead', { mfa: false })).status, 403);
        assert.equal((await f.show('lead', { headers: { 'x-unverified': '1' } })).status, 403);
        assert.deepEqual((await f.call('lead', `/drafts/${f.draft}/analytics`)).body, { shown: null });
    });

    let edition;
    const titles = async actor => (await f.read(actor, `/papers?conferenceId=${edition}&includeUnreviewed=true`)).body.items.map(paper => paper.title).sort();
    // Every way to read an edition, as this person sees it.
    const views = async actor => {
        const { rows: [row] } = await db.query(`SELECT p.id AS paper, (SELECT id FROM participant WHERE edition_id = $1 AND external_person_id = r.external_person_id LIMIT 1) AS person
            FROM paper p JOIN review v ON v.paper_id = p.id JOIN participant r ON r.id = v.participant_id WHERE p.edition_id = $1 LIMIT 1`, [edition]);
        const scope = `conferenceId=${edition}`;
        return Promise.all(['/conferences', '/comparison', ...['dashboard', 'alerts', 'papers', 'reviewers', 'submissions', 'system-analytics', 'quality-profile', 'reviewer-quality', 'paper-debates',
            'expertise-match', 'conference-health', 'late-submissions', 'papers/1', `reviewers/${row.person}`, 'action-queue', 'configuration', 'alert-rules', 'local-sentiment',
            'paper-custom-fields'].map(name => `/${name}?${scope}`), `/reviewers/${row.person}`, `/notes?editionId=${edition}`, `/notes?paperId=${row.paper}`,
            // A PDF, which only the chairs would get.
            ...(['lead', 'assistant'].includes(actor) ? [] : [`/reviewers/${row.person}/report`, `/reviewers/${row.person}/report?${scope}`])]
            .map(async path => ({ path, ...await f.read(actor, path) })));
    };

    await t.test('papers that a chair may not open, or without a released decision, are left out', async () => {
        const { status, body, text } = await f.show();
        assert.equal(status, 200, text);
        edition = body.shown.edition_id;
        assert.deepEqual([body.shown.papers, body.leftOut], [3, 8]);
        for (const actor of ['lead', 'assistant']) assert.deepEqual(await titles(actor), kept, actor);
        await f.scored(f.workspace).catch(() => {}); // the empty imported edition is never scored
        const { rows: stored } = await db.query(`SELECT to_jsonb(p) || COALESCE(to_jsonb(r), '{}') AS row FROM paper p LEFT JOIN review r ON r.paper_id = p.id WHERE p.edition_id = $1`, [edition]);
        const seen = JSON.stringify([stored, await views('lead')]);
        for (const secret of ['CONFLICT', 'UNRELEASED', 'UNDECIDED', 'CHANGED', 'WITHDRAWN', 'PENDING', 'CLOSED', 'UNSENT', 'SECRET']) assert.equal(seen.includes(secret), false, secret);
    });

    await t.test('chairs see reviewers, and authors only where the track names them', async () => {
        const list = (await f.read('lead', `/papers?conferenceId=${edition}&includeUnreviewed=true`)).body.items;
        const details = title => f.read('assistant', `/papers/${list.find(paper => paper.title === title).external_submission_id}?conferenceId=${edition}`);
        const blind = await details('Open paper');
        assert.equal(blind.body.authors.length, 2);
        assert.doesNotMatch(blind.text, /author@example|Cora/);
        assert.match(blind.text, /reviewer1@example\.test/);
        const demo = await details('Demo paper');
        assert.match(demo.text, /Cora/);
        assert.match(demo.text, /"email":"author@example\.test"/);
    });

    await t.test('everyone else in the workspace, and other workspaces, find nothing in any view', async () => {
        for (const actor of ['author', 'reviewer3', 'stranger', 'otherLead']) {
            for (const { path, status, text } of await views(actor)) {
                assert.ok(status === 200 || status === 404 || status === 403 || status === 400, `${actor} ${path} ${status}`);
                if (/reviewers\/|papers\//.test(path)) assert.equal(status, 404, `${actor} ${path}`);
                assert.doesNotMatch(text, /Open paper|Demo paper|Later conflict|reviewer1@|"Decisions"/, `${actor} ${path}`);
            }
        }
        const paper = await one('SELECT id FROM paper WHERE edition_id = $1 LIMIT 1', [edition]);
        assert.equal((await f.call('stranger', `/../analytics/conferences/${edition}`, undefined, { method: 'DELETE' })).status, 404);
        assert.equal((await f.call('author', '/../analytics/notes', { text: 'x', paperId: paper.id })).status, 404);
        assert.equal((await f.call('author', `/../analytics/alert-rules?conferenceId=${edition}`, { rules: [] }, { method: 'PUT' })).status >= 400, true);
        // No request may fall back to it either.
        assert.doesNotMatch((await f.read('author', '/dashboard')).text, /Open paper/);
        assert.equal((await f.read('lead', '/dashboard', { headers: { 'x-unverified': '1' } })).text.includes('Open paper'), false);
    });

    await t.test('members of the series and the import continuation do not get it', async () => {
        const { conference_id: id } = await one('SELECT conference_id FROM edition WHERE id = $1', [edition]);
        await db.query("INSERT INTO conference_member (workspace_id, conference_id, user_id, role) VALUES ($1, $2, $3, 'chair')", [f.workspace, id, f.actors.reviewer2]);
        assert.deepEqual((await f.call('reviewer2', `/${id}/editions`)).body, []);
        for (const path of ['', '/papers', '/action-center']) assert.equal((await f.call('reviewer2', `/${id}/editions/${edition}${path}`)).status, 404, path);
        assert.equal((await f.call('lead', `/drafts/${f.draft}/import-readiness`)).body.editions.some(row => row.id === edition), false);
        assert.equal((await f.call('lead', `/drafts/${f.draft}/import-readiness/${edition}`)).status, 404);
    });

    await t.test('a chair who gains a conflict loses the edition until it is updated without the paper', async () => {
        await f.read('assistant', `/dashboard?conferenceId=${edition}`); // now in the dashboard cache
        await f.conflict(later, 'assistant');
        assert.doesNotMatch((await f.read('assistant', `/dashboard?conferenceId=${edition}`)).text, /Later conflict/);
        assert.deepEqual(await titles('assistant'), []);
        assert.deepEqual(await titles('lead'), kept);

        const noteOn = (text, target) => f.call('lead', '/../analytics/notes', { text, editionId: edition, ...target });
        const about = title => one('SELECT id FROM paper WHERE edition_id = $1 AND title = $2', [edition, title]);
        assert.equal((await noteOn('General note', { editionNoteId: edition })).status, 200);
        assert.equal((await noteOn('PAPER-NOTE', { paperId: (await about('Later conflict')).id })).status, 200);
        await db.query("UPDATE alert_rule SET threshold_value = 7 WHERE edition_id = $1 AND rule_key = 'paper.high_spread_min'", [edition]);
        const before = edition;
        const { body } = await f.show();
        assert.deepEqual([body.shown.edition_id, body.shown.papers, body.leftOut], [before, 2, 9]);
        for (const actor of ['lead', 'assistant']) assert.deepEqual(await titles(actor), ['Demo paper', 'Open paper'], actor);
        const notes = (await f.read('assistant', `/notes?editionId=${edition}`)).body.map(note => note.text);
        assert.deepEqual(notes, ['General note']);
        assert.equal(Number((await one("SELECT threshold_value AS value FROM alert_rule WHERE edition_id = $1 AND rule_key = 'paper.high_spread_min'", [edition])).value), 7);
        assert.doesNotMatch(JSON.stringify(await views('assistant')), /Later conflict/);
    });

    await t.test('a chair whose role ends loses the edition', async () => {
        await db.query("UPDATE native_chair_invitation SET status = 'revoked' WHERE draft_id = $1", [f.draft]);
        assert.deepEqual(await titles('assistant'), []);
        await db.query("UPDATE native_chair_invitation SET status = 'accepted' WHERE draft_id = $1", [f.draft]);
    });

    await t.test('it works while the conference is archived and changes nothing there', async () => {
        assert.equal((await f.call('lead', `/drafts/${f.draft}/archive`, {})).status, 201);
        const { status, body } = await f.show();
        assert.deepEqual([status, body.shown.papers], [200, 2]);
        assert.deepEqual(await titles('assistant'), ['Demo paper', 'Open paper']);
        assert.equal((await f.show('assistant')).status, 404);
        assert.equal((await f.call('lead', `/drafts/${f.draft}/reopen`, {})).status, 200);
    });

    await t.test('an imported edition is never replaced, and next year can be published', async () => {
        const taken = randomUUID();
        const publish = async (id, name, year) => {
            await db.query('INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year) VALUES ($1, $2, $3, $4, $5)', [id, f.workspace, f.actors.lead, name, year]);
            await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
                SELECT $1, track, version, deadline, time_zone, template FROM draft_track_policy WHERE draft_id = $2`, [id, f.draft]);
            return f.call('lead', `/drafts/${id}/publication`, { researchVersion: 1, demosVersion: 1 });
        };
        assert.equal((await publish(randomUUID(), 'Decisions', 2029)).status, 201);
        assert.equal((await publish(randomUUID(), 'Imported', 2029)).status, 409);
        assert.equal((await publish(taken, 'Free', 2028)).status, 201);
        const empty = await f.call('lead', `/drafts/${taken}/analytics`, {});
        assert.equal(empty.status, 409, 'nothing released');
        const { id } = await one("INSERT INTO conference_series (workspace_id, name) VALUES ($1, 'Free') RETURNING id", [f.workspace]);
        await db.query('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2028)', [f.workspace, id]);
        const refused = await f.call('lead', `/drafts/${taken}/analytics`, {});
        assert.match(refused.body.error, /already has another edition/);
    });

    await t.test('deleting it or emptying the workspace leaves the conference alone', async () => {
        assert.equal((await f.call('lead', `/../analytics/conferences/${edition}`, undefined, { method: 'DELETE' })).status, 200);
        assert.deepEqual((await f.call('lead', `/drafts/${f.draft}/analytics`)).body, { shown: null });
        edition = (await f.show()).body.shown.edition_id;
        // As an administrator who cannot see the edition.
        await db.withWorkspace(f.workspace, () => db.withHiddenEditions([edition], resetDatabase));
        assert.equal(await one('SELECT 1 FROM edition WHERE id = $1', [edition]), undefined);
        assert.equal((await one('SELECT count(*)::int AS papers FROM native_submission WHERE draft_id = $1', [f.draft])).papers, 11);
    });
});

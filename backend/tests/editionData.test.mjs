import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import appModule from '../app.js';
import db from '../config/database.js';
import reportService from '../services/reportService.js';

const skip = process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL';

test('notes, configuration and settings stay with the edition they were given', { skip }, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' && target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const workspace = randomUUID();
    let role = 'admin';
    await db.query('INSERT INTO workspace (id, name) VALUES ($1, $2)', [workspace, `edition-data-${workspace}`]);
    const server = http.createServer(appModule.createApp({
        authMiddleware(req, _res, next) { req.user = { sub: randomUUID() }; req.authUser = { id: req.user.sub }; next(); },
        workspaceMiddleware(req, _res, next) { req.workspaceId = workspace; req.workspaceRole = role; db.withWorkspace(workspace, next); },
        privilegedMfaMiddleware(_req, _res, next) { next(); }
    }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });
    const call = async (method, path, body) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
            method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
        });
        return { status: response.status, body: await response.json() };
    };
    const one = async (sql, params) => (await db.withWorkspace(workspace, () => db.query(sql, params))).rows[0];
    const newSeries = async (id = null) => (await one(`INSERT INTO conference_series (id, name, acronym)
        VALUES (COALESCE($1, nextval('conference_series_id_seq')::int), $2, 'S') RETURNING id`, [id, `Series ${randomUUID()}`])).id;
    const participant = async edition => (await one(`WITH r AS (INSERT INTO researcher (first_name, last_name, email)
        VALUES ('Synthetic', 'Person', $2) RETURNING id)
        INSERT INTO participant (researcher_id, edition_id) SELECT id, $1 FROM r RETURNING id`, [edition, `${randomUUID()}@example.test`])).id;
    // Each edition has a person, whom older versions took for the author of a note.
    const newEdition = async (series, year, id = null) => {
        const edition = (await one(`INSERT INTO edition (id, conference_id, year)
            VALUES (COALESCE($1, nextval('edition_id_seq')::int), $2, $3) RETURNING id`, [id, series, year])).id;
        await participant(edition);
        return edition;
    };
    const paper = async edition => (await one(`INSERT INTO paper (edition_id, external_submission_id, title)
        VALUES ($1, 1, 'Synthetic paper') RETURNING id`, [edition])).id;
    const texts = async query => (await call('GET', `/analytics/notes?${query}`)).body.map(note => note.text).sort();
    const total = async () => (await one('SELECT count(*)::int AS n FROM note')).n;
    // As the settings page sends it.
    const conferenceNote = (edition, text) => call('POST', '/analytics/notes', { text, conferenceId: edition, editionId: edition });
    const editionNote = (edition, text) => call('POST', '/analytics/notes', { text, editionNoteId: edition, editionId: edition });

    await t.test('deleting the notes of an edition keeps conference-wide notes', async () => {
        const edition = await newEdition(await newSeries(), 2026);
        assert.equal((await conferenceNote(edition, 'wide')).status, 200);
        assert.equal((await editionNote(edition, 'edition')).status, 200);
        assert.equal((await call('DELETE', `/analytics/notes?editionId=${edition}`)).status, 200);
        assert.deepEqual(await texts(`editionId=${edition}`), ['wide']);
        assert.deepEqual(await texts(`conferenceId=${edition}`), ['wide']);
    });

    await t.test('a conference note belongs to the series of its edition, even when a series has the same ID', async () => {
        const own = await newSeries();
        const other = await newSeries(900000001);
        const edition = await newEdition(own, 2025, other);
        const otherEdition = await newEdition(other, 2026);
        assert.equal((await conferenceNote(edition, 'ours')).status, 200);
        assert.equal((await one('SELECT c.conference_id FROM conference_note c JOIN note n ON n.id = c.note_id WHERE n.edition_id = $1', [edition])).conference_id, own);
        assert.deepEqual(await texts(`conferenceId=${edition}`), ['ours']);
        assert.deepEqual(await texts(`conferenceId=${otherEdition}`), []);

        assert.equal((await conferenceNote(otherEdition, 'theirs')).status, 200);
        await editionNote(edition, 'edition');
        assert.equal((await call('DELETE', `/analytics/notes/conference/${edition}`)).status, 200);
        assert.deepEqual(await texts(`editionId=${edition}`), ['edition']);
        assert.deepEqual(await texts(`conferenceId=${otherEdition}`), ['theirs']);
    });

    await t.test('a note is refused, not filed elsewhere, when its edition is missing, gone or different', async () => {
        const series = await newSeries();
        const [edition, latest] = [await newEdition(series, 2026), await newEdition(series, 2099)];
        const [item, person] = [await paper(edition), await participant(latest)];
        const { id: topic } = await one('INSERT INTO topic (name) VALUES ($1) RETURNING id', [`Topic ${randomUUID()}`]);
        const before = await total();
        const gone = 2147483000;
        for (const [fields, status] of [
            [{}, 400], [{ topicId: topic }, 400], [{ editionId: gone }, 404], [{ conferenceId: gone }, 404],
            [{ paperId: gone, editionId: edition }, 404], [{ paperId: item, editionId: latest }, 400],
            [{ conferenceId: edition, editionId: await newEdition(await newSeries(), 2026) }, 400]
        ]) assert.equal((await call('POST', '/analytics/notes', { text: 'refused', ...fields })).status, status, JSON.stringify(fields));
        for (const path of [`?editionId=${gone}`, `/conference/${gone}`]) assert.equal((await call('DELETE', `/analytics/notes${path}`)).status, 404);
        assert.equal((await call('GET', `/analytics/notes?conferenceId=${gone}`)).status, 404);
        assert.equal(await total(), before, 'no unlinked note is left behind');

        const attached = await call('POST', '/analytics/notes', { text: 'on a paper', paperId: item });
        assert.equal(attached.body.edition_id, edition);
        assert.equal(attached.body.author_participant_id, null, 'the author is not guessed');
        const signed = await call('POST', '/analytics/notes', { text: 'signed', editionId: latest, authorParticipantId: person });
        assert.equal(signed.body.author_participant_id, person);
    });

    await t.test('configuration of a deleted edition is refused and no other edition changes', async () => {
        const series = await newSeries();
        const [gone, newest] = [await newEdition(series, 2025), await newEdition(series, 2026)];
        assert.equal((await call('PUT', `/analytics/configuration?conferenceId=${newest}`, { max_score: 3 })).status, 200);
        assert.equal((await call('DELETE', `/analytics/conferences/${gone}`)).status, 200);
        assert.equal((await call('PUT', `/analytics/configuration?conferenceId=${gone}`, { max_score: 9 })).status, 404);
        assert.equal((await call('GET', `/analytics/configuration?conferenceId=${gone}`)).status, 404);
        assert.equal((await call('GET', `/analytics/configuration?conferenceId=${newest}`)).body.max_score, 3);
        assert.deepEqual(await call('GET', '/analytics/configuration'), { status: 200, body: {} });
    });

    await t.test('deleting an edition removes its notes and keeps conference-wide notes and other editions', async () => {
        const series = await newSeries();
        const [edition, kept] = [await newEdition(series, 2025), await newEdition(series, 2026)];
        const [item, person] = [await paper(edition), await participant(edition)];
        const { id: review } = await one('INSERT INTO review (paper_id, participant_id) VALUES ($1, $2) RETURNING id', [item, person]);
        const { id: comment } = await one("INSERT INTO comment (paper_id, participant_id, comment_text) VALUES ($1, $2, 'Synthetic') RETURNING id", [item, person]);
        const { id: assignment } = await one('INSERT INTO assignment (paper_id, participant_id) VALUES ($1, $2) RETURNING id', [item, person]);
        await one('INSERT INTO author_participant (participant_id) VALUES ($1)', [person]);
        for (const fields of [{ paperId: item }, { decisionPaperId: item }, { participantId: person }, { reviewId: review },
            { commentId: comment }, { assignmentId: assignment }, { targetAuthorId: person }, { editionNoteId: edition }]) {
            assert.equal((await call('POST', '/analytics/notes', { text: 'gone', ...fields })).status, 200, JSON.stringify(fields));
        }
        await conferenceNote(edition, 'wide');
        // Older versions guessed the author from any edition, and could file a paper's note under another one.
        await one("INSERT INTO note (text, author_participant_id, edition_id) VALUES ('kept', $1, $2)", [person, kept]);
        await one(`WITH n AS (INSERT INTO note (text, author_participant_id, edition_id) VALUES ('misfiled', $1, $2) RETURNING id)
            INSERT INTO paper_note (note_id, paper_id) SELECT id, $3 FROM n`, [person, kept, item]);

        const removed = await call('DELETE', `/analytics/conferences/${edition}`);
        assert.equal(removed.status, 200, JSON.stringify(removed.body));
        assert.equal(await one('SELECT id FROM edition WHERE id = $1', [edition]), undefined);
        assert.deepEqual(await texts(`editionId=${kept}`), ['kept']);
        assert.deepEqual(await texts(`conferenceId=${kept}`), ['wide']);
        assert.equal((await one("SELECT count(*)::int AS n FROM note WHERE text = 'gone'")).n, 0);
    });

    await t.test('saving one setting keeps the other', async () => {
        assert.equal((await call('PUT', '/settings', { is_anonymized: true })).status, 200);
        assert.equal((await call('PUT', '/settings', { decision_editing_enabled: true })).status, 200);
        assert.deepEqual((await call('GET', '/settings')).body, { is_anonymized: true, decision_editing_enabled: true });
        assert.equal((await call('PUT', '/settings', { is_anonymized: null })).status, 400);
        assert.equal((await call('PUT', '/settings', { is_anonymized: false })).status, 200);
        assert.deepEqual((await call('GET', '/settings')).body, { is_anonymized: false, decision_editing_enabled: true });
    });

    await t.test('conference notes show in every edition, also after the last one was deleted; edition notes do not', async () => {
        const series = await newSeries();
        const [first, second] = [await newEdition(series, 2025), await newEdition(series, 2026)];
        assert.equal((await conferenceNote(first, 'reliable reviewer')).status, 200);
        assert.equal((await editionNote(first, 'only 2025')).status, 200);
        assert.deepEqual(await texts(`conferenceId=${second}`), ['reliable reviewer']);
        assert.deepEqual(await texts(`editionId=${second}`), []);
        for (const edition of [first, second]) assert.equal((await call('DELETE', `/analytics/conferences/${edition}`)).status, 200);
        const next = await newEdition(series, 2027);
        assert.deepEqual(await texts(`conferenceId=${next}`), ['reliable reviewer']);
        assert.deepEqual(await texts(`editionId=${next}`), []);
    });

    await t.test('viewers and support operators get no notes, on the page or in a report', async () => {
        const edition = await newEdition(await newSeries(), 2026);
        const person = await participant(edition);
        assert.equal((await call('POST', '/analytics/notes', { text: 'private', participantId: person, editionId: edition })).status, 200);
        const report = options => db.withWorkspace(workspace, () => reportService.buildReportData(person, edition, options));
        assert.equal((await report({ includeNotes: true })).notes.length, 1);
        assert.deepEqual([(await report()).notes, (await report()).paperNotes], [[], {}], 'left out unless asked for');
        try {
            role = 'viewer';
            assert.equal((await call('GET', `/analytics/notes?participantId=${person}`)).status, 403);
        } finally {
            role = 'admin';
        }
    });
});

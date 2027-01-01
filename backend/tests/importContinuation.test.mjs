import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import appModule from '../app.js';
import db from '../config/database.js';
import policyModule from '../services/trackPolicy.js';

test('import continuation requires explicit verified claims and confirmation without changing legacy records', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55442' && target.pathname === '/confqual_trial';
    const trial = target.hostname === '127.0.0.1' && target.port === '55439' && target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || trial || ci, 'Require a designated disposable database');

    const workspace = randomUUID();
    const draft = randomUUID();
    const actors = Object.fromEntries(['lead', 'assistant', 'author', 'outsider', 'recycled'].map(name => [name, randomUUID()]));
    const email = actor => `${actor === 'recycled' ? 'author' : actor}-${workspace}@example.test`;
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1,$2,$3)', [workspace, actors.lead, workspace]);
    await db.query("INSERT INTO workspace_member (workspace_id,user_id,role) VALUES ($1,$2,'admin')", [workspace, actors.lead]);
    await db.query(`INSERT INTO conference_draft (id,workspace_id,lead_user_id,name,year) VALUES ($1,$2,$3,'Synthetic target',2030)`,
        [draft, workspace, actors.lead]);
    for (const [track, template] of Object.entries(policyModule.trackTemplates)) {
        await db.query(`INSERT INTO draft_track_policy (draft_id, track,version,deadline,time_zone,template)
            VALUES ($1,$2,1,clock_timestamp() + INTERVAL '1 day','UTC',$3)`, [draft, track, template]);
    }
    await db.query(`INSERT INTO conference_publication (draft_id,workspace_id,name,year,research_version,demos_version)
        SELECT id,workspace_id,name,year,1,1 FROM conference_draft WHERE id = $1`, [draft]);
    const { rows: [series] } = await db.query("INSERT INTO conference_series (workspace_id,name) VALUES ($1,'Synthetic source') RETURNING id", [workspace]);
    const { rows: [edition] } = await db.query('INSERT INTO edition (workspace_id,conference_id,year) VALUES ($1,$2,2030) RETURNING id', [workspace, series.id]);
    async function participant(actor) {
        const { rows: [researcher] } = await db.query(`INSERT INTO researcher (workspace_id,first_name,last_name,email)
            VALUES ($1,$2,'Synthetic',$3) RETURNING id`, [workspace, actor, email(actor)]);
        const { rows: [person] } = await db.query(`INSERT INTO participant (workspace_id,researcher_id,edition_id)
            VALUES ($1,$2,$3) RETURNING id`, [workspace, researcher.id, edition.id]);
        return person.id;
    }
    const author = await participant('author');
    const lead = await participant('lead');
    const assistant = await participant('assistant');
    const paperIds = [];
    for (const externalId of [31, 32, 33]) {
        const { rows: [paper] } = await db.query(`INSERT INTO paper (workspace_id,edition_id,external_submission_id,title)
            VALUES ($1,$2,$3,'Synthetic imported paper') RETURNING id`, [workspace, edition.id, externalId]);
        await db.query(`INSERT INTO paper_author_new (workspace_id,paper_id,participant_id,is_corresponding)
            VALUES ($1,$2,$3,true)`, [workspace, paper.id, author]);
        paperIds.push(paper.id);
    }
    await db.query(`INSERT INTO native_chair_invitation (draft_id,email,invited_by,expires_at,status,accepted_by,resolved_at)
        VALUES ($1,$2,$3,clock_timestamp()+INTERVAL '1 day','accepted',$4,clock_timestamp())`,
    [draft, email('assistant'), actors.lead, actors.assistant]);

    const app = appModule.createApp({
        privilegedMfaMiddleware(req, res, next) {
            if (req.get('x-mfa') !== 'yes') return res.sendStatus(403);
            next();
        },
        authMiddleware(req, res, next) {
            const actor = req.get('authorization')?.split(' ')[1];
            if (!actors[actor]) return res.sendStatus(401);
            req.user = { sub: actors[actor] };
            req.authUser = { id: actors[actor], email: email(actor),
                email_confirmed_at: req.get('x-unverified') ? null : '2026-01-01',
                app_metadata: { confqual_access_approved: true } };
            next();
        }
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/conference-access`;
    const request = (path, actor, method = 'GET', body, headers = {}) => {
        const auth = { authorization: `Bearer ${actor}`, 'x-mfa': 'yes', ...headers };
        if (body && !(body instanceof FormData)) {
            auth['Content-Type'] = 'application/json';
            body = JSON.stringify(body);
        }
        return fetch(base + path, { method, headers: auth, body });
    };
    const chairPath = `/drafts/${draft}/import-continuations`;
    const authorPath = '/native-author/import-continuations';
    const nomination = paperId => ({ editionId: edition.id, paperId, track: 'research', email: email('author') });
    const submitPath = `/native-author/${draft}/tracks/research/submissions`;
    const submissionId = randomUUID();
    const form = new FormData();
    form.append('submission', JSON.stringify({ submissionId, title: 'Completed paper', abstract: 'Abstract', coauthors: [] }));
    const pdfContent = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n';
    const pdf = `${pdfContent}xref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \ntrailer\n<< /Root 1 0 R /Size 3 >>\nstartxref\n${pdfContent.length}\n%%EOF\n`;
    form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'paper.pdf');
    const submitted = await request(submitPath, 'author', 'POST', form);
    assert.equal(submitted.status, 201, await submitted.text());

    assert.equal((await request(chairPath, 'lead', 'GET', undefined, { 'x-mfa': 'no' })).status, 403);
    assert.equal((await request(chairPath, 'outsider', 'POST', nomination(paperIds[0]))).status, 404);
    assert.equal((await request(chairPath, 'lead', 'POST', { ...nomination(paperIds[0]), email: email('outsider') })).status, 404);
    await db.query('INSERT INTO conflict (workspace_id,paper_id,participant_id) VALUES ($1,$2,$3)', [workspace, paperIds[0], lead]);
    assert.equal((await request(chairPath, 'lead', 'POST', nomination(paperIds[0]))).status, 404);
    await db.query('DELETE FROM conflict WHERE workspace_id=$1 AND paper_id=$2', [workspace, paperIds[0]]);
    const create = await request(chairPath, 'lead', 'POST', nomination(paperIds[0]));
    assert.equal(create.status, 201);
    const pending = await create.json();
    assert.equal(pending.status, 'nominated');
    assert.equal(pending.verifiedAuthorClaim, false);
    assert.equal(pending.missingAbstract, true);
    assert.equal(pending.missingPdf, true);
    assert.equal(pending.sourceSubmissionId, 31);
    assert.ok(!JSON.stringify(pending).includes(email('author')));
    const repeat = await request(chairPath, 'lead', 'POST', nomination(paperIds[0]));
    assert.equal(repeat.status, 200);
    assert.equal((await repeat.json()).id, pending.id);
    const claimPath = `${authorPath}/${pending.id}/claim`;
    const confirmPath = `${chairPath}/${pending.id}/confirm`;
    assert.equal((await request(confirmPath, 'lead', 'POST')).status, 409);
    assert.deepEqual(await (await request(authorPath, 'outsider')).json(), []);
    assert.equal((await request(authorPath, 'author', 'GET', undefined, { 'x-unverified': 'yes' })).status, 403);
    const own = await (await request(authorPath, 'author')).json();
    assert.equal(own.find(row => row.id === pending.id).submissionId, null);
    assert.equal((await request(claimPath, 'outsider', 'POST', { submissionId })).status, 404);
    assert.equal((await request(claimPath, 'author', 'POST', { submissionId: randomUUID() })).status, 404);
    assert.equal((await request(claimPath, 'author', 'POST', { submissionId }, { 'x-unverified': 'yes' })).status, 403);
    const claims = await Promise.all([request(claimPath, 'author', 'POST', { submissionId }), request(claimPath, 'author', 'POST', { submissionId })]);
    assert.ok(claims.every(response => response.status === 200));
    assert.equal((await claims[0].json()).status, 'claimed');
    assert.equal((await request(claimPath, 'recycled', 'POST', { submissionId })).status, 404);
    assert.deepEqual(await (await request(authorPath, 'recycled')).json(), []);
    const waiting = (await (await request(chairPath, 'lead')).json()).find(row => row.id === pending.id);
    assert.equal(waiting.status, 'claimed');
    assert.equal(waiting.verifiedAuthorClaim, true);
    assert.equal(waiting.missingAbstract, false);
    assert.equal(waiting.missingPdf, false);
    assert.equal(waiting.submissionId, null);

    const second = await (await request(chairPath, 'lead', 'POST', nomination(paperIds[1]))).json();
    assert.equal((await request(`${authorPath}/${second.id}/claim`, 'author', 'POST', { submissionId })).status, 409);
    assert.equal((await request(`${chairPath}/${second.id}`, 'lead', 'DELETE')).status, 204);
    const expired = await (await request(chairPath, 'lead', 'POST', nomination(paperIds[2]))).json();
    await db.query('UPDATE native_import_continuation SET expires_at=clock_timestamp()-INTERVAL \'1 second\' WHERE id=$1', [expired.id]);
    assert.equal((await request(`${authorPath}/${expired.id}/claim`, 'author', 'POST', { submissionId })).status, 404);
    assert.equal((await request(chairPath, 'lead', 'POST', nomination(paperIds[2]))).status, 201);

    await db.query('INSERT INTO conflict (workspace_id,paper_id,participant_id) VALUES ($1,$2,$3),($1,$2,$4)',
        [workspace, paperIds[0], lead, assistant]);
    const chairSubmission = `/native-chair/${draft}/submissions/${submissionId}`;
    assert.equal((await request(chairSubmission, 'assistant')).status, 404);
    assert.equal((await request(confirmPath, 'lead', 'POST')).status, 404);
    assert.ok(!(await (await request(chairPath, 'lead')).json()).some(row => row.id === pending.id));
    await db.query('DELETE FROM conflict WHERE workspace_id=$1 AND paper_id=$2 AND participant_id=$3', [workspace, paperIds[0], lead]);
    const linked = await request(confirmPath, 'lead', 'POST');
    assert.equal(linked.status, 200);
    assert.equal((await linked.json()).submissionId, submissionId);
    assert.equal((await request(confirmPath, 'lead', 'POST')).status, 200);
    assert.equal((await request(`${chairPath}/${pending.id}`, 'lead', 'DELETE')).status, 409);
    assert.equal((await request(chairSubmission, 'assistant')).status, 404);
    assert.equal((await request(chairSubmission, 'lead')).status, 200);
    const { rows: [provenance] } = await db.query('SELECT * FROM native_import_continuation WHERE id=$1', [pending.id]);
    assert.equal(provenance.paper_id, paperIds[0]);
    assert.equal(provenance.participant_id, author);
    assert.equal(provenance.claimed_by, actors.author);
    assert.equal(provenance.linked_by, actors.lead);
    assert.equal((await db.query('SELECT id FROM paper WHERE workspace_id=$1', [workspace])).rowCount, 3);
    assert.equal((await db.query('SELECT id FROM participant WHERE workspace_id=$1', [workspace])).rowCount, 3);
    await db.query('UPDATE paper SET is_deleted=true WHERE id=$1', [paperIds[0]]);
    assert.equal((await request(chairSubmission, 'lead')).status, 404);
    assert.equal((await db.query('SELECT id FROM native_import_continuation WHERE id=$1', [pending.id])).rowCount, 1);

    // An imported conference can be set up under its own name, for the year of the import only.
    const publishAs = async (name, year) => {
        const { rows: [created] } = await db.query(`INSERT INTO conference_draft (id,workspace_id,lead_user_id,name,year)
            VALUES ($1,$2,$3,$4,$5) RETURNING id`, [randomUUID(), workspace, actors.lead, name, year]);
        for (const [track, days] of [['research', 1], ['demos', 2]]) {
            await db.query(`INSERT INTO draft_track_policy (draft_id, track,version,deadline,time_zone,template)
                VALUES ($1,$2,1,clock_timestamp() + $3 * INTERVAL '1 day','UTC',$4)`, [created.id, track, days, policyModule.trackTemplates[track]]);
        }
        const response = await request(`/drafts/${created.id}/publication`, 'lead', 'POST', { researchVersion: 1, demosVersion: 1 });
        return { id: created.id, status: response.status };
    };
    assert.equal((await publishAs('Synthetic source', 2031)).status, 409);
    const same = await publishAs('synthetic Source', 2030);
    assert.equal(same.status, 201);

    // Nominating everybody takes each paper with exactly one corresponding author, and no others.
    const addPaper = async (externalId, people) => {
        const { rows: [paper] } = await db.query(`INSERT INTO paper (workspace_id,edition_id,external_submission_id,title)
            VALUES ($1,$2,$3,'Synthetic imported paper') RETURNING id`, [workspace, edition.id, externalId]);
        for (const person of people) await db.query(`INSERT INTO paper_author_new (workspace_id,paper_id,participant_id,is_corresponding)
            VALUES ($1,$2,$3,true)`, [workspace, paper.id, person]);
        return paper.id;
    };
    const other = await participant('outsider');
    const ready = [await addPaper(41, [author]), await addPaper(42, [other])];
    await addPaper(43, [author, other]);
    await addPaper(44, []);
    const conflicted = await addPaper(45, [author]);
    await db.query('INSERT INTO conflict (workspace_id,paper_id,participant_id) VALUES ($1,$2,$3)', [workspace, conflicted, lead]);
    const own45 = await addPaper(46, [lead]);
    const allPath = `/drafts/${same.id}/import-continuations/all`;
    const everybody = { editionId: edition.id, track: 'research' };
    assert.equal((await request(allPath, 'lead', 'POST', everybody, { 'x-mfa': 'no' })).status, 403);
    assert.equal((await request(allPath, 'outsider', 'POST', everybody)).status, 404);
    assert.equal((await request(allPath, 'lead', 'POST', { ...everybody, track: 'other' })).status, 400);
    const active = async () => (await db.query(`SELECT paper_id, nominated_email FROM native_import_continuation
        WHERE draft_id = $1 AND status = 'nominated' ORDER BY paper_id`, [same.id])).rows;
    const all = await request(allPath, 'lead', 'POST', everybody);
    assert.equal(all.status, 200);
    const { nominated } = await all.json();
    const rows = await active();
    assert.equal(rows.length, nominated);
    for (const [index, address] of [email('author'), email('outsider')].entries()) {
        assert.equal(rows.find(row => row.paper_id === ready[index]).nominated_email, address);
    }
    assert.ok(!rows.some(row => [conflicted, own45].includes(row.paper_id) || paperIds.includes(row.paper_id) && row.paper_id !== paperIds[1]));
    assert.deepEqual(await (await request(allPath, 'lead', 'POST', everybody)).json(), { nominated: 0 });
    await db.query("UPDATE native_import_continuation SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE draft_id = $1", [same.id]);
    assert.deepEqual(await (await request(allPath, 'lead', 'POST', everybody)).json(), { nominated });
});

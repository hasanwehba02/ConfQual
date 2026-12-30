import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import appModule from '../app.js';
import db from '../config/database.js';
import auth from '../middleware/auth.js';

const minutes = count => new Date(Date.now() + count * 60 * 1000).toISOString();
const pdfBody = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n';
const pdf = `${pdfBody}xref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \ntrailer\n<< /Root 1 0 R /Size 3 >>\nstartxref\n${pdfBody.length}\n%%EOF\n`;

test('native conference roles across two workspaces and two conferences', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && ((target.port === '55442' && target.pathname === '/confqual_trial') ||
        (target.port === '55439' && target.pathname === '/confqual_support_trial'));
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const run = randomUUID().slice(0, 8);
    // One account often holds different roles in different conferences: "author" also
    // reviews in the second conference, where "reviewer" is the author.
    const names = ['leadA', 'leadB', 'assist', 'conflicted', 'author', 'claimed', 'unclaimed', 'reviewer', 'helper', 'stranger', 'unverified'];
    const actors = Object.fromEntries(names.map(name => [name, randomUUID()]));
    // The unverified account carries the address of a nominated coauthor.
    const email = name => `${name === 'unverified' ? 'unclaimed' : name.toLowerCase()}-${run}@example.test`;
    const workspaces = { leadA: randomUUID(), leadB: randomUUID() };
    const factor = randomUUID();
    const servers = [];
    let base;
    t.after(async () => {
        for (const server of servers) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = ANY($1::uuid[])', [Object.values(workspaces)]);
        await db.end();
    });
    for (const [lead, id] of Object.entries(workspaces)) {
        await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [id, actors[lead], `matrix-${id}`]);
        await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [id, actors[lead]]);
    }

    // Each app instance has its own request limit.
    async function serve() {
        const app = appModule.createApp({
            privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factor, async () => factor),
            authMiddleware(req, res, next) {
                const actor = req.get('authorization')?.split(' ')[1];
                if (!actors[actor]) return res.status(401).end();
                const aal2 = req.get('x-mfa') === 'true';
                req.user = { sub: actors[actor], session_id: randomUUID(), aal: aal2 ? 'aal2' : 'aal1',
                    amr: aal2 ? [{ method: 'totp' }] : [], app_metadata: {} };
                req.authUser = { id: actors[actor], email: email(actor),
                    email_confirmed_at: actor === 'unverified' ? null : '2026-01-01',
                    app_metadata: { confqual_approved_totp_factor_id: factor } };
                next();
            }
        });
        const server = app.listen(0, '127.0.0.1');
        servers.push(server);
        await new Promise(resolve => server.once('listening', resolve));
        base = `http://127.0.0.1:${server.address().port}/api/conference-access`;
    }
    await serve();

    function call(actor, method, path, body, mfa = true) {
        const headers = { authorization: `Bearer ${actor}`, 'x-mfa': String(mfa) };
        if (body && !(body instanceof FormData)) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(body);
        }
        return fetch(base + path, { method, headers, body });
    }
    async function ok(...args) {
        const response = await call(...args);
        const text = await response.text();
        assert.ok(response.ok, `${args.slice(0, 3).join(' ')} returned ${response.status} ${text}`);
        return text ? JSON.parse(text) : null;
    }

    const coauthor = name => ({ name: `Private ${name}`, email: email(name) });
    const fileName = `private-author-${run}.pdf`;
    const paperForm = data => {
        const form = new FormData();
        form.append('submission', JSON.stringify(data));
        form.append('file', new Blob([pdf], { type: 'application/pdf' }), fileName);
        return form;
    };

    async function publish(lead, name) {
        const draft = await ok(lead, 'POST', '/drafts', { workspaceId: workspaces[lead], name: `${name} ${run}`, year: 2030 });
        for (const [track, offset] of [['research', 60], ['demos', 120]]) {
            await ok(lead, 'PUT', `/drafts/${draft.id}/tracks/${track}`, { version: 0, deadline: minutes(offset), timeZone: 'UTC' });
        }
        await ok(lead, 'POST', `/drafts/${draft.id}/publication`, { researchVersion: 1, demosVersion: 1 });
        return draft.id;
    }
    async function submit(author, draft, coauthors = []) {
        const submissionId = randomUUID();
        const receipt = await ok(author, 'POST', `/native-author/${draft}/tracks/research/submissions`,
            paperForm({ submissionId, title: 'Synthetic title', abstract: 'Synthetic abstract', coauthors }));
        return { id: submissionId, receipt };
    }
    async function appointReviewer(lead, draft, reviewer) {
        const invitation = await ok(lead, 'POST', `/drafts/${draft}/reviewer-invitations`, { track: 'research', email: email(reviewer) });
        await ok(reviewer, 'POST', `/native-reviewers/invitations/${invitation.id}/accept`);
        return (await ok(lead, 'GET', `/drafts/${draft}/reviewer-invitations`)).find(row => row.id === invitation.id).appointment_id;
    }
    const assign = (lead, draft, submissionId, appointmentId) =>
        ok(lead, 'POST', `/native-chair/${draft}/reviewers/research/assignments`, { submissionId, appointmentId });

    const conferences = [
        { roles: { lead: 'leadA', assist: 'assist', conflicted: 'conflicted', author: 'author', claimed: 'claimed', unclaimed: 'unclaimed', reviewer: 'reviewer', subreviewer: 'helper' } },
        { roles: { lead: 'leadB', author: 'reviewer', reviewer: 'author' } }
    ];
    for (const [index, conference] of conferences.entries()) {
        const { roles } = conference;
        conference.draft = await publish(roles.lead, `Matrix ${index}`);
        conference.coauthors = ['claimed', 'unclaimed'].filter(role => roles[role]).map(coauthor);
        const paper = await submit(roles.author, conference.draft, conference.coauthors);
        conference.paper = paper.id;
        conference.version = 1;
        for (const role of ['assist', 'conflicted'].filter(role => roles[role])) {
            const invitation = await ok(roles.lead, 'POST', `/drafts/${conference.draft}/chair-invitations`, { email: email(roles[role]) });
            await ok(roles[role], 'POST', `/native-chair/invitations/${invitation.id}/accept`);
        }
        if (roles.conflicted) await ok(roles.conflicted, 'POST', `/native-chair/${conference.draft}/submissions/${paper.id}/conflict`);
        if (roles.claimed) await ok(roles.claimed, 'POST', `/native-author/${conference.draft}/tracks/research/submissions/${paper.id}/coauthor-claim`);
        await assign(roles.lead, conference.draft, paper.id, await appointReviewer(roles.lead, conference.draft, roles.reviewer));
        conference.delegation = randomUUID();
        if (roles.subreviewer) {
            await ok(roles.lead, 'PUT', `/native-chair/${conference.draft}/delegation-policy/research`, { perReviewer: 1, perPaper: 1 });
            conference.delegation = (await ok(roles.reviewer, 'POST', `/native-reviewers/${conference.draft}/assignments/${paper.id}/delegations`,
                { email: email(roles.subreviewer) })).id;
            await ok(roles.lead, 'POST', `/native-chair/${conference.draft}/delegations/${conference.delegation}/approve`);
            await ok(roles.subreviewer, 'POST', `/native-subreviewers/delegations/${conference.delegation}/accept`);
        }
        conference.secrets = [fileName, ...['author', 'claimed', 'unclaimed'].filter(role => roles[role])
            .flatMap(role => [email(roles[role]), actors[roles[role]], `Private ${roles[role]}`])];
    }

    const own = c => `/native-author/${c.draft}/tracks/research/submissions`;
    const chair = c => `/native-chair/${c.draft}/submissions`;
    const review = c => `/native-reviewers/${c.draft}/assignments`;
    const help = c => `/native-subreviewers/delegations/${c.delegation}`;
    // Nobody may list their own address as a coauthor, so leave it out to reach the access check.
    const metadata = (c, actor) => ({ title: 'Synthetic title', abstract: 'Synthetic abstract',
        coauthors: c.coauthors.filter(person => person.email !== email(actor)) });
    const authors = ['author', 'claimed'];
    const chairs = ['lead', 'assist'];
    // [permission, method, path, allowed roles, { mfa, body }]. Every other account must be refused.
    // Rows that change data come last, in an order that keeps later rows meaningful.
    let extensions = 0;
    const demosDeadline = async c => (await ok(c.roles.lead, 'GET', `/drafts/${c.draft}/deadlines`)).find(row => row.track === 'demos').deadline;
    const matrix = [
        ['list own submissions', 'GET', own, authors],
        ['read submission', 'GET', c => `${own(c)}/${c.paper}`, authors],
        ['download own file', 'GET', c => `${own(c)}/${c.paper}/revisions/${c.version}/file`, authors],
        ['list coauthor claims', 'GET', () => '/native-author/coauthor-claims', ['unclaimed']],
        ['list as chair', 'GET', chair, chairs, { mfa: true }],
        ['read as chair', 'GET', c => `${chair(c)}/${c.paper}`, chairs, { mfa: true }],
        ['download as chair', 'GET', c => `${chair(c)}/${c.paper}/revisions/${c.version}/file`, chairs, { mfa: true }],
        ['list as reviewer', 'GET', review, ['reviewer'], { mfa: true }],
        ['read as reviewer', 'GET', c => `${review(c)}/${c.paper}`, ['reviewer'], { mfa: true }],
        ['download as reviewer', 'GET', c => `${review(c)}/${c.paper}/file`, ['reviewer'], { mfa: true }],
        ['list own delegations', 'GET', c => `${review(c)}/${c.paper}/delegations`, ['reviewer'], { mfa: true }],
        ['list delegations as chair', 'GET', c => `/native-chair/${c.draft}/delegations`, [...chairs, 'conflicted'], { mfa: true }],
        ['read as subreviewer', 'GET', c => `${help(c)}/paper`, ['subreviewer'], { mfa: true }],
        ['download as subreviewer', 'GET', c => `${help(c)}/file`, ['subreviewer'], { mfa: true }],
        ['draft a contribution', 'PUT', c => `${help(c)}/contribution`, ['subreviewer'], { mfa: true, body: () => ({ draftVersion: 0, text: 'Synthetic' }) }],
        ['read deadlines', 'GET', c => `/drafts/${c.draft}/deadlines`, [...chairs, 'conflicted'], { mfa: true }],
        ['extend deadline', 'POST', c => `/drafts/${c.draft}/tracks/demos/deadline-extension`, [...chairs, 'conflicted'], // the conflict is on the other track
            { mfa: true, body: async c => ({ currentDeadline: await demosDeadline(c), deadline: minutes(600 + 10 * extensions++) }) }],
        ['claim coauthor access', 'POST', c => `${own(c)}/${c.paper}/coauthor-claim`, ['unclaimed'], { repeat: ['claimed'] }],
        ['revise', 'PUT', c => `${own(c)}/${c.paper}`, ['author'],
            { body: (c, actor) => ({ ...metadata(c, actor), version: c.version, requestId: randomUUID() }) }],
        ['declare chair conflict', 'POST', c => `${chair(c)}/${c.paper}/conflict`, [...chairs, 'conflicted'], { mfa: true }],
        ['withdraw', 'POST', c => `${own(c)}/${c.paper}/withdraw`, ['author'],
            { body: c => ({ version: c.version + 1, requestId: randomUUID() }) }]
    ];

    async function attempt(actor, method, path, body, conference, mfa) {
        const response = await call(actor, method, path, await body, mfa);
        const isFile = response.headers.get('content-type')?.startsWith('application/pdf');
        const text = await response.text();
        const data = text && !isFile ? JSON.parse(text) : null;
        // A list answers everyone, so access means that it contains the paper.
        const granted = response.ok && (!Array.isArray(data) || path.endsWith('/deadlines') ||
            data.some(row => (row.id ?? row.submission_id) === conference.paper || row.submission_id === conference.paper));
        return { status: response.status, granted, exposed: `${text} ${JSON.stringify([...response.headers])}` };
    }

    await t.test('each permission is granted to its roles and refused to every other account', async () => {
        for (const conference of conferences) {
            const other = conferences.find(entry => entry !== conference);
            await serve();
            for (const [permission, method, path, roles, { mfa = false, body, repeat = [] } = {}] of matrix) {
                const allowed = roles.map(role => conference.roles[role]).filter(Boolean);
                const used = repeat.map(role => conference.roles[role]);
                for (const actor of names.filter(name => !allowed.includes(name))) {
                    const label = `${permission} as ${actor} in ${conference.draft}`;
                    const result = await attempt(actor, method, path(conference), body?.(conference, actor), conference, true);
                    assert.equal(result.granted, false, label);
                    assert.ok([403, 404].includes(result.status) || (result.status === 200 && method === 'GET') ||
                        (result.status === 409 && used.includes(actor)), `${label}: ${result.status}`);
                    if (actor === 'unverified') assert.ok(result.status >= 400, label);
                    // Authors and coauthors know their own names; nobody else may learn them.
                    if (!['author', 'claimed', 'unclaimed'].some(role => conference.roles[role] === actor)) {
                        for (const secret of conference.secrets) assert.ok(!result.exposed.includes(secret), `${label} exposes ${secret}`);
                    }
                }
                for (const actor of allowed) {
                    const label = `${permission} as ${actor} in ${conference.draft}`;
                    if (mfa) {
                        const weak = await attempt(actor, method, path(conference), body?.(conference, actor), conference, false);
                        assert.equal(weak.status, 403, `${label} without MFA`);
                    }
                    if (path(conference).includes(conference.paper)) {
                        // The right role on the right paper, addressed through the other conference.
                        const crossed = await attempt(actor, method, path({ ...conference, draft: other.draft }), body?.(conference, actor), conference, true);
                        assert.ok([403, 404].includes(crossed.status), `${label} through the other conference: ${crossed.status}`);
                    }
                    const result = await attempt(actor, method, path(conference), body?.(conference, actor), conference, true);
                    assert.ok(result.granted, `${label}: ${result.status}`);
                    if (mfa) {
                        for (const secret of conference.secrets) assert.ok(!result.exposed.includes(secret), `${label} exposes ${secret}`);
                    }
                }
            }
        }
    });

    await t.test('extending a deadline is forward-only, audited, and leaves receipts and policy unchanged', async () => {
        await serve();
        const draft = await publish('leadA', 'Extension');
        const before = new Date();
        const paper = await submit('author', draft);
        assert.equal(paper.receipt.version, 1);
        assert.equal(paper.receipt.policy_version, 1);
        assert.ok(paper.receipt.receipt_id && paper.receipt.file_id);
        assert.ok(Math.abs(new Date(paper.receipt.accepted_at) - before) < 60 * 1000);
        const demos = await ok('leadA', 'POST', `/drafts/${draft}/author-invitations`, { email: email('author') });
        assert.equal(demos.status, 'pending');

        const closed = [new Date(Date.now() - 120000), new Date(Date.now() - 60000)];
        await db.query(`UPDATE draft_track_policy SET deadline = CASE track WHEN 'research' THEN $2::timestamptz ELSE $3 END
            WHERE draft_id = $1`, [draft, ...closed]);
        const policies = async () => (await db.query(`SELECT p.*, c.research_version, c.demos_version FROM draft_track_policy p
            JOIN conference_publication c USING (draft_id) WHERE draft_id = $1 ORDER BY track, version`, [draft])).rows;
        const frozen = await policies();
        const item = `/native-author/${draft}/tracks/research/submissions/${paper.id}`;
        const revise = { title: 'Revised title', abstract: 'Synthetic abstract', coauthors: [], version: 1, requestId: randomUUID() };
        assert.equal((await call('author', 'PUT', item, revise)).status, 409);
        assert.equal((await call('author', 'POST', `${item}/withdraw`, { version: 1, requestId: randomUUID() })).status, 409);

        const extend = (track, body) => call('leadA', 'POST', `/drafts/${draft}/tracks/${track}/deadline-extension`, body);
        const [research, invited] = closed.map(value => value.toISOString());
        const [soon, later, latest] = [minutes(30), minutes(60), minutes(90)];
        for (const [track, body, status] of [
            ['research', { currentDeadline: research, deadline: new Date(closed[0] - 1).toISOString() }, 400],
            ['research', { currentDeadline: research, deadline: research }, 400],
            ['research', { currentDeadline: research, deadline: new Date(closed[0].getTime() + 1000).toISOString() }, 400],
            ['research', { currentDeadline: research, deadline: 'tomorrow' }, 400],
            ['research', { currentDeadline: research, deadline: soon, template: { admission: 'open', form: 'short_abstract', anonymous: false } }, 400],
            ['research', { currentDeadline: research, deadline: soon, timeZone: 'Asia/Tokyo' }, 400],
            ['research', { currentDeadline: invited, deadline: soon }, 409],
            ['research', { currentDeadline: research, deadline: soon }, 409],
            ['posters', { currentDeadline: research, deadline: soon }, 404]
        ]) assert.equal((await extend(track, body)).status, status, JSON.stringify(body));
        assert.equal((await db.query('SELECT 1 FROM native_deadline_extension WHERE draft_id = $1', [draft])).rowCount, 0);

        assert.equal((await extend('demos', { currentDeadline: invited, deadline: latest })).status, 200);
        const race = await Promise.all([soon, later].map(deadline => extend('research', { currentDeadline: research, deadline })));
        assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
        const extended = await race.find(response => response.ok).json();
        const retry = await extend('research', { currentDeadline: research, deadline: extended.deadline });
        assert.equal(retry.status, 200);
        assert.deepEqual(await retry.json(), extended);
        const { rows: audit } = await db.query(`SELECT version, previous_deadline, deadline, extended_by FROM native_deadline_extension
            WHERE draft_id = $1 AND track = 'research'`, [draft]);
        assert.deepEqual(audit, [{ version: 1, previous_deadline: closed[0], deadline: new Date(extended.deadline), extended_by: actors.leadA }]);

        const track = (await ok('author', 'GET', '/native-author/tracks')).find(row => row.draft_id === draft && row.track === 'research');
        assert.equal(track.deadline, extended.deadline);
        assert.equal(track.allowed, true);
        const revised = await ok('author', 'PUT', item, revise);
        assert.equal(revised.version, 2);
        assert.equal(revised.policy_version, 1);
        assert.equal(revised.file_id, paper.receipt.file_id);
        const { revisions } = await ok('author', 'GET', item);
        for (const key of ['receipt_id', 'version', 'file_id', 'policy_version', 'accepted_at', 'title']) {
            assert.equal(revisions[1][key], paper.receipt[key], key);
        }
        assert.deepEqual(await policies(), frozen);
        assert.equal((await call('leadA', 'PUT', `/drafts/${draft}/tracks/research`,
            { version: 1, deadline: latest, timeZone: 'UTC' })).status, 409);
        await ok('author', 'POST', `/native-author/invitations/${demos.id}/accept`);
        const demo = await ok('author', 'POST', `/native-author/${draft}/tracks/demos/submissions`,
            { submissionId: randomUUID(), title: 'Synthetic demo', abstract: 'Synthetic abstract', coauthors: [] });
        assert.equal(demo.policy_version, 1);
    });

    await t.test('a reviewer follows revisions and loses a withdrawn paper, while the assignment is kept', async () => {
        await serve();
        const draft = await publish('leadA', 'Withdrawal');
        const paper = await submit('author', draft);
        await assign('leadA', draft, paper.id, await appointReviewer('leadA', draft, 'reviewer'));
        const item = `/native-author/${draft}/tracks/research/submissions/${paper.id}`;
        const assigned = `/native-reviewers/${draft}/assignments/${paper.id}`;
        assert.equal((await ok('reviewer', 'GET', assigned)).version, 1);
        await ok('author', 'PUT', item, paperForm({ title: 'Second title', abstract: 'Synthetic abstract', coauthors: [], version: 1, requestId: randomUUID() }));
        const second = await ok('reviewer', 'GET', assigned);
        assert.equal(second.version, 2);
        assert.equal(second.title, 'Second title');
        assert.notEqual(second.file_id, paper.receipt.file_id);
        await ok('author', 'POST', `${item}/withdraw`, { version: 2, requestId: randomUUID() });
        assert.deepEqual(await ok('reviewer', 'GET', `/native-reviewers/${draft}/assignments`), []);
        for (const [actor, path] of [['reviewer', assigned], ['reviewer', `${assigned}/file`],
            ['leadA', `/native-chair/${draft}/submissions/${paper.id}`]]) {
            assert.equal((await call(actor, 'GET', path)).status, 404, path);
        }
        const { rows } = await db.query('SELECT revoked_at FROM native_review_assignment WHERE submission_id = $1', [paper.id]);
        assert.deepEqual(rows, [{ revoked_at: null }]);
    });

    await t.test('the extension record is private to the server', async () => {
        const { rows } = await db.query(`SELECT r.rolname, c.relname FROM pg_roles r CROSS JOIN pg_class c
            WHERE r.rolname IN ('confqual_app', 'anon', 'authenticated', 'service_role')
            AND c.relname IN ('native_deadline_extension', 'native_published_track')
            AND (has_any_column_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE') OR has_table_privilege(r.oid, c.oid, 'DELETE'))`);
        assert.deepEqual(rows, []);
        const { rows: [table] } = await db.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class
            WHERE relname = 'native_deadline_extension'`);
        assert.deepEqual(table, { relrowsecurity: true, relforcerowsecurity: true });
    });
});

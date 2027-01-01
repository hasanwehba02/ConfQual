import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { skip, startConference } from './nativeOperationsFixture.mjs';
import sender from '../utils/emailSender.js';
import service from '../services/reviewReminderEmails.js';

const env = { BREVO_API_KEY: 'test-key', EMAIL_FROM: 'sender@example.test', APP_URL: 'https://confqual.example.test/login' };

test('the sender tells a refusal from an unclear outcome, and sends plain text only', async t => {
    const settings = sender.emailSettings(env);
    assert.equal(settings.url, 'https://confqual.example.test');
    for (const name of Object.keys(env)) assert.equal(sender.emailSettings({ ...env, [name]: '' }), null);
    let request;
    let reply;
    const mocked = t.mock.method(globalThis, 'fetch', async (url, options) => { request = { url, ...options }; return reply(); });
    t.after(() => mocked.mock.restore());
    const answer = async next => {
        reply = next;
        return sender.sendEmail({ to: 'reviewer@example.test', subject: 'S', text: 'T' }, settings);
    };
    t.mock.method(console, 'error', () => {});
    const response = (status, body = {}) => () => new Response(JSON.stringify(body), { status });
    const broken = cause => () => { throw Object.assign(new TypeError('fetch failed'), { cause }); };
    assert.equal(await answer(response(201)), 'sent');
    assert.deepEqual(JSON.parse(request.body), { sender: { name: 'ConfQual', email: 'sender@example.test' },
        to: [{ email: 'reviewer@example.test' }], subject: 'S', textContent: 'T' });
    assert.equal(await answer(response(400, { code: 'invalid_parameter' })), 'failed');
    assert.equal(await answer(response(400, { code: 'not_enough_credits' })), 'retry');
    assert.equal(await answer(response(401)), 'retry');
    assert.equal(await answer(response(429)), 'retry');
    assert.equal(await answer(response(502)), 'unclear');
    assert.equal(await answer(broken({ code: 'ECONNREFUSED' })), 'retry');
    assert.equal(await answer(broken({ code: 'ECONNRESET' })), 'unclear');
});

test('chairs preview and send reminder emails, and each reviewer gets them once', { skip }, async t => {
    const { db, draft, actors, emails, appointment, addPaper, call } = await startConference(t);
    const url = `/native-chair/${draft}/review-reminder-emails/research`;
    const settings = sender.emailSettings(env);
    const sent = [];
    let outcome = 'sent';
    const run = () => service.runReminders({ settings, send: async mail => { sent.push(mail); return outcome; } });
    const status = async () => (await db.query('SELECT automatic, status FROM native_review_reminder_email WHERE draft_id = $1 ORDER BY created_at', [draft])).rows
        .map(row => `${row.automatic ? 'auto' : 'chair'} ${row.status}`);
    const due = async interval => db.query(`INSERT INTO native_review_deadline (draft_id, track, deadline, set_by) VALUES ($1, 'research', now() + $2::interval, $3)
        ON CONFLICT (draft_id, track) DO UPDATE SET deadline = EXCLUDED.deadline`, [draft, interval, actors.lead]);
    const assign = async paper => (await db.query(`INSERT INTO native_review_assignment (draft_id, track, submission_id, appointment_id, assigned_by)
        VALUES ($1, 'research', $2, $3, $4) RETURNING id`, [draft, paper, appointment, actors.lead])).rows[0].id;
    const post = (actor = 'lead', body = { appointments: [appointment] }) => call(url, { actor, method: 'POST', body });
    const plan = (daysBefore, actor = 'lead') => call(url, { actor, method: 'PUT', body: { daysBefore } });
    t.after(() => { for (const name of Object.keys(env)) delete process.env[name]; });

    const paper = await addPaper('SECRET-TITLE');
    const second = await addPaper('SECOND-TITLE');
    await assign(paper);
    await assign(second);
    assert.deepEqual((await call(url)).body, { configured: false, deadline: null, daysBefore: null, recipients: [], example: null });
    assert.equal((await post()).status, 409, 'email is not set up');
    Object.assign(process.env, env);
    assert.equal((await plan(3)).status, 409, 'no deadline yet');

    await due('5 days');
    const preview = (await call(url)).body;
    assert.deepEqual(preview.recipients.map(({ email, reviews, emails: past }) => [email, reviews, past]), [[emails.reviewer, 2, []]]);
    assert.match(preview.example.body, /2 reviews .*https:\/\/confqual\.example\.test/s);
    assert.ok(!JSON.stringify(preview).includes('TITLE'));
    assert.equal((await post('reviewer')).status, 404);
    for (const appointments of [undefined, [], ['x']]) assert.equal((await post('lead', { appointments })).status, 400);
    for (const days of [0, 15, 1.5, '3']) assert.equal((await plan(days)).status, 400);

    // A chair with a conflict neither sees nor reminds the reviewer of that paper.
    for (const id of [paper, second]) await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [id, actors.assistant]);
    assert.deepEqual((await call(url, { actor: 'assistant' })).body.recipients, []);
    assert.deepEqual((await post('assistant')).body, { queued: 0 });

    // While the provider is down the email waits, and then goes out once.
    assert.deepEqual((await post()).body, { queued: 1 });
    assert.deepEqual((await post()).body, { queued: 0 });
    outcome = 'retry';
    await run();
    assert.deepEqual([await status(), sent.length], [['chair waiting'], 1]);
    await run();
    assert.equal(sent.length, 1, 'waits before the next attempt');
    await db.query('UPDATE native_review_reminder_email SET next_attempt_at = now() WHERE draft_id = $1', [draft]);
    outcome = 'sent';
    await Promise.all([run(), run()]);
    await run();
    assert.deepEqual([await status(), sent.length], [['chair sent'], 2]);
    assert.equal(sent[1].to, emails.reviewer);
    assert.equal(sent[1].text, preview.example.body, 'the chair previewed exactly this text');

    // The automatic email waits for its day and is sent once, even if the outcome is unclear.
    assert.equal((await plan(3)).status, 204);
    await run();
    assert.equal(sent.length, 2);
    assert.equal((await plan(7)).status, 204);
    outcome = 'unclear';
    await run();
    await run();
    assert.deepEqual([await status(), sent.length], [['chair sent', 'auto unclear'], 3]);

    // A new deadline allows new emails. Nothing is sent for a review that is no longer due.
    await due('6 days');
    assert.deepEqual((await post()).body, { queued: 0 }, 'not right after the last email');
    const age = () => db.query("UPDATE native_review_reminder_email SET created_at = created_at - INTERVAL '21 hours' WHERE draft_id = $1", [draft]);
    await age();
    assert.equal((await call(url)).body.daysBefore, 7, 'moving the deadline keeps the plan');
    await plan(null);
    assert.deepEqual((await post()).body, { queued: 1 });
    await db.query('UPDATE native_review_assignment SET revoked_at = now() WHERE draft_id = $1', [draft]);
    await run();
    assert.deepEqual([(await status()).at(-1), sent.length], ['chair cancelled', 3]);

    // An archived conference sends nothing, also not what was waiting.
    const third = await addPaper('THIRD-TITLE');
    await assign(third);
    await due('8 days');
    assert.deepEqual((await post()).body, { queued: 1 });
    await db.query('INSERT INTO native_conference_archive (id, draft_id, archived_by) VALUES ($1, $2, $3)', [randomUUID(), draft, actors.lead]);
    await run();
    assert.equal(sent.length, 3);
    await db.query('UPDATE native_conference_archive SET reopened_at = now(), reopened_by = $2 WHERE draft_id = $1', [draft, actors.lead]);
    await due('-1 hours');
    await run();
    assert.deepEqual([(await status()).at(-1), sent.length], ['chair cancelled', 3], 'the deadline has passed');
});

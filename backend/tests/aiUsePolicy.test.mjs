import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import appModule from '../app.js';
import db from '../config/database.js';
import policy from '../services/aiUsePolicy.js';

after(() => db.end());

test('the AI-use policy is accepted once per version', { skip: !process.env.DATABASE_URL }, async t => {
    const [person, registered] = [randomUUID(), randomUUID()];
    t.after(() => db.query('DELETE FROM ai_use_policy_acceptance WHERE user_id = ANY($1::uuid[])', [[person, registered]]));
    const server = appModule.createApp({ authMiddleware: (req, _res, next) => { req.user = { sub: person }; next(); } }).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/auth/ai-use-policy`;
    const send = version => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version }) });

    const shown = await (await fetch(url)).json();
    assert.equal(shown.version, policy.AI_USE_POLICY.version);
    assert.ok(shown.points.length);
    assert.equal(await policy.hasAccepted(person), false);
    assert.equal((await send(shown.version + 1)).status, 409);
    assert.equal(await policy.hasAccepted(person), false);
    assert.equal((await send(shown.version)).status, 204);
    assert.equal((await send(shown.version)).status, 204);
    assert.equal(await policy.hasAccepted(person), true);

    // The box ticked at registration counts only for the text that was shown.
    assert.equal(await policy.hasAccepted(registered, shown.version - 1), false);
    assert.equal(await policy.hasAccepted(registered, shown.version), true);
    assert.equal(await policy.hasAccepted(registered), true);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM ai_use_policy_acceptance WHERE user_id = ANY($1::uuid[])', [[person, registered]]);
    assert.equal(rows[0].n, 2);
});

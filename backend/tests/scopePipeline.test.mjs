import assert from 'node:assert/strict';
import test from 'node:test';
import db from '../config/database.js';

const skip = process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL';
const workspace = '00000000-0000-4000-8000-0000000000c1';
const scoped = callback => new Promise((resolve, reject) => db.withWorkspace(workspace, () => callback().then(resolve, reject)));

test('a query never runs when its workspace scope could not be set', { skip }, async t => {
    t.after(() => db.end());
    const { rows: [inside] } = await scoped(() => db.query("SELECT current_user AS role, current_setting('app.current_workspace_id') AS workspace"));
    assert.deepEqual(inside, { role: 'confqual_app', workspace });

    await db.query('DROP TABLE IF EXISTS scope_probe');
    await db.query('CREATE TABLE scope_probe (id int)');
    await db.query('GRANT ALL ON scope_probe TO confqual_app');
    // The scope statement is broken on its way out, and the query behind it is already sent.
    const connection = await db.connect();
    const proto = Object.getPrototypeOf(connection);
    connection.release();
    const original = proto.query;
    for (const [readOnly, wrong] of [[false, 'ROLE no_such_role'], [true, 'ROLE no_such_role'], [false, '((('], [true, '(((']]) {
        const mock = t.mock.method(proto, 'query', function (text, ...rest) {
            const broken = typeof text === 'string' && text.startsWith('SET LOCAL ROLE') ? text.replace('ROLE confqual_app', wrong) : text;
            return original.call(this, broken, ...rest);
        });
        const statement = readOnly ? 'SELECT count(*) FROM scope_probe' : 'INSERT INTO scope_probe VALUES ($1)';
        await assert.rejects(scoped(() => db.query(statement, readOnly ? [] : [1])), /no_such_role|syntax error/);
        mock.mock.restore();
    }
    assert.equal((await db.query('SELECT count(*)::int AS n FROM scope_probe')).rows[0].n, 0);

    // The connections are clean afterwards, and an error in the query itself is the one reported.
    await assert.rejects(scoped(() => db.query('SELECT 1/0')), /division by zero/);
    const after = await Promise.all(Array.from({ length: 30 }, () => scoped(() => db.query('SELECT current_user AS role'))));
    assert.ok(after.every(({ rows }) => rows[0].role === 'confqual_app'));
    const plain = await Promise.all(Array.from({ length: 30 }, () => db.query('SELECT current_user AS role')));
    assert.ok(plain.every(({ rows }) => rows[0].role !== 'confqual_app'));
    await db.query('DROP TABLE scope_probe');
});

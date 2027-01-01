require("dotenv").config();

const { Pool } = require("pg");
const { AsyncLocalStorage } = require("async_hooks");

let connStr = process.env.DATABASE_URL;

// SSL certificate validation. Managed Postgres providers (e.g. Supabase pooler)
// often use chains not in Node's CA store. To enable full validation, either
// point DB_SSL_CA_PATH at the provider's CA certificate, or set
// DB_SSL_REJECT_UNAUTHORIZED=false to explicitly accept unvalidated TLS.
const sslRejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false';
const fs = require("fs");
const caPath = process.env.DB_SSL_CA_PATH;
const sslConfig = {
    rejectUnauthorized: caPath ? true : sslRejectUnauthorized,
    ...(caPath ? { ca: fs.readFileSync(caPath).toString() } : {})
};
const useSsl = process.env.DB_SSL !== 'false';

// Nothing may hold a connection for ever, or wait for one for ever.
const limits = { connectionTimeoutMillis: 15_000, statement_timeout: 120_000 };

const dbConfig = connStr
    ? {
        connectionString: connStr,
        ...(useSsl ? { ssl: sslConfig } : {}),
        max: 20, pipeline: true, ...limits
      }
    : {
        host: process.env.DB_HOST,
        port: process.env.DB_PORT,
        database: process.env.DB_NAME,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        ssl: process.env.DB_SSL === 'true' ? sslConfig : undefined,
        max: 20, pipeline: true, ...limits
    };

const pool = new Pool(dbConfig);
const als = new AsyncLocalStorage();

// One message instead of several: a hosted database is a network round trip away, and a page
// can need dozens of queries. The role and workspace end with the transaction, as before.
function scopeSql(connection, workspaceId) {
    const hidden = als.getStore()?.hiddenEditions;
    return `SET LOCAL ROLE confqual_app; SELECT set_config('app.current_workspace_id', ${connection.escapeLiteral(String(workspaceId))}, true)` +
        (hidden?.length ? `, set_config('app.hidden_editions', ${connection.escapeLiteral(`{${hidden.join(',')}}`)}, true)` : '');
}

async function applyWorkspaceScope(connection, workspaceId) {
    await connection.query(scopeSql(connection, workspaceId));
}

// Sends the transaction, its scope and the query together, which saves round trips. BEGIN goes alone:
// if the scope then fails in any way, the transaction is aborted and PostgreSQL refuses the query, so
// it can never run without the workspace.
async function scopedQuery(connection, workspaceId, readOnly, args) {
    const sent = [`BEGIN${readOnly ? ' READ ONLY' : ''}`, scopeSql(connection, workspaceId)].map(sql => connection.query(sql));
    const answers = await Promise.allSettled([...sent, connection.query(...args)]);
    const failed = answers.find(answer => answer.status === 'rejected');
    if (failed) throw failed.reason;
    return answers.at(-1).value;
}

async function runScopedQuery(target, workspaceId, readOnly, args) {
    const connection = await target.connect();
    try {
        const result = await scopedQuery(connection, workspaceId, readOnly, args);
        await connection.query('COMMIT');
        return result;
    } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
    } finally {
        connection.release();
    }
}

// A read-only transaction has nothing to save, so the result does not wait for its end.
async function runScopedRead(target, workspaceId, args) {
    const connection = await target.connect();
    const finish = sql => connection.query(sql).then(() => connection.release(), error => connection.release(error));
    try {
        const result = await scopedQuery(connection, workspaceId, true, args);
        void finish('COMMIT');
        return result;
    } catch (error) {
        await finish('ROLLBACK');
        throw error;
    }
}

// Reads that a page repeats while it is put together, such as the settings of its edition, go to
// the database once. The memory belongs to one request, is emptied by any write, and is not used
// after the response, so background work that a request starts always reads fresh data.
const isPlainRead = text => typeof text === 'string' && /^\s*(SELECT|WITH)\b/i.test(text) &&
    !/\b(INSERT|UPDATE|DELETE|MERGE|SHARE|nextval|set_config|pg_\w*lock\w*)\b/i.test(text);

async function runRememberedQuery(target, store, args) {
    const { memo } = store;
    const [text, values] = args;
    const run = () => runScopedQuery(target, store.workspaceId, store.readOnly, args);
    if (!memo?.open) return run();
    if (!isPlainRead(text) || args.length > 2) {
        memo.reads.clear();
        try {
            return await run();
        } finally {
            memo.reads.clear();
        }
    }
    const key = JSON.stringify([store.workspaceId, text, values ?? []]);
    let read = memo.reads.get(key);
    if (!read) {
        read = runScopedRead(target, store.workspaceId, args);
        memo.reads.set(key, read);
        read.catch(() => memo.reads.delete(key));
    }
    return copyRows(await read);
}

// Callers may change the rows they get.
const copyRows = result => ({ ...result, rows: structuredClone(result.rows) });

// Handle idle client errors to prevent the application from crashing
pool.on('error', () => {
    console.error('Unexpected error on idle PostgreSQL client');
});

pool.on('connect', client => {
    console.log("Connected to PostgreSQL (Pool)");
    // The pool listens only to idle clients. Without this, losing a connection that a
    // transaction holds ends the whole process. The transaction itself still fails.
    client.on('error', () => console.error('Lost a PostgreSQL connection'));
});

// Proxy the pool so we can intercept `.query` calls and route them to the active transaction client if it exists.
const clientProxy = new Proxy(pool, {
    get: function (target, prop, receiver) {
        if (prop === 'query') {
            return function (...args) {
                const store = als.getStore();
                if (store?.client) {
                    return store.client.query(...args);
                }
                if (store?.workspaceId) {
                    return runRememberedQuery(target, store, args);
                }
                return target.query(...args);
            };
        }
        if (prop === 'getSessionFactorId') {
            return async function (sessionId, userId) {
                const result = await target.query(
                    'SELECT factor_id FROM auth.sessions WHERE id = $1 AND user_id = $2',
                    [sessionId, userId]
                );
                return result.rows[0]?.factor_id || null;
            };
        }
        if (prop === 'withTransaction') {
            return async function (callback) {
                const parentStore = als.getStore();
                if (parentStore?.client) {
                    return callback(parentStore.client);
                }
                const connection = await target.connect();
                try {
                    parentStore?.memo?.reads.clear();
                    await connection.query(`BEGIN${parentStore?.readOnly ? ' READ ONLY' : ''}` +
                        (parentStore?.workspaceId ? `; ${scopeSql(connection, parentStore.workspaceId)}` : ''));
                    const store = { ...parentStore, client: connection };
                    const enterWorkspace = async workspaceId => {
                        await applyWorkspaceScope(connection, workspaceId);
                        store.workspaceId = workspaceId;
                    };
                    const result = await als.run(store, () => callback(connection, enterWorkspace));
                    await connection.query('COMMIT');
                    return result;
                } catch (err) {
                    await connection.query('ROLLBACK');
                    throw err;
                } finally {
                    parentStore?.memo?.reads.clear();
                    connection.release();
                }
            };
        }
        if (prop === 'withRememberedReads') {
            // Express middleware for routes that only read.
            return function (req, res, next) {
                if (req.method !== 'GET') return next();
                const memo = { open: true, reads: new Map() };
                res.once('close', () => { memo.open = false; memo.reads.clear(); });
                return als.run({ ...als.getStore(), memo }, () => next());
            };
        }
        if (prop === 'withUnscopedServiceTransaction') {
            return async function (callback) {
                const connection = await target.connect();
                try {
                    await connection.query('BEGIN');
                    const result = await als.run({ client: connection }, () => callback(connection));
                    await connection.query('COMMIT');
                    return result;
                } catch (error) {
                    await connection.query('ROLLBACK');
                    throw error;
                } finally {
                    connection.release();
                }
            };
        }
        if (prop === 'withWorkspace') {
            return function (workspaceId, callback) {
                if (!workspaceId) throw new Error('A workspace is required');
                const parentStore = als.getStore();
                return als.run({ ...parentStore, workspaceId }, callback);
            };
        }
        if (prop === 'withReadOnlyWorkspace') {
            return function (workspaceId, callback) {
                if (!workspaceId) throw new Error('A workspace is required');
                const parentStore = als.getStore();
                return als.run({ ...parentStore, workspaceId, readOnly: true }, callback);
            };
        }
        if (prop === 'withHiddenEditions') {
            // Row-level security keeps these editions out of everything the callback reads.
            return function (hiddenEditions, callback) {
                return als.run({ ...als.getStore(), hiddenEditions }, callback);
            };
        }
        if (prop === 'queryUnscoped') {
            // For access checks on tables that the workspace role cannot read.
            return (...args) => target.query(...args);
        }
        if (prop === 'getWorkspaceId') {
            return function () {
                return als.getStore()?.workspaceId || null;
            };
        }

        // Pass through everything else (like .connect(), .end(), etc)
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
    }
});

module.exports = clientProxy;

const db = require('../config/database');

// Two seconds is also the limit of the query itself, so a lost connection is not kept.
const ping = () => db.query({ text: 'SELECT 1', query_timeout: 2000 });

// Public, so it says only whether the database answers. All requests share one check and its
// result, and a check that hangs is waited for again, not repeated: anonymous traffic can never
// hold more than one connection.
function createHealthCheck(query = ping, { timeout = 2000, cacheFor = 5000 } = {}) {
    let running;
    let current;
    let expires = 0;
    async function check() {
        running ??= Promise.resolve().then(query).then(() => true, () => false).finally(() => { running = null; });
        let timer;
        const late = new Promise(resolve => { timer = setTimeout(resolve, timeout, false); });
        const healthy = await Promise.race([running, late]);
        clearTimeout(timer);
        expires = Date.now() + cacheFor;
        return healthy;
    }
    return async (_req, res) => {
        if (!current || Date.now() >= expires) {
            expires = Infinity;
            current = check();
        }
        const healthy = await current;
        res.status(healthy ? 200 : 503).set('Cache-Control', 'no-store').type('text').end(healthy ? 'ok' : 'unavailable');
    };
}

module.exports = { createHealthCheck };

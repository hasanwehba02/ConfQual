const { randomBytes, timingSafeEqual } = require('node:crypto');
const { execFile } = require('node:child_process');
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const {
    createTrustedAuthAdmin, loadAccount, verifiedTotp, accountStatus, changeTrustedAuth, TrustedAuthError
} = require('./trustedAuthOperations');

const loopback = '127.0.0.1';
const port = 4317;
const pageSize = 30;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function accountSummary(user) {
    return { id: user.id, email: user.email || '', status: accountStatus(user) };
}

function createOperatorApp(admin, { token, host, activationService }) {
    const app = express();
    const expected = Buffer.from(token);
    const origin = `http://${host}`;
    const activeUsers = new Set();

    app.disable('x-powered-by');
    app.use(helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'none'"],
                scriptSrc: ["'self'"],
                styleSrc: ["'self'"],
                connectSrc: ["'self'"],
                upgradeInsecureRequests: null
            }
        },
        strictTransportSecurity: false
    }));
    app.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (req.get('Host') !== host) return res.status(400).json({ error: 'Use the local operator console address.' });
        next();
    });
    for (const [route, file] of [['/', 'index.html'], ['/operator.js', 'operator.js'], ['/operator.css', 'operator.css']]) {
        app.get(route, (_req, res) => res.sendFile(path.join(__dirname, 'operator', file)));
    }
    app.get('/favicon.ico', (_req, res) => res.status(204).end());

    const api = express.Router();
    app.use('/api', api);
    api.use((req, res, next) => {
        const supplied = Buffer.from(req.get('X-Operator-Token') || '');
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
            return res.status(403).json({ error: 'Open the launch link from Terminal.' });
        }
        if (req.method === 'POST') {
            if (req.get('Origin') !== origin) return res.status(403).json({ error: 'Invalid operator console origin.' });
            if (!req.is('application/json')) return res.status(415).json({ error: 'Expected a JSON request.' });
        }
        next();
    });

    api.use(express.json({ limit: '2kb' }));
    api.get('/users', async (req, res) => {
        const page = Number(req.query.page || 1);
        if (!Number.isSafeInteger(page) || page < 1) return res.status(400).json({ error: 'Invalid page.' });
        const { data, error } = await admin.listUsers({ page, perPage: pageSize });
        if (error) throw error;
        const hasNext = data.total > 0 ? page * pageSize < data.total : Boolean(data.nextPage);
        res.json({ users: data.users.map(accountSummary), nextPage: hasNext ? page + 1 : null });
    });

    api.param('id', (_req, res, next, id) => {
        if (!uuid.test(id)) return res.status(400).json({ error: 'Invalid account ID.' });
        next();
    });
    api.get('/users/:id', async (req, res) => {
        const { user, factors } = await loadAccount(admin, req.params.id);
        res.json({
            ...accountSummary(user),
            factors: verifiedTotp(factors).map(({ id, friendly_name: name }) => ({ id, name: name || 'Authenticator' }))
        });
    });

    api.post('/users/:id/:action', async (req, res) => {
        const { id, action } = req.params;
        if (!['setup', 'approve'].includes(action)) return res.status(404).json({ error: 'Unknown operator action.' });
        if (req.body?.identityVerified !== true) return res.status(400).json({ error: 'Confirm identity through a separate known channel.' });
        const factorId = req.body.factorId;
        if (action === 'approve' && (typeof factorId !== 'string' || !uuid.test(factorId))) {
            return res.status(400).json({ error: 'Choose a verified authenticator.' });
        }
        if (activeUsers.has(id)) return res.status(409).json({ error: 'An action for this account is already in progress.' });
        activeUsers.add(id);
        try {
            const message = await changeTrustedAuth(admin, {
                action, userId: id, factorId, confirmIdentity: async () => {}, activationService
            });
            res.json({ message });
        } finally {
            activeUsers.delete(id);
        }
    });

    api.use((error, _req, res, _next) => {
        if (error instanceof TrustedAuthError) return res.status(409).json({ error: error.message });
        if (error.status === 400 || error.status === 413) return res.status(error.status).json({ error: 'Invalid request body.' });
        console.error('Operator request failed:', error.code || error.name);
        res.status(502).json({ error: 'Supabase rejected the request or could not be reached. Verify the operator key and project, then retry.' });
    });

    return app;
}

function start() {
    const host = `${loopback}:${port}`;
    const token = randomBytes(32).toString('base64url');
    const app = createOperatorApp(createTrustedAuthAdmin(), { token, host });
    const server = app.listen(port, loopback, () => {
        const link = `http://${host}/#${token}`;
        console.log(`ConfQual operator console: ${link}`);
        if (process.argv.includes('--open')) {
            execFile('/usr/bin/open', [link], { env: { HOME: process.env.HOME } }, error => {
                if (error) console.error('Could not open the browser. Use the link above.');
            });
        }
        console.log('Keep this Terminal open while you work. Press Ctrl+C when finished.');
    });
    server.on('error', error => {
        console.error(error.code === 'EADDRINUSE' ? 'The local operator console is already running, or port 4317 is in use.' : 'Could not start the local operator console.');
        process.exitCode = 1;
    });
}

if (require.main === module) {
    try {
        start();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { createOperatorApp };

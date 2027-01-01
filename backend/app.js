const net = require('node:net');
const { createHash } = require('node:crypto');
const express = require('express');
const compression = require('compression');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator, MemoryStore } = require('express-rate-limit');
const path = require('path');
const analyticsRoutes = require('./routes/analyticsRoutes');
const settingsRoutes = require('./routes/settingsRoutes');
const authRoutes = require('./routes/authRoutes');
const supportRoutes = require('./routes/supportRoutes');
const { createActivationRouter } = require('./routes/activationRoutes');
const { createConferenceAccessRouter } = require('./routes/conferenceAccessRoutes');
const { createHealthCheck } = require('./routes/healthRoutes');
const { requireAuth, createPrivilegedMfaMiddleware } = require('./middleware/auth');
const { requireWorkspace } = require('./middleware/workspace');
const { createSupportWorkspaceMiddleware } = require('./middleware/supportWorkspace');
const { useSample } = require('./services/sampleConference');
const { asyncHandler, errorHandler } = require('./middleware/errorHandler');
const { templateWorkbook } = require('./utils/sampleWorkbook');

// One proxy address or subnet. A very wide subnet would trust forwarding headers from anyone, and
// IPv6 ranges that start with zeros include every IPv4 address.
function isProxyAddress(value) {
    const [address, prefix, ...rest] = value.split('/');
    const family = /^[0-9a-f:.]+$/i.test(address) ? net.isIP(address) : 0;
    if (!family || rest.length) return false;
    if (family === 6 && /^(::|0+:)/.test(address)) return false;
    return prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) >= (family === 4 ? 8 : 16) && Number(prefix) <= (family === 4 ? 32 : 128));
}

const REQUEST_LIMIT = { windowMs: 15 * 60 * 1000, limit: 500 };
// Enough for a whole university at work. It bounds what one address can make the server remember.
const ADDRESS_LIMIT = { ...REQUEST_LIMIT, limit: 100000 };

// A whole university can share one address, so requests are counted for each sign-in token. The address
// itself is stopped only after many refused sign-ins, which is what guessing tokens looks like.
function limitRefusedSignIns() {
    const refused = new MemoryStore();
    refused.init(REQUEST_LIMIT);
    return async function refusedSignInLimit(req, res, next) {
        const address = ipKeyGenerator(req.ip ?? '');
        const seen = await refused.get(address);
        if (seen?.totalHits >= REQUEST_LIMIT.limit) {
            res.set('Retry-After', String(Math.max(1, Math.ceil((seen.resetTime - Date.now()) / 1000))));
            return res.status(429).send('Too many requests, please try again later.');
        }
        res.once('finish', () => { if (res.statusCode === 401) void refused.increment(address); });
        next();
    };
}

function createApp({
    authMiddleware = requireAuth,
    workspaceMiddleware = requireWorkspace,
    privilegedMfaMiddleware = createPrivilegedMfaMiddleware()
} = {}) {
    const app = express();
    const supabaseOrigin = (() => {
        try {
            return new URL(process.env.SUPABASE_URL).origin;
        } catch {
            return null;
        }
    })();

    let trustProxy = false;
    if (process.env.DYNO) trustProxy = 1;
    else if (process.env.CONFQUAL_TRUST_PROXY) {
        const proxy = process.env.CONFQUAL_TRUST_PROXY.trim();
        if (proxy === 'loopback' || isProxyAddress(proxy)) trustProxy = proxy;
        else console.warn('CONFQUAL_TRUST_PROXY is ignored: use loopback, or one proxy address or subnet.');
    }
    app.set('trust proxy', trustProxy);
    app.use(helmet({
        frameguard: { action: 'deny' },
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'"],
                styleSrc: ["'self'", "'unsafe-inline'"],
                fontSrc: ["'self'", 'data:'],
                imgSrc: ["'self'", 'data:', 'blob:'],
                connectSrc: ["'self'", ...(supabaseOrigin ? [supabaseOrigin] : [])],
                objectSrc: ["'none'"],
                frameAncestors: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'"]
            }
        }
    }));
    app.get('/health', createHealthCheck());
    // Pages, scripts and analytics only. Answers that can hold invitation or activation codes
    // stay uncompressed, because the size of a compressed answer can reveal parts of its content.
    app.use(compression({
        filter: (req, res) => (!req.path.startsWith('/api/') || req.originalUrl.startsWith('/api/analytics/')) && compression.filter(req, res)
    }));
    app.use('/api', rateLimit({ ...ADDRESS_LIMIT, standardHeaders: false, legacyHeaders: false }), limitRefusedSignIns(), rateLimit({
        ...REQUEST_LIMIT,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        skip: req => !req.get('authorization'),
        keyGenerator: req => createHash('sha256').update(req.get('authorization')).digest('base64')
    }));
    app.use('/api', (_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });
    app.use(express.json({ limit: '1mb' }));
    // Library files change only with an upgrade, so a browser may keep them for a day.
    app.use('/vendor', (_req, res, next) => { res.set('Cache-Control', 'public, max-age=86400'); next(); });
    app.get('/vendor/supabase.js', (req, res) => {
        const supabaseEntry = require.resolve('@supabase/supabase-js');
        res.sendFile('supabase.js', { root: path.join(path.dirname(supabaseEntry), 'umd'), maxAge: '1d' });
    });
    app.get('/vendor/chart.umd.js', (_req, res) => {
        res.sendFile('chart.umd.js', { root: path.dirname(require.resolve('chart.js')), maxAge: '1d' });
    });
    for (const weight of ['regular', 'fill']) {
        app.use(`/vendor/icons/${weight}`, express.static(path.dirname(require.resolve(`@phosphor-icons/web/${weight}`))));
    }
    app.get(['/login.html', '/mfa.html'], (_req, res) => {
        res.sendFile('index.html', { root: path.join(__dirname, 'public') });
    });
    app.use(express.static(path.join(__dirname, 'public')));
    app.get('/import-template.xlsx', asyncHandler(async (_req, res) => {
        res.attachment('confqual-import-template.xlsx').send(Buffer.from(await templateWorkbook().xlsx.writeBuffer()));
    }));
    app.get('/import-formats', (_req, res) => {
        res.type('text/plain').sendFile('IMPORT_FORMATS.md', { root: path.join(__dirname, '..') });
    });

    app.get('/api/auth/config', authRoutes.getConfig);
    app.get('/api/auth/ai-use-policy', authRoutes.getAiUsePolicy);
    app.post('/api/auth/ai-use-policy', authMiddleware, authRoutes.acceptAiUsePolicy);
    app.get('/api/auth/context', authMiddleware, authRoutes.getAuthContext);
    app.get('/api/auth/me', authMiddleware, workspaceMiddleware, authRoutes.getCurrentUser);
    app.use('/api/auth/activation', authMiddleware, createActivationRouter());
    app.use('/api/conference-access', authMiddleware,
        createConferenceAccessRouter(privilegedMfaMiddleware));
    app.use('/api/support', authMiddleware, workspaceMiddleware, privilegedMfaMiddleware, supportRoutes);
    const supportWorkspace = createSupportWorkspaceMiddleware(workspaceMiddleware);
    app.use('/api/analytics', authMiddleware, supportWorkspace('analytics:read'), useSample, privilegedMfaMiddleware, analyticsRoutes);
    app.use('/api/settings', authMiddleware, supportWorkspace('settings:read'), useSample, privilegedMfaMiddleware, settingsRoutes);

    app.use('/api', (_req, res) => {
        res.status(404).json({ error: 'API endpoint not found' });
    });
    app.use((_req, res) => {
        res.status(404).sendFile('404.html', { root: path.join(__dirname, 'public') });
    });

    app.use(errorHandler);

    return app;
}

const app = createApp();
module.exports = app;
module.exports.createApp = createApp;

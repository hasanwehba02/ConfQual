const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const publicDir = path.join(__dirname, '..', 'public');
const pages = { '/': 'index.html', '/index.html': 'index.html', '/login.html': 'index.html', '/mfa.html': 'index.html',
    '/forgot-password.html': 'forgot-password.html', '/reset-password.html': 'reset-password.html' };

// Library files change only with an upgrade, so a browser may keep them for a day.
function createAssetRouter() {
    const assets = express.Router();
    const supabase = path.join(path.dirname(require.resolve('@supabase/supabase-js')), 'umd');
    assets.use('/vendor', (_req, res, next) => {
        if (!res.get('Cache-Control')) res.set('Cache-Control', 'public, max-age=86400');
        next();
    });
    assets.get('/vendor/supabase.js', (_req, res) => res.sendFile('supabase.js', { root: supabase }));
    assets.get('/vendor/chart.umd.js', (_req, res) => res.sendFile('chart.umd.js', { root: path.dirname(require.resolve('chart.js')) }));
    for (const weight of ['regular', 'fill']) {
        assets.use(`/vendor/icons/${weight}`, express.static(path.dirname(require.resolve(`@phosphor-icons/web/${weight}`))));
    }
    assets.use(express.static(publicDir));
    return assets;
}

// The scripts a page loads through imports, so that the browser can ask for all of them at once.
function importedScripts(entry, found = new Set()) {
    if (found.has(entry)) return found;
    found.add(entry);
    const source = fs.readFileSync(path.join(publicDir, entry), 'utf8');
    for (const [, name] of source.matchAll(/^(?:import|export)\b[^'"]*['"]\.\/([\w.-]+)['"]/gm)) importedScripts(`js/${name}`, found);
    return found;
}

// One address for every release of the page files: it changes with any of them or with a library.
function releaseVersion() {
    const hash = createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json')));
    for (const entry of fs.readdirSync(publicDir, { recursive: true, withFileTypes: true }).sort((a, b) => (path.join(a.parentPath, a.name) < path.join(b.parentPath, b.name) ? -1 : 1))) {
        if (entry.isFile()) hash.update(entry.name).update(fs.readFileSync(path.join(entry.parentPath, entry.name)));
    }
    return hash.digest('hex').slice(0, 16);
}

// In production the pages name their files by release, so a browser keeps them until the next one and
// a visit asks for the page alone. During development files are checked on every load.
function createPageRouter({ versioned = process.env.NODE_ENV === 'production' } = {}) {
    const router = express.Router();
    const assets = createAssetRouter();
    if (versioned) {
        const version = releaseVersion();
        const render = file => {
            const html = fs.readFileSync(path.join(publicDir, file), 'utf8');
            const entry = html.match(/type="module" src="(js\/[\w.-]+)"/)[1];
            const preload = [...importedScripts(entry)].map(name => `<link rel="modulepreload" href="/v/${version}/${name}">`).join('');
            return html.replace(/(src|href)="\/?(js\/|vendor\/|style\.css)/g, `$1="/v/${version}/$2`).replace('</head>', () => `${preload}</head>`);
        };
        for (const [address, file] of Object.entries(pages)) {
            const html = render(file);
            router.get(address, (_req, res) => res.set('Cache-Control', 'no-cache').type('html').send(html));
        }
        router.use('/v/:version', (req, res, next) => {
            // A page from before a release may still ask for its old address: answer, but do not keep it.
            res.set('Cache-Control', req.params.version === version ? 'public, max-age=31536000, immutable' : 'no-store');
            next();
        }, assets, (_req, res) => res.set('Cache-Control', 'no-store').status(404).end());
    }
    router.get(['/login.html', '/mfa.html'], (_req, res) => res.sendFile('index.html', { root: publicDir }));
    router.use(assets);
    return router;
}

module.exports = { createPageRouter };

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const pages = ['index.html', '404.html'].map((name) => ({
    name,
    html: fs.readFileSync(path.join(directory, name), 'utf8')
}));

test('HTML pages have private, distinct, accessible document metadata', () => {
    const titles = new Set();
    for (const { name, html } of pages) {
        assert.match(html, /<html lang="en">/, `${name} needs a language`);
        assert.match(html, /<meta name="description" content="[^"]+">/, `${name} needs a description`);
        assert.match(html, /<meta name="robots" content="noindex, nofollow/, `${name} must not be indexed`);
        const title = html.match(/<title>([^<]+)<\/title>/)?.[1];
        assert.ok(title, `${name} needs a title`);
        assert.ok(!titles.has(title), `${name} title must be unique`);
        titles.add(title);
        if (name !== 'index.html') {
            assert.equal((html.match(/<h1\b/g) || []).length, 1, `${name} must have exactly one H1`);
        }
    }
});

test('the shared sign-in document starts on the session check, so a reload never flashes the sign-in form', () => {
    const index = pages.find(({ name }) => name === 'index.html').html;
    assert.match(index, /<main id="restore-view" class="auth-card">/);
    assert.match(index, /<main id="login-view" class="auth-card" hidden>[\s\S]*?<h1 id="login-title">Sign in<\/h1>/);
    assert.match(index, /<form id="signup-form" class="auth-form" method="post">/);
    assert.match(index, /You see a conference once its chair invites you/);
    assert.match(index, /<main id="mfa-view" class="auth-card" hidden>[\s\S]*?<h1>Verify sign-in<\/h1>/);
    assert.match(index, /<main id="policy-view" class="auth-card" hidden>[\s\S]*?<h1>AI-use policy<\/h1>/);
    assert.match(index, /<main id="support-view" class="auth-card" hidden>[\s\S]*?<h1>Customer-authorized support<\/h1>/);
    assert.match(index, /<div id="workspace-view" hidden>[\s\S]*?<h1>ConfQual<\/h1>/);
    assert.equal((index.match(/<h1\b/g) || []).length, 5);
});

test('static image elements always have alt text', () => {
    for (const { name, html } of pages) {
        const images = html.match(/<img\b[^>]*>/g) || [];
        for (const image of images) {
            assert.match(image, /\balt="[^"]*"/, `${name} has an image without alt text`);
        }
    }
});

test('drawer close controls have visible text and accessible names', () => {
    const index = pages.find(({ name }) => name === 'index.html').html;
    const buttons = index.match(/<button[^>]*class="[^"]*drawer-close-button[^"]*"[^>]*>[^<]+<\/button>/g) || [];
    assert.equal(buttons.length, 3);
    for (const button of buttons) {
        assert.match(button, /aria-label="Close [^"]+"/);
        assert.match(button, /&times;/);
    }
});

test('every dialog has a title and a labelled Close for the shared title row', () => {
    const index = pages.find(({ name }) => name === 'index.html').html;
    const dialogs = index.match(/<dialog\b[\s\S]*?<\/dialog>/g) || [];
    assert.ok(dialogs.length >= 6);
    for (const dialog of dialogs) {
        const id = dialog.match(/id="([^"]+)"/)?.[1];
        const title = dialog.match(/aria-labelledby="([^"]+)"/)?.[1];
        assert.match(dialog, new RegExp(`<h2 id="${title}">`), `${id} needs a title`);
        assert.equal((dialog.match(/<form method="dialog"><button[^>]*>Close<\/button><\/form>/g) || []).length, 1, `${id} needs one Close`);
    }
});

test('the header menu announces its state and keeps Purge Data and sign-out inside it', () => {
    const index = pages.find(({ name }) => name === 'index.html').html;
    const menu = index.match(/<div id="header-menu"[^>]* popover>[\s\S]*?<\/header>/)?.[0];
    assert.match(index, /<button id="header-menu-btn"[^>]*popovertarget="header-menu"/);
    for (const id of ['auth-user', 'header-menu-overflow', 'logout-btn', 'reset-btn']) assert.match(menu, new RegExp(`id="${id}"`));
});

test('robots.txt blocks indexing of the private application', () => {
    const robots = fs.readFileSync(path.join(directory, 'robots.txt'), 'utf8');
    assert.match(robots, /User-agent: \*/);
    assert.match(robots, /Disallow: \//);
});

test('private application does not publish crawler discovery files', () => {
    assert.equal(fs.existsSync(path.join(directory, 'sitemap.xml')), false);
    assert.equal(fs.existsSync(path.join(directory, 'llms.txt')), false);
});

const read = name => fs.readFileSync(path.join(directory, name), 'utf8');
const allPages = ['index.html', '404.html', 'forgot-password.html', 'reset-password.html'].map(name => ({ name, html: read(name) }));

test('every field has a name that is not only a placeholder, and labels are never nested', () => {
    for (const { name, html } of allPages) {
        const markup = html.replace(/<!--[\s\S]*?-->/g, '');
        let open = 0;
        for (const { 0: tag, 1: element } of markup.matchAll(/<\/?(label|input|select|textarea)\b[^>]*>/g)) {
            if (element === 'label') {
                open += tag.startsWith('</') ? -1 : 1;
                assert.ok(open <= 1, `${name}: a label inside a label near ${tag}`);
            } else if (!tag.startsWith('</') && !/type="hidden"|\bhidden>/.test(tag)) {
                const id = tag.match(/ id="([^"]+)"/)?.[1];
                assert.ok(open || / aria-label="[^"]+"/.test(tag) || markup.includes(`<label for="${id}"`), `${name}: ${tag} needs a label`);
            }
        }
    }
});

test('ids named by labels and descriptions exist once', () => {
    for (const { name, html } of allPages) {
        for (const [, list] of html.matchAll(/ (?:for|aria-labelledby|aria-describedby|popovertarget)="([^"]+)"/g)) {
            for (const id of list.split(' ')) assert.equal(html.split(` id="${id}"`).length, 2, `${name}: #${id}`);
        }
    }
});

test('headings inside a dialog start at 2 and never skip a level', () => {
    for (const dialog of read('index.html').match(/<dialog\b[\s\S]*?<\/dialog>/g)) {
        let level = 1;
        for (const [heading, digit] of dialog.matchAll(/<h(\d)[^>]*>/g)) {
            assert.ok(Number(digit) <= level + 1, `${dialog.match(/id="([^"]+)"/)[1]}: ${heading} skips a level`);
            level = Number(digit);
        }
    }
});

test('icon glyphs are hidden from screen readers or named', () => {
    const scripts = fs.readdirSync(path.join(directory, 'js')).filter(name => name.endsWith('.js')).map(name => `js/${name}`);
    for (const name of ['index.html', ...scripts]) {
        for (const [icon] of read(name).matchAll(/<i class="[^"]*\bph[- ][^>]*>/g)) {
            assert.match(icon, /aria-hidden="true"|role="img" aria-label="/, `${name}: ${icon}`);
        }
    }
});

test('drawers are named dialogs, and a closed one cannot take focus', () => {
    const drawers = read('index.html').match(/<aside id="[^"]+" class="context-drawer[^>]*>/g);
    assert.equal(drawers.length, 3);
    for (const drawer of drawers) assert.match(drawer, /role="dialog" aria-labelledby="/);
    assert.match(read('style.css'), /\.context-drawer \{[^}]*visibility: hidden/);
    assert.match(read('style.css'), /\.context-drawer\.open \{[^}]*visibility: visible/);
});

test('text and field colours keep the WCAG AA contrast', () => {
    const css = read('style.css');
    const token = name => css.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))[1];
    const luminance = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255)
        .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
        .reduce((sum, c, index) => sum + c * [0.2126, 0.7152, 0.0722][index], 0);
    const contrast = (a, b) => {
        const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
        return (light + 0.05) / (dark + 0.05);
    };
    const surfaces = ['bg-main', 'bg-subtle', 'bg-body'];
    for (const [colour, backgrounds, least] of [
        ['text-main', [...surfaces, 'alert-bg', 'warning-bg'], 4.5],
        ['text-muted', [...surfaces, 'border-light', 'alert-bg', 'warning-bg'], 4.5],
        ['danger', [...surfaces, 'alert-bg'], 4.5],
        ['warning-text', ['bg-main', 'bg-subtle', 'warning-bg'], 4.5],
        ['control-border', ['bg-main', 'bg-subtle'], 3]
    ]) for (const background of backgrounds) {
        const ratio = contrast(token(colour), token(background));
        assert.ok(ratio >= least, `--${colour} on --${background} is ${ratio.toFixed(2)}:1, needs ${least}:1`);
    }
    // The brighter alert colours are for borders and bars. Large score figures may use them.
    for (const [rule, selector] of css.matchAll(/([^{}]*)\{[^{}]*[\s;{]color: var\(--alert-(?:crimson|ochre)\)/g)) {
        assert.match(selector, /scorecard-score|warning-circle/, rule);
    }
});

test('motion can be reduced and high-contrast modes keep the state of tabs and switches', () => {
    const css = read('style.css');
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
    const forced = css.slice(css.indexOf('@media (forced-colors: active)'));
    for (const selector of ['.tab-btn.active', '.toggle input:checked + .toggle-slider']) assert.ok(forced.includes(selector), selector);
});

test('sortable columns and table rows open with a real button', () => {
    assert.match(read('js/sortHeaders.js'), /button\.className = 'sort-button'/);
    const tables = read('js/tables.js');
    for (const body of ['renderPapersTable', 'renderReviewersTable', 'renderAwardsTab']) {
        const start = tables.indexOf(`function ${body}(`);
        assert.match(tables.slice(start, tables.indexOf('\nexport ', start)), /<button type="button" class="row-open/, body);
    }
});

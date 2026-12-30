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
    assert.match(index, /<main id="login-view" class="auth-card" hidden>[\s\S]*?<h1>Sign in<\/h1>/);
    assert.match(index, /<form id="signup-form" class="auth-form" method="post">/);
    assert.match(index, /A chair must still invite you to a conference/);
    assert.match(index, /<main id="mfa-view" class="auth-card" hidden>[\s\S]*?<h1>Verify sign-in<\/h1>/);
    assert.match(index, /<main id="support-view" class="auth-card" hidden>[\s\S]*?<h1>Customer-authorized support<\/h1>/);
    assert.match(index, /<div id="workspace-view" hidden>[\s\S]*?<h1>ConfQual<\/h1>/);
    assert.equal((index.match(/<h1\b/g) || []).length, 4);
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
    assert.equal(buttons.length, 4);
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

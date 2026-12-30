import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// Checks the container inputs without running Docker.
const root = path.resolve(import.meta.dirname, '../..');
const read = file => readFileSync(path.join(root, file), 'utf8');
const rules = read('.dockerignore').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')).map(line => {
    const keep = line.startsWith('!');
    const pattern = line.replace(/^!/, '').replace(/\/$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\/|\*\*|\*/g, glob => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*' })[glob]);
    return { keep, matches: new RegExp(`^${pattern}(?:/.*)?$`) };
});
// Docker applies the last rule that matches the file or one of its parent directories.
const included = file => rules.reduce((kept, rule) => rule.matches.test(file) ? rule.keep : kept, true);

test('the image contains every file the server loads and nothing private', () => {
    const missing = [];
    const seen = new Set();
    const visit = file => {
        if (seen.has(file)) return;
        seen.add(file);
        if (!included(file)) missing.push(file);
        if (!file.endsWith('.js')) return;
        for (const [, request] of read(file).matchAll(/require\(\s*['"](\.{1,2}\/[^'"]*)['"]\s*\)/g)) {
            const target = path.join(path.dirname(file), request);
            const found = [target, `${target}.js`, `${target}.json`, `${target}/index.js`]
                .find(candidate => existsSync(path.join(root, candidate)) && statSync(path.join(root, candidate)).isFile());
            assert.ok(found, `${file} requires ${request}`);
            visit(found);
        }
    };
    visit('backend/server.js');
    assert.ok(seen.size > 50);
    for (const file of readdirSync(path.join(root, 'backend/public'), { recursive: true })) {
        if (!/(^|\/)\.| [23]\./.test(file)) visit(path.join('backend/public', file));
    }
    for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
        visit(`backend/models/philschmid/MiniLM-L6-H384-uncased-sst2/${file}`);
    }
    visit('IMPORT_FORMATS.md');
    assert.deepEqual(missing, []);
    for (const file of ['backend/.env', 'backend/.env.local', 'backend/config/.env', '.git/config', 'operator',
        'backend/scripts/manageTrustedAuth.js', 'backend/tests/analytics-fixture.sql', 'backend/node_modules/express/index.js',
        // A workbook or dump left beside the code must not end up in an image.
        'backend/export.xlsx', 'backend/uploads/export.xlsx', 'backend/confqual.dump']) {
        assert.equal(included(file), false, file);
    }
});

test('the image runs a supported Node.js version as an unprivileged user', () => {
    const dockerfile = read('Dockerfile');
    const [, major] = dockerfile.match(/^FROM node:(\d+)\.\d+\.\d+-/m);
    assert.ok(Number(major) >= Number(JSON.parse(read('package.json')).engines.node.match(/\d+/)[0]));
    assert.ok(dockerfile.lastIndexOf('\nUSER node') > dockerfile.lastIndexOf('\nRUN '));
    for (const [, source] of dockerfile.matchAll(/^COPY (?!--)(.+) \S+$/gm)) {
        for (const file of source.split(' ')) assert.ok(existsSync(path.join(root, file)), file);
    }
});

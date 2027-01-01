import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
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
        if (!/(^|\/)\.| [23]\./.test(file) && statSync(path.join(root, 'backend/public', file)).isFile()) visit(path.join('backend/public', file));
    }
    for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
        visit(`backend/models/philschmid/MiniLM-L6-H384-uncased-sst2/${file}`);
    }
    visit('IMPORT_FORMATS.md');
    assert.deepEqual(missing, []);
    for (const file of ['backend/.env', 'backend/.env.local', 'backend/config/.env', '.git/config', 'operator',
        'backend/scripts/manageTrustedAuth.js', 'backend/tests/analytics-fixture.sql', 'backend/node_modules/express/index.js',
        // A workbook or dump left beside the code must not end up in an image.
        'backend/export.xlsx', 'backend/uploads/export.xlsx', 'backend/confqual.dump', 'backend/public/export.xlsx',
        'backend/services/export.xlsx', 'backend/config/confqual.dump', 'backend/config/server.pem', 'backend/services/backup.sql']) {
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

test('SIGTERM lets an accepted request finish, then exits and removes private uploads', { timeout: 30000 }, async t => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'confqual-stop-'));
    const probe = net.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    probe.close();
    // The preload stands in for Puppeteer, whose own SIGTERM listener turns off Node's default exit.
    const server = spawn(process.execPath, ['--import', 'data:text/javascript,process.on("SIGTERM",()=>{});setInterval(()=>{},1e4)', 'server.js'], {
        cwd: path.join(root, 'backend'), stdio: ['ignore', 'pipe', 'inherit'],
        env: { PATH: process.env.PATH, TMPDIR: tmp, PORT: port, SENTIMENT_ANALYSIS_MODE: 'rules', DATABASE_URL: 'postgresql://127.0.0.1:1/none' }
    });
    t.after(() => { server.kill('SIGKILL'); rmSync(tmp, { recursive: true, force: true }); });
    for await (const chunk of server.stdout) if (String(chunk).includes('listening')) break;
    assert.equal(readdirSync(tmp).length, 1);

    const request = net.connect(port, '127.0.0.1');
    request.write('POST /api/none HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{');
    await new Promise(resolve => setTimeout(resolve, 300));
    server.kill('SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 300));
    request.write('}');
    const [reply] = await once(request, 'data');
    assert.match(String(reply), /^HTTP\/1\.1 404 /);
    const [code] = await once(server, 'exit');
    assert.equal(code, 0);
    assert.deepEqual(readdirSync(tmp), []);
});

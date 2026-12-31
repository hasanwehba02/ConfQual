import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('..', import.meta.url));
const files = (folder, kind) => readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && kind.test(entry.name) && !/ \d+\./.test(entry.name)).map(entry => join(entry.parentPath, entry.name));

after(() => require('../config/database.js').end());

// The linter does not notice a name that the other file no longer exports: it is just undefined.
test('every name a server file takes from another one exists there', () => {
    const missing = [];
    for (const folder of ['config', 'controllers', 'importer', 'middleware', 'repositories', 'routes', 'services', 'utils']) {
        for (const file of files(join(root, folder), /\.js$/)) {
            for (const [, names, from] of readFileSync(file, 'utf8').matchAll(/const \{([^}]*)\}\s*=\s*require\(['"](\.[^'"]+)['"]\)/g)) {
                const exported = require(join(dirname(file), from));
                for (const name of names.split(',').map(part => part.split(':')[0].trim()).filter(Boolean)) {
                    if (!(name in exported)) missing.push(`${relative(root, file)}: ${name} from ${from}`);
                }
            }
        }
    }
    assert.deepEqual(missing, []);
});

test('every name a browser module takes from another one exists there', () => {
    const missing = [];
    for (const file of files(join(root, 'public/js'), /\.m?js$/)) {
        for (const [, names, from] of readFileSync(file, 'utf8').matchAll(/^import \{([^}]*)\} from ['"](\.[^'"]+)['"]/gm)) {
            const source = readFileSync(join(dirname(file), from), 'utf8');
            for (const name of names.split(',').map(part => part.split(' as ')[0].trim()).filter(Boolean)) {
                if (!new RegExp(`export (async )?(function\\*?|const|let|class) ${name}\\b|export \\{[^}]*\\b${name}\\b`).test(source)) missing.push(`${relative(root, file)}: ${name} from ${from}`);
            }
        }
    }
    assert.deepEqual(missing, []);
});

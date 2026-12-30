import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/js/uploadView.js'),
    'utf8'
).replace(/^import .*;\n/gm, '').replaceAll('export function ', 'function ');
const context = {};
vm.runInNewContext(`${source}\nglobalThis.showUploadError = showUploadError;`, context);

function createAlert() {
    const attributes = {};
    const classes = new Set(['hidden']);
    return {
        attributes,
        classes,
        textContent: '',
        setAttribute(name, value) { attributes[name] = value; },
        classList: {
            remove(name) { classes.delete(name); }
        }
    };
}

test('import failures appear as visible, text-only accessible alerts', () => {
    const alert = createAlert();
    context.showUploadError(alert, { message: '<img src=x onerror=alert(1)>' });

    assert.equal(alert.attributes.role, 'alert');
    assert.equal(alert.textContent, '<img src=x onerror=alert(1)>');
    assert.equal(alert.classes.has('hidden'), false);
});

test('import failures without a message show a usable fallback', () => {
    const alert = createAlert();
    context.showUploadError(alert, {});

    assert.equal(alert.attributes.role, 'alert');
    assert.equal(alert.textContent, 'An error occurred during processing. Please try again.');
    assert.equal(alert.classes.has('hidden'), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/js/a11yPage.js', import.meta.url), 'utf8');

function page() {
    const listeners = {};
    const observers = [];
    const document = {
        activeElement: null, querySelectorAll: () => [],
        addEventListener: (type, listener) => { listeners[type] = listener; }
    };
    const element = (parentElement, properties = {}) => ({
        parentElement, isConnected: true, disabled: false,
        matches(selector) { return selector === ':disabled' && this.disabled; },
        checkVisibility: () => true, querySelectorAll: () => [],
        focus() { document.activeElement = this; listeners.focusin({ target: this }); },
        ...properties
    });
    document.body = element(null);
    document.activeElement = document.body;
    const context = { document, clearTimeout, setTimeout, window: { MutationObserver: class {
        constructor(callback) { observers.push(callback); }
        observe() {}
    } } };
    vm.runInNewContext(source, context);
    return { document, element, listeners, redraw: async () => { observers[0]([]); await new Promise(done => setTimeout(done, 5)); } };
}

test('removing the focused button moves focus to the heading of its section', async () => {
    const { document, element, redraw } = page();
    const heading = element(null);
    const section = element(document.body, { querySelectorAll: () => [heading] });
    const button = element(section);
    button.focus();
    button.isConnected = false;
    document.activeElement = document.body;
    await redraw();
    assert.equal(document.activeElement, heading);
});

test('a button that was only disabled for a moment gets focus back', async () => {
    const { document, element, redraw } = page();
    const button = element(element(document.body));
    button.focus();
    button.disabled = true;
    document.activeElement = document.body;
    await redraw();
    assert.equal(document.activeElement, document.body);
    button.disabled = false;
    await redraw();
    assert.equal(document.activeElement, button);
});

test('focus is not taken from the next control, or after pressing on empty space', async () => {
    const { document, element, listeners, redraw } = page();
    const [first, second] = [element(document.body), element(document.body)];
    first.focus();
    document.activeElement = document.body; // between two controls, nothing has focus
    const redrawn = redraw();
    second.focus();
    await redrawn;
    assert.equal(document.activeElement, second);
    listeners.pointerdown();
    document.activeElement = document.body;
    await redraw();
    assert.equal(document.activeElement, document.body);
});

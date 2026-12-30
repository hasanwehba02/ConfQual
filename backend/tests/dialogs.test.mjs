import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/js/dialogs.js', import.meta.url), 'utf8').replaceAll('export function ', 'function ');

function setup({ dirty = false, confirm = true } = {}) {
    const listeners = {};
    const prompts = [];
    const state = { selectOpen: false };
    const form = {
        dirty, resets: 0,
        setAttribute() { this.dirty = true; },
        removeAttribute() { this.dirty = false; },
        reset() { this.resets += 1; }
    };
    const dialog = {
        localName: 'dialog', closed: 0,
        matches: () => false,
        querySelector: selector => selector === '[data-dirty]' && form.dirty ? form : null,
        querySelectorAll: () => form.dirty ? [form] : [],
        removeAttribute() {},
        closest: selector => selector === 'dialog' || selector === 'dialog[open]' ? dialog : null,
        prepend() {},
        getBoundingClientRect: () => ({ left: 100, right: 300, top: 100, bottom: 300 }),
        // The browser runs the document's capturing cancel listener, then reports whether any listener refused.
        dispatchEvent: () => !fire('cancel', dialog).prevented,
        close() { this.closed += 1; }
    };
    const text = { localName: 'p', closest: selector => selector.startsWith('dialog') ? dialog : null };
    const field = { closest: selector => selector.startsWith('dialog form') ? form : selector.startsWith('dialog') ? dialog : null };
    form.closest = () => ({ querySelectorAll: () => [picker] });
    const picker = { localName: 'select', value: 'old', dataset: { discards: '' }, closest: () => dialog };
    vm.runInNewContext(`${source}\nwireDialogs();`, {
        Event: class {},
        document: {
            getElementById: () => null,
            activeElement: text,
            createElement: () => ({ append() {} }),
            querySelector: selector => selector === 'select:open' ? state.selectOpen ? {} : null : dialog,
            querySelectorAll: () => [dialog],
            addEventListener(type, handler) { (listeners[type] ??= []).push(handler); }
        },
        window: { CSS: { supports: () => true }, confirm: message => { prompts.push(message); return confirm; } }
    });
    const fire = (type, target, init = {}) => {
        const event = { target, prevented: false, preventDefault() { this.prevented = true; },
            stopImmediatePropagation() { this.stopped = true; }, ...init, type };
        for (const handler of listeners[type]) handler(event);
        return event;
    };
    const drag = (from, to) => { fire('pointerdown', ...from); fire('click', ...to); };
    return { state, dialog, form, prompts, fire, drag,
        inside: [text, { clientX: 200, clientY: 200 }], padding: [dialog, { clientX: 101, clientY: 101 }],
        backdrop: [dialog, { clientX: 20, clientY: 20 }], field, picker };
}

test('only a press that starts and ends on the backdrop closes a dialog', () => {
    const { dialog, drag, inside, padding, backdrop } = setup();
    drag(inside, backdrop);
    drag(backdrop, inside);
    drag(inside, inside);
    drag(padding, padding);
    assert.equal(dialog.closed, 0);
    drag(backdrop, backdrop);
    assert.equal(dialog.closed, 1);
});

test('dismissing an open native dropdown leaves its dialog open', () => {
    const { state, dialog, fire, backdrop } = setup();
    state.selectOpen = true;
    fire('pointerdown', ...backdrop);
    assert.equal(fire('cancel', dialog).prevented, true);
    state.selectOpen = false;
    fire('click', ...backdrop);
    assert.equal(dialog.closed, 0);
});

test('unsaved edits survive the backdrop, Escape and Close until the user agrees', () => {
    const { dialog, prompts, fire, drag, backdrop, field } = setup({ confirm: false });
    const closeForm = { getAttribute: () => 'dialog', closest: () => dialog };
    assert.equal(fire('submit', closeForm).prevented, false);
    fire('input', field);
    drag(backdrop, backdrop);
    assert.equal(fire('keydown', field, { key: 'Escape' }).prevented, true);
    assert.equal(fire('cancel', dialog).prevented, true);
    assert.equal(fire('submit', closeForm).prevented, true);
    assert.equal(prompts.length, 4);
    assert.equal(dialog.closed, 0);
});

test('agreeing to discard closes once and clears the edits', () => {
    const { dialog, form, prompts, fire } = setup({ dirty: true });
    fire('keydown', form, { key: 'Escape' });
    fire('close', dialog);
    assert.deepEqual([dialog.closed, prompts.length, form.dirty, form.resets], [1, 1, false, 1]);
});

test('a saved form that resets no longer asks', () => {
    const { dialog, form, prompts, fire, drag, backdrop, field } = setup();
    fire('input', field);
    fire('reset', form);
    drag(backdrop, backdrop);
    assert.deepEqual([dialog.closed, prompts.length], [1, 0]);
});

test('Escape closes an unedited dialog without asking', () => {
    const { dialog, form, prompts, fire } = setup();
    assert.equal(fire('keydown', form, { key: 'Escape' }).prevented, true);
    assert.deepEqual([dialog.closed, prompts.length], [1, 0]);
});

test('a control that would replace typed text asks first and goes back if refused', () => {
    const change = confirm => {
        const { fire, form, field, picker, prompts, dialog } = setup({ confirm });
        picker.closest = selector => selector === '[data-discards]' ? picker : dialog;
        fire('input', field);
        picker.value = 'new';
        const event = fire('change', picker);
        return [Boolean(event.stopped), picker.value, prompts.length, form.dirty, form.resets];
    };
    assert.deepEqual(change(false), [true, 'old', 1, true, 0]);
    assert.deepEqual(change(true), [false, 'new', 1, false, 1]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/js/headerMenu.js', import.meta.url), 'utf8').replaceAll('export function ', 'function ');

// Lays out a header with room for `room` role buttons and returns what lands in the bar and the menu.
function layout(names, room) {
    let bar = names.map(name => ({ name }));
    const listeners = {};
    const calls = [];
    const overflow = { children: [], prepend(button) { bar = bar.filter(item => item !== button); this.children.unshift(button); } };
    const actions = { clientWidth: 10, get scrollWidth() { return bar.length > room ? 11 : 10; }, querySelectorAll: () => bar };
    const elements = {
        'upload-btn': { before(...items) { bar.push(...items); overflow.children = []; } },
        'header-menu-btn': { focus: () => calls.push('focus') },
        'header-menu': { addEventListener: (type, handler) => { listeners[type] = handler; }, hidePopover: () => calls.push('hide') },
        'header-menu-overflow': overflow
    };
    let resize;
    vm.runInNewContext(`${source}\nwireHeaderMenu();`, {
        document: {
            querySelector: () => ({ querySelector: () => actions, scrollWidth: 10, clientWidth: 10 }),
            getElementById: id => elements[id]
        },
        window: { requestAnimationFrame: run => run(), ResizeObserver: class { constructor(run) { resize = run; } observe() {} } }
    });
    const read = () => { resize(); return [bar.map(item => item.name), overflow.children.map(item => item.name)]; };
    return { read, listeners, calls, setRoom: value => { room = value; } };
}

test('role buttons that do not fit move to the menu in order and come back', () => {
    const header = layout(['chair', 'reviews', 'members', 'settings'], 2);
    assert.deepEqual(header.read(), [['chair', 'reviews'], ['members', 'settings']]);
    header.setRoom(4);
    assert.deepEqual(header.read(), [['chair', 'reviews', 'members', 'settings'], []]);
});

test('choosing a menu action closes the menu and leaves focus on its button', () => {
    const { listeners, calls } = layout(['chair'], 1);
    listeners.click({ target: { closest: () => null } });
    assert.deepEqual(calls, []);
    listeners.click({ target: { closest: () => ({}) } });
    assert.deepEqual(calls, ['hide', 'focus']);
});

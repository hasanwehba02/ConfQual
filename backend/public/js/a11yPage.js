// Page-wide behaviour, wired on import. Keyboard focus stays where the person is working: in the open drawer,
// and after a view or list is redrawn.
const closeButton = drawer => drawer.querySelector('.drawer-close-button');
const usable = element => element.isConnected && !element.matches(':disabled') && element.checkVisibility({ visibilityProperty: true });

function focusHeading(container) {
    const heading = [...container.querySelectorAll('h1, h2, h3, h4')].find(usable);
    if (!heading) return false;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    return true;
}

function wireDrawer(drawer) {
    let opener = null;
    let open = false;
    new window.MutationObserver(() => {
        const nowOpen = drawer.classList.contains('open');
        if (nowOpen === open) return;
        open = nowOpen;
        if (open) {
            opener = document.activeElement;
            if (!drawer.contains(opener)) focusHeading(drawer);
        } else if (drawer.contains(document.activeElement) || document.activeElement === document.body) {
            if (usable(opener)) opener.focus();
            else focusHeading(document.querySelector('main:not(.hidden, [hidden])'));
        }
    }).observe(drawer, { attributeFilter: ['class'] });

    // A drawer covers what is behind it, so Tab stays inside until Escape or Close.
    drawer.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
            event.preventDefault();
            closeButton(drawer).click();
        }
        if (event.key !== 'Tab') return;
        const stops = [...drawer.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex="0"]')].filter(usable);
        const edge = event.shiftKey ? stops[0] : stops.at(-1);
        if (document.activeElement !== edge && !(event.shiftKey && document.activeElement.matches('h2'))) return;
        event.preventDefault();
        (event.shiftKey ? stops.at(-1) : stops[0]).focus();
    });
}

// A redraw can remove, hide or disable the focused control, which drops focus to the top of the page.
function restoreLostFocus() {
    let last = null;
    let ancestors = [];
    document.addEventListener('focusin', ({ target }) => {
        last = target;
        ancestors = [];
        for (let node = target.parentElement; node; node = node.parentElement) ancestors.push(node);
    });
    // Pressing on empty space gives focus up on purpose.
    document.addEventListener('pointerdown', () => { last = null; }, true);
    function restore() {
        const active = document.activeElement;
        if (!last || (active !== document.body && usable(active))) return;
        const layer = [...document.querySelectorAll('dialog[open]')].at(-1);
        if (layer && !ancestors.includes(layer)) return;
        if (usable(last)) last.focus({ preventScroll: true });
        else if (!last.isConnected || !last.matches(':disabled')) ancestors.filter(usable).some(focusHeading);
    }
    // Waits a moment: while focus moves from one control to the next, nothing has it.
    let timer;
    new window.MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(restore);
    }).observe(document.body, { subtree: true, childList: true, attributeFilter: ['disabled', 'hidden', 'class', 'inert'] });
}

// A list may only contain items, so a message such as "No sessions yet." becomes one.
function wrapListMessages(records) {
    for (const { target } of records) {
        if (!target.matches('ul') || target.children.length || !target.textContent.trim()) continue;
        const item = document.createElement('li');
        item.className = 'empty-item';
        item.append(...target.childNodes);
        target.append(item);
    }
}

document.querySelectorAll('.context-drawer').forEach(wireDrawer);
restoreLostFocus();
new window.MutationObserver(wrapListMessages).observe(document.body, { childList: true, subtree: true });

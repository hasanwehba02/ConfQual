// Applies to every <dialog>. Typing in a form marks it data-dirty, so closing asks first. After a successful save
// call form.reset() or delete form.dataset.dirty. data-saves-itself on a form opts out. data-discards on a
// control outside the form asks before it replaces what was typed in the element it names (default: the dialog).
const isDialog = element => element?.localName === 'dialog';

const isDirty = dialog => dialog.matches('[data-dirty]') || dialog.querySelector('[data-dirty]') !== null;
const mayClose = dialog => !isDirty(dialog) ||
    window.confirm('You have unsaved changes. Close and discard them?');

function discard(container) {
    container.removeAttribute('data-dirty');
    for (const element of container.querySelectorAll('[data-dirty]')) {
        element.removeAttribute('data-dirty');
        element.reset?.();
    }
}

// Other listeners for cancel, such as the review editor's, can refuse too.
function dismiss(dialog) {
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
}

// A press or Escape that only dismisses an open native dropdown must not also close the dialog.
const selectOpen = () => window.CSS.supports('selector(select:open)') && document.querySelector('select:open') !== null;

function backdropOf({ target, clientX, clientY }) {
    if (!isDialog(target)) return null;
    const box = target.getBoundingClientRect();
    const inside = clientX >= box.left && clientX <= box.right && clientY >= box.top && clientY <= box.bottom;
    return inside ? null : target;
}

function addTitleRow(dialog) {
    const header = document.createElement('div');
    header.className = 'dialog-header';
    const close = dialog.querySelector('form[method="dialog"]');
    // The status stays in view here, however far down the button that changed it is.
    header.append(...[dialog.querySelector('h2'), close, dialog.querySelector(':scope > [role="status"]')].filter(Boolean));
    dialog.prepend(header);
}

export function wireDialogs() {
    let pressed = null;
    document.querySelectorAll('dialog').forEach(addTitleRow);

    document.addEventListener('pointerdown', event => { pressed = selectOpen() ? null : backdropOf(event); });
    // Some browsers do not focus a clicked button, and a dialog returns focus to whatever had it.
    document.addEventListener('click', event => event.target.closest('button')?.focus({ preventScroll: true }), true);
    document.addEventListener('click', event => {
        const dialog = pressed;
        pressed = null;
        if (dialog && dialog === backdropOf(event)) dismiss(dialog);
    });
    // A repeated Escape can skip the browser's cancel event, so the key is handled here.
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || selectOpen()) return;
        // Focus can be on the page when a reload removed the focused button. A dialog always follows its opener in the page.
        const dialog = document.activeElement?.closest('dialog[open]') ?? [...document.querySelectorAll('dialog[open]')].at(-1);
        if (!dialog) return;
        event.preventDefault();
        dismiss(dialog);
    });
    document.addEventListener('cancel', event => {
        if (isDialog(event.target) && (selectOpen() || !mayClose(event.target))) event.preventDefault();
    }, true);
    document.addEventListener('submit', event => {
        if (event.target.getAttribute('method') === 'dialog' && !mayClose(event.target.closest('dialog'))) event.preventDefault();
    });

    document.addEventListener('input', event => {
        const form = event.target.closest('dialog form:not([data-saves-itself])');
        if (!form) return;
        form.setAttribute('data-dirty', '');
        for (const select of form.closest('dialog').querySelectorAll('select[data-discards]')) select.dataset.shown = select.value;
    });
    // Runs before the control's own listeners, which reload what it controls.
    function askBeforeReplacing(event) {
        const control = event.target.closest('[data-discards]');
        if (!control || (event.type === 'click') !== (control.localName === 'button')) return;
        const container = document.getElementById(control.dataset.discards) ?? control.closest('dialog');
        if (isDirty(container) && !window.confirm('You have unsaved changes here. Discard them?')) {
            event.stopImmediatePropagation();
            event.preventDefault();
            if (event.type === 'change') control.value = control.dataset.shown;
            return;
        }
        discard(container);
    }
    document.addEventListener('change', askBeforeReplacing, true);
    document.addEventListener('click', askBeforeReplacing, true);
    document.addEventListener('reset', event => event.target.removeAttribute('data-dirty'));
    document.addEventListener('toggle', event => {
        if (isDialog(event.target) && event.newState === 'open') event.target.scrollTop = 0;
    }, true);
    document.addEventListener('close', event => {
        if (isDialog(event.target)) discard(event.target);
    }, true);
}

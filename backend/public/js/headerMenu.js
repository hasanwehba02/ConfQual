// The menu itself is a native popover: Escape, outside clicks and its expanded state need no code.
// Someone who only looks at analytics finds the buttons for running a conference in the menu.
const conferenceButtons = '#chair-portal-btn, #reviewer-portal-btn, #author-portal-btn, #shared-conferences-btn, #conference-setup-btn, #members-btn';

export function wireHeaderMenu({ analyticsOnly = false } = {}) {
    const header = document.querySelector('.app-header');
    const actions = header.querySelector('.header-actions');
    const upload = document.getElementById('upload-btn');
    const more = document.getElementById('header-menu-btn');
    const menu = document.getElementById('header-menu');
    const overflow = document.getElementById('header-menu-overflow');

    const fits = () => header.scrollWidth <= header.clientWidth && actions.scrollWidth <= actions.clientWidth;

    // Moves the last buttons into the menu until the row fits, so none wrap or clip.
    function fit() {
        upload.before(...overflow.children);
        if (analyticsOnly) overflow.append(...actions.querySelectorAll(conferenceButtons));
        const buttons = [...actions.querySelectorAll(':scope > .btn-outline:not([hidden], #header-menu-btn)')];
        while (buttons.length && !fits()) overflow.prepend(buttons.pop());
    }

    menu.addEventListener('beforetoggle', () => {
        const top = more.getBoundingClientRect().bottom + 4;
        menu.style.top = `${top}px`;
        menu.style.maxHeight = `calc(100vh - ${top + 8}px)`;
    });
    // Runs before the chosen action, so a dialog it opens returns focus to a visible button.
    menu.addEventListener('click', event => {
        if (!event.target.closest('button')) return;
        menu.hidePopover();
        more.focus();
    }, true);

    const observer = new window.ResizeObserver(() => window.requestAnimationFrame(fit));
    observer.observe(header);
    observer.observe(document.getElementById('conference-active-name'));
}

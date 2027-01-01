// Helpers for what screen readers and keyboards need beyond the visible page.

// Tells screen readers about a change that is only visible elsewhere on the page.
export function announce(text) {
    document.getElementById('announcement').textContent = text;
}

// Ties a message already on the page to the field it is about, and moves there. Typing clears the mark.
export function markInvalid(field, message) {
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', message.id);
    field.focus();
    field.addEventListener('input', () => field.removeAttribute('aria-invalid'), { once: true });
}

// Stays for as long as the papers have no authors, so it has no close button.
export function showAuthorWarning(id, text) {
    const region = document.getElementById(id);
    region.hidden = !text;
    region.querySelector('p').textContent = text || '';
}

export function showDashboardError(text = '') {
    const message = document.getElementById('dashboard-error');
    message.classList.toggle('hidden', !text);
    message.textContent = text;
}

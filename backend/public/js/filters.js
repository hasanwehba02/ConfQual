import { state } from './state.js';

export function switchToTab(targetId) {
    const tabBtns = document.querySelectorAll('.tab-btn');
    const tabContents = document.querySelectorAll('.tab-content');
    tabBtns.forEach(button => {
        const active = button.getAttribute('data-target') === targetId;
        button.classList.toggle('active', active);
        if (active) button.setAttribute('aria-current', 'true');
        else button.removeAttribute('aria-current');
    });
    tabContents.forEach(content => content.classList.toggle('hidden', content.id !== targetId));
}

// The normal list leaves out papers with fewer than two reviews, but an alert can name them.
let loadedForFilter = false;

export function applyFilterAndNavigate(targetTabId, filterKey, idsJson, customTitle) {
    const ids = JSON.parse(idsJson).map(id => parseInt(id, 10));

    switchToTab(targetTabId);

    if (filterKey === 'paper') {
        state.activePaperFilter = ids;
        window.renderPapersTable(state.allPapers);
        const listed = new Set((state.allPapers || []).map(paper => Number(paper.external_submission_id)));
        if (ids.some(id => !listed.has(id))) {
            loadedForFilter = true;
            window.fetchPapers({ writeHash: false });
        }
        const banner = document.getElementById('paper-filter-banner');
        if (banner) {
            banner.classList.remove('hidden');
            document.getElementById('paper-filter-count').textContent = ids.length;
        }
        if (customTitle) {
            const titleEl = document.querySelector('#tab-papers h2');
            if (titleEl) titleEl.textContent = customTitle;
        }
    } else if (filterKey === 'reviewer') {
        state.activeReviewerFilter = ids;
        window.renderReviewersTable(state.allReviewers);
        const banner = document.getElementById('reviewer-filter-banner');
        if (banner) {
            banner.classList.remove('hidden');
            document.getElementById('reviewer-filter-count').textContent = ids.length;
        }
        if (customTitle) {
            const titleEl = document.querySelector('#tab-reviewers h2');
            if (titleEl) titleEl.textContent = customTitle;
        }
    }
    // The button that led here is in another part of the page.
    const heading = document.querySelector(`#${targetTabId} h2`);
    if (heading) {
        heading.tabIndex = -1;
        heading.focus();
    }
};

export function clearFilters(type) {
    if (type === 'paper') {
        state.activePaperFilter = null;
        window.renderPapersTable(state.allPapers);
        if (loadedForFilter) {
            loadedForFilter = false;
            window.fetchPapers({ writeHash: false });
        }
        const banner = document.getElementById('paper-filter-banner');
        if (banner) banner.classList.add('hidden');
        const titleEl = document.querySelector('#tab-papers h2');
        if (titleEl) titleEl.textContent = 'Paper Explorer';
    } else if (type === 'reviewer') {
        state.activeReviewerFilter = null;
        window.renderReviewersTable(state.allReviewers);
        const banner = document.getElementById('reviewer-filter-banner');
        if (banner) banner.classList.add('hidden');
        const titleEl = document.querySelector('#tab-reviewers h2');
        if (titleEl) titleEl.textContent = 'Reviewer Explorer';
    }
}

// Generated onclick strings in rendered tables dispatch via window
window.applyFilterAndNavigate = applyFilterAndNavigate;
window.clearFilters = clearFilters;

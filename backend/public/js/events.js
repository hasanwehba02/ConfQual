import { state } from './state.js';
import { clearFilters, switchToTab } from './filters.js';
import { loadComparisonTab } from './comparisonView.js';
import { wireFilterMenu } from './filterMenu.js';
import { announce } from './a11y.js';

export function wireEvents() {
    wireFilterMenu('paper-filter', () => window.fetchPapers());
    wireFilterMenu('reviewer-filter', () => window.fetchReviewers());
    wireFilterMenu('submission-filter', () => window.fetchSubmissions());
    const tabBtns = document.querySelectorAll('.tab-btn');
    const uploadBtn = document.getElementById('upload-btn');
    const uploadDrawer = document.getElementById('upload-drawer');
    const closeUploadDrawer = document.getElementById('close-upload-drawer');
    const resetBtn = document.getElementById('reset-btn');

    tabBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            const targetId = btn.getAttribute('data-target');
            switchToTab(targetId);

            if (targetId === 'tab-papers') {
                window.clearFilters('paper');
            } else if (targetId === 'tab-reviewers') {
                window.clearFilters('reviewer');
            } else if (targetId === 'tab-comparison') {
                void loadComparisonTab().then(() => announce('Conference comparison loaded.'));
            }
        });
    });

    uploadBtn.addEventListener('click', () => {
        uploadDrawer.classList.add('open');
        uploadDrawer.classList.remove('closed');
    });

    closeUploadDrawer.addEventListener('click', () => {
        uploadDrawer.classList.remove('open');
        uploadDrawer.classList.add('closed');
    });

    if (resetBtn) {
        resetBtn.addEventListener('click', async () => {
            if (confirm("Are you sure you want to clear all conference data? This cannot be undone.")) {
                try {
                    const res = await fetch('/api/analytics/reset', { method: 'POST' });
                    if (res.ok) {
                        window.location.reload();
                    } else {
                        alert("Failed to reset data.");
                    }
                } catch {
                    alert("Error resetting data.");
                }
            }
        });
    }

    document.getElementById('papers-export-btn')?.addEventListener('click', () => window.exportTableToCSV('papers-table-body', 'papers_export.csv'));
    document.getElementById('reviewers-export-btn')?.addEventListener('click', () => window.exportTableToCSV('reviewers-table-body', 'reviewers_export.csv'));
    document.getElementById('submissions-export-btn')?.addEventListener('click', () => window.exportTableToCSV('submissions-table-body', 'submissions_export.csv'));
    document.getElementById('analytics-export-btn')?.addEventListener('click', () => window.exportAnalyticsSummary());

    const filterCustom = () => window.renderPapersTable(state.allPapers);
    document.getElementById('paper-custom-field')?.addEventListener('change', filterCustom);
    document.getElementById('paper-custom-value')?.addEventListener('input', filterCustom);
    document.getElementById('paper-search')?.addEventListener('input', () => window.handlePaperSearch());
    document.getElementById('paper-sort')?.addEventListener('change', () => window.fetchPapers());
    document.getElementById('paper-clear-filter')?.addEventListener('click', () => window.clearFilters('paper'));

    document.getElementById('reviewer-search')?.addEventListener('input', () => window.handleReviewerSearch());
    document.getElementById('reviewer-sort')?.addEventListener('change', () => window.fetchReviewers());
    document.getElementById('reviewer-clear-filter')?.addEventListener('click', () => window.clearFilters('reviewer'));

    document.getElementById('submission-sort')?.addEventListener('change', () => window.fetchSubmissions());
}

// Re-exported so main.js can reference the shared helper without duplicating imports.
export { clearFilters };

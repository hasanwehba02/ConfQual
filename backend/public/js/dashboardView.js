import { state } from './state.js';
import { setPaperCustomFields, renderPapersTable, renderReviewersTable, renderSubmissionsTable,
         renderQualityProfile, renderAlerts, renderStatsAndScorecard,
         renderAwardsTab } from './tables.js';
import { renderAnalyticsCharts } from './charts.js';
import { switchToTab } from './filters.js';
import { announce, showAuthorWarning, showDashboardError } from './a11y.js';
import { renderPresetChips, applyHashToControls } from './papersView.js';
import { PAPERS_DEFAULT } from './viewState.mjs';
import { loadConferences } from './conferences.js';
import { showSentimentStatus } from './sentimentView.js';

window.updatePaperDecision = async function(internalId, newDecision) {
    try {
        const res = await fetch(`/api/analytics/papers/${internalId}/decision`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: newDecision })
        });
        if (res.ok) {
            // Instantly refresh everything
            await loadDashboardData();
        } else {
            console.error("Failed to update decision");
            alert("Failed to update decision. Check console for errors.");
        }
    } catch (err) {
        console.error("Error updating decision", err);
    }
};

let dashboardRequestSeq = 0;
export async function loadDashboardData() {
    const requestSeq = ++dashboardRequestSeq;
    const requestedId = state.activeConferenceId;
    showDashboardError();
    showAuthorWarning('author-warning');
    announce('Loading conference data…');
    try {
        document.getElementById('loading-indicator')?.classList.remove('hidden');
        document.getElementById('dashboard-content').classList.add('hidden');

        // Clear any active filters so they don't carry over between conferences
        setPaperCustomFields([]);
        document.getElementById('papers-table-body').replaceChildren();
        state.allPapers = [];
        const fieldError = document.getElementById('paper-custom-error');
        fieldError.classList.add('hidden');
        state.activePaperFilter = null;
        state.activeReviewerFilter = null;
        const pb = document.getElementById('paper-filter-banner');
        if (pb) pb.classList.add('hidden');
        const pt = document.querySelector('#tab-papers h2');
        if (pt) pt.textContent = 'Paper Explorer';
        const rb = document.getElementById('reviewer-filter-banner');
        if (rb) rb.classList.add('hidden');
        const rt = document.querySelector('#tab-reviewers h2');
        if (rt) rt.textContent = 'Reviewer Explorer';

        // Visually clear alerts so the user knows it's updating
        const alertsList = document.getElementById('alerts-list');
        if (alertsList) {
            alertsList.innerHTML = '<div class="text-muted" style="padding: 1rem; text-align: center;"><i class="ph ph-spinner ph-spin" aria-hidden="true"></i> Loading...</div>';
        }

        const qs = requestedId ? `?conferenceId=${requestedId}` : '';
        const res = await fetch(`/api/analytics/dashboard${qs}`);
        if (!res.ok) throw new Error('Dashboard request failed');
        const data = await res.json();

        // Guard: ignore stale responses if user switched conference while fetching
        if (requestSeq !== dashboardRequestSeq || state.activeConferenceId !== requestedId) return;
        // If backend couldn't resolve explicit id (deleted conference), data.conferenceId is null — fallback to latest
        if (requestedId != null && data.conferenceId == null) {
            console.warn(`Requested conference ${requestedId} not found — falling back to latest`);
            state.activeConferenceId = data.conferenceId || null;
            window.localStorage.removeItem('confqual.activeConferenceId');
            await loadConferences();
            // Retry once with latest (requestedId = null)
            if (state.activeConferenceId) {
                const retryQs = `?conferenceId=${state.activeConferenceId}`;
                const retryRes = await fetch(`/api/analytics/dashboard${retryQs}`);
                const retryData = await retryRes.json();
                if (requestSeq !== dashboardRequestSeq) return;
                Object.assign(data, retryData);
            }
        } else if (requestedId != null && data.conferenceId != null && String(data.conferenceId) !== String(requestedId)) {
            console.warn(`Dashboard response conferenceId ${data.conferenceId} != requested ${requestedId} — ignoring stale cache/fallback`);
            return;
        }

        state.isCurrentAnonymized = !!data.is_anonymized;
        showSentimentStatus(data.conferenceId);
        showAuthorWarning('author-warning', data.authorWarning);
        renderAlerts(data.alerts, state.isCurrentAnonymized, data.actionQueueAssignees || []);

        if (data.conferenceId && !data.is_anonymized) {
            let fields;
            try {
                const response = await fetch(`/api/analytics/paper-custom-fields?conferenceId=${encodeURIComponent(data.conferenceId)}`);
                if (response.ok) fields = (await response.json()).fields;
            } catch (error) { console.error('Custom fields unavailable', error); }
            if (requestSeq !== dashboardRequestSeq || (state.activeConferenceId != null &&
                String(data.conferenceId) !== String(state.activeConferenceId))) return;
            if (Array.isArray(fields)) setPaperCustomFields(fields);
            else fieldError.classList.remove('hidden');
        }
        state.allPapers = data.papers.items || data.papers;
        if (state.paperCustomFields.length) await window.fetchPapers({ writeHash: false });
        else renderPapersTable(state.allPapers);
        if (requestSeq !== dashboardRequestSeq) return;

        state.allReviewers = data.reviewers.items || data.reviewers;
        renderReviewersTable(state.allReviewers);

        renderStatsAndScorecard(data.systemAnalytics);
        renderAnalyticsCharts(data.systemAnalytics);
        renderQualityProfile(data.qualityProfile);

        const submissions = data.submissions.items || data.submissions;
        renderSubmissionsTable(submissions);

        renderAwardsTab(data.systemAnalytics);

        renderPresetChips();
        announce(['Conference data loaded.', data.authorWarning && `Warning: ${data.authorWarning}`].filter(Boolean).join(' '));
    } catch (error) {
        console.error("Error loading dashboard data:", error);
        if (requestSeq === dashboardRequestSeq) showDashboardError('The conference data could not be loaded. Reload the page to try again.');
    } finally {
        document.getElementById('loading-indicator')?.classList.add('hidden');
        document.getElementById('dashboard-content')?.classList.remove('hidden');
    }
}

window.loadDashboardData = loadDashboardData;

export async function checkExistingData() {
    const dashboardContent = document.getElementById('dashboard-content');
    const triageSidebar = document.getElementById('triage-sidebar');
    const emptyState = document.getElementById('empty-state');
    try {
        const res = await fetch('/api/analytics/conference-health');
        const health = await res.json();
        if (health && parseInt(health.total_papers) > 0) {
            emptyState.classList.add('hidden');
            dashboardContent.classList.remove('hidden');
            triageSidebar.classList.remove('hidden');
            await loadConferences();
            const restored = applyHashToControls();
            await loadDashboardData();
            if (restored && (restored.filterMode !== PAPERS_DEFAULT.filterMode
                || restored.sortBy !== PAPERS_DEFAULT.sortBy
                || restored.sortOrder !== PAPERS_DEFAULT.sortOrder
                || restored.searchText)) {
                switchToTab('tab-papers');
                await window.fetchPapers();
            }
        }
    } catch {
        console.log("No existing data found or server offline");
    }
}

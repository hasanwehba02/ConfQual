// Thin entry point: wires all modules together.
import './state.js';
import './csvExport.js';
import './filters.js';
import './drawers.js';
import './tables.js';
import './papersView.js';
import './reviewersView.js';
import './submissionsView.js';
import './conferences.js';
import './comparisonView.js';
import './dashboardView.js';
import './projector.js';
import './tooltip.js';

import { wireDetailDrawerClose } from './drawers.js';
import { wireSavePresetPopover } from './papersView.js';
import { wireEditConferenceDrawer } from './conferences.js';
import { wireUploadView } from './uploadView.js';
import { wireSettingsView } from './settingsView.js';
import { wireChairPortal } from './chairPortal.js';
import { wireReviewerPortal } from './reviewerPortal.js';
import { wireAuthorPortal } from './authorPortal.js';
import { wireConferenceSetup } from './conferenceSetup.js';
import { wireMembersView } from './membersView.js';
import { wireSharedConferences } from './sharedConferences.js';
import { wireProjectorModalClose } from './projector.js';
import { wireEvents } from './events.js';
import { attachSortHeaders } from './sortHeaders.js';
import { checkExistingData } from './dashboardView.js';
import { getWorkspaceAccount, installAuthenticatedFetch, needsMfa, signOut } from './auth.js';
import { wireLogin } from './login.js';
import { initializeMfa } from './mfa.js';
import { wireSupportPortal } from './supportPortal.js';

installAuthenticatedFetch();
const loginView = document.getElementById('login-view');
const mfaView = document.getElementById('mfa-view');
const workspaceView = document.getElementById('workspace-view');
const workspaceTitle = document.title;

window.addEventListener('pagehide', event => {
    if (event.persisted) workspaceView.hidden = true;
});

window.onerror = function(message, source, lineno, colno, error) {
    fetch('/api/analytics/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'error', message, lineno, colno, stack: error ? error.stack : '' })
    });
};
window.addEventListener('unhandledrejection', function(event) {
    fetch('/api/analytics/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'unhandledrejection', message: event.reason ? event.reason.message : 'Unknown' })
    });
});

document.title = 'Sign in | ConfQual';
wireLogin(async (session, account) => {
    if (!needsMfa(account)) {
        showWorkspace(session, account);
    } else {
        loginView.hidden = true;
        mfaView.hidden = false;
        window.history.replaceState(null, '', '/mfa.html');
        document.title = 'Verify sign-in | ConfQual';
        await initializeMfa(account,
            async session => showWorkspace(session, await getWorkspaceAccount(session)),
            () => showWorkspace(session, account));
    }
});

// Leaving the support view signs out, so customer data never mixes with the operator's own workspace.
function showSupport() {
    workspaceView.hidden = true;
    document.getElementById('support-view').hidden = false;
    document.body.classList.add('auth-page');
    document.title = 'Customer support | ConfQual';
    wireSupportPortal();
}

function showWorkspace(session, account) {
    loginView.hidden = true;
    mfaView.hidden = true;
    if (account.supportOnly) {
        showSupport();
        return;
    }
    const supportButton = document.getElementById('support-access-btn');
    supportButton.hidden = !account.supportAccess || !account.approvedFactorVerified;
    supportButton.addEventListener('click', showSupport);
    document.getElementById('support-view').hidden = true;
    document.body.classList.remove('auth-page');
    window.history.replaceState(null, '', '/');
    document.title = workspaceTitle;
    workspaceView.hidden = false;

    const userLabel = document.getElementById('auth-user');
    if (userLabel) userLabel.textContent = session.user.email || 'Signed in';
    document.getElementById('logout-btn')?.addEventListener('click', signOut);

    wireAuthorPortal();
    wireChairPortal();
    wireReviewerPortal();
    wireSharedConferences();
    if (account.conferenceOnly) {
        wireMembersView({ conferenceOnly: true });
        wireUploadView({ sharedOnly: true });
        for (const id of ['conference-setup-btn', 'settings-btn', 'reset-btn', 'upload-btn']) {
            document.getElementById(id).hidden = true;
        }
        document.getElementById('members-btn').textContent = 'Invitations & members';
        document.getElementById('empty-state').textContent = 'Choose My submissions, My reviews, Chair submissions, or Shared conferences to continue.';
        return;
    }

    wireEvents();

    attachSortHeaders({ tableSelector: '#tab-papers table', selectId: 'paper-sort', tabId: 'tab-papers', fetchFn: () => window.fetchPapers() });
    attachSortHeaders({ tableSelector: '#tab-reviewers table', selectId: 'reviewer-sort', tabId: 'tab-reviewers', fetchFn: () => window.fetchReviewers() });
    attachSortHeaders({ tableSelector: '#tab-submissions table', selectId: 'submission-sort', tabId: 'tab-submissions', fetchFn: () => window.fetchSubmissions() });
    wireUploadView();
    wireSettingsView();
    wireMembersView();
    wireConferenceSetup();
    wireDetailDrawerClose();
    wireSavePresetPopover();
    wireEditConferenceDrawer();
    wireProjectorModalClose();

    checkExistingData();
}

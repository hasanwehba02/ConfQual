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
import './a11yPage.js';

import { wireDetailDrawerClose } from './drawers.js';
import { wireSavePresetPopover } from './papersView.js';
import { wireEditConferenceDrawer } from './conferences.js';
import { wireUploadView } from './uploadView.js';
import { wireSettingsView } from './settingsView.js';
import { wireChairPortal } from './chairPortal.js';
import { wireReviewerPortal } from './reviewerPortal.js';
import { wireDecisionPortal } from './decisionPortal.js';
import { wireDiscussionPortal } from './discussionPortal.js';
import { wireDelegationPortal } from './delegationPortal.js';
import { wireAuthorPortal } from './authorPortal.js';
import { wireProgramView } from './programView.js';
import { wireRecordsView } from './recordsView.js';
import { wireImportConflictsView } from './importConflictsView.js';
import { wireOperationsView, wireSuggestionsView } from './operationsView.js';
import { wireConferenceSetup } from './conferenceSetup.js';
import { wireNewConference } from './newConference.js';
import { wireMembersView } from './membersView.js';
import { wireSharedConferences } from './sharedConferences.js';
import { wireProjectorModalClose } from './projector.js';
import { wireEvents } from './events.js';
import { attachSortHeaders } from './sortHeaders.js';
import { checkExistingData } from './dashboardView.js';
import { forgetSession, getSession, getSupabase, getWorkspaceAccount, hasStoredSession, installAuthenticatedFetch, isTransient, needsMfa, signOut } from './auth.js';
import { consumeAuthCallback, wireLogin } from './login.js';
import { initializeMfa } from './mfa.js';
import { wireAccessRequests } from './accessRequests.js';
import { wireSupportPortal } from './supportPortal.js';
import { wireDialogs } from './dialogs.js';
import { wireHeaderMenu } from './headerMenu.js';
import { wireSampleConference } from './sampleConference.js';
import { askForAiUsePolicy } from './aiUsePolicy.js';

installAuthenticatedFetch();
const restoreView = document.getElementById('restore-view');
const loginView = document.getElementById('login-view');
const mfaView = document.getElementById('mfa-view');
const policyView = document.getElementById('policy-view');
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
    }).catch(() => {}); // an unhandled failure here would report itself forever
};
window.addEventListener('unhandledrejection', function(event) {
    fetch('/api/analytics/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'unhandledrejection', message: event.reason ? event.reason.message : 'Unknown' })
    }).catch(() => {});
});

const sessionOver = 'Your session has ended. Sign in again.';
const notices = new Map([
    ['expired', sessionOver],
    ['unconfirmed', 'You are signed out in this tab, but the sign-in service could not confirm it. If you suspect misuse, reset your password.']
]);

function showOnly(view) {
    for (const candidate of [restoreView, loginView, mfaView, policyView]) candidate.hidden = candidate !== view;
}

function showLogin(message = '') {
    showOnly(loginView);
    window.history.replaceState(null, '', '/login.html');
    document.title = 'Sign in | ConfQual';
    document.getElementById('login-message').textContent = message;
}

async function sessionFailed(error) {
    if (isTransient(error)) {
        showOnly(restoreView);
        document.getElementById('restore-message').textContent = error.status
            ? error.message
            : 'ConfQual could not be reached. Check your connection and try again.';
        document.getElementById('restore-actions').hidden = false;
        return;
    }
    await forgetSession('local');
    showLogin(error.status === 403 ? error.message : sessionOver);
}

// An author's link survives signing up, the confirmation email and the authenticator.
const LINK = 'confqual-submit';
function rememberSubmissionLink(url) {
    const id = url.searchParams.get('submit');
    if (/^[0-9a-f-]{36}$/i.test(id ?? '')) window.localStorage.setItem(LINK, id);
}

async function openSubmissionLink() {
    const id = window.localStorage.getItem(LINK);
    if (!id) return false;
    const response = await fetch(`/api/conference-access/native-author/${id}/join`, { method: 'POST' }).catch(() => null);
    // After a passing error the link is tried again at the next sign-in.
    if (response?.ok || response?.status === 404) window.localStorage.removeItem(LINK);
    if (!response?.ok) {
        window.alert(response?.status === 404 ? 'This submission link does not work. Ask the chair of the conference for a new one.'
            : 'The conference could not be opened just now. Reload the page to try again.');
        return false;
    }
    window.sessionStorage.setItem('confqual-open-conference', id);
    return true;
}

// Every way in ends here, so the server's current answer always decides what opens.
async function openSession(session) {
    let account;
    try {
        account = await getWorkspaceAccount(session);
    } catch (error) {
        await sessionFailed(error);
        return;
    }
    if (account.aiUsePolicyAccepted === false) {
        showOnly(policyView);
        document.title = 'AI-use policy | ConfQual';
        await askForAiUsePolicy(() => openSession(session));
        return;
    }
    const awaitingApproval = account.mfaSetupAuthorized && !account.approvedFactorVerified;
    if (!needsMfa(account) && !awaitingApproval) {
        const joined = await openSubmissionLink();
        if (joined) account = await getWorkspaceAccount(session).catch(() => account);
        showWorkspace(session, account);
        if (joined) document.getElementById('author-portal-btn').click();
        return;
    }
    showOnly(mfaView);
    window.history.replaceState(null, '', '/mfa.html');
    document.title = 'Verify sign-in | ConfQual';
    await initializeMfa(account, openSession);
}

async function start() {
    const url = new URL(window.location.href);
    rememberSubmissionLink(url);
    // The provider falls back to its site address when the reset page is not an allowed redirect.
    if (new URLSearchParams(url.hash.slice(1)).get('type') === 'recovery') {
        window.location.replace(`/reset-password.html${url.hash}`);
        return;
    }
    showOnly(restoreView);
    const notice = hasStoredSession() ? sessionOver : notices.get(url.searchParams.get('reason'));
    let session;
    try {
        const supabase = await getSupabase();
        try {
            session = await consumeAuthCallback(supabase, url.href, () => {
                window.history.replaceState(null, '', '/login.html');
            });
        } catch (error) {
            showLogin(error.message || 'Email confirmation failed.');
            return;
        }
        session ??= await getSession();
    } catch (error) {
        await sessionFailed(error);
        return;
    }
    if (session) await openSession(session);
    else showLogin(notice);
}

wireLogin(openSession);
// The auth client remembers a failed refresh for a minute, so retry with a new page.
document.getElementById('restore-retry').addEventListener('click', () => window.location.reload());
document.getElementById('restore-signout').addEventListener('click', signOut);
document.getElementById('policy-signout').addEventListener('click', signOut);
start();

// Leaving the support view signs out, so customer data never mixes with the operator's own workspace.
function showSupport() {
    workspaceView.hidden = true;
    document.getElementById('support-view').hidden = false;
    document.body.classList.add('auth-page');
    document.title = 'Customer support | ConfQual';
    wireSupportPortal();
}

function showWorkspace(session, account) {
    showOnly(null);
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

    wireDialogs();
    wireHeaderMenu({ analyticsOnly: account.analyticsOnly || account.accessUnavailable });
    void wireAccessRequests({ email: session.user.email, noConference: account.accessUnavailable });
    wireAuthorPortal();
    wireChairPortal();
    wireReviewerPortal();
    wireDecisionPortal();
    wireProgramView();
    wireDiscussionPortal();
    wireDelegationPortal();
    wireImportConflictsView();
    wireRecordsView();
    wireOperationsView();
    wireSuggestionsView();
    wireSharedConferences();
    if (account.conferenceOnly || account.accessUnavailable) {
        wireMembersView({ conferenceOnly: true });
        wireUploadView({ sharedOnly: true });
        for (const id of ['conference-setup-btn', 'settings-btn', 'reset-btn', 'upload-btn']) {
            document.getElementById(id).hidden = true;
        }
        document.getElementById('members-btn').textContent = 'Invitations & members';
        document.getElementById('start-text').textContent = account.accessUnavailable ? ''
            : 'Choose My submissions, My reviews, Chair submissions, or Shared conferences to continue.';
        return;
    }

    const canCreate = ['admin', 'chair'].includes(account.role);
    wireSampleConference({ canCreate, offer: canCreate && !account.analyticsOnly });
    let openSetup;
    let openNew;
    if (canCreate) {
        document.getElementById('start-text').textContent = 'What would you like to do?';
        document.getElementById('start-choices').hidden = false;
        document.getElementById('start-new-btn').hidden = account.role !== 'admin';
        document.getElementById('start-new-btn').addEventListener('click', () => void openNew());
        document.getElementById('start-upload-btn').addEventListener('click', () => document.getElementById('upload-btn').click());
    }
    wireEvents();

    attachSortHeaders({ tableSelector: '#tab-papers table', selectId: 'paper-sort', tabId: 'tab-papers', fetchFn: () => window.fetchPapers() });
    attachSortHeaders({ tableSelector: '#tab-reviewers table', selectId: 'reviewer-sort', tabId: 'tab-reviewers', fetchFn: () => window.fetchReviewers() });
    attachSortHeaders({ tableSelector: '#tab-submissions table', selectId: 'submission-sort', tabId: 'tab-submissions', fetchFn: () => window.fetchSubmissions() });
    wireUploadView();
    wireSettingsView();
    wireMembersView();
    openNew = wireNewConference({ email: session.user.email, openSetup: id => openSetup(id) });
    openSetup = wireConferenceSetup({ openNew });
    wireDetailDrawerClose();
    wireSavePresetPopover();
    wireEditConferenceDrawer();
    wireProjectorModalClose();

    checkExistingData();
}

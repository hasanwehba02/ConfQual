# Phase 3 checkpoint — 2026-12-25

## Integration update — 2026-12-26

Integrated onto `phase-2-complete` (`537c0f9`) on branch `phase-3`. Test evidence is in
[`QUALITY_BASELINE.md`](QUALITY_BASELINE.md). Access defects fixed:

- Returning self-enrolled users are asked for their bound authenticator. They
  were previously asked for a new activation code at every sign-in.
- Promoting a viewer to chair issues a one-time activation code to the lead
  chair. Demotion or removal cancels an unfinished activation.
- A pending chair or reviewer invitation no longer blocks viewer or author
  access: those users can continue without the elevated role. Every privileged
  request still requires the bound factor on the server.
- Support operators who also hold a workspace or conference role can open the
  support view after MFA. Leaving that view signs them out.
- Only the sign-in session that presented an activation code can bind an
  authenticator. Previously, another session with the same password could bind
  its own during the 15-minute window.
- Operator recovery cancels the account's outstanding activation codes.
- A viewer who accepts a chair invitation is upgraded, with an audit record. A
  later role change or removal cancels that person's pending invitations.
- A support grant stops working when its issuer loses the admin role.

Owner decisions still open:

- A code from any conference invitation binds an authenticator for the whole
  account, including a workspace admin role. Someone who can issue an invitation
  and also knows an unenrolled admin's password could use this. After recovery,
  a new invitation can likewise enroll without operator setup.
- Accounts that signed in to the Phase 2 app may own an automatically created
  admin workspace. They need an activation code even when invited as viewers.
- Lead-chair roles have no transfer or removal in the app, including for a
  removed workspace admin. The README documents the database step.

Chrome journeys passed against the real app and PostgreSQL with a simulated Auth
provider: viewer, first-time chair, returning chair, viewer with a pending chair
invitation, support operator, and workspace admin. Hosted Auth is still untested.

## Authentication and release status

The revised access policy is implemented locally. Verified invitation recipients
can register/sign in and view only their allowed conference context; viewers do
not need MFA. Chairs and workspace admins use a one-time activation proof to
enroll a TOTP factor, and privileged requests require the exact factor bound to
the account and verified in the current session. Customer-authorized support
grants and explicit workspace provisioning use the same activation ledger.
Operator approval remains only as a restricted recovery path for legacy or
lost-factor accounts.

Migration 022 stores only activation-proof digests and active factor bindings.
Local coverage includes proof expiry/replay/revocation, factor substitution,
invitation and support grant lifecycle, and registration callback handling.
The full backend suite passed **394 tests, 0 failed, 0 skipped** against a
disposable local PostgreSQL database with migrations 001–022; full ESLint and
`git diff --check` passed. This does not establish hosted Supabase behavior.
Provider signup/confirmation settings, the deployed `auth.sessions.factor_id`
behavior, browser acceptance, and recovery/session behavior still need testing
against an isolated Supabase project before an online release claim.

Support is available through the scoped read-only API and a browser flow that
keeps the grant token in memory and sends it only to the selected analytics or
settings read scope. Hosted and stakeholder acceptance remain open, as do
Phase 1 privacy/deployment/backup acceptance and later product phases.

The first delivery is **Conference Members** (P3-02 and the staff invitation part of P3-03). The owner chose this work before the remaining hosted Phase 2 smoke test. That test resumes once the Members page can grant the two test roles. [Phase 2 checkpoint](PHASE_2_CHECKPOINT.md) · [Roadmap](PRODUCT_ROADMAP.md#phase-3--conference-setup-identities-and-submission)

## Native conference setup

The roadmap now sequences draft editions and tracks, rehearsal and publication, submissions and private files, then import continuation. The first demo uses Research Papers and Invited Demos in one edition.

Migration 013 and the draft API are implemented locally. A workspace admin with a verified pinned TOTP factor can create a private draft and list their own drafts. The creator is recorded as the draft lead. Drafts use separate storage so existing conference lists, imports, and analytics only see regular editions. PostgreSQL tests cover creation, list visibility, factor verification, and workspace admin access.

**Conference setup** now lets workspace admins with a verified pinned TOTP factor create and reopen drafts from the dashboard. Migration 014 stores independent deadline and display-time-zone revisions for the Research Papers and Invited Demos templates. Migration 015 also stores the form, admission, and anonymity settings with each revision and backfills existing revisions. Saves preserve prior revisions and reject stale edits with HTTP 409. These settings are fixed by the two templates in this slice. Rehearsal reads the saved template snapshot. An isolated PostgreSQL upgrade preserved three synthetic prior revisions and their deadlines and time zones. The migration retains the private table permissions, which the schema tests verify alongside the template constraints.

Conference setup can now rehearse each saved track revision with synthetic authors and chairs. The shared evaluator checks invitation requirements, submission immediately before, at, and after the deadline, and conflict denial for an otherwise eligible chair. PostgreSQL integration tests verify revision selection, draft ownership, and MFA.

The setup dialog also validates the saved policies for publication. The API checks that both demo templates have a saved policy and that the Invited Demos deadline is later than the Research Papers deadline, as specified for the first demo in the roadmap. It reports the checked revision numbers and any blocking policy errors. Local PostgreSQL tests verify latest-revision selection, correction of conflicting deadlines, draft ownership, active workspace administrator access, and exact pinned-factor MFA.

Migration 016 supports **Publish private native setup**. Publication requires both validated revision numbers and records their exact foreign-key references in a private table. It locks the draft against policy edits, supports a safe retry of the same publication, and rejects stale validation, duplicate native name/year combinations within a workspace, and matching legacy conference names at publication time. Native and legacy data use separate storage. Legacy imports may still create a same-name series after publication; the later import continuation workflow will need to resolve the relationship before merging data. Local PostgreSQL tests cover concurrent publication and policy-save attempts, publication retries, competing drafts, current legacy collisions, workspace isolation, permission revocation, and private table constraints. The published setup remains accessible to its owner through Conference setup. Native author submission and conflict enforcement exist locally; hosted and stakeholder acceptance remain open.

Migration 017 implements private Invited Demos author admission. The owner of a published setup can issue, list, or revoke author invitations through an exact-factor MFA-protected API. A verified account with a matching email can see and accept a pending invitation once. Pending invitations expire, and acceptance binds the account ID until revocation. A verified account can check admission for a known published track ID. The API evaluates the frozen publication revision, current server time, and accepted account-bound invitation through the shared policy evaluator. Research Papers uses open admission and remains subject to the deadline. Local PostgreSQL tests verify scope, verified identity, owner/admin authority, expiry and reissue, concurrent acceptance, revocation, and closed deadlines. The author admission API grants no legacy membership. The author portal, submission receipts, private files, and chair-side conflict checks are implemented locally; hosted and stakeholder acceptance remain pending.

## Members workflow

Open **Members** on a conference. The lead chair sees current staff and pending invitations, can invite an account as chair or viewer, and can change or remove those grants. Verified invitees accept their own grant; privileged chair access requires the invitation's one-time activation proof and exact pinned MFA. The conference creator becomes lead chair when native conference creation is delivered. Reviewers and authors get access through assignment and submission workflows.

| Actor | Members access | Phase 2 checks in this conference |
| --- | --- | --- |
| Workspace admin | Existing workspace access. May bootstrap the lead chair for an existing conference. | Existing admin behavior |
| Lead chair | View members and invitations. Invite, change, and remove chairs and viewers. | Chair import, analytics, action queue, and sensitive custom fields |
| Chair | No membership management in the first release | Chair import, analytics, action queue, and sensitive custom fields |
| Viewer | No membership management | Read allowed papers, analytics, and exports |
| Account without a grant | No membership or invitation visibility | No conference data |

These rules are the proposed starting matrix. Lead-chair transfer, equal chairs, track and paper roles, conflicts, author identity, deadlines, and multi-track acceptance still need the broader Phase 3 entry decisions in the roadmap.

## Implementation and acceptance

- **Shared conferences.** Signed-in conference members can select an edition, read its totals, and open Paper Explorer. The server pages active papers in groups of 100 and excludes chairs-only fields from viewer responses. Anonymized mode hides all custom fields. **Export displayed papers** rechecks access and exports the current page through the same field rules and existing formula-safe CSV formatter. Local tests cover permission boundaries and pagination.
- **Conference imports.** Chairs with verified MFA can open the guided import from Shared conferences, enter a year, preview the workbook, confirm, and read history for the selected conference. The server fixes the destination series to the authorized conference ID and holds the chair grant through commit. Existing workspace-wide runs and saved mappings stay in the workspace workflow. A local PostgreSQL test imported a synthetic workbook despite a mismatched submitted conference name, verified the correct edition, and checked viewer denial and sibling history isolation. The Playwright smoke exercised opening, preview, confirmation, and history with mocked responses. The hosted chair and viewer acceptance run is pending.
- **Conference Action Center.** Chairs with verified MFA can open Action Center from a shared edition, assign flags to that conference's chairs, resolve or reopen flags, and see history. The grant is rechecked and held through each request. Local PostgreSQL tests verified viewer denial, sibling edition and action-ID isolation, assignment eligibility, and the transition history. Hosted acceptance still needs the deployed browser smoke.
- **First lead chair.** Workspace admins with verified MFA can choose an existing conference without a lead and select **Become lead chair** from Members. The operation locks the conference and checks the admin membership within the transaction. Local integration tests verified workspace isolation, MFA, safe retries, and a single winner when two admins claim the role concurrently. Native conference creation will assign its creator automatically when that workflow is delivered.
- **Members roster and changes.** The Members button opens a conference picker and roster for lead chairs with verified MFA. It shows roles and account IDs. Lead chairs can switch an existing member between chair and viewer or remove them. The API protects the lead chair and checks the acting grant again inside the transaction. Migration 011 adds a private audit record for each effective change. Account-name display remains pending.
- **Staff invitations.** Lead chairs with the exact verified TOTP factor can invite by email and revoke pending invitations. A verified account with that email sees the invitation in Members. Acceptance records the account ID and grants one conference role in the same transaction. Invitations expire after seven days. Privileged chair invitations include a one-time activation proof shown only once to the inviter. The new grant works through the conference-scoped routes while the legacy dashboard, import, and export routes still require workspace access.
- **Implemented locally.** Migration 010 adds conference membership storage and prevents a membership from referencing a conference in a different workspace. It reserves one lead chair per conference and keeps the table private until grant enforcement is ready. The current application still resolves access through existing workspace memberships.
- **Local verification.** A seeded PostgreSQL 17 upgrade kept the existing workspace, edition, paper, and review row counts. The Node 22 suite on that upgrade and the Node 24 suite on a fresh PostgreSQL 16 installation each passed 298 tests with zero failures or skips. Lint passed on both. Migration 010 has only been run against disposable local databases.
- **Data.** Conference memberships are keyed by workspace, conference series, and account. The foreign key checks workspace ownership. Existing workspace memberships continue through the current app paths during rollout. Conference grants must resolve by account independently so a tester's pre-existing private workspace does not hide their invitation or grant.
- **Conference reads.** The new read-only API lists the signed-in account's conference grants independently of the workspace selector. Its edition summary requires a matching grant for the requested conference and reads paper and review totals for that edition. Chair and lead-chair grants use the existing verified MFA check. The grant only applies to these routes. The dashboard UI and its existing analytics, exports, settings, and import routes still use workspace membership.
- **Conference reads verified locally.** The integration test covers sibling and cross-workspace denials, viewer access, bound MFA for chairs, legacy workspace isolation, and immediate revocation. The full Node 22 and Node 24 suites passed 301 tests each, with zero failures or skips.
- **Next delivery.** The Members page, grant management, invitation acceptance/revocation, and membership audit are implemented locally. Shared conference reads, imports, and actions use conference-scoped routes as described above. Complete the hosted chair and viewer acceptance test, and verify authorization for each additional analytics, settings, export, and report path before exposing it to conference members. Existing legacy routes still require workspace access.
- **API and UI.** Hang list, invite, role change, and removal off the selected conference. Verify the actor's authority and verified MFA on every management request. Resolve invitations only against the intended verified account. Expire and revoke pending invitations; acceptance is single-use. The screen shows the current role and pending status, confirms removal, and preserves the input on a failed save.
- **Permission enforcement.** Enable grants only after conference scope is enforced through the normal app entry points. Cover conference lists and comparison, direct paper and reviewer IDs, dashboard queries, imports and import history, actions and settings, exports and reports. A chair must be able to add or update an edition of the granted conference without creating an unrelated conference. Concurrent membership changes must protect the lead chair and prevent self-escalation. Record actor, action, target and time for grants and revocations.
- **Migration and recovery.** Rehearse the additive migration from a seeded 009 database and verify that existing data and workspace permissions survive. Stage the Members UI and grant enforcement together. Application rollback preserves stored membership and invitation records so rollout can resume safely.
- **Acceptance.** Use two conference series in one workspace, plus a second workspace, with synthetic records. Show that a lead chair can assign the two test roles through the page and that the users can open only their permitted data. Exercise another conference's identifiers, CSV and reports, a revoked grant, expired and repeated acceptance, refresh, and keyboard navigation. Agree data and performance targets before accepting deployed Phase 3 work.

## 2026-12-21 acceptance continuation

The owner approved the synthetic two-track demo policy: Research Papers and
Invited Demos, verified email before account binding, private author
submissions, and conflicts overriding all chair grants. The owner asked for
measured synthetic workload baselines before selecting numeric acceptance
targets. Phase 3 remains open pending the full evidence matrix.

- **Browser author workflow:** The My submissions dialog supports track
  discovery, invitation acceptance, title/abstract and coauthor entry,
  research PDF upload, versioned receipts, withdrawal, and verified coauthor
  claims. Coauthors receive read-only access after accepting the nomination
  with a verified matching email. Removed coauthors and withdrawn submissions
  lose coauthor access. Current authorized PDF downloads use a generic
  filename; stale links are denied by the API.
- **Chair setup workflow:** The published setup can create and revoke
  author invitations. An imported-edition readiness preview is being
  verified separately before exposing it through the normal UI.
- **PDF guidance:** Authors must remove identifying content and metadata
  from their research PDFs. Filename and file signature checks are not
  automated anonymization. Chairs need an authorized review of submissions
  before blind content is shared with reviewers.
- **Browser evidence:** Chrome with synthetic API responses exercised
  the existing HTML dialog, invitation acceptance, track discovery, saving
  a submission, viewing a receipt and withdrawing it. Six HTML quality
  tests passed and the new frontend modules passed ESLint. The mock smoke
  complements, but does not replace, a PostgreSQL-backed browser or
  hosted stakeholder demonstration.
- **Native chair workflow:** Eligible lead and assisting chairs can manage
  in-app invitations and read native submissions through a verified-MFA
  route. Blind projections omit author/coauthor identity fields and use
  generic PDF downloads. The current author, nominated coauthors, verified
  coauthor claims, and explicit conflicts override chair grants. The
  conflict declaration immediately removes the paper from the chair's
  available submissions. The browser smoke used synthetic API responses
  and checked chair invitation acceptance, a blind view, declaration, and
  loss of access. The native submission/permission PostgreSQL integration
  test passed, including direct conflict denial and an eligible assisting
  chair's access.
- **Readiness preview:** Only the verified, MFA-approved owning creator can
  list matching-year imported editions and see the first 100 non-conflicted
  papers. Matching imported author emails, explicit paper conflicts, and
  imported person conflicts hide the paper and source identifiers. Missing
  abstract/PDF and account claim are shown. A disposable PostgreSQL
  rehearsal exercised the real query and verified unrelated-paper access
  and cross-workspace, wrong-year, different-actor, and conflict denials.
  Readiness alone provides no author grant.
- **Imported-to-native continuation:** Migration 020 and the mounted
  continuation API let the lead nominate a matching imported corresponding
  author, the verified account claim an existing complete native submission
  in the same published track, and the eligible lead explicitly confirm the
  provenance link. The source edition, paper, external submission and
  participant IDs are retained; unique constraints block duplicate active
  continuations. Pending invitations expire and unlinked nominations can
  be revoked. An imported email alone grants no access. Legacy records,
  analytics and historical edition relationships are preserved. Missing or
  conflicted legacy source records deny chair access to linked submissions.
  A PostgreSQL-backed API integration test passed on a disposable database,
  including expiry/revocation, duplicate/retry, recycled email, verified
  account ownership, lead and assisting chair conflict override, historical
  counts and deletion behavior.
- **Remaining completion evidence:** The demo implementation covers two
  fixed track templates and conference-level chair appointments. Full
  track/paper role grants, complete permission matrix across every legacy
  analytics/search/report/export/file surface, configurable standard
  stages, and representative stakeholder review are still required.
  Blind PDF content and metadata need human anonymization checks. Numeric
  load targets and a hosted synthetic walkthrough are not yet approved or
  verified. No phase is accepted based on local implementation alone.

Final local verification on 2026-12-21 used a disposable PostgreSQL instance
with migrations 001–020 and both opt-in database test flags. The unified
backend run passed all 314 tests, with zero failures and zero skips, in
115.3 seconds. Backend ESLint and Git diff checks passed. The separate
synthetic browser smoke also exercised imported nomination claim after
submission creation. The browser smoke used mocked HTTP responses; the
backend integration tests exercised the mounted real API and PostgreSQL.

**Permission-matrix acceptance review (2026-12-21):** No additional local
browser acceptance was run. The recorded browser smokes use mocked HTTP
responses and do not establish end-to-end permission behavior in a real
browser against the PostgreSQL-backed API. The existing backend suite and
integration checks remain the evidence for API authorization. Remaining
gates are: browser walkthrough using synthetic accounts and records against
the real local API; exercise denied direct identifiers and cross-workspace
access through each legacy analytics, search, report, export, and file
surface; verify track/paper role grants and configurable stages; inspect PDF
content and metadata for anonymization; establish workload targets; and
complete stakeholder review plus hosted synthetic walkthrough. No
stakeholder approval is inferred by this review.

## 2026-12-25 continuation status

This update supersedes earlier statements that native submission and
reviewer foundations were still wholly pending. It records implementation
status only; Phase 3 and Phase 4 have not been accepted.

- **Authentication context and workspace provisioning:** `GET
  /api/auth/context` returns identity-bound workspace or conference context.
  Conference-only identities do not receive a workspace-admin role or a
  workspace created as a side effect. Workspace bootstrap through ordinary
  HTTP authentication has been removed. Operators provision a workspace
  explicitly with `node scripts/provisionWorkspace.js <auth-user-uuid>`.
  The command verifies the Auth account and owner/admin relationship, issues a
  one-hour one-time MFA activation proof, and prints it once for a separate
  trusted handoff. It has injected dependency tests but has not been run
  against the configured project database.
- **Author and submission foundation:** Native submissions, versioned
  receipts, withdrawal, coauthor claims, private PDF access, imported-author
  nominations, and continuation links are present locally. The auth-context
  hint must not be treated as an authorization grant; submission and
  continuation routes enforce their own identity, invitation, track,
  deadline, and conflict rules. Focused auth-context tests cover open-author
  access and valid, expired, and mismatched imported-author nominations.
- **Pinned MFA:** The context response includes a server-derived
  `approvedFactorVerified` value so another verified TOTP factor cannot
  satisfy a pinned-factor requirement. Short-lived single-use activation
  proofs are bound to verified identity and live invitation/grant authority;
  factor completion checks the live session factor. Operator recovery revokes
  the old binding before clearing factors. Focused tests cover correct and
  wrong factors, replay, revocation, and mixed roles. Hosted Auth behavior and
  full browser recovery acceptance remain unresolved.
- **Reviewer management:** Migrations 021–022 and the native reviewer API provide
  expiring invitations, acceptance/decline, chair-managed assignments and
  revocation, and assigned-paper metadata/PDF access with author and
  conflict checks. Migrations 021–022 were applied only to disposable local
  test databases. Versioned review forms, review drafts, and review submission
  history are not implemented.
- **Verification status:** The full backend suite passed **394 tests,
  0 failed, 0 skipped** against a fresh disposable local PostgreSQL database
  with migrations 001–022. Full `npm run lint` and `git diff --check` were
  clean. These are local regression results; they do not establish hosted Auth
  behavior or browser acceptance against the deployed service.
- **External acceptance:** Auth-provider enrollment/recovery/session
  behavior, hosted role/browser parity, confidential
  traffic boundaries, backup-key custody, restore/failover demonstrations,
  workload targets, and stakeholder acceptance remain open.

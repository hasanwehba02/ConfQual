# Phase 1 checkpoint — 2026-11-10

## Resume update — 2026-12-25

The revised invitation-based access path, single-use activation proof,
exact-factor MFA checks, and restricted operator recovery are implemented
locally. The full PostgreSQL-backed suite passed **401 tests with no failures
or skips**, and ESLint passed. This does not complete P1-02 hosted Auth and
browser acceptance. Provider signup/redirect configuration and the deployed
session-factor lookup remain unverified.

Current Knip, jscpd, and OSV findings are recorded in
[`QUALITY_BASELINE.md`](QUALITY_BASELINE.md). The December 26 integration
with `phase-2-complete` brought in its reviewed dependency fixes, and
OSV-Scanner now reports no known vulnerabilities in the npm or Python
requirements. An independent security review is still required before release. P1-01/P1-03 privacy and deployment, P1-05 backup/recovery
targets and independent key custody, hosted acceptance, and stakeholder review
remain open.

## Resume here — Phase 1 handoff

**Status:** Product Phase 1 is open. The owner completed the synthetic browser
walkthrough and downloaded two reviewer PDFs. Oracle staging passed the core
offline workflow, MFA and logout, workspace isolation, support access including
natural expiry, and synthetic invitation and password-reset email. API and
PostgreSQL note persistence and the Settings drawer browser check passed in
private staging. The December 21 separate-host rehearsal restored application
and Auth data on the Mac, signed in with the recovered identity and MFA factor,
read both acknowledged notes, and generated a valid reviewer PDF. The recovered
application image was a cached build with a different digest from Oracle.

**Staging:** The four private Oracle staging containers were running at the
last check. The temporary Coolify route passed verified HTTPS with a client
certificate, denied requests without the certificate and from outside the
private bridge, and preserved application sign-in enforcement. The temporary
router, gateway, and network attachment were removed after the proof. Use
synthetic data and existing free-tier capacity only.

**Next:** Verify an exact-artifact recovery with a second authorized operator
retrieving the key independently. The chair is a possible second operator once
access is granted; retrieval is not yet verified. The separate-host synthetic
rehearsal measured 296 seconds to recovery verification and 320 seconds of
recovered-data age. The owner aims for zero downtime and accepts the current
15-minute emergency restore target. Retention remains open. Rehearse
reconciliation of interrupted saves and the stakeholder notification procedure.

**Before sign-off:** Verify the private Coolify route and report cleanup on the
selected release, review final Auth and proxy logs after deploying the selected release, and
run CI on the exact release revision. Stakeholder write access
also requires evidence that confirmed saves survive the agreed database
failures. Writable Amplify is tracked in the deployment roadmap. Its hosted
PostgreSQL TLS and synthetic write/read-back checks remain open.

## Private staging continuation — 2026-12-21

- The four synthetic Oracle containers were running privately. Both staging
  service JWTs had expired on December 20 at 18:55 UTC. Fresh anonymous and
  synthetic operator JWTs were issued for 30 days and one day respectively
  with the existing signing secret. The app and Auth were restarted with their
  original image IDs, isolated network, resource limits and browser sandbox.
  Verified HTTPS health and configuration checks passed. The earlier stopped
  containers and configuration were preserved for rollback. Record a supported
  service-credential renewal procedure before release.
- The desktop Chromium drill at 1440 × 900 passed password sign-in, existing
  approved TOTP verification, workspace dashboard, conference and edition note
  saves through the Settings drawer, persistence after page reload, and note
  scope separation. There were zero uncaught browser errors. A preceding
  attempt at the default narrower viewport timed out opening the drawer. The
  API drill again passed unauthenticated and pre-MFA denial, synthetic workbook
  import, upload cleanup on success and failure, report and workspace isolation.
- A content-free scan of earlier synthetic Auth stdout found 366 email-pattern
  lines among 2,057 lines, and zero JWT or tested note/review matches. Email-shaped
  fields appeared in `auth_audit_event` and `auth_event`. Three Coolify proxy log
  lines contained none of these patterns. `LOG_LEVEL=warn` alone still produced
  identity-bearing info lines. After also configuring `GOTRUE_LOG_LEVEL=warn`,
  the subsequent Auth smoke emitted two warning lines with zero email/JWT
  matches. Database Auth audit entries increased from 221 to 241. Review old
  synthetic logs and establish an approved retention policy before confidential
  use. [Auth logging configuration](https://github.com/supabase/supabase/blob/master/docker/CONFIG.md)

- After the staging drill and restart, a recursive `/tmp` scan found zero
  `.pdf`, `.xlsx`, or upload-name files, and 578 other files. The top-level
  entries included one Chromium-named entry and one other directory. Temporary
  report output files were absent, but browser-profile residue, crash cleanup,
  keyboard-only coverage of the Settings drawer, and approved retention remain
  open. The currently running browser check used real typing and pointer clicks.
- A separate-host synthetic recovery restored Oracle PostgreSQL and Auth data on
  an Apple M3 MacBook Air (8 cores, 8 GB) using new isolated Docker containers,
  no published ports and an internal network. Recovery verified the existing
  synthetic user ID, existing TOTP, AAL1 denial, both acknowledged notes,
  dashboard, a valid 52,994-byte reviewer PDF, logout and old-token denial.
  Snapshot 11:30:04 UTC; restore started 11:30:28; verification 11:35:24.
  Elapsed time was 296 seconds and recovered-data age was 320 seconds. The
  Auth v2.199.0 image was exact. The Oracle application image transfer was
  stopped after exceeding five minutes, so the recovered app used the cached
  ARM64 build with a different digest. The backup restored the deployed config
  and four hashed model files. See the [recovery runbook](docs/PHASE_1_BACKUP_RECOVERY.md)
  for digest, scope, timing and unresolved gates. The Oracle application image
  ID was `sha256:b039289fc60b063ff0f700f2cce1998cba68593dce3d0519f49d62a1d1abe5e1`;
  cached recovery image ID was
  `sha256:a735825cf396f64b20b26b2298af1d259f66aee99e663b6e7a780b1be33dfe03`.
  The owner approved provisional targets of recovery within 15 minutes on a
  provisioned host, a maximum five-minute snapshot interval, and zero loss of
  acknowledged saves in tested database-failure scenarios. The observed drill
  met the time and snapshot-age targets, but used a different cached app image.
  Zero-loss failure drills remain untested. The four local recovery containers, their
  anonymous volumes and private network, temporary encrypted/plaintext archives,
  single-operator key and dedicated Oracle drill copy were removed. All four
  synthetic staging services were running afterward; three stopped staging
  rollback containers and their protected config were retained.

## Private Oracle staging — 2026-12-13

- ConfQual, Supabase Auth v2.199.0, PostgreSQL 16, and an HTTPS gateway are
  running in a dedicated internal Docker network on the existing Oracle Always
  Free VM. No container publishes a host port. The app has no default IPv4 route.
  The Mac reached the gateway through an SSH tunnel with its private CA
  verified. Each container has CPU and memory limits. This is a synthetic
  Docker deployment on the Coolify host. Coolify routing for the release
  candidate remains to be verified.
- Passed through the private HTTPS gateway with real synthetic Auth sessions:
  unauthenticated denial, password sign-in, denial before approved-factor MFA,
  approved TOTP, workbook preview and import, dashboard, sandboxed PDF export,
  cross-workspace update and PDF denials, support scope and mutation denial,
  grant revocation and audit, logout and rejection of the old token. Verified
  that successful and rejected workbook uploads left no new upload files.
- The app network namespace capture counted 1,278 outbound IPv4 packets to
  internal addresses and zero external IPv4 or IPv6 packets during the core
  workflow. The capture retained counts only. The staged recovery and retention
  checks remain open. The app database login is non-superuser with synthetic
  environment policies for workspace bootstrap, session-factor lookup, and
  support-grant brokerage. Review those grants before reusing the deployment
  pattern with confidential data.
- The owner requires free-tier resources only, with no paid-plan upgrades or
  billable resources. Staging used existing Oracle capacity and local
  containers. No new cloud service was provisioned.
- Chromium completed keyboard sign-in, wrong-password validation, TOTP
  enrollment, operator approval, workbook preview and import, dashboard and
  reviewer navigation, download of a valid reviewer PDF, and logout. The
  browser reported no uncaught page errors or cross-origin requests. A separate
  synthetic walkthrough account and workbook were prepared for the owner.
  The private sign-in page was opened in a dedicated Chrome profile over the
  SSH tunnel.
- The owner reported that the walkthrough worked and supplied two downloaded
  reviewer reports. Both were recognized as PDF files. A separate staged API
  test created conference and edition notes, renewed the authenticated session,
  and read the notes back independently. PostgreSQL contained separate
  conference and edition links, and a second synthetic workspace received
  neither note.
- A redacted scan of the staging app and HTTPS gateway logs found no matches
  for the tested JWT, synthetic email, or synthetic note and review patterns.
  The gateway access log was disabled. This check did not cover Auth or
  production Coolify logs.
- Oracle staging authorized a synthetic support grant before its natural
  one-minute expiry and returned HTTP 403 for the same grant afterward. The
  audit retained the grant and the authorized access.
- A temporary internal inbox on Oracle received synthetic invitation and
  password-reset emails. The invite redirected to private sign-in and issued
  a session once. Reset redirected to the private reset page and allowed a
  password change through Auth. The old password failed and the new one passed.
  Reused links and links issued to deliberately aged fixtures were rejected.
  Expiry was simulated by aging the send timestamps. Both test containers
  were stopped, and no external recipient or public SMTP endpoint was used.
- A temporary route on the existing Coolify Traefik proxy passed the private
  routing smoke over SSH. The private bridge and a valid client certificate
  returned HTTP 200 on the login page with server TLS verified. A request
  without a client certificate returned HTTP 400. A request through the ordinary
  proxy bridge was blocked even with a valid client certificate. The protected
  API still returned HTTP 401 without an application login. The proof gateway
  published no host port. The route and temporary proxy attachment were
  removed after the drill. The separate private staging route remained in place.

## Phase 1 acceptance checklist

| Requirement | Evidence so far | Remaining acceptance evidence |
|---|---|---|
| P1-01 Data boundary and offline use | Synthetic sign-in, import, analytics and PDF passed on the isolated Oracle stack. App capture observed only internal packets, and the core Chromium workflow had no cross-origin requests. Authentication email was tested separately through a private inbox. The [Phase 1 data-flow inventory](docs/PHASE_1_DATA_FLOW.md) records these paths. | Review the inventory against the selected deployment configuration and repeat the network check on that deployment. |
| P1-02 Authentication and authorization | Staged sign-in, MFA, logout and invalidated-token rejection passed. Two workspaces were isolated for edition updates, reviewer PDFs and notes. Synthetic invitation and reset delivery, redirects, expiry and replay checks passed. Hosted synthetic lost-factor and recovery checks passed previously. | Repeat the successful desktop Settings note and Auth smoke on the final release, and review that release’s Auth and Coolify logs. The older staging Auth logs contained synthetic emails and need an approved retention policy. |
| P1-03 Private Linux deployment | Oracle staging ran privately over verified HTTPS with isolated Auth and PostgreSQL, CPU and memory limits, and verified upload cleanup. The actual Coolify proxy passed a temporary certificate-protected route smoke and rejected requests outside the private bridge. | Apply the verified routing pattern to the selected release. Staging had no temporary PDF, XLSX or upload-name files after the drill and restart; Chromium profile residue and interruption/retention checks remain open. |
| P1-04 Scoped support | Oracle staging passed grant, scope, write denial, natural expiry, revocation and audit. The hosted synthetic drill also passed. | Record the support-audit retention policy and owner. Repeat the release smoke if the selected artifact differs from staging. |
| P1-05 Recovery | Separate-host encrypted recovery matched 73 table counts, 126 foreign keys, 51 policies and four model hashes; recovered identity/MFA, acknowledged note read-back and PDF passed in 296 seconds. | Repeat with the exact release app artifact and independent operator key retrieval. Reconcile acknowledged and interrupted writes for each covered failure and rehearse notifying affected stakeholders. |
| P1-06 Quality | On local commit `79ae69f`, ESLint passed and the full PostgreSQL-backed suite passed 297 tests with zero failures or skips. Gitleaks found no leaks in the committed source snapshot; jscpd measured 1.15%; OSV found no issues after the `semver` patch. | Run GitHub Actions on the exact commit after the other Phase 1 gates pass. Record Knip advisory owners and any remaining finding owners. |

Use the existing private Oracle staging stack for the final release acceptance
checks. Record retention, backup
storage and key custody, and maximum acceptable full-service downtime before
stakeholder sign-off. Zero loss of acknowledged saves remains the target for
covered failures.

A fresh local scan of the release source snapshot found no Gitleaks findings.
ESLint passed, and jscpd measured 1.15% duplicate lines against a 5% limit.
Advisory Knip reported five files, one runtime dependency, one development
dependency, and 171 exports. The final GitHub Actions run is still pending
selection and publication of the release revision.

The deployment roadmap has a separate Phase 1 for Amplify connectivity. Its
hosted probe still needs verified PostgreSQL TLS and an authenticated synthetic
SQL round trip. Writable failover also needs the application integration and
hosted takeover and failback drill. A shared database failure needs its own
durability and recovery evidence before stakeholder writes are enabled.

## Local quality verification — 2026-12-21

- The full suite ran against a fresh disposable PostgreSQL 16 database with the
  CI schema and migrations 001–009. Result: 297 passed, zero failed, zero
  skipped. ESLint also passed.
- Gitleaks found no leaks in the committed source snapshot. A scan of the whole
  workspace found one generic-key match in ignored `backend/.env`; that local
  file is not tracked. The numbered copies and Playwright captures are stale
  local artifacts. `.gitignore` now excludes them; they remain on disk.
- jscpd measured 1.15% duplicated lines against the 5% limit.
- OSV initially flagged `semver` 7.8.5 (GHSA-rfgr-cjwv-66j6). The lockfile now
  pins the transitive package to 7.8.6. A fresh scan of 426 locked packages
  found no issues. [Advisory](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)
- Docker built local ARM64 image `confqual-phase1:10c74ef`, image ID
  `sha256:c4a856c5c0e8812090a28a357c85386e041a93bc755fe9475c91b3366c66d9c5`,
  size 2.75 GB. With container networking disabled and the checksum-verified
  Chromium seccomp profile, MiniLM returned a real `minilm` result and Chromium
  produced a valid 8,950-byte PDF. This image is not deployed to Oracle; final
  Auth, proxy, browser, and recovery checks remain pending.
- Advisory Knip still reports five unused files, one runtime dependency, one
  development dependency, and 171 exports. These findings were not deleted or
  suppressed. The repository maintainer owns their review.
- GitHub Actions has not run on the local commits because they are not pushed.

## Dependency and deployment work — 2026-12-13

- The candidate lockfile patched the five dependency paths from the December 8
  OSV report. A fresh scan of 426 locked npm packages reported zero findings.
  ESLint passed. On disposable PostgreSQL, 266 tests passed and nine opt-in
  checks skipped. The opt-in rerun passed all 32 tests in the selected files,
  including those nine checks.
- The non-root Docker image built for Linux ARM64 and AMD64. With networking
  disabled, both images opened a synthetic workbook, ran local MiniLM inference,
  and rendered a PDF with the Chromium sandbox active. Oracle also built and
  passed the ARM64 smoke. The verified browser seccomp profile is recorded in
  the deployment roadmap. Synthetic login against an isolated auth service,
  restricted Coolify access, and the full offline workflow remain open.
- An isolated synthetic PostgreSQL 16 database on Oracle was dumped and
  encrypted on Oracle before transfer. A fresh PostgreSQL 16 cluster on the Mac
  restored the off-host archive using a temporary private key that stayed on
  the Mac. All 46 table counts, 102 foreign-key constraints, 45 public policies,
  and five archived file hashes matched. The restored workspace grants passed.
  Restore and validation took about one second, with a five-second-old recovery
  point at validation. This rehearsal covers one small database snapshot and
  uses a temporary key under single-operator custody. Identity recovery,
  stakeholder-operated key retrieval, continuous protection of acknowledged
  writes, and the full-service recovery time remain open.
- Stakeholder write access requires zero loss of acknowledged saves for the
  failure modes included in the release. The recovery drill must reconcile
  uncertain operations and exercise stakeholder notification if data integrity
  is uncertain. The shared-database standby covers an Oracle application-host
  outage. Database-loss protection and the maximum acceptable downtime remain
  open.

## Earlier resume update — 2026-12-13

Phase 1 remains open for private Linux deployment and offline operation
(P1-01, P1-03) and for a separate-host restore with independent key retrieval,
identity recovery, and owner-approved recovery targets (P1-05). Use synthetic
data for acceptance until those checks and the stakeholder review are complete.

The owner reconfirmed Oracle with Coolify as primary and AWS Amplify as the
planned standby. A read-only SSH check found Coolify and its proxy healthy,
with 132 GiB of disk space and 10 GiB of memory available. Coolify's management
port was bound to loopback and the proxy published ports 80 and 443. The
running container list contained no ConfQual application. The synthetic
deployment needs its own app, data, and auth configuration. Exercise offline
sign-in with local authentication in an isolated environment; the production
standby connectivity drill is a separate deployment-roadmap gate.

The published `ca5d3f1` revision passed GitHub Actions CI, Gitleaks, jscpd,
the advisory Knip workflow, and the OSV-Scanner PR scan. The scheduled scan
also completed after the startup fix. Its December 8 run found eight advisories
across five packages, including one critical and five high severity findings.
This checkout's lockfile contains the same flagged versions of `cross-spawn`,
`glob`, `minimatch`, `unzipper`, and `ws` before the remediation above.
[CI](https://github.com/hasanwehba02/ConfQual/actions/runs/46311215366) ·
[OSV startup verification](https://github.com/hasanwehba02/ConfQual/actions/runs/45396226220) ·
[December 8 scheduled scan](https://github.com/hasanwehba02/ConfQual/actions/runs/47970389263)

The application maintainer can review the findings through three dependency
paths. ESLint brings in `cross-spawn` and `minimatch`, ExcelJS brings in
`glob` through Archiver and depends on `unzipper`, and Puppeteer brings in
`ws` through Puppeteer Core. Verify workbook import/export and PDF generation
when changing the production dependencies.

Local verification used Node 24 and disposable PostgreSQL 16. The first run
passed 266 tests with no failures and nine opt-in skips. A second run enabled
the database flags and passed all 32 tests in the selected files, including
all nine previously skipped checks. ESLint passed. jscpd measured 1.15% on a
temporary copy of the tracked source and two new modules used by the working
tree. Scanning the entire working directory, which also contained untracked
duplicate files, measured 10.15% against the 5% limit.

## Resume update — 2026-11-24

- **Hosted acceptance.** The Heroku login returned HTTP 200. Its MFA page and
  MFA/auth JavaScript matched this checkout byte for byte. The configured
  database and Auth URLs identify the same Supabase project. A read-only check
  using the project CA confirmed the database role can read the session factor.
  Public signup is disabled. After the full local suite passed, the owner
  approved and we applied hosted migrations 002–004 in one transaction. A
  separate connection confirmed both support tables exist and the `anon` and
  `authenticated` roles have zero grants on public tables or sequences and no
  workspace helper access. The application retained its required grants and
  both support tables have row-level security. The public Data API denied
  requests for workspace, support-grant and audit tables. The owner completed
  operator-supervised enrollment with a hosted test account. The lost-factor
  drill removed the authenticator, blocked workspace access, and restored
  access after the owner enrolled and approved a replacement. The hosted
  support drill passed with two test accounts. The support account saw zero
  conferences in its own workspace and one in the granted workspace. The
  analytics-only grant rejected settings reads and analytics writes (403).
  Revocation returned 204, and the audit log showed grant, access, and revoke.
  The revoked token returned 403. A separate two-minute grant returned 200
  before expiry and 403 afterward.
- **Recovery rehearsal.** Restored a synthetic PostgreSQL 16.14 dump through an
  AES-256-GCM encrypted archive into a fresh disposable database. All 39 table
  counts, 92 foreign keys, 37 policies, and nine file hashes matched. The four
  restored MiniLM files passed the model verifier. The restored workspace
  privileges passed the application-role and Data API role checks. Restore and
  verification took 0.28 seconds and the recovered point was 0.48 seconds old at
  verification. These measurements cover a small, same-host rehearsal using a
  temporary key. Separate-host recovery, independent key retrieval, identity
  recovery, and owner-approved recovery targets remain open.
- **Deployment.** The owner confirmed the home server is still being set up.
  Private Linux deployment and offline acceptance remain pending.
- **Quality.** The complete local PostgreSQL-backed suite passed 256 tests with
  zero failures or skips. ESLint passed and jscpd passed at 2.45% duplication.
  OSV-Scanner found no known vulnerabilities in 434 npm and nine Python
  packages locally. The scheduled GitHub run failed before starting jobs on
  both attempts. Both OSV callers now declare the permissions required by the
  pinned reusable workflows. GitHub verification of the change is pending.
  The redacted local Gitleaks finding was identified as the browser-facing
  Supabase publishable key.

## Resume update — 2026-11-20

The hosted Supabase Auth work now includes an operator-supervised setup and
recovery flow. Privileged requests require AAL2, signed TOTP authentication,
and the active Supabase session's factor ID to match the exact factor approved
in current user metadata. The database lookup uses the base connection role
outside workspace-scoped transactions; `DATABASE_URL` must target the same
Supabase project as `SUPABASE_URL`. Viewers can complete an authorized setup,
and recovery clears approval even if the lost factor is already absent.

The full backend suite passed **256/256 tests with no skips** against a
disposable local PostgreSQL database. ESLint passed. jscpd reported 31 clones
and 2.45% duplicated lines, below the 5% limit. Knip remains advisory: one
unused dependency, 161 unused exports and four unused files. OSV-Scanner found
no issues in 434 npm and 9 Python packages. The hosted factor-binding path and
operator setup/recovery have not yet been exercised against the live Supabase
project. Phase 1 remains incomplete pending hosted acceptance, backup/recovery,
and home-server/offline criteria. No real conference data was used.

## Resume update — 2026-11-20

The synthetic hosted Supabase/Heroku sign-in, password reset, TOTP enrollment,
valid challenge and invalid-code rejection were verified earlier. A local
trusted setup and lost-factor workflow is now implemented but is not deployed:
an operator authorizes setup after separate identity verification, supervises
enrollment, and approves the specific verified TOTP factor before data access.
The backend checks current Supabase user metadata for immediate approval
revocation. Migration 004 removes Supabase Data API access to application tables
and the workspace helper function; it was verified against a disposable local
PostgreSQL database, not applied to the hosted project.

The backend suite passed all 255 tests with no skips against a disposable local
PostgreSQL database. ESLint passed. jscpd reported 2.30%, under the 5% limit;
Knip findings remain advisory (1 unused dependency, 161 unused exports, 3
unused files); OSV-Scanner reported no known issues. These checks do not complete
the Phase 1 deployment, recovery, backup-key, or home-server/offline acceptance
criteria. No real conference data was used.

## Resume update — 2026-11-19

The owner confirmed hosted Supabase Auth as the Phase 1 target. Home-server,
self-hosted authentication and offline acceptance are deferred until the home
server is set up. The current development environment has an HTTPS Supabase URL,
publishable key and database URL configured; only presence and URL scheme were
checked, not provider settings or production credentials. The recovery flow uses
`/reset-password.html`; the final deployed origin still needs to be allowlisted
in Supabase Auth. The backend suite passed 251 tests, with three skipped and no
failures, against the local test database. `git diff --check` passed.

Next hosted-auth acceptance work: verify the real project's Auth, MFA, email and
URL configuration without exposing credentials. In particular, confirm public
sign-up is disabled at the provider: ConfQual intentionally has no public signup
page, and a new authenticated user is bootstrapped as admin of a private
workspace. Choose a trusted first-factor provisioning and lost-factor recovery
process, then exercise those flows using synthetic accounts. Do not use real
participant data until the remaining Phase 1 security and deployment gates pass.

Hosted Supabase / Heroku synthetic smoke test: the owner confirmed public
sign-up is disabled, the recovery email opened the deployed reset page, a new
password was accepted, and sign-in succeeded. After commit `7cc7cea` was
deployed, the owner enrolled TOTP and reached the account. Browser checks
confirmed `/mfa.html` is served and redirects a signed-out visitor to login, and
that the reset page hides password/MFA forms without a valid link. The owner
then signed out and back in and confirmed a fresh MFA challenge was required
and accepted. The owner also tried multiple incorrect codes; none granted
access. This completes the hosted authentication smoke test for this synthetic
account. It does not establish trusted first-factor provisioning, lost-factor
recovery, or readiness for real participant data.

## Resume update — 2026-11-11

The interrupted reviewer-edition anonymization fix and privileged MFA flow
have been reviewed and tested. A synthetic local browser test covered TOTP
enrollment, AAL1 denial, AAL2 access, wrong codes, logout and a fresh challenge.
Synthetic provider invitation and recovery links were single-use and rejected
after their timestamps were aged beyond the configured expiry. A password-reset
UI was then added and tested in a synthetic browser: enrolled users must pass
TOTP, the old password and used link were rejected, and the new password still
required MFA. Trusted first-factor provisioning, lost-factor recovery, and
production provider settings remain open. The exact deployment reset URL must
be allowlisted in Supabase Auth.

Escaping was added to several imported-content views, including projector,
awards, quality-profile and reviewer-bid views. Proxy headers are now ignored
unless a trusted loopback proxy is explicitly configured. Migration 003 was
applied twice against both old and fresh disposable schemas, and an integration
test verified retained audit events after grant and workspace deletion.

The resumed full test run passed 248 tests with two gated integration tests
skipped; those two passed separately. This full run predates the subsequent
proxy-trust, password-recovery and database-diagnostic changes, which were
checked separately. The focused post-change run passed 12 tests, lint and
`git diff --check`; a synthetic browser also verified the password-reset flow.
The full-schema synthetic restore rehearsal is recorded in
`docs/PHASE_1_BACKUP_RECOVERY.md`. Four pre-existing model duplicates were
confirmed identical and moved intact to
`backend/models/confqual-duplicate-quarantine-20261111/`; the model verifier
then passed. A further synthetic encrypted restore verified
MFA-authenticated PDF generation and cross-workspace denial using installed
system Chrome via `PUPPETEER_EXECUTABLE_PATH`; Puppeteer's expected bundled
Chrome was unavailable locally. The restore did not verify independent key
retrieval, remote copies or recovery targets.
The database diagnostic now uses the application's TLS configuration instead of
unconditionally disabling certificate checks. The trial Supabase and PostgreSQL
services were stopped after verification; the unrelated Docker project was left
untouched.

The remainder of this checkpoint records the earlier pause and may describe
work that the resume update above has since completed.

Work paused at the user's request. All changes are uncommitted. Preserve the
existing untracked roadmap, `skills/`, and `tests/`; they predate this work.
Do not use real participant data yet.

## Completed and checked before the pause

- Removed automatic claiming of legacy workspace data, isolated dashboard cache
  keys by workspace, added scoped read-only support grants and audit records,
  localized browser assets, tightened logging and upload cleanup, and added
  direct-record authorization checks. Support audit rows now survive deletion
  of their grant or workspace; retention and privileged retrieval remain open.
- The broader synthetic-database suite passed 241 tests, with two intentionally
  gated integration tests skipped. Both gated tests also passed separately on
  a disposable database. This run occurred **before the unfinished MFA edits**.
  Lint and `git diff --check` passed before the final interrupted work;
  `git diff --check` also passed at the checkpoint.
- A local synthetic Supabase trial using CLI 3.1.0 rejected invalid credentials
  and invalid tokens, allowed a signed-in user to access the conferences API,
  rejected token replay after logout, and reached AAL2 with TOTP enabled. The
  test account and its workspace were deleted. This was not an offline network
  capture, recovery test, or proof of application-level MFA enforcement.
- A limited synthetic database backup/restore rehearsal passed counts and a
  foreign key check. It did not verify the application, authenticated
  encryption, independent key retrieval, off-site storage, or recovery targets.
- `QUALITY_BASELINE.md` records scanner results. Gitleaks identified a
  credential-like value in ignored `backend/.env`; its validity and exposure
  are unknown. Assess privately and rotate/revoke if warranted; do not print it.
- CI was updated to apply migration 002 and enable the direct-ID and support
  integration tests. GitHub execution and branch protection remain unverified.

## Earlier interrupted work — resolved locally; hosted checks remain open

The MFA implementation, trusted setup/recovery workflow, and related tests
described above were finished and verified locally after this interruption.
The hosted factor-binding path and operator recovery still need acceptance
against the configured Supabase project before real data is used.

The `getReviewerDetails` edition-anonymization fix was also completed and has
a regression test in `backend/tests/reviewerAnonymizationEdition.test.js`.

Support audit currently records successful access at API-area granularity; it
does not record denied attempts, and an already authorized request can finish
after revocation. Decide whether further audit detail is required. Existing
databases that applied the earlier uncommitted form of migration 002 still have
cascading audit foreign keys; the amended migration applies only on fresh
databases and an upgrade migration is needed if such a database is retained.

## Local environment and next steps

The isolated Supabase trial and disposable PostgreSQL server were stopped at
the checkpoint. Docker Desktop was started for the trial; an unrelated local
Supabase project was already running after Docker started and was not stopped.
The trial's temporary setup is under `/private/tmp/confqual-local-auth-trial-2`;
its `status.env` contains local-only credentials and must not be published.
Disposable PostgreSQL data remains under `/private/tmp/confqual-test-pg.G1z3hh`.

The Phase 1 documents under `docs/`, including the support, local-auth,
security, deployment and backup guides, are ignored by Git and need explicit
inclusion if committed. The home-server deployment, private networking, offline
traffic capture, retention decisions and full isolated recovery drill remain
pending. Finish local authorization, MFA, privacy and quality checks first.

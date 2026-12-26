# Security and quality baseline — 2026-11-10

## Update — 2026-12-26

The access work was integrated onto `phase-2-complete` (`537c0f9`), including its
dependency fixes. This supersedes the December 25 release blocker below.

- Backend suite: **401 passed, 0 failed, 0 skipped** on a fresh disposable
  PostgreSQL 16 database with migrations 001–022, on Node 26.8.2 only. CI covers
  Node 22 and 24 and has not run on this candidate. ESLint passed.
- OSV-Scanner: no known vulnerabilities in 426 npm and nine Python packages. The
  December 25 scan covered only npm; the hook and both workflows now scan
  both files explicitly.
- `transformers`, used only by the offline model export, moved from 5.22.2 to
  5.25.0 for GHSA-p9cj-vqc4-6qf6. An isolated export with each version produced
  byte-identical artifacts matching all four pinned hashes, so the pins and the
  checked-in model are unchanged. The sentiment benchmark passed at 92.5%
  balanced accuracy, 1.46 ms warm p95 and 183.6 MiB peak memory (Node 26.8.2).
- Gitleaks: no leaks in the changed and new files. jscpd: 1.90% duplicated lines.
  Knip (advisory): 5 unused files, 1 dependency and 184 exports.

**Open release requirements:** acceptance testing against hosted Supabase, and an
independent security review of the authentication changes. Neither has been done.

## Update — 2026-12-25

The final local backend suite passed **394/394 tests, 0 failed, 0 skipped**
against a disposable PostgreSQL database with migrations 001–022. Full ESLint
and `git diff --check` passed. Hosted Auth behavior and deployment acceptance
were not tested.

Current tool results against the worktree:

| Check | Result | Release meaning |
| --- | --- | --- |
| Knip | 6 unused files, 1 unused dependency, and 193 unused exports. The unused files include a duplicate `tests/htmlQuality.test 2.mjs` artifact and existing CLI/page entry points; some exports are framework/test entry points. | Advisory baseline. Investigate candidates before deleting anything; do not suppress findings to make the check green. |
| jscpd | 76 clones, 794 duplicated lines (2.74%); below the configured 5% threshold. | Passes the configured threshold. Review meaningful clones separately. |
| OSV-Scanner 2.7.0 | Lockfile scan found 8 known vulnerabilities across 5 packages in 436 npm packages: 1 critical, 5 high, 2 medium. | Blocks a clean push/release candidate until dependency changes are separately reviewed and the scan is rerun. No dependency was changed in this continuation. |

Affected lockfile entries and fixed versions reported by OSV-Scanner:

| Package | Locked version | Fixed version(s) reported |
| --- | --- | --- |
| `cross-spawn` (dev) | 7.0.6 | 7.1.0, 7.1.1 |
| `minimatch` (dev) | 11.0.1 | 11.0.7, 11.0.8 |
| `semver` | 7.8.5 | 7.8.6 |
| `unzipper` | 0.10.14 | 0.12.5 |
| `ws` | 8.22.1 | 8.23.0 |

The previous recursive OSV invocation found no package sources in this local
worktree. The Lefthook pre-push check and both OSV GitHub workflows now scan
`backend/package-lock.json` explicitly, so future scans report these findings
instead of returning a false clean result. The staged Gitleaks check was not
run because nothing was staged. No findings were suppressed and no thresholds
were changed.

## Update — 2026-11-24

OSV-Scanner 2.7.0 reported no known vulnerabilities in 434 npm and nine Python
packages. The scheduled GitHub scan had a startup failure on two attempts. The
pinned reusable scanner workflows declare job permissions the callers had not
granted. The caller jobs now declare those permissions. GitHub execution of the
change remains pending.

The previously redacted finding in local `backend/.env` was verified as the
publishable Supabase key used by the browser login. Its value was kept private
in the assessment. Supabase authorization and Data API restrictions remain
covered by the Phase 1 hosted acceptance checks.

## Update — 2026-11-20

The full backend suite passed 256 tests with no skips against the disposable
local PostgreSQL database; ESLint passed. Current scans: Knip reported one
unused dependency, 161 unused exports and four unused files (advisory); jscpd
reported 31 clones and 2.45% duplicated lines (below the 5% threshold); and
OSV-Scanner reported no issues in 434 npm and 9 Python packages. Gitleaks' staged
check is run by the pre-commit hook after the intended Phase 1 files are staged.
The ignored `backend/.env` finding below remains unverified; do not print its
value.

Measured on Node 26.8.2 against the working tree based on `142c667`, including uncommitted changes. Findings are observations, not proof of release readiness. Owners below are responsible roles to assign, not named assignees.

| Check | Result | Owner and resolution |
| --- | --- | --- |
| Gitleaks 8.30.1, working directory | One redacted `generic-api-key` finding in ignored `backend/.env:2`. Its presence alone does not establish that it is valid or exposed. | Project/security owner: privately verify whether it is a real credential and whether it was exposed; rotate or revoke it if warranted. Never publish its value or the unredacted report. |
| Gitleaks, Git history | 313 commits scanned; no findings. Staged scan examined zero bytes because nothing was staged. | Project/security owner: maintain the staged redacted check and investigate future findings. A clean scan is not a guarantee that no secrets exist. |
| Knip 6.44.1 | One unused dependency and 163 unused exports reported; command exits 1. Some are demonstrably false positives: `@phosphor-icons/web` is dynamically resolved in `backend/app.js`, and controller exports are used in `backend/routes/analyticsRoutes.js`. | Backend maintainer: triage each remaining finding against actual runtime and test use, resolve true dead code and investigate tool recognition before considering a blocking gate. Do not delete code or suppress findings solely to pass. |
| jscpd 5.4.2 | 28 clones, 351 duplicated lines (2.45% of 14,336 lines across 145 JavaScript files); below the configured 5% threshold. Examples include importer pairs and production/test helper code. | Backend maintainer: review clones for meaningful maintenance risk and address opportunistically; retain intentional duplication where appropriate. |
| OSV-Scanner 2.7.0 | No issues reported for 434 npm and 9 Python packages from the lockfile and requirements file. This is a point-in-time scan, not a guarantee of safety. | Dependency maintainer: review future findings and apply separately reviewed fixes; rerun before release. |

Existing Lefthook pre-commit runs staged Gitleaks with redaction; pre-push runs Knip in advisory mode, jscpd and OSV-Scanner. Installed pre-commit and pre-push hooks invoke Lefthook. Independent GitHub Actions workflows exist for Gitleaks, Knip, jscpd, and OSV-Scanner; Knip is advisory in CI, while jscpd uses the 5% threshold and the OSV PR workflow enables failure on vulnerabilities. CI results and repository branch-protection settings were not checked in this local assessment. No thresholds, exclusions, dependencies, or hooks were changed.

Security-critical authorization and privacy failures block release regardless of these scanner results. Their assessment and resolution belong to the security and application owners; this baseline does not establish that those checks pass.

The main CI workflow now applies the support migration and enables the direct-ID
and support-access integration tests against its disposable PostgreSQL service.
The migration and tests were run locally, but the workflow's GitHub run and
branch protection have not yet been verified.

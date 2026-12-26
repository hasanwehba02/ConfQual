# Phase 2 checkpoint — 2026-11-28

Phase 2 merged to `main` at `27203b8f` with the same source tree as the tested release candidate `ca5d3f1`. Hosted Supabase has migrations 006 through 009. Heroku serves the Phase 2 upload script. [Phase 2 roadmap](PRODUCT_ROADMAP.md#phase-2--imports-and-trustworthy-analytics)

## Completed

- **P2-01** is complete for the documented EasyChair XLSX layout. The format matrix covers upload limits, supported sheets and columns, and reconciliation against synthetic fixtures, a mock workbook, and the anonymized `conf2_data.xlsx` export. The anonymized workbook has no EasyChair release identifier. Its Authors sheet is empty, so investigating the historical 382 skipped author rows still requires a populated export from an affected edition. [Format and reconciliation](IMPORT_FORMATS.md)
- **P2-02 first workflow** is implemented. Admins and chairs can preview Submissions and Authors, see column samples and excluded-row examples, correct mappings, and confirm the import. Preview writes no conference data. Confirmation revalidates the mapping and requires acknowledgement of exclusions. Other supported sheets follow the standard import rules. [Upload drawer](backend/public/js/uploadView.js) · [Workbook mapping](backend/importer/workbookMapping.js)
- **P2-02 reusable mappings** are implemented. Chairs and admins can save a validated mapping by name and apply it to a later workbook in the same workspace. Preview rejects changed worksheet layouts. Migration 005 adds the workspace-scoped storage. [Migration](database/migrations/005_saved_import_mappings_up.sql)
- **P2-02 typed custom fields** are implemented locally. Chairs and admins can map extra columns on `Submissions` as text, numbers, or yes/no and choose who can see each field. Saved mappings retain both choices. Paper Explorer displays, filters, and exports permitted fields, including on papers awaiting review. Migration 006 adds workspace- and edition-scoped storage. Separate EasyChair submission form definitions and values sheets remain outside the supported layout. [Import guide](IMPORT_FORMATS.md) · [Migration](database/migrations/006_submission_custom_fields_up.sql)
- **P2-02 upload processing limits and cleanup** are implemented locally. Upload processing limits compressed and expanded bytes, workbook structure, and concurrent processing. Background import status becomes terminal after temporary file cleanup. [Import limits](IMPORT_FORMATS.md#upload-constraints-and-processing)
- **P2-03** records import progress, source provenance, and reconciliation in the owning workspace. Completed duplicate uploads reuse the original report. Cancellation checks between processing stages roll back the transaction. The dataset and its success record commit together. After an interruption, choose the workbook again to retry. [Import recovery](IMPORT_FORMATS.md) · [Migration 007](database/migrations/007_import_runs_up.sql)
- **P2-04** verifies normalization, missing observations, alert boundaries, and comparison metrics with focused fixtures. The dashboard keeps original scores available, distinguishes missing values from zero, and explains when small samples and differing scales limit comparisons.
- **P2-05** lets chairs and admins change shared alert rules and assign, resolve, or reopen Action Center items. Rule changes record the previous and new settings, actor, and time. Action history follows distinct occurrences and remains available when a flag clears. [Migration 008](database/migrations/008_chair_action_queue_up.sql)
- **P2-06** meets the agreed English academic review targets on the local Mac. Analysis runs locally, records method and version, distinguishes fallback and abstentions, and lets chairs disable or retry it for an edition. Failed jobs preserve prior scores. [Sentiment evaluation](SENTIMENT_EVALUATION.md) · [Migration 009](database/migrations/009_local_sentiment_up.sql)

## Deployment and verification

- GitHub CI passed on Node 22 and 24 for `07b9802`. All 276 backend tests passed locally with zero failures or skips. Heroku reported a successful automatic deployment, and its live HTML, upload script, stylesheet, and import guide matched the commit. [GitHub CI](https://github.com/hasanwehba02/ConfQual/actions/runs/46153662168)
- On 2026-11-28, migration 005 was applied to hosted Supabase. A separate connection confirmed forced row-level security, the workspace policy, the application's read and insert grants, and no table access for `anon` or `authenticated`.
- The owner completed a signed-in Heroku import with a synthetic workbook. The original import created 161 author links and skipped 78 rows whose person numbers belonged to different people in Program committee. Local verification of the current release showed the same counts in preview and required acknowledgement before import. An in-memory control with corrected IDs created all 239 links with zero skips.
- Local Playwright checks covered the compact preview, safe sample rendering, saving and applying a mapping, correcting missing mappings, and committing an import after acknowledging exclusions. After reloading Heroku, the owner confirmed the revised layout was visible and easier to follow.
- The anonymized EasyChair export previously saved 111 papers and 207 reviews through guided preview and confirmation in a disposable workspace.
- Local verification applied migration 006 on a fresh disposable PostgreSQL database and confirmed forced row-level security, application grants, and access revoked from the public Data API roles. The integration test covered saved mapping reuse, type validation, chair and viewer visibility, and isolation across workspaces and in anonymized mode.
- A headless Chrome test against the disposable database covered preview, mapping changes, confirmation, filtering, and CSV for chairs and viewers. Formula-like CSV values were exported as text. A preview with Keywords mapped in the supplied synthetic workbook found 100 ready submissions, 161 ready author rows, and 78 author exclusions.
- Backend lint and `git diff --check` passed. The full backend suite reported 284 passes and no failures. Its one skipped reviewer query passed when rerun with a freshly seeded fixture.
- After adding the upload limits, all 298 backend tests passed on a fresh disposable PostgreSQL database. The focused import and cleanup suite passed all 27 tests after the final file ownership change. Lint, duplication check, and `git diff --check` passed. The npm production dependency audit reported zero advisories. Knip still reports advisory unused items.
- All five supplied EasyChair workbooks passed bounded preview, including the anonymized workbook. The low-acceptance workbook retained 100 ready submissions, 161 ready author rows, and 78 author exclusions. A Chrome smoke test also passed through upload, confirmation, field visibility, filtering, and CSV after enabling the limits.
- The combined Phase 2 Chrome smoke test covered confirmed upload, import history after reload, action resolution and reopening, local sentiment settings, chair/viewer field visibility, filtering, and formula-safe CSV.
- The final release snapshot passed all 297 backend tests on both Node 22.23.2 and Node 24.3.0, with zero failures or skips. PostgreSQL 16 verified the upgrade from a seeded migration 005 database and a fresh installation. All new data tables use forced row-level security and deny reads by the public Data API roles. Gitleaks, the duplication check, and OSV-Scanner passed. Knip findings remain advisory.

- On 2026-11-30, the release candidate passed all 297 backend tests on Node 22 with a seeded PostgreSQL 17 upgrade and on Node 24 with a fresh PostgreSQL 16 installation. Both runs had zero failures and zero skips. Lint, Gitleaks, jscpd, and OSV-Scanner passed. A local Playwright smoke test with synthetic chair and viewer roles covered guided import, persistent import history, action resolution and reopening, sentiment settings, and custom field visibility, filtering, and CSV export.
- After the local checks passed, migrations 006–009 committed to hosted Supabase in one transaction. A separate connection verified forced row-level security on all six new tables, application grants, and denial of access to the public Data API roles. The application role still uses the existing legacy workspace fallback when no workspace is set. Explicitly selecting a different workspace hid the fallback workspace's roster and Phase 2 data.
- GitHub CI, Gitleaks, Knip, and jscpd passed on merge commit `27203b8f`. Heroku returned HTTP 200 for the upload script, and it matched the tested source. [Merge PR](https://github.com/hasanwehba02/ConfQual/pull/4) · [GitHub CI](https://github.com/hasanwehba02/ConfQual/actions/runs/46311523177)

## Deferred hosted acceptance

On 2026-11-30, the owner confirmed the live admin view and a completed import with 111 papers and 207 reviews. The signed-in chair and viewer checks are pending. The owner chose to start Phase 3 and return to this test once the Members page can assign both roles from ConfQual.

1. In a dedicated test workspace, use Members to grant separate test accounts chair and viewer access to the same synthetic conference. Complete operator approval and sign in as each account in separate browser sessions.
2. As chair, preview and confirm a synthetic workbook with a chairs-only custom field. After reloading, confirm the final counts in Recent imports and the field in Paper Explorer and CSV. Resolve and reopen a test alert and confirm both events in History.
3. As viewer, open the same edition. Confirm that the chairs-only field is absent from Paper Explorer and CSV and that the viewer cannot change Action Center items. Record the deployed commit and results here before closing Phase 2 acceptance.

[Phase 3 Members implementation](PHASE_3_CHECKPOINT.md)
1. The newer Phase 3 worktree checkpoint records that migrations 006–009 were applied and the release merged at `27203b8f` on 2026-11-30. The hosted chair and viewer acceptance remains pending. Consult `.worktrees/phase-3/PHASE_2_CHECKPOINT.md` for the recorded release evidence before making further hosted changes.
2. Resume Phase 3 with conference setup and the role assignment screen and API. Phase 2 field visibility and action permissions use the existing `admin`, `chair`, and `viewer` workspace roles. [Phase 3 roadmap](PRODUCT_ROADMAP.md#phase-3--conference-setup-identities-and-submission)

On 2026-12-20 the Phase 3 worktree's conference access and chair action queue
integration tests both passed against a disposable PostgreSQL database with
migrations 001–015. This verifies local grant-scoped access, MFA, revocation,
imports, and action queue behavior. A local Chrome smoke using the shipped
shared-conference UI and mocked API responses also passed chair and viewer
field visibility, import and action button visibility, and formula-safe CSV
export. Hosted browser acceptance remains pending.

Phase 1 acceptance remains deferred. Use synthetic or anonymized workbooks while acceptance is pending. [Phase 1 checkpoint](PHASE_1_CHECKPOINT.md)

## 2026-12-21 continuation

The root Phase 2 checkpoint records 27 passing database-backed synthetic
integration tests and a local 100-submission preview workload baseline.
Hosted chair/viewer acceptance remains pending by owner instruction because
no authenticated hosted operator session or secure administration access
was available. The owner authorized dedicated synthetic accounts when
access becomes available.
On 2026-12-21, a focused run against the current root working tree passed 47 tests covering import mapping and status, analytics evidence, and sentiment; one import preview integration test was skipped because no disposable migrated test database was configured. This does not replace hosted acceptance. The Phase 3 checkpoint records the deployed merge, hosted migrations, and owner-confirmed admin import; separate signed-in chair and viewer acceptance is still outstanding and requires a dedicated test workspace and authorized test accounts.

On 2026-12-21, the previously skipped preview integration test was rerun with a fresh disposable PostgreSQL database and migrations 001–009. The focused import, preview, action queue, and sentiment suite passed 27 tests with no failures or skips. The synthetic preview scenario took approximately 455 ms and the whole suite 12.0 seconds locally; these single-run test timings are a functional reference, not a capacity or latency benchmark. The disposable server was stopped afterward. An initial run failed to connect because local TLS was enabled; rerunning with DB_SSL=false resolved the setup error. Hosted chair/viewer acceptance remains blocked on authorized separate accounts and a dedicated test workspace; existing recorded admin access does not establish those prerequisites.

Synthetic preview load reference, 2026-12-21: a local HTTP app with test authentication and disposable PostgreSQL processed a generated 100-submission, 7,938-byte XLSX. On an Apple M3 (8 cores, 8 GB RAM), Node 26.8.2, after one warm-up, 50 requests at each concurrency yielded: concurrency 1, 50 HTTP 200, p50 5.46 ms, p95 9.50 ms; concurrency 5, 10 HTTP 200 and 40 HTTP 503, p50 2.07 ms, p95 8.26 ms; concurrency 10, 5 HTTP 200 and 45 HTTP 503, p50 3.22 ms, p95 7.65 ms. Latencies include rejections and are not successful-request latency at higher concurrency. Process RSS at the end of each run was 192, 204, and 211 MiB respectively. This is a small local burst experiment, not a hosted capacity result. A proposed acceptance target for discussion is 100% successful sequential synthetic previews with p95 under 1 second, and explicit 503 responses for requests above the configured processing capacity; concurrent throughput and retry expectations need product agreement and a representative hosted measurement. Backend lint passed. Hosted synthetic account access is authorized by the owner, but account identifiers, authentication, and the dedicated workspace have not yet been located in the available checkpoint documentation.

The owner authorized creating new dedicated hosted synthetic accounts, but
no authenticated hosted operator session or secure administration access
was available. The owner explicitly requested leaving hosted acceptance
pending on 2026-12-21. This does not waive the chair/viewer acceptance gate.

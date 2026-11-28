# Phase 2 checkpoint — 2026-11-27

The first P2-02 workflow and workspace-scoped reusable mappings are implemented in the local working tree on `main`. The tree also contains earlier Phase 1 work. [Phase 2 roadmap](PRODUCT_ROADMAP.md#phase-2--imports-and-trustworthy-analytics)

## Completed

- **P2-01** is complete for the documented EasyChair XLSX layout. The format matrix covers upload limits, supported sheets and columns, and reconciliation against synthetic fixtures, a mock workbook, and the anonymized `conf2_data.xlsx` export. The anonymized workbook has no EasyChair release identifier. Its Authors sheet is empty, so investigating the historical 382 skipped author rows still requires a populated export from an affected edition. [Format and reconciliation](IMPORT_FORMATS.md)
- **P2-02 first workflow** is implemented. Admins and chairs can preview Submissions and Authors, see column samples and excluded-row examples, correct mappings, and confirm the import. Preview writes no conference data. Confirmation revalidates the mapping and requires acknowledgement of exclusions. Other supported sheets follow the standard import rules. [Upload drawer](backend/public/js/uploadView.js) · [Workbook mapping](backend/importer/workbookMapping.js)
- **P2-02 reusable mappings** are implemented. Chairs and admins can save a validated mapping by name and apply it to a later workbook in the same workspace. Preview rejects changed worksheet layouts. Migration 005 adds the workspace-scoped storage. [Migration](database/migrations/005_saved_import_mappings_up.sql)

## Verification at pause

- 48 targeted backend tests passed with zero failures or skips against disposable PostgreSQL. ESLint and `git diff --check` passed. [Preview integration tests](backend/tests/importPreview.test.mjs)
- A browser test verified inert sample text, remapping, acknowledgement of excluded rows, and the final committed records.
- The anonymized EasyChair export passed the default preview and confirmation flow, saving 111 papers and 207 reviews in a disposable workspace. The test database was stopped after verification.

## Reusable mapping verification

- 49 targeted backend tests passed with zero failures or skips on the disposable database. A Playwright smoke check exercised saving, applying on a later upload, and exclusion acknowledgement. ESLint and `git diff --check` passed.
- On 2026-11-28, migration 005 was applied to hosted Supabase. A separate connection confirmed forced row-level security, the workspace policy, the application's read and insert grants, and no table access for `anon` or `authenticated`.
- The owner completed a signed-in import on Heroku. The same synthetic workbook reproduced the result locally. All 78 unmatched author rows shared person numbers with different people in Program committee. A control import with fresh numbers for those authors created all 239 paper–author links with zero skips.
- Guided preview now excludes cross-sheet person number conflicts and requires acknowledgement before import. The original workbook previewed and imported with 161 author links and 78 identified conflicts. The corrected control previewed and imported all 239 links with zero exclusions. All 50 targeted backend tests passed with zero failures or skips.
- The upload drawer now keeps column controls collapsed on a clean preview and opens them when workbook issues need attention. A local Playwright check at 390 pixels verified the clean preview, saving and applying a mapping, correcting missing mappings, acknowledging exclusions, and committing an import.

## Resume here

1. Add typed custom fields and field visibility, with enforcement in views, filters, and exports.
2. Complete decompression and processing limits, verify upload cleanup on success and failure, and test formula-safe export behavior. The existing upload cap is 25 MiB.

Phase 1 acceptance remains deferred. Use synthetic or anonymized workbooks while acceptance is pending. [Phase 1 checkpoint](PHASE_1_CHECKPOINT.md)

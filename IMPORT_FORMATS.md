# EasyChair XLSX import format

ConfQual supports the EasyChair XLSX layout described here. Verification covers generated fixtures, a supplied mock workbook, and an anonymized export from EasyChair. The export was verified on November 27, 2026. Compatibility is recorded by layout and verification date.

## Upload constraints and processing

- Admins and chairs can send one `.xlsx` file of up to 25 MiB as `excelFile` to `POST /api/analytics/process-conference`. The route also checks for one of two MIME types, `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` or `application/vnd.ms-excel`.
- XLSX validation allows up to 256 ZIP entries, 32 MiB of expanded data in total, and 8 MiB per entry. A workbook can contain up to 48 worksheets, 20,000 rows per worksheet, 40,000 rows total, and 120,000 cells. Cell references can reach column 512. The guided mapping preview supports up to 128 columns on each mapped sheet. XML and expanded spreadsheet ranges also have complexity limits.
- Each app process handles one workbook operation at a time through preview, mapping save, or import. If the app is busy, wait for the current operation and retry. The app removes temporary uploads after each completed operation, including failures.
- The upload drawer previews Submissions and Authors before saving. It suggests mappings for recognized headers and opens the column controls when the workbook needs changes. Preview allows up to 128 columns per inspected sheet and shows up to three samples for each chosen column and five excluded-row examples per sheet. Author rows can pass workbook checks and still fail matching during import. The final summary reports those skips and counts duplicate links.
- The confirmation request sends `conferenceName`, optional `conferenceShortName` and `conferenceYear`, and the validated `mapping`. If preview found populated rows to exclude, the chair must acknowledge them. Other recognized sheets use the standard import rules.
- Chairs and admins can name and save a validated mapping from the preview. For a later upload, choose the mapping and select **Apply and preview**. Names are unique within a workspace. Changes to the mapped worksheet names, header text, or column positions require a fresh mapping. Each upload gets its own row preview and exclusion acknowledgement.
- Open **Column mapping and optional custom fields** in the preview to map up to 16 additional `Submissions` columns as Text, Number, or Yes / No. Choose a name and visibility for each field, then select **Check updated mapping**. Blank cells remain empty. Invalid values and formulas in selected custom columns must be corrected in the workbook or the field removed before import. Saved mappings include the field types and visibility.
- **Chairs and admins** is the default visibility. **Workspace members** also includes viewers. Paper Explorer displays the permitted fields as columns and offers a **Contains** filter. Its CSV exports the displayed rows and permitted columns. Anonymized workspaces and support sessions omit custom fields. Reimporting a field with the same name replaces its values for that edition.
- Workbook writes run in one PostgreSQL transaction. A failed import rolls them back. An existing paper in the same edition is matched by submission ID, and the import updates its decision category. An existing paper–author link is counted as a duplicate and left as stored.

## Repeat, failure, and cancellation policy

- ConfQual records the original file name, SHA-256 source fingerprint, requested conference metadata, mapping signature, timestamps, status, and final reconciliation inside the owning workspace. Temporary workbooks are removed after processing. **Purge Data** clears import history for that workspace along with conference data.
- The conference name and year identify the import target. An exact repeat with the original workbook, mapping, and metadata reuses the earlier report. To replace a populated edition, choose another edition or delete it first. This also applies to editions imported before import history was available.
- Failed, cancelled, and interrupted runs can be retried with the same workbook. Every importer stage uses one database transaction, so a failure or acknowledged cancellation rolls back that run instead of leaving a partial edition. Cancellation is checked between stages; the currently executing database statement may finish before rollback begins.
- Active progress and the latest stage are stored in PostgreSQL and restored after a browser refresh. If an import worker stops updating its progress for 90 seconds, the next status check marks the run interrupted. Upload the workbook again to retry it.
- The completed report reconciles stored papers, participants, author links, assignments, bids, conflicts, reviews, comments, and metareviews. Author rows additionally report new links, duplicates, and skips by reason. Recent runs remain visible in the upload drawer.

## Foundational sheets

These are the sheets currently covered by the integration contract.

### `Submissions`

The sheet name is exact (`Submissions`). Data starts on row 2; the mapper uses positional columns:

| Position | Meaning | Required |
| --- | --- | --- |
| 1 | Submission/paper ID | yes |
| 2 | Title | yes |
| 4 | Submitted date/time | no |
| 5 | Last-updated date/time | no |
| 8 | Decision | no |
| 9 | Notified | no |
| 10 | Reviews sent | no |

The optional `Deleted` header can be in any column. Values of `yes`, `true`, or `1` mark the paper deleted. Keep other columns in the listed positions when renaming headers. Required headers must be present in row 1. Data rows need a positive integer submission number and a nonblank title. Invalid rows are skipped, and the sheet must contain at least one usable submission. Use the same submission number in every sheet that references the paper. Blank or whitespace-only date cells are stored as missing timestamps.

### `Authors`

Recognized sheet names are `Authors`, `authors`, `Author`, `author`, and `Authors sheet`. Data starts on row 2. The importer supports these header aliases (case-insensitive after trimming):

| Field | Header aliases | Positional fallback |
| --- | --- | --- |
| Submission ID | `Submission #` | 1 |
| First name | `First name` | 2 |
| Last name | `Last name` | 3 |
| Email | `Email` | 4 |
| Country | `Country` | 5 |
| Affiliation | `Affiliation` | 6 |
| Person ID | `Person #`, `Member #` | 7 |
| Corresponding | `Corresponding?`, `Corresponding` | 8 |
| Web page | `Web page` | none |

Recognized headers select the column. If a header is absent or renamed, keep the data in its fallback position. Keep each submission's author rows together and in author order. A submission number and person number are required to create a link. The submission must match an imported paper, and the person must resolve to a participant in the edition. A checkmark (`✔`), `yes`, or a spreadsheet Boolean true marks the author as corresponding.

Use the same person number for the same person across the workbook. Guided preview flags author rows when the same number identifies a different person in Program committee. Correct the workbook and preview it again to keep those links, or explicitly confirm importing without the excluded rows.

The upload screen and completed import-status response show checked rows, new and duplicate links, and skip counts by reason. Submission skip counts appear in server logs.

## Other supported sheets

These sheets are optional. Rows that reference missing papers or people are skipped.

| Type | Recognized names / primary sheet | Main columns for the documented layout |
| --- | --- | --- |
| Program committee | `Program committee` | B–G: person number, first name, last name, email, country, affiliation. Role is read from the `Role` header or column H by default. |
| Assignments | `Assignments`, `Submission assignment`, and variants | A–B: member number, submission number |
| Bids | Paper bidding / Paper bids / Bids / Bid / bidding variants | A–C: member number, submission number, bid |
| Conflicts | `Conflicts of interest`, `Conflicts`, and variants | A–B: member number, submission number |
| Reviews | `Reviews` and `Superseded reviews` | B–I: submission number, member number, member name, review number, version, text, scores, total score. N–P: date, time, attachment |
| Comments | `Comments` | A, B, D–F: submission number, member number, comment, date, time |
| Meta-reviews | Metareviews / Meta reviews / Metareview variants | Headers: submission #, member #, recommendation, text, date, time |
| PC topics | PC topics / PC Topics / pc_topics / Reviewer topics | A and C: member number and topic |
| Submission topics | Submission topics / Submission Topics / submission_topics / Paper topics | A–B: submission number and topic |

Reviews store the score fields from the workbook. The import does not infer a scale from form-definition worksheets.

## Verified fixtures

The [submission and author tests](backend/tests/easyChairImport.test.mjs) and [related sheet tests](backend/tests/easyChairRelatedSheets.test.mjs) generate XLSX files in a temporary directory and import them into PostgreSQL.

| Workbook | Expected result |
| --- | --- |
| Standard sheets with multilingual text | One paper and two ordered author links, including one corresponding author |
| Renamed submission headers, reordered author columns, and incomplete rows | One paper, two submission rows skipped, one new author link, one duplicate, and four author rows skipped |
| Missing title header, unknown sheet, or zero usable submissions | Import fails with a correction message and no committed edition |
| Malformed XLSX | Import fails and leaves no conference data |
| Related sheets with linked and unlinked rows | Expected assignments, bids, conflicts, reviews, comments, meta-reviews, and topic links are saved with the correct references. Missing references are skipped. Review score values on different scales are preserved. |

## Mock workbook reconciliation

`easychair-gran.xlsx` was imported into disposable PostgreSQL. For each supported sheet, the stored count matched the expected count from the populated source rows and their references.

| Sheet | Populated rows | Stored rows or links | Skipped populated rows |
| --- | ---: | ---: | ---: |
| Submissions | 100 | 100 | 0 |
| Program committee | 78 | 78 | 0 |
| Authors | 344 | 314 | 30 |
| Submission assignment | 318 | 229 | 89 |
| Paper bidding | 932 | 632 | 300 |
| Conflicts of interests | 156 | 119 | 37 |
| Reviews | 250 | 178 | 72 |
| Superseded reviews | 51 | 34 | 17 |
| Comments | 404 | 314 | 90 |
| Metareviews | 61 | 45 | 16 |
| PC topics | 182 | 145 | 37 |
| Submission topics | 219 | 219 | 0 |

The mock reused 23 committee person numbers for differently named authors, accounting for all 30 unresolved author rows. The related sheets skipped rows with missing paper or person references. Blank workbook padding is excluded from the table. The Authors summary includes 655 blank rows in addition to the populated rows above.

## Anonymized EasyChair export

`conf2_data.xlsx` passed verification on November 27, 2026. The workbook records a July 8, 2026 creation date and identifies Microsoft Excel as the workbook application. The EasyChair release is unrecorded.

| Sheet | Populated rows | Stored rows or links | Skipped populated rows |
| --- | ---: | ---: | ---: |
| Submissions | 111 | 111 | 0 |
| Program committee | 78 | 78 | 0 |
| Authors | 0 | 0 | 0 |
| Submission assignment | 314 | 222 | 92 |
| Paper bidding | 847 | 577 | 270 |
| Conflicts of interest | 156 | 119 | 37 |
| Reviews | 250 | 174 | 76 |
| Superseded reviews | 51 | 33 | 18 |
| Comments | 404 | 312 | 92 |
| Metareviews | 61 | 45 | 16 |
| PC topics | 182 | 140 | 42 |
| Submission topics | 235 | 235 | 0 |

All 643 skipped rows referenced papers or people absent from the source export. The number of rows with valid source references matched the stored count in every populated supported sheet. The Authors sheet was header-only. Populated author rows are covered by the mock workbook and synthetic fixtures.

## Limitations

The importer skips optional unrecognized sheets, including workbook form definitions, submission file metadata, and keyphrases. If the submission sheet has another name, rename it to `Submissions` before uploading. Use the preview to select the submission ID and title columns when they differ from the recognized layout. Other fields follow the tables above. ConfQual checks workbook layouts and does not detect EasyChair release versions.

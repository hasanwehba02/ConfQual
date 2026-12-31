# Import formats

ConfQual reads the EasyChair XLSX layout described here, and the same sheets as [CSV files](#csv-files). Verification covers generated fixtures, a mock workbook, and an anonymized EasyChair export. Compatibility is recorded by layout, not by EasyChair release.

## Upload constraints and processing

- Admins and chairs can send one `.xlsx` file of up to 25 MiB, or up to 12 `.csv` files, as `excelFile` to `POST /api/analytics/process-conference`. For `.xlsx` the route also checks for one of two MIME types, `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` or `application/vnd.ms-excel`.
- XLSX validation allows up to 256 ZIP entries, 32 MiB of expanded data in total, and 8 MiB per entry. A workbook can contain up to 48 worksheets, 20,000 rows per worksheet, 40,000 rows total, and 120,000 cells. Cell references can reach column 512. The guided mapping preview supports up to 128 columns on each mapped sheet. XML and expanded spreadsheet ranges also have complexity limits.
- Each app process handles one workbook operation at a time through preview, mapping save, or import. If the app is busy, wait for the current operation and retry. The app removes temporary uploads after each completed operation, including failures.
- The upload drawer previews Submissions and Authors before saving. It suggests mappings for recognized headers and opens the column controls when the workbook needs changes. Preview allows up to 128 columns per inspected sheet and shows up to three samples for each chosen column and five excluded-row examples per sheet. Author rows can pass workbook checks and still fail matching during import. The final summary reports those skips and counts duplicate links.
- The confirmation request sends `conferenceName`, optional `conferenceShortName` and `conferenceYear`, and the validated `mapping`. If preview found populated rows to exclude, the chair must acknowledge them. Other recognized sheets use the standard import rules.
- Chairs and admins can name and save a validated mapping from the preview. For a later upload, choose the mapping and select **Apply and preview**. Names are unique within a workspace. Changes to the mapped worksheet names, header text, or column positions require a fresh mapping. Each upload gets its own row preview and exclusion acknowledgement.
- Open **Column mapping and optional custom fields** in the preview to map up to 16 additional `Submissions` columns as Text, Number, or Yes / No. Choose a name and visibility for each field, then select **Check updated mapping**. Blank cells remain empty. Invalid values and formulas in selected custom columns must be corrected in the workbook or the field removed before import. Saved mappings include the field types and visibility.
- **Chairs and admins** is the default visibility. **Workspace members** also includes viewers. Paper Explorer displays the permitted fields as columns and offers a **Contains** filter. Its CSV exports the displayed rows and permitted columns. Anonymized workspaces and support sessions omit custom fields. Reimporting a field with the same name replaces its values for that edition.
- Workbook writes run in one PostgreSQL transaction. A failed import rolls them back. An existing paper in the same edition is matched by submission ID, and the import updates its decision category. An existing paper–author link is counted as a duplicate and left as stored.

## Without an EasyChair export

Download the empty template from the upload panel (`/import-template.xlsx`), fill it in and import it like an export. Only `Submissions` with a number and a title for each paper is required; leave the sheets you do not need empty. Use the same member number for a person in every sheet. Scores are numbers, and a conflict is one row with a member number and a submission number.

## CSV files

Use CSV files when you have no Excel export. Each file holds one sheet, and you select or drop all of them together. The preview, column mapping, checks and final report are the same as for a workbook.

1. Name each file after its sheet: `Submissions.csv`, `Program committee.csv`, `Authors.csv`, `Submission assignment.csv`, `Bids.csv`, `Conflicts of interest.csv`, `Reviews.csv`, `Superseded reviews.csv`, `Comments.csv`, `Metareviews.csv`, `PC topics.csv` or `Submission topics.csv`. Only `Submissions.csv` is required. Capital letters do not matter, and names such as `My conference - Reviews.csv` or `Reviews (1).csv` also work. A file with another name is refused.
2. Keep the headings and columns of the sheet as described below. The empty template has them: fill it in with any spreadsheet app and save each sheet as CSV.
3. Save as UTF-8 (in Excel, "CSV UTF-8"). Files in another encoding are refused, so that names are never stored garbled. Commas, semicolons and tabs are recognized as separators. Put text that contains the separator, a quotation mark or a line break in quotation marks, as spreadsheet apps do.
4. Write dates as `2026-04-30` in the `Submitted`, `Last updated` and `Date` columns. A date such as `03/04/2026` is refused because the day and month are unclear. A `Total score` can use a decimal point or comma.

Cells that look like formulas are stored as text. Each file can have up to 8 MiB and all files together 25 MiB. The row, column and cell limits of a workbook apply to all files together. To combine a workbook with CSV files, add the data to the workbook instead.

Exports that other systems document:

| Source | Documented exports |
| --- | --- |
| [Microsoft CMT](https://cmt3.research.microsoft.com/docs/help/chair/export-files.html) | Submissions, reviews, meta-reviews and bids for Excel; submissions and reviewer conflicts as tab-delimited text |
| [HotCRP](https://help.hotcrp.com/help/search) | Text files of the selected papers from the search page, including authors, conflicts and review scores |
| [OpenReview](https://docs.openreview.net/how-to-guides/data-retrieval-and-modification/how-to-export-all-reviews-into-a-csv) | A guide to writing all reviews to a CSV file with its Python client |

These files have their own columns. Copy the data into the template columns before importing. Which exports an EasyChair account offers has not been checked here. ConfQual has not been tested with files from these systems.

## Repeat, failure, and cancellation policy

- ConfQual records the original file name, SHA-256 source fingerprint, requested conference metadata, mapping signature, timestamps, status, and final reconciliation inside the owning workspace. Temporary workbooks are removed after processing. **Purge Data** clears import history for that workspace along with conference data.
- The conference name and year identify the import target. An exact repeat with the original workbook, mapping, and metadata reuses the earlier report. To replace a populated edition, choose another edition or delete it first. This also applies to editions imported before import history was available.
- Failed, cancelled, and interrupted runs can be retried with the same workbook. Every importer stage uses one database transaction, so a failure or acknowledged cancellation rolls back that run instead of leaving a partial edition. Cancellation is checked between stages; the currently executing database statement may finish before rollback begins.
- Active progress and the latest stage are stored in PostgreSQL and restored after a browser refresh. If an import worker stops updating its progress for 90 seconds, the next status check marks the run interrupted. Upload the workbook again to retry it.
- The completed report reconciles stored papers, participants, author links, assignments, bids, conflicts, reviews, comments, and metareviews. For every other sheet it lists the populated rows that were not imported and the repeated rows that were ignored. Author rows additionally report new links, duplicates, and skips by reason. Recent runs, including the reason for a failure, remain visible in the upload drawer.
- **Review counts.** The report counts every stored review record and splits the total into current reviews, superseded reviews, and current reviews on papers marked deleted. Compare, Shared conferences, and the dashboard count current reviews only. In the anonymized export below, 207 stored records are 174 current and 33 superseded reviews.
- **Repeated rows.** The preview lists a repeated submission number as an excluded row. A repeated author link, committee member, assignment, bid, conflict, or topic is ignored after its first valid row. ConfQual stores one metareview per paper, so further metareviews for that paper are counted as repeated. Rows in `Reviews`, `Superseded reviews`, and `Comments` are all stored, including repeats, so remove repeated reviews from the workbook before importing.
- **Empty rows.** Formatted rows without any value are ignored. They are not counted as skipped data. An Authors sheet with only empty rows adds no author links, and the report says so.
- If a sheet holds a number, date, or text that cannot be stored, the import fails, names the sheet, and saves no conference data.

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

The optional `Deleted` header can be in any column. Values of `✔`, `yes`, `true`, or `1` mark the paper deleted. Keep other columns in the listed positions when renaming headers. Required headers must be present in row 1. Data rows need a positive integer submission number and a nonblank title. Invalid rows are skipped, and the sheet must contain at least one usable submission. Use the same submission number in every sheet that references the paper. Blank or whitespace-only date cells are stored as missing timestamps.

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

Use the same person number for the same person across the workbook. Guided preview flags author rows when the same number identifies a different person in Program committee, and warns when the workbook has no author details. Correct the workbook and preview it again to keep those links, or explicitly confirm importing without the excluded rows.

The upload screen and completed import-status response show checked rows, new and duplicate links, and skip counts by reason. In the response, `rows` includes empty rows and `blankRow` counts them. The preview shows excluded submission rows, and server logs record their count.

## Other supported sheets

These sheets are optional. Rows that reference missing papers or people are skipped and counted per sheet in the import report.

| Type | Recognized names / primary sheet | Main columns for the documented layout |
| --- | --- | --- |
| Program committee | `Program committee` | A–G: member number, person number, first name, last name, email, country, affiliation. Recognized headers select the column. Role is read from the `Role` header or column H by default. |
| Assignments | `Assignments`, `Submission assignment`, and variants | A–B: member number, submission number |
| Bids | Paper bidding / Paper bids / Bids / Bid / bidding variants | A–C: member number, submission number, bid |
| Conflicts | `Conflicts of interest`, `Conflicts`, and variants | A–B: member number, submission number |
| Reviews | `Reviews` and `Superseded reviews` | B–I: submission number, member number, member name, review number, version, text, scores, total score. N–P: date, time, attachment |
| Comments | `Comments` | A, B, D–F: submission number, member number, comment, date, time |
| Meta-reviews | Metareviews / Meta reviews / Metareview variants | Headers: submission #, member #, recommendation, text, date, time |
| PC topics | PC topics / PC Topics / pc_topics / Reviewer topics | A and C: member number and topic |
| Submission topics | Submission topics / Submission Topics / submission_topics / Paper topics | A–B: submission number and topic |

Reviews store the score fields from the workbook. The import does not infer a scale from form-definition worksheets.

### Member numbers and person numbers

`Program committee` has two number columns: `#` is the committee member number, and `Person #` identifies the person. The two columns can hold the same values for different people.

- `Member #` in assignments, bids, conflicts, reviews, comments, meta-reviews, and PC topics refers to the committee's `#` column.
- `Person #` in those sheets, author numbers in `Authors`, and `Reviewer Person #` in reviews refer to the committee's `Person #` column.
- A committee sheet with only one of the two columns uses it for both.
- Without a `Program committee` sheet, `Member #` rows cannot be matched and are counted as skipped.
- When a review names a `Reviewer Person #` other than the member's own, that person is stored as the subreviewer.
- If a row's `Member name` shares no word with the committee's name for that number, the number is used and the report counts the row for checking. An export with replaced names can report many such rows.
- Different person numbers in one edition stay different people when emails are hidden, even with the same name. An email address shared by people with different last names is treated as hidden.

## Verified fixtures

The [submission and author tests](backend/tests/easyChairImport.test.mjs), [member number tests](backend/tests/easyChairMemberNumbers.test.mjs), and [related sheet tests](backend/tests/easyChairRelatedSheets.test.mjs) generate XLSX files in a temporary directory and import them into PostgreSQL.

| Workbook | Expected result |
| --- | --- |
| Standard sheets with multilingual text | One paper and two ordered author links, including one corresponding author |
| Renamed submission headers, reordered author columns, and incomplete rows | One paper, two submission rows skipped, one new author link, one duplicate, and four author rows skipped |
| Missing title header, unknown sheet, or zero usable submissions | Import fails with a correction message and no committed edition |
| Committee number columns that overlap but differ, or only one of them | Every related row belongs to the member it names, and author rows to the numbered person |
| Malformed XLSX | Import fails and leaves no conference data |
| Related sheets with linked and unlinked rows | Expected assignments, bids, conflicts, reviews, comments, meta-reviews, and topic links are saved with the correct references. Missing references are skipped. Review score values on different scales are preserved. |

## Limitations

The importer skips optional unrecognized sheets, including workbook form definitions, submission file metadata, and keyphrases. If the submission sheet has another name, rename it to `Submissions` before uploading. Use the preview to select the submission ID and title columns when they differ from the recognized layout. Other fields follow the tables above. ConfQual checks workbook layouts and does not detect EasyChair release versions.

The anonymized EasyChair export had an empty Authors sheet, so author rows are verified with the mock workbook and generated fixtures only. Without author rows, papers have no authors, and reviewers who are also authors cannot be recognised. The preview, the import report, the dashboard, Shared conferences and import readiness then warn that author conflicts could not be checked, with the number of papers, for as long as authors are missing.

Editions imported before `Member #` was matched to the committee's `#` can hold related rows under the wrong person. Uploading the same workbook again returns the earlier report. To correct such an edition, delete it and import the workbook again. Deleting an edition also deletes the work stored with it.

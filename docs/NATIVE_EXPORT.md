# Conference export format

The lead chair can download a published conference from **Analytics, archive and export**.
The file is a plain tar archive that any tar tool opens. Its format name is
`confqual-native-export` and this page describes version 1.

## Contents

| Path | Content |
|---|---|
| `data/<table>.json` | One JSON array of rows per table |
| `data/published_program.json` | The published program, if there is one |
| `files/<id>.pdf` | The current PDF of each exported submission and every camera-ready version |
| `manifest.json` | Description of everything above, always written last |

An export without a manifest stopped early and is not valid.

## Manifest

- `format`, `version`, `exported_at` (UTC), `exported_by` (account ID) and
  `conference` (`draft_id`, `name`, `year`) record where the export comes from.
- `tables`: `name`, `path`, `bytes`, `sha256`, `rows`, `key` (the columns that
  identify a row, empty for the single row of `native_registration_setting`) and
  `references` (`column` holds the `key` of a row in `table`).
- `files`: `path`, `bytes`, `sha256`, `id`, `submission_id` and `source`.
  `native_submission_revision.file_id` points to files whose `source` is
  `native_submission_file`. `native_camera_ready.id` points to the others.
- `program`: `path`, `bytes` and `sha256`, or null.
- `omissions`: the number of submissions left out, the reason, and
  `tables_not_exported`, which names every other native table in the database.

Column names are those of the database tables in `database/migrations/`. Times
are UTC in ISO 8601. `native_import_continuation` holds the IDs of the imported
edition and paper that a submission continues.

### Tables

| Area | Tables |
|---|---|
| Conference and tracks | `conference_publication`, `draft_track_policy` |
| People | `native_chair_invitation`, `native_author_invitation`, `native_reviewer_invitation`, `native_reviewer_appointment` |
| Papers | `native_submission`, `native_submission_revision` (latest version only), `native_import_continuation` |
| Reviews | `native_review_assignment`, `native_submitted_review` (a view: the latest submitted version) |
| Subreviewers | `native_delegation_policy` (limits per track), `native_review_delegation` (each request, its status, and the text the subreviewer contributed) |
| Decisions | `native_decision` (every version, with the private rationale), `native_decision_release` |
| Program and files | `native_program_room`, `native_program_session`, `native_program_slot`, `native_camera_ready` |
| Registration | `native_registration_setting`, `native_registration` |
| Archive | `native_conference_archive` |

`backend/services/nativeExport.js` lists the exact columns. The file is
confidential: it names reviewers and holds their comments to chairs.

## What is left out

The export never holds more than the lead chair can already open in the app.

- **The lead chair's own conflicts.** Papers they have a conflict of interest
  with, or that they still have to review themselves, are left out with their files, assignments, reviews, decisions and
  program entries. The manifest gives only the number of papers left out. The
  published program is included as everyone in the conference sees it, so it can
  name such a paper. A complete copy needs the operator's database backup.
- Withdrawn papers and earlier versions of a paper.
- Authors of an anonymous track, until the acceptance of their paper is
  released. After that the export has the submitting author's email and the
  coauthors' names.
- The email addresses chairs have signed in with (`native_chair_address`), which the app
  keeps to find conflicts of interest.
- Discussions between chairs and reviewers, author responses, meta-reviews, and the
  dates of those stages.
- Deadline extensions and review deadlines. `draft_track_policy.deadline` is the
  deadline first published, not a later one. Whether the lead chair extended one despite
  a conflict is recorded in the database only.
- Bids, and notifications waiting to be sent.
- Reviewers' unsaved or unsubmitted drafts, earlier versions of a review,
  conflict declarations, coauthor account links, activation codes and
  authentication data.

This is a record for people and other tools. ConfQual cannot import it, and it
does not replace a database backup.

## Check an export

```sh
node backend/scripts/verifyNativeExport.js conference-export-2028.tar
```

The script needs only Node.js. It checks the format, every checksum, that no file
is missing or added, the row counts, and that references resolve. Checksums find
damage. They do not prove who made the file, because the manifest is not signed.

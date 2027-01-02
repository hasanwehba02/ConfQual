# Changelog

Changes that matter to users of ConfQual, newest first, in the style of [Keep a Changelog](https://keepachangelog.com/). There are no version numbers, so entries are grouped by date. ConfQual has been tested only with synthetic and anonymized data and is not yet in production use.

"Unreleased" entries are not on the `main` branch yet. See the [system architecture](docs/ARCHITECTURE.md) for how the current features work.

## Unreleased: 2026-12-28 to 2026-12-29

### Added

- Anyone can sign up. New accounts see nothing until a chair invites them or gives them a submission link, and can ask for permission to run conferences.
- Invitations to chairs, reviewers, subreviewers and authors are sent by email. Nobody needs a one-time code any more.
- Create a conference from nothing in three steps. Chairs choose whether reviewers see the authors, give the deadline in any time zone, and can stop and continue later. Invited demos are optional.
- Chairs can email reviewers who still owe reviews, by hand or automatically some days before the deadline. They see the recipients and the text first. The email names no paper.
- People who only want analytics start with the upload and land on the dashboard. Nothing else has to be set up.
- An imported conference can later be set up in ConfQual under its own name, without importing again, and all its authors can be nominated at once.
- A warning to the author when the file properties of a PDF on a blind track seem to name someone.
- Hints before a review is submitted, for example when it is very short. Chairs set the limits and see the same hints. They never block a review.
- Reviewers can tell the chairs which AI tools they used for a review.
- Chairs can resolve imported conflicts of interest that name nobody: one chair names the person or says that nobody is meant, and a second chair confirms it. Answers are logged and can be undone.
- Conferences run in ConfQual can be shown in the analytics, with the same charts as imported ones. Only their chairs can see them.
- An AI-use policy that everyone accepts once, when creating an account. It is asked again only if the text changes.
- Import from CSV files, one for each sheet, with the same preview and report as an Excel workbook.
- An empty Excel template for conferences without an export.
- A sample conference with made-up data, to try ConfQual without an export. It is separate from real data and can be reset.
- A warning when imported papers have no author data, because author conflicts cannot then be checked.
- Running a published conference: review forms and deadlines, reviewer capacity, expertise and bidding, and assignment suggestions that show bid and expertise.
- Subreviewers, proposed by a reviewer and approved by a chair.
- Discussion, author responses, meta-reviews, decisions and explicit release to authors.
- Program, camera-ready files, registration, archive and export.
- Submission deadline extensions.
- An upgrade script for the database.
- Import reports that explain what was counted and skipped.

### Changed

- Every account is protected with an authenticator app, which people set up themselves.
- Conferences are no longer listed for every author. Chairs give authors a link.
- The code is no longer under the MIT license. It is public for viewing only, and all rights are reserved.
- Uploading a conference opens in the same kind of window as creating one.
- Signing in and creating an account are two sides of one switch.
- Pages open faster: the dashboard waits for far fewer database round trips, and page files are kept by the browser until the next release.
- Uploads, PDF reports and reminder emails have limits, so one account or conference cannot slow down the others.
- The request limit now counts each sign-in instead of each network address, so many people at one university can work at the same time.
- The dashboard, alerts and other analytics load several times faster when the database is on another server, and pages are about seven times smaller to download.
- During discussion, reviewers can read the other reviewers' scores and comments, once their own review is submitted.
- A chair who reviews on a track can no longer open its discussion; another chair does.
- The coverage score uses the edition's own number of reviewers per paper instead of always 3.
- Only chairs can read notes. Viewers and support operators no longer see them, on screen or in reports.
- A verified session is kept when the browser tab is reloaded.
- Analytics no longer draw conclusions from very small samples.
- Screens use consistent wording and layout and work with a keyboard and assistive tools.
- Smaller container image that runs as a non-root user and stops cleanly.
- Suggestions and database connections stay responsive under load.

### Fixed

- With hidden names turned on, reviewer names no longer appear in conflict alerts and expertise mismatches, and a request can no longer switch the setting off for itself.
- An import can no longer be mixed into the analytics of a conference run in ConfQual.
- The header shows the name of a conference that has no short name, instead of only its year.
- The dashboard no longer hangs right after an import into a database that already holds other conferences.
- PDF reports work again in the read-only container with current Chromium versions.
- The warning about missing authors says that an imported edition must be deleted before importing again.
- Opening an alert lists every paper it names, including papers with fewer than two reviews.
- Fewer interrupted requests when the application runs behind a reverse proxy.
- Deleting a conference right after its import no longer collides with the background text analysis.
- The conflict alert also reports reviews written despite a declared conflict when no assignment was recorded.
- The dashboard counts subreviewers, and the reviewer list no longer shows people who are only authors.
- Imported reviews and conflicts are attached to the right people. Editions imported earlier need to be deleted and imported again.
- Reviewer data, notes, settings and invitations stay on the selected conference and edition.
- Invitations show their conference.

### Security

- Chairs who also review gain no advantage: they submit their own review before reading others, and submitted reviews change only while discussion is open.
- Papers with unresolved imported conflicts are held, and gaps around conflict, decision, review and invitation rules are closed.
- Uploaded workbooks are stored in a folder private to the application.

## Unreleased: 2026-11-30 to 2026-12-27

### Added

- Conference setup with a research track and an invited demo track, author invitations, submissions with PDFs, and coauthor claims.
- Assisting chairs, reviewer invitations and manual assignment.
- Continuing an imported edition in the application.
- Invitation-based sign-in with self-service MFA, activation codes and operator tools.
- Conference members with their own roles.
- Chairs can revoke reviewer access.

### Changed

- Imports report reconciled totals, and analytics show when data is not available instead of estimating it.

### Security

- Invitations sent before a removal, revocation or role change no longer work.
- Activation is bound to one session, and account recovery gaps are closed.
- Vulnerable dependencies updated.

## 2026-11-19 to 2026-11-28

### Added

- Guided import with preview and reusable column mappings.
- Password recovery and MFA for privileged users.
- Scoped, temporary, read-only support access.

### Fixed

- The import preview flags author numbers that conflict with the committee sheet.

## 2026-10-02 to 2026-11-08

### Added

- Sign-in and separate workspaces.
- Heroku deployment support.

### Changed

- Sentiment analysis uses a bundled local MiniLM model.

### Fixed

- Reviewer PDF export in hosted environments.

### Security

- Private conference data is better protected, and dependencies are hardened.

## 2026-08-20 to 2026-09-13

### Added

- Conference series with annual editions, edition configuration, and notes shared across editions.
- Score normalization and reviewer bias labels.
- Reviewer report as a PDF.
- Saved views, email drafts, sortable columns, combined filters and configurable alert thresholds.
- Local model for review sentiment, replacing a word-score library.

### Changed

- Tables, sorting, tooltips and settings reworked after supervisor feedback.
- Faster imports.

### Fixed

- Sub-reviewer handling, sentiment mismatch alerts, metrics and flexible sheet names.

## 2026-07-04 to 2026-08-18

### Added

- Import of submissions, committee, authors, assignments, bids, conflicts, reviews, comments, meta-reviews and topics.
- Quality dashboard, anonymization and sentiment analysis.
- Several conferences side by side, with editing and deletion.

### Fixed

- Metric calculations, imports and interface errors.

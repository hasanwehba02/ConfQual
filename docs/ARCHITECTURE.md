# ConfQual System Architecture

ConfQual is a private web application for academic conference chairs, reviewers and authors. It does two related jobs:

- **Analytics** on peer-review data, imported from workbooks or written in the application: reviewer calibration, score spread, conflicts, topic expertise, discussion activity and comparison across editions.
- **Running a conference** in the application: tracks, submissions, reviewing, decisions, the program, camera-ready files, registration, archive and export.

It has been tested only with synthetic and anonymized data. It is not yet in production use.

Related documents: [changelog](../CHANGELOG.md), [import format](../IMPORT_FORMATS.md), [running in a container](CONTAINER.md), [conference export format](NATIVE_EXPORT.md), [removing someone's conference access](REMOVING_CONFERENCE_ACCESS.md).

---

## 1. System Overview & Problem Context

Peer-review systems manage submissions, assignments and reviews, but chairs usually have to export spreadsheets to answer questions such as:

- Are some reviewers consistently harsher or more lenient than their peers?
- Did papers with very different scores receive any discussion?
- Were papers reviewed by people whose declared topics do not match?
- Do review texts contradict the scores given with them?

A chair uploads an exported workbook and reads the answers in a browser. A lead chair can then continue an imported conference in the application, or run a new one from the start.

---

## 2. High-Level Architecture

A Node.js and Express 5 backend, a PostgreSQL database, an in-process ONNX model for text classification, and a JavaScript frontend without a framework. Supabase Auth holds identities, sessions and MFA factors.

### 2.1 Context Diagram

```mermaid
C4Context
    title System Context

    Person(chair, "Chair", "Imports review data, runs a conference, inspects analytics.")
    Person(member, "Reviewer, author, attendee", "Submits, reviews, reads decisions and the program.")
    System(confqual, "ConfQual", "Private web application for conference management and quality analytics.")
    System_Ext(previous, "Previous system", "Exports multi-sheet .xlsx review data.")
    System_Ext(postgres, "PostgreSQL", "Stores conference data, files, notes and audit records.")
    System_Ext(auth, "Supabase Auth", "Stores identities, sessions and MFA factors.")

    Rel(chair, previous, "Downloads an export", "HTTPS")
    Rel(chair, confqual, "Uploads workbooks and manages conferences", "HTTPS")
    Rel(member, confqual, "Uses conference pages", "HTTPS")
    Rel(chair, auth, "Signs in and verifies MFA", "HTTPS")
    Rel(member, auth, "Signs in", "HTTPS")
    Rel(confqual, auth, "Verifies the token and the active session", "HTTPS")
    Rel(confqual, postgres, "Reads and writes records", "node-postgres")
```

### 2.2 Container Diagram

```mermaid
C4Container
    title Container Diagram

    Person(user, "Signed-in user")

    Container_Boundary(app, "ConfQual Application") {
        Container(spa, "Frontend UI", "ES modules, CSS, Chart.js", "Dashboards, tables, drawers and conference dialogs.")
        Container(server, "Backend Server", "Node.js, Express 5", "REST API, workbook import, access checks, rate limiting.")
        Container(nlp, "Sentiment Engine", "@huggingface/transformers", "Bundled quantized MiniLM model on the CPU.")
        Container(pdf, "PDF Generator", "Puppeteer, Chromium", "Renders reviewer reports from HTML.")
    }

    ContainerDb(db, "Database", "PostgreSQL", "Conference records, uploaded PDFs, notes, audit.")

    Rel(user, spa, "Uses", "HTTPS")
    Rel(spa, server, "Reads and changes data", "JSON, multipart")
    Rel(server, nlp, "Scores review text", "In process")
    Rel(server, pdf, "Renders a report", "DevTools protocol")
    Rel(server, db, "Parameterized queries and transactions", "pg pool")
```

### 2.3 Request Path

`backend/server.js` starts the application built in `backend/app.js`. Requests pass through:

1. **Security headers** (Helmet): a content security policy that allows scripts only from the application itself, connections only to the application and the Supabase origin, and no framing.
2. **Limits**: 500 API requests per sign-in token per 15 minutes, so that people who share a university's address do not use up each other's limit. An address is stopped only after 500 refused sign-ins or 100,000 requests in that time. A verified account has 1,500 requests in the same time, whatever its tokens. An account can upload two papers at once and the server twelve, two PDF reports are rendered at once, and a paper keeps at most 50 file versions. Also 1 MB JSON bodies, and `Cache-Control: no-store` on API responses. A forwarding proxy is trusted only if it is configured (`CONFQUAL_TRUST_PROXY`, or one hop on Heroku).
3. **Authentication**: the bearer token is verified, then Supabase's user endpoint confirms that the session is still active. Requests that arrive together with the same token share one check; nothing is remembered afterwards. A provider outage gives 503, not 401, so browsers keep their session.
4. **Scope**: workspace routes resolve the user's workspace; conference routes check the user's grant for that conference.
5. **MFA** where the role requires it (section 4.3).

Route modules in `backend/routes/` call controllers, services, repositories and SQL. Most conference-management routes keep their SQL in the route module and share rules through `backend/services/`.

**Sample conference.** A workspace administrator or chair can open a made-up conference with two editions. `services/sampleConference.js` generates workbooks from fixed lists, imports them with the normal importer into a workspace marked with `sample_for`, and deletes that workspace on reset or removal. The workspace has no members, so nothing lists it. A browser tab asks for it with the `x-confqual-sample` header, after the usual access checks, and can only reach the caller's own. Nobody is an administrator in it and imports are refused, so that real data cannot end up there.

**Speed.** The database is usually a network round trip away, so the application keeps the number of messages low. The transaction, the role and workspace of a query, and the query itself are sent together. If the scope fails, the transaction is aborted and PostgreSQL refuses the query, so it never runs without its workspace (`tests/scopePipeline.test.mjs`). Alerts that have not changed are not saved again; their "last seen" time can be up to an hour old. While an analytics page is put together, a read that repeats goes to the database once; this memory belongs to one request, is emptied by any write and ends with the response. A dashboard is kept for up to 60 seconds in the memory of the server process. Pages, scripts and analytics answers are compressed; answers of the sign-in and conference access routes are not, because they can contain codes. Browsers keep library files for a day.

**Page files.** In production `routes/pageRoutes.js` names every script, style and library by release (`/v/<hash>/…`), so browsers keep them until the next release, and lists all scripts in the page so that they load at once.

**Health route.** `GET /health` needs no sign-in and answers `ok` (200) or `unavailable` (503) depending on whether the database answers within two seconds. All callers share one check, cached for five seconds. It says nothing about sign-in.

**Container.** The [`Dockerfile`](../Dockerfile) builds on Node 24 with Debian's Chromium, runs as a non-root user under `dumb-init`, and does not change the database schema. On SIGTERM the server finishes accepted requests for up to 8 seconds. See [running in a container](CONTAINER.md).

---

## 3. Data Privacy & Local Text Processing

Review text, identities and submissions are confidential.

1. **No external analytics or AI services.** The browser and the backend contact the configured Supabase Auth service for sign-in, session checks, MFA and password reset. That service may be hosted externally. Conference data is stored in the PostgreSQL database named in `DATABASE_URL`.
2. **Reminders, invitations and access answers are the only emails.** They are off until an operator sets `BREVO_API_KEY`, `EMAIL_FROM` and `APP_URL`. Brevo, in the EU, then receives the person's address, the conference name and year, their role, and for reminders how many reviews are due and when. No email names a paper, and all are plain text. ConfQual does not email decisions: chairs tell authors to sign in, and decision notices are queued in the database but not delivered. Sign-in and recovery email comes from Supabase Auth.
3. **Anonymization setting.** When a workspace turns it on, analytics responses replace reviewer and sub-reviewer names and email addresses before they reach the browser, and custom submission fields are omitted. If the setting cannot be read, the application anonymizes.
4. **Local sentiment model.** Review text is scored in the application process with the bundled quantized `philschmid/MiniLM-L6-H384-uncased-sst2` model on ONNX Runtime. Loading remote models is disabled. `SENTIMENT_ANALYSIS_MODE=rules` replaces the model with a word list, which is also the fallback if the model fails.

```mermaid
flowchart LR
    A["Raw review text"] --> B["Section extractor"]
    B --> C["MiniLM on ONNX Runtime, or word-list rules"]
    C --> D["Score from -10 to +10"]
    D --> E["Compare with the numeric score"]
    E --> F["Mismatch alert for the chair"]
```

The extractor takes the evaluation section of a review where it can find one. The classifier's confidence becomes a score from -10 to +10. A review is listed as a mismatch when its numeric score is below 0 and the text score is at least +6, or the numeric score is above 1 and the text score is at most -6; chairs can change the threshold of 6. The result is a heuristic for a chair to check, not a judgement of review quality. It runs after an import, records which method produced each score, and can be turned off or retried per edition.

---

## 4. Workspaces, Conferences and Roles

### 4.1 Structure

- A **workspace** isolates one organisation's imported data, notes and settings.
- A **conference series** groups annual **editions**. Imported data belongs to an edition. A conference run in the application gets an edition when its lead chair shows it in the analytics (section 7.1).
- A **conference setup** (a draft) is how a workspace administrator creates a conference in the application, in three saved steps (`newConference.js`): name, short name, year and contact, with website, place and dates optional; the submission deadline in a chosen time zone and the kind of review; and a check before submissions open. Opening fixes the name, the year and up to two **tracks**; the other details can still change:

| Track | Admission | What is submitted | Reviewers see authors |
| :--- | :--- | :--- | :--- |
| Research Papers | open | title, abstract, coauthors and a PDF | no, unless the chair chose single-blind |
| Invited Demos (off unless chosen) | by invitation | title, abstract and coauthors | yes |

Each track has a deadline in a named time zone. The demo deadline must be later than the research deadline. Published policies do not change; a chair can only move a deadline later, and every extension is kept. It is refused once decisions on the track are released or while author responses are open.

### 4.2 Roles

| Role | How it is granted | What it may do |
| :--- | :--- | :--- |
| Workspace `admin` | provisioned by an operator | Imports and analytics, delete conferences, purge data, manage support access, create conference setups, claim the lead chair role of an imported conference |
| Workspace `chair` | workspace membership | Imports, analytics, notes, alert rules, settings and the action queue |
| Workspace `viewer` | workspace membership | Read analytics, without the chairs' notes |
| Lead chair | the workspace administrator who owns a setup, or claims an imported conference | Everything a chair does, plus track policies and publication, assisting-chair and author invitations, conference members, import continuation, archive, reopen and export |
| Assisting chair | invitation by the lead chair | Reviewer invitations, assignment, reviews, subreviewers, discussion, decisions and release, program, camera-ready list, registration settings |
| Conference member (`chair`, `viewer`) | invitation to an imported conference | View its editions and papers. A `chair` member can also import into it and use its action queue |
| Reviewer | invitation for one track | State availability, capacity and expertise, bid, open assigned papers, review, discuss, ask for a subreviewer, report a conflict |
| Subreviewer | proposed by a reviewer, approved by a chair | Read one paper and write a contribution for that reviewer |
| Author | by submitting; demo authors need an invitation | Submit, revise, withdraw, respond to reviews, read released decisions, upload camera-ready files |
| Coauthor | listed by the author, then claimed by that account | Read the latest version of the paper and its released decision |
| Attendee | a person who already belongs to the conference (chair, reviewer, author, coauthor or invited author) registers while registration is open and below capacity | Register, cancel, read the published program |
| Support | time-limited grant from a workspace administrator | Read-only analytics and settings within its scopes; every access is recorded |

Chairs cannot see a paper they have a conflict with, whatever their role.

### 4.3 Sign-in, MFA and Activation

Anyone can create an account; that grants no role, shows no conference and cannot create one. Someone who wants to run conferences sends an access request (`routes/accessRequestRoutes.js`). The operators named in `CONFQUAL_OPERATORS` approve it, which creates an empty workspace. Authors open the **submission link** of a conference, which their chair gives them; before that the conference is not listed for them (`native_conference_author`). Every account accepts the **AI-use policy** once: at registration, or at the next sign-in if it is older. The text and its version are in `backend/services/aiUsePolicy.js`, acceptances in `ai_use_policy_acceptance`. Raising the version asks everyone again. The page asks before it opens anything; the API itself does not refuse an account that has not accepted. Invitations are matched to the account's **verified** email address. Invitations expire after seven days (author invitations no later than the track deadline) and can be revoked.

A second factor (TOTP) is required for **every account**. Apart from accepting the policy and setting up the authenticator, no signed-in route answers without it. The server checks that the current session was verified with the exact factor approved for the account.

People set up their first authenticator themselves: a confirmed address and the current session are enough (`POST /api/auth/activation/start`). An account that ever had an authenticator cannot do that again, so that somebody who takes over a mailbox cannot replace it; an operator has to restore it. A customer's support grant comes with a single-use **activation code**, which also works for a first authenticator, and every use of the grant needs its secret token.

**Invitations** are emailed when the email service is set up (`services/invitationEmails.js`). The email holds no secret, because only an account with that confirmed address can accept. The chair sees whether the email was sent, and an invitation never fails because of email. Operators can also approve and recover factors with `./operator` or `backend/scripts/manageTrustedAuth.js`. The browser keeps a session in the tab's `sessionStorage`.

---

## 5. Data Model & Database Schema

Two groups of tables share the database: the **analytics tables** filled by imports, and the **native tables** used by conferences run in the application.

### 5.1 Entity Relationships

Imported data:

```mermaid
erDiagram
    CONFERENCE_SERIES ||--o{ EDITION : "has"
    EDITION ||--o{ PARTICIPANT : "enrolls"
    RESEARCHER ||--o{ PARTICIPANT : "appears as"

    EDITION ||--o{ PAPER : "receives"
    EDITION ||--o| CONFIGURATION_INFORMATION : "configured by"
    EDITION ||--o{ ALERT_RULE : "governed by"

    PARTICIPANT ||--o| EVALUATOR : "is"
    PARTICIPANT ||--o| AUTHOR_PARTICIPANT : "is"
    PARTICIPANT ||--o| SC_CHAIR : "is"

    PAPER ||--o{ PAPER_AUTHOR_NEW : "has authors"
    PARTICIPANT ||--o{ PAPER_AUTHOR_NEW : "writes"
    PAPER ||--o{ REVIEW : "evaluated in"
    PARTICIPANT ||--o{ REVIEW : "writes"
    PAPER ||--o{ CONFLICT : "has"
    PARTICIPANT ||--o{ CONFLICT : "declares"
    PAPER ||--o{ COMMENT : "discussed in"
```

Native conferences:

```mermaid
erDiagram
    CONFERENCE_DRAFT ||--o{ DRAFT_TRACK_POLICY : "versions"
    CONFERENCE_DRAFT ||--o| CONFERENCE_PUBLICATION : "published as"
    CONFERENCE_DRAFT ||--o{ NATIVE_SUBMISSION : "receives"
    NATIVE_SUBMISSION ||--o{ NATIVE_SUBMISSION_REVISION : "versions"
    CONFERENCE_DRAFT ||--o{ NATIVE_REVIEWER_APPOINTMENT : "appoints"
    NATIVE_REVIEWER_APPOINTMENT ||--o{ NATIVE_REVIEW_ASSIGNMENT : "holds"
    NATIVE_SUBMISSION ||--o{ NATIVE_REVIEW_ASSIGNMENT : "assigned in"
    NATIVE_REVIEW_ASSIGNMENT ||--o| NATIVE_REVIEW : "answered by"
    NATIVE_REVIEW ||--o{ NATIVE_REVIEW_REVISION : "versions"
    NATIVE_SUBMISSION ||--o{ NATIVE_DECISION : "versions"
    NATIVE_DECISION ||--o| NATIVE_DECISION_RELEASE : "released as"
```

### 5.2 Analytics Tables

| Purpose | Tables |
| :--- | :--- |
| Series, editions, people | `conference_series`, `edition`, `researcher`, `anonymised_researcher`, `participant`, `author_participant`, `evaluator`, `sc_chair` |
| Papers and reviewing | `paper`, `paper_author_new`, `topic`, `paper_topic`, `participant_topic`, `assignment`, `bid`, `conflict`, `person_conflict`, `review`, `comment`, `meta_review` |
| Configuration | `configuration_information`, `alert_rule`, `alert_rule_change`, `settings` |
| Import | `import_run`, `saved_import_mapping`, `submission_custom_field` |
| Follow-up and analysis | `alert_occurrence`, `alert_occurrence_event`, `edition_sentiment` |
| Notes | `note` with one link table per target: conference, edition, topic, author, paper, researcher, participant, assignment, review, comment and decision |

- `paper.decision_category` is normalized to `accept`, `reject`, `desk_reject`, `withdrawn` or `no decision`.
- `paper_author_new` keeps author order.
- Conference notes belong to the series and show in every edition, also after an edition is deleted. Edition notes belong to one edition. Only workspace administrators and chairs can read notes; viewers and support operators get none, on screen or in PDF reports.
- Papers marked deleted in the workbook stay stored and are left out of analytics.
- The conflict alert covers assignments and current reviews, one alert per person and paper. Subreviewers are counted from the reviews they wrote. The reviewer list holds committee members, subreviewers, and people with an assignment or a review.

### 5.3 Native Tables

| Purpose | Tables |
| :--- | :--- |
| Conference access | `conference_member`, `conference_member_change`, `conference_invitation` |
| Setup and publication | `conference_draft`, `draft_track_policy`, `conference_publication`, `native_deadline_extension` |
| Chairs and authors | `native_chair_invitation`, `native_chair_address`, `native_author_invitation` |
| Submissions | `native_submission`, `native_submission_revision`, `native_submission_file`, `native_submission_coauthor`, `native_submission_conflict` |
| Import continuation | `native_import_continuation` |
| Reviewers and reviews | `native_reviewer_invitation`, `native_reviewer_appointment`, `native_review_assignment`, `native_review`, `native_review_revision`, `native_review_deadline`, `native_review_bidding`, `native_review_bid`, `native_possible_conflict` |
| Subreviewers | `native_delegation_policy`, `native_review_delegation` |
| Discussion and decisions | `native_stage_window`, `native_stage_entry`, `native_discussion_message`, `native_decision`, `native_decision_release`, `native_notification_outbox` |
| Program and operations | `native_program_room`, `native_program_session`, `native_program_slot`, `native_program_publication`, `native_camera_ready`, `native_registration_setting`, `native_registration`, `native_conference_archive` |
| Activation and support | `trusted_activation_proof`, `trusted_user_factor`, `support_grant`, `support_access_audit` |

Uploaded PDFs are stored in the database.

### 5.4 Isolation, Row-Level Security and the Archive Trigger

- **Workspace isolation.** Workspace requests run as the restricted role `confqual_app` with the workspace ID set for the transaction. Row-level security policies on the workspace tables limit every read and write to that workspace. Support requests also run in a read-only transaction.
- **Hidden editions.** An edition made from a conference run in the application is readable only by the chairs of that conference. Before an analytics request reads anything, the backend works out which editions this person may not read and passes them to the transaction. A restrictive policy on every table with an edition column leaves them out of all reads, so every chart, list, export and report follows the same rule.
- **Private tables.** Tables added for conference access and native conferences use forced row-level security without policies, so `confqual_app` cannot read them. The backend reaches them with the base database role, which must be able to bypass row-level security, and checks the user's grant in each query. Supabase Data API roles have no access.
- **Archive.** While a conference is archived, the trigger `refuse_archived_write` rejects inserts, updates and deletes on its native rows. The one exception keeps the conflict record of an imported paper whose source is being deleted. Reopening removes the restriction and keeps the archive history.

### 5.5 Migrations

`database/migrate.sh new` installs `database/confqual_schema.sql` and every migration into an empty database; `database/migrate.sh NNN` upgrades from migration `NNN`. Each migration is one transaction. The database does not record which migrations it has.

| Migration | Adds |
| :--- | :--- |
| 001 | Workspaces, membership, row-level security |
| 002, 003 | Support grants and an audit trail that survives deletion |
| 004 | Removes Supabase Data API access |
| 005 to 007 | Saved import mappings, custom submission fields, import runs |
| 008, 009 | Chair action queue, per-edition sentiment |
| 010 to 012 | Conference members, change history, invitations |
| 013 to 016 | Conference setup, track policies and publication |
| 017, 018 | Author invitations, submissions |
| 019, 020 | Assisting chairs and declared conflicts, import continuation |
| 021 to 023 | Reviewers, activation codes and pinned factors, invitation timestamps |
| 024 | Kept and corrected imported conflicts |
| 026 | Deadline extensions |
| 027, 028 | Reviews and bidding; discussion stages and decisions |
| 029, 030 | Program, camera-ready, registration; archive |
| 032, 033, 035, 037 | Indexes for conflict checks and review lookups |
| 034 | Subreviewers |
| 036 | Notes no longer require an edition or author link |
| 040 | Chair address history and the discussion stage |
| 041 | Marker for sample workspaces |
| 042 | Accepted versions of the AI-use policy |
| 043 | Unmatched import rows and the chairs' answers to them |
| 044 | Import runs from CSV files |
| 045 | Editions made from conferences run in the application, and the rule that hides them |
| 046 | AI tools reported with a review; limits for review hints |
| 047 | Review reminder emails and the days before the deadline on which they are sent |
| 048 | Details of a conference, papers whose reviewers see the authors, and demos as a choice |
| 049 | Own authenticator setup, submission links of authors, and access requests |

Numbers 025, 031, 038 and 039 are not used.

---

## 6. Import and Continuation

### 6.1 Workbook Import

The [import format](../IMPORT_FORMATS.md) is the full contract.

1. **Preview** (`preview-import`) checks the `.xlsx` file or the `.csv` files and shows the column mapping, samples and excluded rows without writing anything. A mapping can be saved and reused. Up to 16 extra submission columns can be imported as custom fields.
2. **Process** (`process-conference`) checks the mapping again, requires an acknowledgement if rows will be excluded, and returns `202` with an import ID and a status URL.
3. The importer streams the sheets and writes everything in **one transaction**. A failure or cancellation leaves no partial edition.
4. Sentiment scoring starts after the commit.

- **CSV files.** `middleware/workbookUpload.js` combines the CSV files of one upload into a single temporary file, one named sheet per CSV, in a fixed order. `importer/csvWorkbook.js` turns it into an in-memory workbook under the same limits, so mapping, importers, repeat detection and the report are shared with `.xlsx`. Text that is not UTF-8, unknown file names and dates with an unclear day and month are refused. The import run records the format as `csv`.
- **Member numbers.** `Program committee` has two number columns. `Member #` in other sheets means the committee's `#` column, and `Person #` means the `Person #` column. They can hold the same values for different people.
- **Deleted papers** are recognised by the optional `Deleted` column and reported separately from current data.
- **Skipped rows.** The report shows stored totals and, for every sheet, the populated rows that were not imported and repeated rows that were ignored. Author rows are counted by skip reason. Rows naming a member whose name does not match the committee sheet are counted for checking.
- **No author data.** When imported papers have no authors, the import warns that author conflicts could not be checked.
- **Repeats.** Uploading the same workbook with the same mapping and metadata returns the earlier report. A populated edition is not overwritten by a different workbook. A run that stops reporting progress for 90 seconds is marked interrupted and can be retried.

Each application process handles one workbook at a time. Temporary files are kept in a directory only the application's account can open and removed after processing.

### 6.2 Continuing an Imported Edition

Analytics need no conference setup: importing an export opens the dashboard directly. While a workspace has no conference setup and its administrator or chair has no chair or reviewer role elsewhere, the page starts with two choices, a new conference or an upload, and the buttons for running a conference are under **More**. This only changes the page (`analyticsOnly` in the sign-in context), not what the person may do.

The same import can become a conference later, without importing again. **Create a new conference** is filled in with the name and year of the open edition. A conference may take the name of an imported one only if that one has an edition of the same year, which it then continues; otherwise publication is refused.

An export holds no abstracts or PDFs, and an imported email address is not proof of an account. A lead chair continues an edition in a published conference of the same workspace:

1. **Readiness** lists the imported papers and what each still lacks.
2. The lead chair **nominates** a paper for a track with its corresponding author's email. The nomination lasts seven days. One button nominates the author of every paper for which the import names exactly one corresponding author; papers with an unnamed conflict or a conflict of the lead chair are skipped.
3. The author signs in with that verified address, submits a complete paper, and **claims** the nomination with it.
4. The lead chair **confirms** the claim. Until then the paper is held: no new reviewer or subreviewer can be assigned to it.

A nomination can be revoked until it is confirmed. Imported conflicts carry over to the new submission.

---

## 7. Running a Conference

| Step | How it works |
| :--- | :--- |
| Submissions | Authors create, revise and withdraw before the deadline. Each save is a new revision with a receipt; a repeated request is not applied twice. PDFs are limited to 10 MiB. |
| Reviewer invitations | A chair invites an email address for one track; the person accepts or declines. Revoking a reviewer is refused while a conflict on the track would make it reveal something. |
| Bidding | A chair opens bidding per track. Reviewers see titles and abstracts and answer `want`, `can` or `avoid`. They also set availability, capacity and expertise. |
| Assignment | Chairs assign one at a time, or preview **suggestions** and apply them. Suggestions exclude known conflicts, fill the papers with the fewest possible reviewers first and give each the least loaded reviewer, within limits the chair sets. Bid and expertise are shown but do not affect the ranking. Applying rechecks every pair and is all or nothing. |
| Reviews | One versioned form: recommendation (-3 to 3), confidence (1 to 5), comments to authors, optional confidential comments to chairs, and optionally which AI tools were used, which only chairs see. Before submitting, the reviewer sees **hints** worked out in the browser (`reviewHints.js`): too few words, a strong score with little explanation, a low confidence the chairs are not told about. Chairs set the limits per track and see the same hints. Hints never block a review and never judge who wrote it. Drafts are private and saved while typing. Chairs can set a deadline per track, extend one assignment and record one reminder per deadline, shown in the reviewer's list. |
| Reminder emails | A chair sees who still owes reviews and the exact text, sends it, or has it sent 1 to 14 days before the deadline. A reviewer gets one email for all reviews due at one time: at most one from a chair and one automatic. Just before sending, `services/reviewReminderEmails.js` checks again that a review is missing, so nothing is sent once reviews are submitted, withdrawn or reassigned, the deadline has moved or passed, or the conference is archived. Emails wait while the provider is down. If it is unclear whether one was sent, it is not sent again. A moved deadline allows a new email after 20 hours at the earliest. At most 250 leave in 24 hours, 150 for one conference. |
| Subreviewers | Off unless a chair turns them on for a track, with limits per reviewer and per paper. A reviewer proposes a person, a chair approves (seven days to accept), and the subreviewer has thirty days to read the paper and submit a contribution. The reviewer remains responsible for the review. |
| Discussion | Chairs open time windows per track for **author responses**, **discussion** and **meta-review**. Reviewers who submitted a review can read the discussion once it opens, with the other reviewers' scores and comments to authors, and post while it is open. They appear to each other by number and never see comments to chairs. A chair who reviews on a track cannot open its discussion; another chair does. |
| Decisions | Chairs record `accept` or `reject` with a message; every change is a new version. |
| Release | Nothing reaches authors until a chair previews and releases a version, one paper or a batch. Authors see the outcome, the message and the comments to authors, without reviewer identities, scores or confidential comments. |
| Program | Chairs manage rooms, sessions and presentation slots of released acceptances, with clash checks, then publish a previewed version that people in the conference can read. |
| Camera-ready | Authors of accepted papers upload versioned PDFs. |
| Registration | Chairs open registration and set a capacity; people who already belong to the conference (chairs, reviewers, authors, coauthors, invited authors) register or cancel. |
| Analytics | The lead chair can show the reviews in the analytics and update them later (section 7.1). |
| Archive and export | The lead chair can make a conference read-only, reopen it, and download a tar [export](NATIVE_EXPORT.md). |

### 7.1 Conferences Run Here in the Analytics

The lead chair opens **Analytics, archive and export** and chooses **Show in analytics**. `services/nativeAnalytics.js` writes the conference as the sheets of an export, in memory, and passes them to the normal importer in one transaction. Every indicator is therefore calculated by the same code as for an import.

| In the conference | In the analytics |
| :--- | :--- |
| Latest version of a paper, in order of first submission | Paper number and title |
| Recommendation, confidence, comments to authors | Total score, scores, review text |
| Released decision | Decision |
| Bid `want`, `can`, `avoid` | `yes`, `maybe`, `no` |
| Active assignments; known conflicts between reviewers and papers | Assignments, conflicts |
| Discussion messages, latest meta-review | Comments, metareview |
| Approved subreviewer who sent a contribution | Subreviewer of that review |
| Active reviewers and chairs of both tracks | Program committee |

- **What is left out.** A paper is included only if its latest decision is released, it is not withdrawn, and no chair of the conference has or may have a conflict with it or still has to review it. The lead chair is told how many papers were left out, not why. Review drafts, comments to chairs, decision reasons, author responses and subreviewer texts are never copied.
- **Who can read it.** Only the lead chair and the current assisting chairs, and only if they also have access to the workspace. Other administrators, chairs and viewers of the workspace, members of the conference series and support operators do not see that the edition exists. Every request checks this again: a chair who gains a conflict with an included paper loses the whole edition until the lead chair updates it, which leaves that paper out.
- **Authors.** Chairs do not see the authors of the anonymous track, so those appear as "Hidden author" with a number that differs for each paper. Someone who wrote two such papers, or also reviews, is counted more than once in the number of people.
- **Not recorded here.** The application has no paper topics, countries or affiliations, so those indicators stay empty. People without a known name are shown by address.
- **Updating** replaces the records, with their action items, changed decisions, and notes about single papers or people. Thresholds, configuration and general notes stay. It never changes the conference itself, so it also works while the conference is archived.
- **Existing editions.** An imported edition with the same name and year is never replaced; the action is refused. Deleting the edition leaves the conference untouched.

---

## 8. Access Rules

These are enforced on the server.

- **Conflicts.** An account has a conflict with a paper if it submitted it, is listed on any revision as author or coauthor, has a recorded conflict, or matches a conflict of the imported paper behind it. A conflicted chair or reviewer cannot open the paper. Settings that affect a whole track are refused to a chair with a conflict on that track (the lead chair may still extend a deadline if every other chair is conflicted too).
- **Proved addresses.** Conflict checks use every address the account has proved in the conference (accepted invitations, submissions, coauthor claims, subreviewing, registration, chair activity) as well as the current one, so changing the account email does not remove a conflict.
- **Imported conflicts that name nobody.** If an imported conflict, or a paper without authors, cannot be tied to a person, or the imported record was deleted, the continued paper is closed to every chair and reviewer. The import keeps the sheet, row and member number of each such row (`import_unmatched_row`). A chair without a known conflict with that paper sees these places and the submission number, never the paper, and answers who is meant (`import_conflict_answer`). An answer counts only after a second chair confirms it, and a chair it names can neither confirm nor undo it. The paper opens when every gap has an answer, the people named stay excluded, and undoing an answer closes it again. An assisting chair sees an import only once it is tied to their conference by a nomination or an answer of the lead chair. An operator corrects what this cannot: deleted imports, and papers imported before rows were recorded.
- **Pending author claims.** A paper that may continue an imported one cannot receive new assignments until the claim is confirmed or the nomination revoked.
- **Possible conflicts.** A reviewer who reports a certain conflict loses access at once. An uncertain report waits for a chair to confirm or dismiss it, and until then the reviewer cannot be assigned to that paper.
- **Anonymity.** On the research track, reviewers and subreviewers receive no author names or addresses. The PDF is served as the author uploaded it. If its file properties seem to name someone, the author gets a warning (`utils/pdfAuthor.js`); the pages themselves are not checked.
- **Chairs who also review.** They must submit their own review before reading others or deciding the paper. They cannot end their own unsubmitted review or extend their own deadline. A person who could already read a paper's reviews as a chair cannot be assigned to review it.
- **Review locking.** A submitted review can be changed only while the discussion of its track is open. This applies to everyone.
- **Deadlines.** Authors can act only before the submission deadline. Reviews cannot be submitted after the review deadline; the draft is kept. Stages open only after the submission deadline.

---

## 9. Statistical Calculations & Metrics

### 9.1 Quality Scorecard

The dashboard starts four dimensions at 100 and subtracts percentages, with a floor of 0. An edition without papers shows no score.

| Dimension | Deductions |
| :--- | :--- |
| Coverage | share of papers, excluding desk rejections, with fewer reviews than the edition expects (reviewers per paper in its configuration, 3 when not set) |
| Integrity | share of assignments with a conflict, counted three times; plus share of zero topic overlap relative to the number of reviews; at most 100 in total |
| Satisfaction | share of reviewers whose assignments match their positive bids 50% of the time or less |
| Discussion | among papers with a score spread above 1.0: the share missing a metareview, and the share with no comments |

The recorded-data profile reports acceptance rate, reviews per paper, committee countries and topic coverage. It does not infer external conference rankings.

### 9.2 Reviewer Calibration and Normalization

- **Calibration index**: the average difference between a reviewer's score and the mean of the other scores on the same paper, for reviewers with at least three comparable reviews.
- **Bias label**: with $\Delta = \mu_{\text{reviewer}} - \mu_{\text{edition}}$ and at least three reviews, `calibrated` if $|\Delta| \le 0.5$; `lenient` or `strict` (by sign) up to $1.5$; `extreme` above that.
- **Adjusted score**, when a reviewer has at least three reviews with non-zero spread:

$$\text{Adjusted} = \mu_{\text{edition}} + \frac{\text{Score} - \mu_{\text{reviewer}}}{s_{\text{reviewer}}} \times s_{\text{edition}}$$

where $s$ is the sample standard deviation. Otherwise the raw score is kept.

Alert thresholds (score spread, borderline range, review length, calibration deviation and others) are configurable per edition, with a history of changes. Alerts become items in a chair action queue with status, assignee and history.

---

The averages are named sub-queries marked `MATERIALIZED`. Right after an import PostgreSQL has no statistics about the new edition, and without the mark it can recompute them for every row.

## 10. API Reference

All routes are under `/api` and require a bearer token, except `/api/auth/config`. Errors are JSON with an `error` message.

| Router (mount) | Purpose |
| :--- | :--- |
| `authRoutes` (`/auth`) | Public client configuration, the AI-use policy and its acceptance, the signed-in user's context and workspace |
| `activationRoutes` (`/auth/activation`) | Claim an activation code and complete factor approval |
| `supportRoutes` (`/support`) | Create, list and revoke support grants; read the audit log |
| `analyticsRoutes` (`/analytics`) | Dashboard, papers, reviewers, comparison, quality profile, alerts and rules, action queue, notes, configuration, conferences, PDF reviewer report, decision override (when enabled), import preview, processing, status and cancellation, purge |
| `sentimentRoutes` (`/analytics/local-sentiment`) | Status, on or off, retry |
| `settingsRoutes` (`/settings`) | Anonymization and decision-editing settings |

Everything below is under `/conference-access`, in `backend/routes/`:

| Router | Purpose |
| :--- | :--- |
| `conferenceAccessRoutes` | Conference list and the shared second-factor rule; mounts the routers below |
| `conferenceDraftRoutes` | Conference setup, track policies, rehearsal, publication, author invitations |
| `conferenceMemberRoutes` | Lead-chair claim, members and invitations of an imported conference |
| `importedConferenceRoutes` | Shared editions, their papers, imports and action queue |
| `importConflictRoutes` | Imported rows that name nobody: list, answer, confirm, undo |
| `importReadinessRoutes`, `importContinuationRoutes` | What an imported edition lacks; nominate, claim, confirm, revoke |
| `nativeSubmissionRoutes` (`/native-author`) | Tracks, submissions, revisions, files, coauthor claims |
| `nativeDeadlineRoutes` | Submission deadline extensions |
| `nativeChairRoutes` | Assisting-chair invitations, chair view of submissions, declared conflicts |
| `nativeReviewerRoutes` | Reviewer invitations and appointments, manual assignment, import notices, assigned papers |
| `nativeReviewerPoolRoutes` | Profiles, bidding, reviewer options, possible conflicts |
| `nativeSuggestionRoutes` | Preview and apply assignment suggestions |
| `nativeReviewRoutes` | Review drafts and submission, review deadlines, hint limits, extensions, reminders |
| `nativeDelegationRoutes` | Subreviewer requests, approval, policy, contributions |
| `nativeDiscussionRoutes` | Stage windows, discussion, meta-reviews, author responses |
| `nativeDecisionRoutes` | Decisions, preview, release, the author's view |
| `nativeProgramRoutes` | Rooms, sessions, slots, publication, published program |
| `nativeOperationsRoutes` | Camera-ready files and registration |
| `nativeRecordsRoutes` | Show in analytics, archive, reopen, export |

**Where code belongs.** Analytics and imports go from a route to a controller (`analytics`, `import`, `alert`, `note`), then to services and repositories; only repositories hold SQL. The conference routes hold their own SQL, because each one checks the grant, takes its locks and writes in one transaction, and splitting that would hide the order that keeps it safe. A rule that more than one of them needs lives once in a service: access and conflicts in `nativeAccess` and `importedConflict`, the draft and its owner in `conferenceDraft`, decisions in `nativeDecisions`. Shared request checks are in `middleware/` (`verifiedEmail`, `auth`), shared patterns in `utils/patterns`.

Outside `/api`: `GET /health` and `GET /import-formats`.

---

## 11. Frontend Application Structure

The frontend is plain ES modules served from `backend/public/`, with no build step. `main.js` wires the modules.

| Area | Modules in `backend/public/js/` |
| :--- | :--- |
| Sign-in | `auth`, `login`, `aiUsePolicy`, `mfa`, `forgotPassword`, `resetPassword`, `recovery.mjs` |
| Analytics | `dashboardView`, `papersView`, `reviewersView`, `submissionsView`, `comparisonView`, `tables`, `charts`, `drawers`, `renderers`, `projector`, `sentimentView` |
| Import and settings | `uploadView`, `settingsView`, `conferences`, `csvExport`, `emailDrafts.mjs` |
| Conference roles | `conferenceSetup`, `chairPortal`, `authorPortal`, `reviewerPortal`, `delegationPortal`, `discussionPortal`, `decisionPortal`, `programView`, `operationsView`, `recordsView`, `importConflictsView`, `membersView`, `sharedConferences`, `supportPortal` |
| Shared | `api`, `state`, `events`, `filters`, `filterMenu`, `sortHeaders`, `headerMenu`, `dialogs`, `portalDialog`, `decisionDom`, `reviewHints`, `a11y`, `a11yPage`, `tooltip`, `utils`, `viewState.mjs` |

The paper view keeps its filters in the URL hash and can save them as named presets in local storage. `emailDrafts.mjs` prepares draft text for the chair to send; the application does not send these drafts. The screens are written to be usable with a keyboard and assistive tools.

---

## 12. Test Suite & Verification

Tests use the Node.js test runner and live in `backend/tests/`.

```bash
cd backend
npm test
npm run lint
```

They cover analytics calculations, workbook import with generated files, access boundaries between workspaces, conferences and roles, the conference workflows, privacy, and browser modules.

Database tests are destructive and are skipped unless `CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS=true`; they refuse to run except against designated disposable databases. GitHub Actions runs lint and tests on Node 22 and 24 with PostgreSQL 16. Git hooks in [`lefthook.yml`](../lefthook.yml) scan for secrets, unused code, duplication and vulnerable dependencies.

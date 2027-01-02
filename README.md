# ConfQual

ConfQual helps the chairs of academic conferences do two things:

- **Check the quality of peer review.** Import a conference and see harsh or lenient reviewers, disagreements, conflicts of interest, missing reviews and changes between editions.
- **Run a conference.** Take submissions, invite reviewers, assign papers, collect reviews, discuss, decide, and publish the program.

> The [system architecture guide](docs/ARCHITECTURE.md) describes the components, roles, access rules, data model and API, and the [changelog](CHANGELOG.md) lists what changed. ConfQual has been tested only with synthetic and anonymized data and is not yet in production use.

---

## Key Features

- **Reviewer Calibration & Bias Correction**: Calculates variance and z-score normalized grades to identify consistently harsh or lenient reviewers.
- **Local Text Sentiment Analysis**: Runs an in-process quantized MiniLM transformer model via `@huggingface/transformers` (ONNX on CPU) as a heuristic signal for contradictions between review text and numerical scores.
- **Multi-Edition Tracking & Scoped Notes**: Groups annual editions under a parent conference series, and tracks returning researchers. Conference notes appear in every edition, edition notes only in their own. Only chairs can read notes.
- **Configurable Alert Thresholds**: Evaluates under-reviewed submissions, high score spreads, missing discussions, and unassigned submissions. Limits, such as the number of reviews expected per paper, are set for each edition. Chairs get a follow-up queue.
- **Sample Conference**: Opens a made-up conference in seconds, separate from real data, to try the analytics without an export.
- **Guided Import**: Previews a workbook before saving, reuses column mappings, and reports what was imported and skipped. See the [import format](IMPORT_FORMATS.md).
- **Conference Management**: Research and invited demo tracks, submissions, reviewer invitations, bidding, assignment suggestions, reviews, subreviewers, discussion, author responses, decisions and release, program, camera-ready files, registration, archive and export.
- **Access Control**: Workspaces, per-conference roles, conflict-of-interest rules and MFA for chairs and reviewers.
- **Reviewer Dossier Export**: Compiles reviewer performance metrics, and calibration stats into downloadable PDF reports. Private notes are included for chairs only.
- **Local analysis**: Sentiment processing does not use a cloud AI API. Authentication uses the configured Supabase service, which may be hosted externally.

---

## Tech Stack

- **Backend**: Node.js 22+, Express 5
- **Database**: PostgreSQL 14+ (`pg` client with connection pooling)
- **Local NLP**: `@huggingface/transformers` (quantized ONNX MiniLM)
- **PDF Export**: Puppeteer (headless Chrome)
- **Spreadsheet Parsing**: `exceljs`, `multer`
- **Frontend**: Vanilla JavaScript (ES Modules), Chart.js, Phosphor Icons, CSS3

---

## Setup & Installation

### Prerequisites
- Node.js 22+
- PostgreSQL 14+
- A compatible Chrome or Chromium executable for PDF reports. If Puppeteer's
  bundled browser is unavailable, set `PUPPETEER_EXECUTABLE_PATH` to a trusted
  installed browser and verify report generation.

### 1. Environment Configuration
Create `backend/.env`:

```env
DATABASE_URL=postgresql://postgres:password@localhost:5432/confqual
PORT=3000
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_PUBLISHABLE_KEY=your-publishable-key
```

Users can create an email/password sign-in identity from ConfQual. Registration
does not create a workspace or grant a conference role. Access comes from a
verified conference invitation and its admission rules. Workspace
administrators are provisioned explicitly with
`node --env-file=backend/.env backend/scripts/provisionWorkspace.js <auth-user-uuid>`
from the repository root after the workspace schema is installed, with
`SUPABASE_SECRET_KEY` set only in that shell. The CLI checks the confirmed Auth identity and
workspace ownership, then prints a one-hour MFA activation code once for
handoff through a separate trusted channel. Workspace memberships hold
`admin`, `chair`, or `viewer` roles. Conference invitation access is separate
from workspace membership.

ConfQual keeps each browser session in the tab's `sessionStorage`. Reloading
keeps the session and asks the server for current permissions again. Signing
out clears it. Closing the tab normally does too, although a browser that
reopens closed tabs may restore it. Password reset sessions and support grant
tokens stay in memory only.

Invited viewers need no MFA. Chairs, workspace admins, and support operators
use a short-lived, single-use activation code issued by a live invitation,
explicit workspace provisioning, or a customer-authorized support grant to
enroll TOTP without routine operator approval. Support access remains
time-limited, read-only, and scoped by its grant. Lost-factor recovery stays a
restricted operator operation with independent identity verification.

Before hosted use, enable the intended email/password signup flow and confirm
the provider's email confirmation and redirect allowlist in an isolated
Supabase project. The backend reads current Supabase user metadata and checks
that the current session used the exact factor pinned in PostgreSQL. The
operator-only tools use Supabase's secret key; never add it to the browser or
Git. `DATABASE_URL` must point to the PostgreSQL database for the same Supabase
project as `SUPABASE_URL`; its base connection role must be able to read
`auth.sessions` so the backend can verify the active factor. The scoped
`confqual_app` role does not receive access to Supabase's auth schema or the
private activation ledger. Provider signup, redirect, session-factor, and
recovery behavior still require hosted acceptance.

For initial approval, independently verify the person through a previously
known channel (for example, a phone number confirmed in person). Email access
alone is not identity verification. On macOS, with `SUPABASE_URL` in
`backend/.env`, start the operator console from the repository root:

```bash
./operator
```

The first run prompts for the Supabase secret key and stores it in macOS
Keychain for that project. Later runs retrieve the saved key and open the
console in your browser. Run `./operator --reset-key` after replacing the key in
Supabase. If the browser does not open, use the full loopback link in Terminal.

Select the account and confirm identity to authorize setup. Stay with the user
as they enroll and verify their authenticator. Refresh the console, select the
verified authenticator they enrolled, and approve it. Ask the user to sign in
again. Stop the console with
Ctrl+C when finished. Treat its launch link as private while it is running.

The Terminal commands remain available if needed. First authorize setup:

```bash
node --env-file=backend/.env backend/scripts/manageTrustedAuth.js setup <supabase-user-id>
```

Stay with the identity-verified user through authenticator enrollment and code
verification. Then list their verified factor IDs and approve the exact factor
they enrolled:

```bash
node --env-file=backend/.env backend/scripts/manageTrustedAuth.js factors <supabase-user-id>

node --env-file=backend/.env backend/scripts/manageTrustedAuth.js approve <supabase-user-id> <verified-totp-factor-id>
```

If an authenticator is lost, verify the person again through that separate
channel. This clears access and setup approval, cancels unused activation codes, and
removes any remaining factors, including when the lost factor is already absent:

```bash
node --env-file=backend/.env backend/scripts/manageTrustedAuth.js recover <supabase-user-id>
```

Then repeat `setup`, supervise replacement enrollment, and run `approve` with
the new verified factor ID. Recovery clears both approval flags before factor
deletion; Supabase also signs out active sessions when a verified factor is
deleted. If a factor removal fails, access remains blocked. Keep the secret key
in a local secret manager or temporary shell environment, never in the
application or its deployment configuration.
For password recovery, allowlist the deployment's exact HTTPS
`/reset-password.html` URL in Supabase Auth and configure its email delivery.
An enrolled MFA factor is still required to reset the password.

### 2. Database Setup
With `DATABASE_URL` set to an empty PostgreSQL 16 or 17 database, install the
schema and every migration (needs `psql`):

```bash
database/migrate.sh new
```

To upgrade an existing database:

1. Stop writes to the application and read the [changelog](CHANGELOG.md).
2. Take an encrypted backup and check that it restores. See the [backup and recovery guide](docs/BACKUP_AND_RECOVERY.md).
3. Run the migrations it is missing, giving the number of the first one. For a
   database that has 001-012:

   ```bash
   database/migrate.sh 013
   ```

4. Only then deploy the new version, and check sign-in and one conference before
   you allow writes again.

The database does not record which migrations it has. Keep that number with your
deployment notes. Each migration is one transaction. If one fails, the script stops,
that migration leaves nothing behind, and the message gives the number to continue
from after you fix the cause.

Sign-in reads tables created by migrations 010-022, so deploying first makes every
sign-in fail. Accepting invitations also needs migration 023, and imports and
revoking reviewers need 024. Invitations sent before migration 023 count
as older than any recorded removal, so a member who was removed and invited again
before the upgrade needs a new invitation.

Chair pages need migration 040. From then on every address a chair uses in a conference counts
in conflict checks, starting with their first chair request after the upgrade. An address they
stopped using before that is unknown, unless they proved it another way, such as by accepting an
invitation with it. Such a chair should declare the conflict on the paper. An archived conference
records addresses only after it is reopened. After the upgrade, reviewers can read discussions and
change a submitted review only once a chair opens the discussion stage of the track under
**Decisions**, so open it for conferences already in discussion.

These migrations have no downgrade scripts. To roll back, redeploy the previous
version and leave the new tables in place. Restore a backup only if data was
damaged, because a restore loses everything saved since that backup. The previous
version requires operator approval for
everyone, including viewers and people who enrolled with an activation code. It
does not recognize conference-only access, and it creates an admin workspace for
anyone who signs in without one. Turn off public signup before rolling back.

The private tables added since migration 010 use forced row-level security without
policies. The base role in `DATABASE_URL` must be able to bypass row-level
security, as Supabase's `postgres` role can. `confqual_app` cannot read them.

Lead chairs can follow [Removing someone's conference access](docs/REMOVING_CONFERENCE_ACCESS.md).

Removing a workspace admin does not remove a lead-chair role they hold in a
conference. Delete their `conference_member` rows for that workspace as well,
and revoke any pending invitations, accepted chair invitations and reviewer
appointments they hold there, including invitations sent to any other address
they use. Rows deleted by hand leave no change record, so the app cannot refuse
those older invitations itself.

The workspace migration preserves existing rows inside a legacy workspace.
Ordinary sign-in does not provision new workspaces or memberships. Use
`node --env-file=backend/.env backend/scripts/provisionWorkspace.js <auth-user-uuid>` only after an
operator verifies the intended identity. Run the migration before deploying
workspace-aware code.

The support-access migration adds scoped, temporary support grants and audit
records. Apply it before using the support API. For an existing database that
already ran migration 002, apply migration 003 once before deploying the audit
retention change; it is safe to rerun. It removes the original audit foreign
keys so deleting a grant or workspace preserves its audit records. It cannot
restore audit records already deleted by the old cascading constraints. There
is no automatic downgrade: restoring those constraints could delete retained
audit records or fail when their referenced records no longer exist.

Verify connection:
```bash
cd backend
node test-db.js
```

### 3. Install & Run
```bash
cd backend
npm install

# Development server
npm run dev

# Production server
npm start
```

The application runs at `http://localhost:3000`.

To run it as a container, follow [docs/CONTAINER.md](docs/CONTAINER.md).

## Private deployment posture

ConfQual contains confidential conference-review data and is intentionally not a public, indexable website. Production pages send `noindex` metadata and `robots.txt` blocks crawlers. The project intentionally does not publish a sitemap, public structured data, Open Graph promotion metadata, or `llms.txt`. Add canonical or social-preview metadata only if a stable custom domain and a separate public landing page are introduced.

For uptime monitoring, `GET /health` answers `ok` (200) or `unavailable` (503) without sign-in,
depending on whether the database responds.

### 4. Running Tests
```bash
cd backend
npm test
npm run lint
```

---

## Project Structure

```text
conference-quality-poc/
├── docs/                        # Architecture, container, backup, export format and access guides
├── backend/
│   ├── app.js                   # Express application setup
│   ├── server.js                # Server entry point
│   ├── config/                  # Database pool and alert defaults
│   ├── controllers/             # Analytics and settings handlers
│   ├── importer/                # Workbook reader, mappers and importers
│   ├── middleware/              # Authentication, MFA, workspace and upload checks
│   ├── models/                  # Bundled sentiment model
│   ├── public/                  # Frontend (HTML, CSS, JS)
│   ├── repositories/            # SQL for analytics data
│   ├── routes/                  # API routes, including conference management
│   ├── scripts/                 # Provisioning and operator tools
│   ├── services/                # Analytics, access rules and reports
│   ├── tests/                   # Automated tests
│   └── utils/                   # Sentiment engine and statistics
├── database/
│   ├── confqual_schema.sql      # Base schema
│   ├── migrations/              # Incremental changes
│   └── migrate.sh               # Install or upgrade
├── CHANGELOG.md
├── IMPORT_FORMATS.md
├── Dockerfile
├── operator                     # Starts the local operator console (macOS)
├── LICENSE                      # Copyright, all rights reserved
└── README.md
```

---

## License

Copyright (c) 2026-2027 Hasan Wehba. All rights reserved. The code is public for viewing only. It may not be used, copied, hosted or sold without written permission. See [LICENSE](LICENSE).

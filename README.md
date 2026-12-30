# ConfQual

ConfQual is a local analytics tool for academic Program Chairs, Track Chairs, and Steering Committees. It provides statistical insights, reviewer calibration analysis, and quality auditing from peer-review data exported by systems like EasyChair.

> Technical architecture, database schemas, and API documentation are available in the [System Architecture Guide](docs/ARCHITECTURE.md) — recently updated for `participant_topic` expertise, corrected `paper.decision_category` (`desk_reject`), shared normalization CTEs (`AVG` vs `ADJ AVG`), and `202` async import with `GET /import-status` polling.

---

## Key Features

- **Reviewer Calibration & Bias Correction**: Calculates variance and z-score normalized grades to identify consistently harsh or lenient reviewers.
- **Local Text Sentiment Analysis**: Runs an in-process quantized MiniLM transformer model via `@huggingface/transformers` (ONNX on CPU) as a heuristic signal for contradictions between review text and numerical scores.
- **Multi-Edition Tracking & Scoped Notes**: Groups annual editions under a parent conference series, tracks returning researchers, and manages chair notes across years.
- **Configurable Alert Thresholds**: Evaluates under-reviewed submissions, high score spreads, missing discussions, and unassigned submissions based on edition configuration.
- **Reviewer Dossier Export**: Compiles reviewer performance metrics, calibration stats, and private notes into downloadable PDF reports.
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

ConfQual keeps each browser session in memory. Closing the tab or reloading
the app requires signing in again.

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
Initialize the consolidated schema:

```bash
psql "$DATABASE_URL" -f database/confqual_schema.sql
psql "$DATABASE_URL" -f database/migrations/001_workspaces_up.sql
psql "$DATABASE_URL" -f database/migrations/002_support_access_up.sql
psql "$DATABASE_URL" -f database/migrations/003_preserve_support_audit_up.sql
psql "$DATABASE_URL" -f database/migrations/004_revoke_data_api_access_up.sql
psql "$DATABASE_URL" -f database/migrations/005_saved_import_mappings_up.sql
psql "$DATABASE_URL" -f database/migrations/006_submission_custom_fields_up.sql
psql "$DATABASE_URL" -f database/migrations/007_import_runs_up.sql
psql "$DATABASE_URL" -f database/migrations/008_chair_action_queue_up.sql
psql "$DATABASE_URL" -f database/migrations/009_local_sentiment_up.sql
psql "$DATABASE_URL" -f database/migrations/010_conference_members_up.sql
psql "$DATABASE_URL" -f database/migrations/011_conference_member_changes_up.sql
psql "$DATABASE_URL" -f database/migrations/012_conference_invitations_up.sql
psql "$DATABASE_URL" -f database/migrations/013_conference_drafts_up.sql
psql "$DATABASE_URL" -f database/migrations/014_draft_track_policies_up.sql
psql "$DATABASE_URL" -f database/migrations/015_draft_policy_templates_up.sql
psql "$DATABASE_URL" -f database/migrations/016_native_publications_up.sql
psql "$DATABASE_URL" -f database/migrations/017_native_author_invitations_up.sql
psql "$DATABASE_URL" -f database/migrations/018_native_submissions_up.sql
psql "$DATABASE_URL" -f database/migrations/019_native_chair_access_up.sql
psql "$DATABASE_URL" -f database/migrations/020_native_import_continuation_up.sql
psql "$DATABASE_URL" -f database/migrations/021_native_reviewers_up.sql
psql "$DATABASE_URL" -f database/migrations/022_trusted_activation_proofs_up.sql
psql "$DATABASE_URL" -f database/migrations/023_invitation_created_at_up.sql
psql "$DATABASE_URL" -f database/migrations/024_import_conflict_snapshot_up.sql
```

To upgrade an existing database, back it up, apply the migrations it is missing
in order, and only then deploy this version. Sign-in reads tables created by
migrations 010-022, so deploying first makes every sign-in fail. Accepting
invitations also needs migration 023, and imports and revoking reviewers need 024. Invitations sent before migration 023 count
as older than any recorded removal, so a member who was removed and invited again
before the upgrade needs a new invitation. These migrations have no downgrade scripts. To roll back, redeploy the previous version and leave
the new tables in place. The previous version requires operator approval for
everyone, including viewers and people who enrolled with an activation code. It
does not recognize conference-only access, and it creates an admin workspace for
anyone who signs in without one. Turn off public signup before rolling back.

The tables added by migrations 010-022 use forced row-level security without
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

## Private deployment posture

ConfQual contains confidential conference-review data and is intentionally not a public, indexable website. Production pages send `noindex` metadata and `robots.txt` blocks crawlers. The project intentionally does not publish a sitemap, public structured data, Open Graph promotion metadata, or `llms.txt`. Add canonical or social-preview metadata only if a stable custom domain and a separate public landing page are introduced.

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
├── docs/
│   └── ARCHITECTURE.md          # Detailed architecture & API reference
├── backend/
│   ├── app.js                   # Express application setup
│   ├── server.js                # Server entry point
│   ├── config/                  # Database pool & alert defaults
│   ├── controllers/             # HTTP route handlers
│   ├── importer/                # Excel streaming parser and importers
│   ├── public/                  # Frontend static files (HTML, CSS, JS)
│   ├── repositories/            # SQL queries & database access
│   ├── routes/                  # Express route definitions
│   ├── services/                # Analytics math & PDF reporting
│   ├── tests/                   # Automated test suite
│   └── utils/                   # Sentiment engine & statistical math
├── database/
│   └── confqual_schema.sql      # Consolidated database schema
├── LICENSE                      # MIT License
└── README.md
```

---

## License

MIT

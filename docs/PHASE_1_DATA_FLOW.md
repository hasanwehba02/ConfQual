# Phase 1 data-flow inventory

**Scope:** synthetic private Oracle staging, checked 2026-12-21. This inventory
describes observed staging and repository behavior. It does not approve
confidential data use. Verify the selected deployment's configuration before
sign-off. Do not record secret values in this file.

## Main flows

```mermaid
flowchart LR
    Chair[Chair browser] -->|Private HTTPS| Gateway[Private gateway]
    Gateway --> App[ConfQual app]
    Chair -->|Sign-in, MFA, session| Auth[Supabase Auth]
    App -->|JWT and active-session checks| Auth
    App -->|Conference data and audit records| DB[(PostgreSQL)]
    App -->|Local inference| Model[Bundled MiniLM]
    App -->|Local PDF rendering| Chromium[Sandboxed Chromium]
    App -->|PDF response| Chair
    Chair -->|XLSX upload| App
    Auth -->|Invite and reset messages| Mail[Configured mail service]
    DB -->|Encrypted recovery copy| Backup[Independent storage: destination pending]
```

## Data and destinations

| Data | Path and storage | Current evidence and open work |
|---|---|---|
| Sign-in, identity, session, MFA | Browser and app contact the configured Supabase Auth service. Auth stores identities, sessions, and factors separately from ConfQual PostgreSQL. | Private synthetic Auth passed sign-in, MFA, reset, invitation, expiry, and replay checks. Confirm the exact Auth endpoint and final Auth logs on the selected deployment. |
| Invite and password-reset email | Supabase Auth sends an intentional message through its configured mail service. | Staging used a private inbox and no public SMTP endpoint. Choose the production mail destination and retention policy before confidential use. |
| Conference workbook | Chair uploads `.xlsx` over the private HTTPS route. Multer writes it under the app's OS temporary directory. The app parses it, records import status and workbook hash, then removes the upload after success or failure. | Synthetic imports passed. Cleanup passed after success and failure; browser-profile residue and interrupted-process cleanup still need the final deployment check. |
| Conference records | App reads and writes PostgreSQL over the private container network. Database holds workspace-scoped papers, participants, reviews, comments, notes, mappings, import status, and support audit records. | Workspace and support isolation passed in synthetic tests. Confirm the final DB endpoint, role grants, and RLS on the selected configuration. |
| Sentiment | App reads review text from PostgreSQL and runs bundled MiniLM in the app process. The model files are local; remote model loading is disabled at runtime. | Offline inference passed. Model download is an installation-time supply path, not a runtime review-data destination. |
| Reviewer PDF | App reads authorized report data, renders HTML with local sandboxed Chromium, and returns a PDF buffer to the browser. | Valid PDFs passed. No PDF file remained after the staging drill; repeat on the selected image. |
| Support access | Authorized support requests pass workspace and MFA checks. Access and grant changes write records to PostgreSQL's support audit tables. | Scope, write denial, expiry, revocation, and audit passed. Audit retention period and owner remain open. |
| Logs | App, Auth, and reverse-proxy logs stay with their services. | App and proxy checks found no tested token, email, note, or review matches. Older Auth logs contained synthetic email addresses. `GOTRUE_LOG_LEVEL=warn` reduced later output; review selected-release logs and approve retention. |
| Backup and recovery | Database, Auth, configuration, model assets, and recovery instructions need separate coverage. Encrypt before off-host transfer; keep decryption key separate. | A synthetic restore passed in 296 seconds with a 320-second-old recovery point, using a different cached app image and one operator. Storage destination, retention, independent key retrieval, exact-image restore, and database-failure durability remain open. |
| Build and maintenance | Operators use GitHub, npm, and the model source to obtain code and dependencies during development or installation. | No conference data should go to those services. The private app network capture observed zero external packets during the core workflow. |

## Boundary evidence

- The staged app namespace captured 1,278 outbound IPv4 packets to internal
  addresses and zero external IPv4 or IPv6 packets during the core workflow.
- The desktop browser core workflow reported zero cross-origin requests.
- Invitation and password-reset email were tested separately through a private
  inbox. Email is an intentional flow and is not covered by the offline core
  workflow result.
- The selected release configuration still needs review. Verify `SUPABASE_URL`,
  `DATABASE_URL`, mail settings, proxy routing, and persistent file paths without
  copying secret values here. Repeat the network and log checks on that exact
  deployment.

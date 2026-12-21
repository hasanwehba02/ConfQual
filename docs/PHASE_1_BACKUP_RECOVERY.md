# Phase 1: backup and recovery runbook

This is a proposed procedure, not evidence of a successful backup or restore.
Use synthetic data until a recovery drill and the remaining Phase 1 checks pass.
The owner aims for zero downtime and accepts up to 15 minutes for the current
emergency restore target. This is not evidence of zero-downtime failover. Zero
loss of acknowledged saves remains a goal for tested database-failure scenarios.
The owner proposes the conference chair as a second recovery operator once the
owner receives access. Access and independent key retrieval are not yet verified.
A daily backup alone cannot guarantee zero loss of acknowledged saves; failures,
upload delays, and detection must be monitored.

## Owner-approved provisional targets — 2026-12-21

- Restore within 15 minutes on a provisioned host.
- Maximum five-minute snapshot interval.
- Zero loss of acknowledged saves in tested database-failure scenarios.

The measured synthetic restore took 296 seconds with recovered data aged
320 seconds. This met the time and snapshot-age targets. It used a cached
application image with a different digest. Zero-loss failure drills remain
unverified.

## Owner decisions — 2026-12-21

- Aim for zero downtime. Accept up to 15 minutes for the current emergency
  restore target while working to reduce recovery time.
- The conference chair is a possible second recovery operator after the owner
  receives access. Do not count this as independent key retrieval until the
  chair retrieves and verifies the key without help from the primary operator.
- Auth log, support-audit, and backup retention periods remain open.

## Decisions and prerequisites

- Record the database location and version, application revision, operating
  system, persistent file locations, configuration and certificate paths, and
  all external services. Current imports use temporary files and generated
  reports are returned to the browser; do not assume that excludes other
  deployment-specific persistent files. Inventory them before every drill.
- Supabase Authentication is a separate identity system. Identify its hosting,
  recovery/export method, configuration, email settings, users and MFA recovery
  procedures. A PostgreSQL dump of the ConfQual database does **not** establish
  that Supabase identities or authentication configuration can be restored.
  Verify access to the Supabase project and its recovery method independently;
  do not expose real user credentials in a drill.
- Store encrypted copies on a separate drive and at a separate off-site
  location. Protect both against deletion and unauthorized replacement; keep
  multiple dated generations according to an owner-approved retention policy.
  Encrypt before transfer. Verify completion and integrity at each destination.
- Use an offline `age` identity or equivalent reviewed encryption system.
  Keep private recovery keys separately from both backup copies, with a second
  authorized custodian and a documented recovery process. Protect the public
  recipient value against substitution. Test that authorized operators can
  retrieve the private key without relying on the failed host.
- Provision a protected staging directory on encrypted storage with free space
  for the dump and archive; restrict it to the backup operator (`umask 077`).
  Plaintext dumps, configuration and restored data are sensitive. Establish a
  cleanup and incident process for interrupted backups and failed deletions.
  Do not copy running uploads or browser temporary files as persistent data.

## Create a recovery point

1. Record the UTC start time and application revision. Stop writes from the
   application and other writers, and keep them stopped through the database and
   file snapshots so they represent one recovery point. Record the last
   committed data time. For a future online backup, use a coordinated database
   and file snapshot strategy instead of assuming `pg_dump` synchronizes files.
2. Run `pg_dump` in custom format against the intended database as a dedicated
   backup identity with permission to read **all** workspaces, schema and RLS
   policies. Verify that row-level security does not silently omit data. Keep
   credentials in a protected password file or equivalent, not command history.
   Record PostgreSQL client/server versions and dump completion status. Database
   roles and their memberships are cluster objects and are not included in a
   normal single-database dump: record a secure, tested provisioning procedure
   for them, including `confqual_app` and the application's ability to assume
   that role. Do not blindly restore production superusers to the drill host.
3. Copy persistent files, application configuration, TLS trust material and
   necessary service definitions into staging. Include the deployed application
   revision and lockfile, `backend/models/philschmid/MiniLM-L6-H384-uncased-sst2`
   and the exact local runtime/browser dependencies needed for recovery. Back up
   secrets and private keys only inside the encrypted archive; keep the archive
   decryption key outside it. Record required external services and any assets
   that must be provisioned separately. Do not treat a source checkout as a
   substitute for deployed configuration or installed runtime assets.
4. While writes remain stopped, capture verification evidence without exporting
   confidential content: per-table counts using a privileged read-only account,
   relevant relationship/integrity checks, file sizes and SHA-256 hashes, and
   representative synthetic report checks. Treat even counts and paths as
   sensitive. Include this evidence inside the encrypted archive. Restart writers
   only after the database and file copies are complete.
5. Archive staging and encrypt it to the verified recipient. For example, with
   `age` installed, `tar -C "$STAGING_DIR" -cf - . | age -r "$BACKUP_RECIPIENT" -o "$BACKUP_FILE"`.
   Use pipeline failure checking (`set -o pipefail`) and verify the exit status;
   never publish a failed or partial archive as a valid backup. Hash the
   ciphertext and compare that hash after copying it to each destination.
   Record backup completion, destination, ciphertext hash and operator in a
   protected log. Remove plaintext staging according to the storage policy;
   secure erasure cannot be assumed on SSDs or snapshots. Alert on failures,
   missing copies, stale recovery points, and approaching the RPO.

## Restore drill

1. Record the drill start time. Obtain a backup copy and its private key from
   their independent locations, and verify the ciphertext hash. Provision a
   clean isolated host and a separate empty PostgreSQL instance. Block access to
   production databases, email and external services; use synthetic data and a
   separate test identity provider/project. Never point the restored app at the
   production database or production mail. Restrict access to restored data.
2. Decrypt and extract into protected staging. Inspect archive paths before
   extraction; reject absolute paths and traversal. Restore the intended database
   with a version-compatible `pg_restore` into the empty instance, provisioning
   required roles and grants safely. Preserve and verify RLS policies and grants;
   do not use `--no-acl` without explicitly recreating and checking them. Restore
   persistent files, config and model assets; replace production endpoints and
   credentials with isolated equivalents before starting the app.
3. Compare every captured table count and file hash with the backup evidence.
   Check foreign keys and representative cross-workspace isolation, and run
   `npm run model:setup` in `backend` to verify the bundled model hashes. Verify
   authentication with test accounts, an import and representative reports.
   Check that no production communication occurred. Record any mismatches and
   correct the procedure before treating it as recoverable.
4. Record the time when service and verification are complete, the recovery
   point's data timestamp, elapsed recovery time, recovered-data age, backup
   identifiers, key retrieval result, operator and outcome. Compare measured
   values with the accepted RTO/RPO. Report failures and retest after fixes.
   Remove the isolated restore and decrypted staging according to the approved
   retention policy; preserve only the non-content drill evidence needed for
   audit. Schedule regular drills and a drill after material system changes.

No recovery drill, key retrieval, or target achievement has yet been verified
by this document.

### Full-schema disposable cluster continuation — 2026-12-20

Using the already-running disposable PostgreSQL 16 cluster on localhost port
55439, a uniquely named synthetic source database was initialized with the
ConfQual schema and migrations 001–009, then loaded with the repository's
analytics fixture. A custom-format `pg_dump` was restored with
`pg_restore --exit-on-error` into a separate uniquely named empty database.
Both databases had 46 public tables, 102 foreign keys, and 45 RLS-enabled
tables; each contained one synthetic workspace, paper, and review. The dump
was 219,642 bytes with SHA-256
`6e3de975f380990ad781908b1c8d05f3bad2dcab85be85a7d3a7bceaf8857801`.
Dump and restore completed in under one second at this scale. Both disposable
databases and the dump were removed after verification. This confirms another
synthetic schema/count/FK/RLS restore subset, but does not verify independent
key retrieval, off-server storage, identity restoration, application startup,
or the zero-downtime target.

### Synthetic local rehearsal — 2026-11-10

A fresh, disposable PostgreSQL 16.14 cluster was initialized with only a local
Unix socket and synthetic tables. A custom-format `pg_dump` was archived,
encrypted and decrypted using an ephemeral OpenSSL CMS RSA certificate and
AES-256-CBC, and restored with `pg_restore --exit-on-error` into a separate empty
database in that cluster. Both tables contained two rows after restoration; a
join returned two rows and the foreign key was present. The ciphertext SHA-256
was checked locally before decryption and archive paths were screened before
extraction. The cluster, key and staging files were removed after the drill.

This is a limited tool-chain rehearsal, not a full recovery drill. `age` was not
installed; CMS CBC encryption and a locally stored hash do not establish
ciphertext authenticity. The test did not exercise the application schema,
RLS, application startup, files, independent key retrieval, external or off-site
copies, or a separate recovery host. It does not demonstrate RTO or RPO
achievement. The prerequisites and complete restore drill above remain open.

### Full-schema synthetic local rehearsal — 2026-11-11

PostgreSQL 16.14 and `pg_dump`/`pg_restore` 16.14 were used on the existing local
synthetic test cluster. Two uniquely named disposable databases were created;
the existing five non-template databases were untouched. The source database
received `database/confqual_schema.sql` and migrations 001, 002 and 003, then
synthetic records in two workspaces. A custom-format dump and a copy of the
local MiniLM model directory were archived with table-count and SHA-256 file
evidence. The 47,235,072-byte tar archive was encrypted with OpenSSL 4.1 CMS
AES-256-GCM, producing 47,235,530 bytes of ciphertext. The local ciphertext
SHA-256 matched before decryption; authenticated decryption succeeded, while
decryption of a one-byte-modified ciphertext failed. Archive paths were checked
before extraction. The dump was restored with `pg_restore --exit-on-error
--single-transaction` into the second empty database.

Source and restored evidence matched for all 39 table counts, including two
papers, two assignments, two reviews, two support grants and two support audit
records. Both had 92 foreign keys, 37 policies, 37 RLS-enabled tables, 35
forced-RLS tables and 55 application triggers. Paper/assignment/review,
paper/author/topic and support grant/audit joins each returned two matching
rows. Under `confqual_app`, each workspace saw only its own paper, review,
support grant and support audit row. A cross-workspace assignment insert was
rejected by the restored workspace FK trigger. All eight copied model files
matched their recorded SHA-256 hashes, and the four expected model files matched
the sizes and SHA-256 values in `downloadSentimentModel.js`.

At the time of this rehearsal, `npm run model:setup` failed because the local model directory
also contains four unexpected duplicate files with ` 2` in their names. This
was not changed during the rehearsal. Afterward, the four duplicates were
confirmed byte-identical and preserved outside the model bundle in
`backend/models/confqual-duplicate-quarantine-20261111/`; the verifier passed.
Both disposable databases, the ephemeral
certificate/private key and staging files were removed; a post-run query showed
five non-template databases and zero rehearsal databases.

This is stronger local restore evidence, not a complete recovery drill. Key
custody and retrieval were not independent; no separate host, external copy,
deployed configuration, runtime assets, identity provider, application startup,
import or report was tested. The fixture covered selected relationships but
left other tables empty. No production recovery point, RTO or RPO was measured.

### Authenticated synthetic report continuation — 2026-11-11

A fresh pair of disposable databases on the same PostgreSQL 16.14 test cluster
repeated the full schema and migrations 001–003. Two workspaces each held a
synthetic paper, reviewer, assignment, review and note. A custom-format dump
was archived and encrypted with ephemeral OpenSSL CMS AES-256-GCM, decrypted,
screened for archive paths and restored with `pg_restore --exit-on-error
--single-transaction`. Source and restored counts matched: two each for
workspaces, papers, reviews, assignments and notes.

The restored database was then used by the actual application route and the
disposable local Supabase Auth trial. A fresh synthetic account was assigned
admin membership in one restored workspace. Its AAL1 request for a reviewer PDF
returned 403; after local TOTP enrollment and verification reached AAL2, the
same route returned HTTP 200 with PDF headers and a 161,641-byte `%PDF-` body.
The report data and generated HTML contained the expected synthetic paper and
review text. A request for the other workspace's reviewer returned 404, and
replaying the token after sign-out returned 401. PDF generation used the
installed Google Chrome through `PUPPETEER_EXECUTABLE_PATH` with its normal
sandbox; Puppeteer's expected cached Chrome 156 was absent, so the first PDF
request without this setting returned 500. No application or model files were
changed.

The synthetic account, both databases, encrypted archive and ephemeral key
were removed after the test. This checks application report generation and
authentication against a restored ConfQual database, but the Supabase identity
system itself was not backed up or restored. The app ran from the current
checkout and used a system browser, not recovered runtime assets; PDF text was
checked in generated HTML rather than extracted from the PDF. Separate-host
recovery, independent key custody, off-site copies, imports and measured RTO/RPO
remain unverified.


### Separate-host identity and service rehearsal — 2026-12-21

The source was the private Oracle synthetic stack; the separate recovery host
was a MacBook Air with Apple M3, eight CPU cores and 8 GB RAM. The source
writers were stopped for a single PostgreSQL 16 snapshot, then resumed. The
23,962,185-byte AES-256-GCM CMS ciphertext was transferred over verified SSH.
Its SHA-256 matched and authenticated decryption passed using the ephemeral
private key on the Mac. Archive paths and entry types were screened. The archive
contained the full synthetic database including Auth schema, cluster role and
grants manifest, staging service configuration and TLS material, four model
files and a synthetic test identity/report fixture. All 73 table counts, 126
foreign keys, 51 policies and the four model hashes matched after restoration.

The restored services used an isolated Docker internal network with no published
ports. Auth v2.199.0 matched the source image ID
`sha256:85c8323c05854ba911a8b2968c513e7e1b4cf7ebf75a30124ae923e7127cf01f`.
The Oracle app image ID was
`sha256:b039289fc60b063ff0f700f2cce1998cba68593dce3d0519f49d62a1d1abe5e1`.
Its transfer stalled for over five minutes and was stopped. The recovery used
cached ARM64 app image
`sha256:a735825cf396f64b20b26b2298af1d259f66aee99e663b6e7a780b1be33dfe03`
with the restored model files and configuration. The previously created Auth
user signed in with the same identity ID, was denied access before MFA, and
verified the original enrolled and approved TOTP factor. Both acknowledged
conference and edition notes saved in the source browser were independently
read back, the dashboard loaded, and a 52,994-byte reviewer PDF with the
expected PDF signature was generated. Logout and replay denial passed.

- Snapshot recovery point: 11:30:04 UTC.
- Recovery request and encrypted transfer started: 11:30:28 UTC.
- Fully verified service on the cached application build: 11:35:24 UTC.
- Elapsed recovery time: 296 seconds (4 minutes 56 seconds).
- Recovered-data age at verification: 320 seconds (5 minutes 20 seconds).

Proposed initial synthetic rehearsal target for owner approval is recovery in
15 minutes on an already-provisioned recovery host with exact app/Auth/database
images available locally. The measured 296 seconds included the attempt to
retrieve the exact image and fallback to the cached image; the target must be
validated by repeating with the selected exact release artifact. A five-minute
maximum snapshot interval is a proposed starting point for testing routine
recovery; snapshot recovery alone cannot establish the required zero loss of
acknowledged saves for agreed database-failure scenarios. Test continuously
durable acknowledged writes, interrupted transaction reconciliation, and the
stakeholder notification procedure separately before accepting any live writes.

This was single-operator synthetic recovery using an ephemeral key. Independent
retrieval by an authorized second operator, exact release artifact recovery,
backup retention and key custody approval, and coverage of database failure
modes remain open. The isolated recovery containers, anonymous volumes and
network were removed, and the local drill archive and ephemeral key were
removed. The dedicated Oracle encrypted rehearsal copy and its public recipient
certificate were also removed. All four original staging service names were
running afterward. The stopped rollback app and two Auth containers from the
credential and logging refresh were preserved with their protected prior config.

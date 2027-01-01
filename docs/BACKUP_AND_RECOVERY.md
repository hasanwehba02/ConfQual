# Backup and recovery

How to back up a ConfQual installation, restore it, and practise the restore. Backups contain confidential reviews and personal data, so treat every copy like the live database.

## Before the first backup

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

## After every restore

- Create the roles and extensions first. A dump of selected schemas contains neither. On a Supabase database these are the `anon`, `authenticated` and `service_role` roles, `confqual_app`, and `pgcrypto` and `uuid-ossp` in the `extensions` schema.
- Restore a dump with tools and a server of at least the PostgreSQL version that made it.
- Run `ANALYZE` before opening the application. A restore leaves the planner without statistics, and the larger analytics queries then take seconds instead of milliseconds.
